/**
 * drift.ts — `zelto drift` command
 *
 * Checks a slice for drift: spec hash changes, write-set file changes,
 * and acceptance test file status.
 *
 * C3: deterministic only — no model calls, no network
 */

import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { computeAcceptanceDigest, computeBoundaryHash } from '../../core/lifecycle/freeze.js';
import {
  attributeSpecDrift,
  describeSpecDrift,
} from '../../core/lifecycle/spec-drift-attribution.js';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import { getDefaultFormatter } from '../output-formatter.js';
import { events, hashSpecFile, register, store } from './shared.js';

interface DriftIssue {
  type: string;
  severity: 'warning' | 'error';
  message: string;
}

register('drift', async (args) => {
  const [id] = args;
  const f = getDefaultFormatter();

  if (!id || id === '--help' || id === '-h') {
    f.error('USAGE', 'Usage: zelto drift <slice-id> [--json]');
    return 1;
  }

  const isJson = args.includes('--json');

  try {
    const slice = await store.read(id);
    const issues: DriftIssue[] = [];

    // 1. Check spec file hash
    if (slice.spec.frozenHash) {
      const currentHash = hashSpecFile(slice.spec.path);
      if (!currentHash) {
        issues.push({
          type: 'spec.missing',
          severity: 'error',
          message: `Spec file not found: ${slice.spec.path}`,
        });
      } else if (currentHash !== slice.spec.frozenHash) {
        // ADR-162 决策 2：**归因**。
        //
        // 「规格被改过」这句话本身没说改动能不能追溯 ——
        // 人拿到它只会去查「谁改了规格」，于是归因必须回答那件事。
        //
        // 三档见 `core/lifecycle/spec-drift-attribution.ts`。
        // 特别地：`unknown` 档说的是「**基线不可信**」，
        // 不是「规格被改过」—— 那两件事的排查方向完全不同。
        const evidence = attributeSpecDrift(
          slice.spec.path,
          slice.spec.frozenAt,
          resolveRepoRoot(),
        );
        issues.push({
          type: 'spec.hash_mismatch',
          severity: 'error',
          message:
            `Spec file changed since freeze (hash: ${currentHash.slice(0, 12)}... ≠ frozen: ${slice.spec.frozenHash.slice(0, 12)}...) — ` +
            describeSpecDrift(evidence),
        });
      }
    }

    // 1b. ADR-092：boundaryHash（writes + gateCommands）
    //
    // ADR-159：验收目录内容**不在**这个摘要里了 —— 它由 `acceptanceDigest`
    // 单独承载（见 1c）。所以这里的提示语也不再提验收测试。
    if (slice.spec.boundaryHash) {
      const current = computeBoundaryHash(slice, resolveRepoRoot());
      if (current !== slice.spec.boundaryHash) {
        issues.push({
          type: 'boundary.hash_mismatch',
          severity: 'error',
          message: `Frozen boundary changed (writes or gateCommands): ${current.slice(0, 12)}... ≠ frozen: ${slice.spec.boundaryHash.slice(0, 12)}...`,
        });
      }
    }

    // 1c. ADR-159：验收目录内容摘要 —— 冻结时物化，今天重算。
    //
    // 为什么单独判：冻结发生在 run 之前，验收套件是 run 阶段才落地的
    // —— 两者算在一起会让**每一片**都报假漂移，淹没真正的漂移。
    // 分开物化后，基准点与计算点对齐，这个信号才重新携带信息。
    //
    // 老切片没有这个字段 → 跳过（向后兼容）。
    if (slice.spec.acceptanceDigest) {
      const current = computeAcceptanceDigest(slice, resolveRepoRoot());
      if (current !== slice.spec.acceptanceDigest) {
        issues.push({
          type: 'acceptance.hash_mismatch',
          severity: 'error',
          message: `Acceptance tests changed since freeze: ${current?.slice(0, 12) ?? 'none'}... ≠ frozen: ${slice.spec.acceptanceDigest.slice(0, 12)}...`,
        });
      }
    }

    // 2. Check write-set files (via git diff against baseCommit or HEAD~1)
    if (slice.writes.length > 0) {
      try {
        const baseRef = slice.baseCommit ?? 'HEAD';
        const diffOutput = execSync(
          `git diff --name-only ${baseRef} -- ${slice.writes.join(' ')}`,
          { encoding: 'utf-8', timeout: 10000, cwd: process.cwd() },
        ).trim();

        if (diffOutput) {
          const changedFiles = diffOutput.split('\n').filter(Boolean);
          issues.push({
            type: 'writes.changed',
            severity: 'warning',
            message: `${changedFiles.length} write-set file(s) changed since ${baseRef}: ${changedFiles.slice(0, 5).join(', ')}${changedFiles.length > 5 ? ` (+${changedFiles.length - 5} more)` : ''}`,
          });
        }
      } catch {
        // git diff may fail if baseCommit is invalid or not in a git repo
        issues.push({
          type: 'writes.check_skipped',
          severity: 'warning',
          message: 'Could not check write-set file changes (not a git repo or invalid base commit)',
        });
      }
    }

    // 3. Check acceptance test file exists
    if (slice.acceptance.dir) {
      const acceptPath = slice.acceptance.dir.endsWith('/')
        ? slice.acceptance.dir.slice(0, -1)
        : slice.acceptance.dir;
      if (!existsSync(acceptPath) && !existsSync(`${acceptPath}.test.ts`)) {
        issues.push({
          type: 'acceptance.missing',
          severity: 'warning',
          message: `Acceptance test path not found: ${slice.acceptance.dir}`,
        });
      }
    }

    // 4. Check for uncommitted changes in write-set
    if (slice.writes.length > 0) {
      try {
        const uncommitted = execSync(`git status --porcelain -- ${slice.writes.join(' ')}`, {
          encoding: 'utf-8',
          timeout: 5000,
          cwd: process.cwd(),
        }).trim();
        if (uncommitted) {
          const lines = uncommitted.split('\n').filter(Boolean);
          issues.push({
            type: 'writes.uncommitted',
            severity: 'warning',
            message: `${lines.length} uncommitted change(s) in write-set`,
          });
        }
      } catch {
        // Non-git repo — skip
      }
    }

    // Update slice drift state if errors found
    const hasErrors = issues.some((i) => i.severity === 'error');
    //
    // 为什么要连 `reason` 一起比，而不是只比 `detected`：
    //
    // `reason` 存的是**上一次**判定时的错误文本。判定口径会变
    // （ADR-159 把边界摘要拆成两个字段，错误文案随之改写），
    // 而 `detected` 只在 true/false 之间翻 —— 一片**一直有**错误的切片，
    // 它的 `reason` 会**永远停在旧文案**上。
    //
    // 实测（nimrtc）：`r6-svc-receive-vp9` 一直报 `spec.hash_mismatch`，
    // 于是 `drift.reason` 里那句「writes, gateCommands or acceptance tests」
    // （ADR-153 时代的措辞）在 ADR-159 落地后仍然显示 ——
    // 人看到的是**已经不存在的**判据描述。
    //
    // 所以判据是「**检测结果与文案都**变了才写」——
    // 文案变了就重写，`drift_detected` 事件也重发（文案变了就是新判定）。
    const errorMessages = issues
      .filter((i) => i.severity === 'error')
      .map((i) => i.message)
      .join('; ');
    const nextReason = hasErrors ? errorMessages : null;
    if (hasErrors !== slice.drift.detected || nextReason !== slice.drift.reason) {
      slice.drift.detected = hasErrors;
      slice.drift.reason = nextReason;
      slice.drift.at = hasErrors ? new Date().toISOString() : null;
      await store.write(slice);

      if (hasErrors) {
        await events.append(id, 'slice.drift_detected', 'cli', {
          sliceId: id,
          issues: issues.filter((i) => i.severity === 'error'),
        });
      }
    }

    if (isJson) {
      f.data({
        sliceId: id,
        state: slice.state,
        driftDetected: slice.drift.detected,
        issues,
        issueCount: issues.length,
      });
      return issues.some((i) => i.severity === 'error') ? 1 : 0;
    }

    f.out(`zelto drift ${id} — checking for drift...`);
    f.out(`  Slice:   ${slice.title}`);
    f.out(`  State:   ${slice.state}`);
    f.out(`  Drift:   ${slice.drift.detected ? '⚠️ Detected' : '✅ None'}`);

    if (issues.length === 0) {
      f.out(`  Result:  ✅ No drift detected`);
      return 0;
    }

    for (const issue of issues) {
      const icon = issue.severity === 'error' ? '❌' : '⚠️';
      f.out(`  ${icon} [${issue.type}] ${issue.message}`);
    }

    const errorCount = issues.filter((i) => i.severity === 'error').length;
    const warningCount = issues.filter((i) => i.severity === 'warning').length;
    f.out(
      `  Result:  ${errorCount > 0 ? `❌ ${errorCount} error(s)` : ''}${errorCount > 0 && warningCount > 0 ? ', ' : ''}${warningCount > 0 ? `⚠️ ${warningCount} warning(s)` : ''}${errorCount === 0 && warningCount === 0 ? '✅ No drift' : ''}`,
    );

    return errorCount > 0 ? 1 : 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    f.error('DRIFT_ERROR', `Error checking drift for "${id}": ${msg}`);
    return 1;
  }
});

// 文件大小棘轮 —— 存量巨文件只许变小，新文件不许变大。
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// 仓库里已经有 5145 行的 `app.js`、3356 行的 `core-slice.ts`……
// 它们不是一天长大的：每次改动都觉得「顺手再添 50 行」没什么，
// 直到文件大到 agent 读不完、改一处要翻三遍、合并必然冲突。
//
// 没有任何判定拦过这件事 —— 写集只管「改哪些文件」，不管「改多大」。
// 于是「别写大文件」只是一条口头约定，而口头约定对 agent 无效。
//
// ── 为什么用「棘轮」而不是一个固定上限 ───────────────────────────────
//
// 直接定 800 行上限：存量 26 个文件当场全红，只能整体豁免 →
// 豁免表一开就永远关不上。
//
// 棘轮：存量文件登记当前行数，规则是
//   1. **新文件**超过上限 → 红
//   2. **登记过的文件**比登记值更大 → 红（只许变小）
//   3. 比登记值小了 → 不红，但提示下调登记值
//
// 于是每次拆分都让上限往下走一格，永不回退；
// 没有拆分动机时也不会制造噪音。
//
// ── 为什么是测试而不是构建脚本 ────────────────────────────────────────
//
// 构建期检查（`scripts/check-*.mjs`）更强，但 `scripts/**` 在保护域里，
// agent 永远改不了它。测试文件在普通写集里，切片流程自己能改它。
// 等这条纪律稳定后，再把它固化进构建期检查（见 ADR-182）。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();

/** 新文件的硬上限（行数）。超过就应该拆模块。 */
const MAX_LINES = 800;

/** 只看这些扩展名 —— 二进制 / 数据文件不在本纪律范围内。 */
const EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.css'];

/**
 * 存量巨文件的基线：`路径 → 当前行数`，**只许下调**。
 *
 * 拆完一个文件就把它在这里的值改成新的行数；
 * 完全拆干净就整条删掉。
 */
const BASELINE: Record<string, number> = {
  'src/cli/commands/core-slice.ts': 4210,
  'src/adapters/web/api.ts': 4023,
  'src/core/worktree/manager.ts': 2596,
  'src/cli/commands/ai-pipeline.ts': 2335,
  'src/cli/commands/parallel-executor.ts': 2164,
  'src/cli/commands/info-help.ts': 1797,
  'src/adapters/acp/index.ts': 1679,
  'src/core/config/loader.ts': 1598,
  'src/hook/pretool.ts': 1454,
  'src/cli/commands/dashboard.ts': 1440,
  'src/core/arch/scan.ts': 1418,
  'src/adapters/claude-agent/index.ts': 1380,
  'src/cli/commands/shared.ts': 1329,
  'src/cli/commands/merge-executor.ts': 1271,
  'tests/web-security.test.ts': 1272,
  'src/adapters/web/router.ts': 1244,
  'src/core/lifecycle/freeze.ts': 1199,
  'src/cli/commands/run-support.ts': 1162,
  'src/core/gate/executor.ts': 1150,
  'src/core/gate/diagnostics.ts': 1129,
  'src/cli/commands/version-ship.ts': 1104,
  'src/adapters/cursor-agent/index.ts': 1072,
  'src/cli/commands/merge.ts': 1028,
  'src/cli/commands/supervisor.ts': 1056,
  'src/core/sched/audit.ts': 1020,
  'src/cli/commands/gate-sign.ts': 1001,
  'src/core/arch/imports.ts': 1006,
  'src/core/git/facts.ts': 995,
  'src/cli/commands/hook-install.ts': 969,
  'src/adapters/claude-agent-sdk/index.ts': 921,
  'scripts/build-lock.mjs': 891,
  'src/core/lifecycle/debrief.ts': 885,
  'src/cli/commands/slice-detail.ts': 875,
  'tests/debrief-lifecycle.test.ts': 866,
  'src/hook/acp.ts': 808,
  'src/core/project/artifact-evidence.ts': 804,
};

function trackedFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.split('\0').filter((f) => f.length > 0);
}

function lineCount(path: string): number {
  const text = readFileSync(join(ROOT, path), 'utf-8');
  // 与 `wc -l` 同口径：数换行符；末尾无换行的最后一行也算一行。
  let lines = 0;
  for (const ch of text) if (ch === '\n') lines++;
  if (text.length > 0 && !text.endsWith('\n')) lines++;
  return lines;
}

function isSource(path: string): boolean {
  // 依赖目录不是我们的代码（git ls-files 通常已排除，这里再兜一层）。
  if (
    path.split('/').some((seg) => seg === 'node_modules' || seg === 'dist' || seg === 'dist-test')
  )
    return false;
  // 组装文件是模块按序拼接的**产物**（ADR-182），不是可编辑的源：
  // 真正的源是 frontend/ 下的单职责模块，它们的行数由本棘轮逐个约束；
  // 组装文件的行数 = 模块行数之和，钉住它等于「每加一行功能都要先删一行」，
  // 把功能逼成删注释的零和游戏。组装文件与模块的一致性由
  // tests/web-frontend-syntax.test.ts 逐字校验，不需要再用行数兜。
  if (GENERATED.has(path)) return false;
  // 资产 / 夹具里的巨型 JSON 不算「大文件」问题。
  return EXTENSIONS.some((ext) => path.endsWith(ext));
}

/** 由模块拼接生成的组装文件 —— 不参与行数棘轮（见 isSource 的注释）。 */
const GENERATED = new Set([
  'src/adapters/web/frontend/app.js',
  'src/adapters/web/frontend/styles.css',
]);

describe('文件大小棘轮', () => {
  const files = trackedFiles().filter(isSource);

  it('新文件不超过上限，存量巨文件只许变小', () => {
    const violations: string[] = [];
    const shrinkable: string[] = [];

    for (const file of files) {
      const lines = lineCount(file);
      const baseline = BASELINE[file];
      if (baseline === undefined) {
        if (lines > MAX_LINES) {
          violations.push(`${file}: ${lines} 行 > 上限 ${MAX_LINES}（新文件必须拆模块）`);
        }
      } else if (lines > baseline) {
        violations.push(`${file}: ${lines} 行 > 基线 ${baseline}（存量文件只许变小，不许变大）`);
      } else if (lines < baseline) {
        shrinkable.push(`${file}: ${lines} 行，基线可下调到 ${lines}`);
      }
    }

    // 基线里的文件如果被删/改名，这里也会提醒清理（否则棘轮就卡在旧值上）。
    for (const file of Object.keys(BASELINE)) {
      if (!files.includes(file)) {
        shrinkable.push(`${file}: 已不存在或不在版本库里，请从 BASELINE 删掉`);
      }
    }

    if (shrinkable.length > 0) {
      console.log('[文件大小棘轮] 可以把 BASELINE 下调：');
      for (const s of shrinkable) console.log(`  ${s}`);
    }

    assert.deepEqual(violations, [], `文件大小棘轮被撑破：\n${violations.join('\n')}`);
  });
});

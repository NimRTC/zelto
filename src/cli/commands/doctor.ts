// Doctor command — 一条命令给出「现在这个仓库怎么了」的确定性证据（ZD-043）
//
// Usage: zelto doctor [--json]
//
// 只读：不修任何东西（修是各自命令/脚本的职责），只把证据摆出来。
// 判定全在 core/health/doctor.ts（C3：确定性、不调模型、不触网）。

import { join } from 'node:path';
import { type DoctorReport, runDoctor } from '../../core/health/doctor.js';
import { writeOutput } from '../output.js';
import { EVENTS_DIR, register } from './shared.js';

const LEVEL_MARK: Record<string, string> = { ok: '✅', warn: '⚠️ ', error: '❌' };

function printReport(report: DoctorReport): void {
  console.log(`zelto doctor —— 总结论：${LEVEL_MARK[report.level] ?? ''} ${report.level}`);
  console.log('（只读诊断：不改任何文件；判不了不等于健康）');
  for (const check of report.checks) {
    console.log('');
    console.log(`${LEVEL_MARK[check.level] ?? ''} ${check.title} [${check.id}]`);
    for (const line of check.details) console.log(`  ${line}`);
  }
}

register('doctor', async (args) => {
  if (args[0] === '--help' || args[0] === '-h') {
    console.log(`
Usage:
  zelto doctor [--json]

Checks (read-only, deterministic):
  - build lock + reader leases (who holds it, is it alive)
  - dependency integrity (dangling junctions / half-installed packages)
  - worktree state (unresolved conflicts / merge in progress / stale lock leftovers)
  - event chains (verifyChain three-state summary per stream, ADR-105)

Options:
  --json  Output the report as JSON
    `);
    return 0;
  }

  const isJson = args.includes('--json');
  const root = process.cwd();
  const report = await runDoctor({ root, eventsDir: join(root, EVENTS_DIR) });

  if (isJson) {
    writeOutput(report, undefined, { json: true });
  } else {
    printReport(report);
  }
  // 退出码表达总结论：error → 1，warn/ok → 0（诊断命令不因 warning 失败）。
  return report.level === 'error' ? 1 : 0;
});

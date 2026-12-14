#!/usr/bin/env node
// 批次监督进程入口（`zelto run --parallel --detach` / `zelto version start --detach`）
//
// 独立进程，不是主进程里的 Promise —— 理由同 supervisor-entry.ts（D-50）：
// 主进程 `process.exit()` 会把没 await 的 Promise 一起带走，而批次要跑很久。
//
// 退出契约同 ADR-125：收尾完成后**必须退**，不许挂在进程表上。

import { parseBatchSupervisorArgs, runBatchSupervisor } from './batch-supervisor.js';

const args = parseBatchSupervisorArgs(process.argv.slice(2));

if (!args) {
  console.error('[zelto-batch-supervisor] 参数不完整 —— 退出');
  process.exit(2);
}

/**
 * 收尾完成后的退出窗口（ADR-125）。
 *
 * 批次记录是同步写的（`writeFileSync`），到这里已全部落盘；
 * 这段等待只为极少数走流的一侧留余量。定时器**不能** unref：它就是兜底本身。
 */
const EXIT_GRACE_MS = 3000;

function exitAfterFinish(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), EXIT_GRACE_MS);
}

runBatchSupervisor(args)
  .then((code) => {
    exitAfterFinish(code);
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[zelto-batch-supervisor] 批次监督异常退出：${message}`);
    process.exit(1);
  });

// config —— 阶段编排配置（ADR-174 §2.3 / §2.6）
//
// 两个编排键从 `.zelto/config.yaml` 顶层读取：
//
//   maxConcurrency: 4           批次内同时跑的 agent 上限；缺省 = 不限
//   affinityStrictSerial: true  亲和整组串行（旧行为）；缺省 = 只对写集重叠的组内成员串行
//
// 刻意不扩展 `src/core/config/loader.ts` 的 ZeltoConfig 类型 —— 那是全量配置的
// 真源，扩展它要动 schema / 写 ADR。这里只按行前缀取这两个**编排**键，
// 读不到一律用默认（不限并发 / 亲和收窄），不影响既有配置。
//
// C1: 只读文件，不写状态。 C3: 纯文件解析，确定性（不调模型、不触网）。
// C2: core/ 内，只用 Node 内置。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ZELTO_DIR_NAME } from '../config/loader.js';
import { resolveRepoRoot } from '../project/repo-root.js';

export interface PhaseConfig {
  /** 批次内同时跑的 agent 上限；Infinity = 不设限（默认） */
  maxConcurrency: number;
  /** 亲和整组串行（旧行为）；false = 只对写集重叠的组内成员串行（默认） */
  affinityStrictSerial: boolean;
}

export function readPhaseConfig(): PhaseConfig {
  const configPath = join(resolveRepoRoot(), ZELTO_DIR_NAME, 'config.yaml');
  let maxConcurrency: number | undefined;
  let affinityStrictSerial: boolean | undefined;
  try {
    if (existsSync(configPath)) {
      const content = readFileSync(configPath, 'utf-8');
      for (const raw of content.split('\n')) {
        const line = raw.trim();
        if (line.startsWith('maxConcurrency:') && maxConcurrency === undefined) {
          const n = Number.parseInt(line.slice('maxConcurrency:'.length).trim(), 10);
          if (Number.isInteger(n) && n >= 1) maxConcurrency = n;
        } else if (line.startsWith('affinityStrictSerial:') && affinityStrictSerial === undefined) {
          const v = line.slice('affinityStrictSerial:'.length).trim().toLowerCase();
          affinityStrictSerial = v === 'true' || v === 'yes' || v === '1';
        }
      }
    }
  } catch {
    /* 配置读不到 → 默认值 */
  }
  return {
    maxConcurrency: maxConcurrency ?? Infinity,
    affinityStrictSerial: affinityStrictSerial ?? false,
  };
}

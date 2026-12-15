// 持久化会话文件 —— 「这一轮 agent 跑到哪儿了」的唯一载体
//
// 为什么抽出来（ADR-086）：
//
//   活性判定（core/activity/liveness.ts）读的是**会话文件**，
//   它的字段名（status / pid / agentPid / lastActivityAt / output …）
//   被三处写入：Claude Code 适配器、Cursor 适配器、后台任务文件。
//
//   字段名一旦漂移，判定就会在一边读到 undefined —— 而 undefined
//   会被当成「没有心跳」= 假死，把活着的 agent 误判成死的
//   （这一类误判在 nimrtc 演练里踩过：D-30 / D-59 / D-74）。
//
//   所以格式只有这一份定义，两个适配器共用。
//
// C1: 状态只在文件里（.zelto/sessions/<sessionId>.json）
// C2: 只用 Node 内置模块

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** 会话文件所在目录（相对项目根）。 */
export const SESSIONS_DIR = '.zelto/sessions';

/**
 * 一次运行的持久化记录。
 *
 * 字段名与 core/activity/liveness.ts 的 `LivenessRecord` 对齐 ——
 * 那里的判定直接读这个文件的字段。
 */
export interface PersistentSessionData {
  sessionId: string;
  sliceId: string;
  /** 跑这条会话的 agent 命令（原文） */
  agentCommand: string;
  startedAt: string;
  status: 'running' | 'completed' | 'failed' | 'timeout' | 'killed';
  exitCode: number | null;
  timeoutMs: number | null;
  retryCount: number;
  maxRetries: number;
  /** 原始 bundle 路径（重试时要用） */
  prompt: string;
  /** agent 的输出（分块） */
  output: string[];
  /** 最后活动时间（ISO）—— 心跳写这里 */
  lastActivityAt?: string;
  /** 最后一条 agent 输出的时间 */
  lastOutputAt?: string;
  /** 外层包装进程 pid */
  pid?: number;
  /** 真正的 agent 进程 pid（Windows 上与 pid 不同） */
  agentPid?: number;
  /** agent 侧会话 id（Claude 的 session uuid / Cursor 的 chat id） */
  agentSessionId: string | null;
  /** agent 实际工作目录 —— 续跑必须用同一个 */
  cwd: string;
  /** 本会话续的是哪个 zelto 会话（null = 全新开始） */
  resumedFrom: string | null;
  /**
   * 本轮的运行身份（ADR-129 / ADR-130）；zelto 之外起的会话没有它。
   *
   * 续跑（`resume` / `continueSession`）从会话文件读回它 → 同一轮里
   * agent 产生的 `policy.decision` 才能全部归到同一个 `runId`，
   * 追溯链在续跑那一段不断。
   */
  runId?: string | null;
  /**
   * 启动阶段（ADR-143）—— **可选字段**。
   *
   * 老会话文件没有这个字段是**正常的** —— 读出来是 `undefined`，
   * 不报错（加可选字段，不是改必填字段）。
   *
   * **为什么要落盘**：阶段是**跨进程**要看的 ——
   * `zelto status` / 驾驶舱 / 事后审计都要知道「当时它在干什么」。
   * 内存里的状态进程一死就没了。
   *
   * 取值是封闭集合（`AcpStartupPhase`）；`null` = 不在启动阶段。
   */
  startupPhase?: string | null;
  /**
   * 累计花费（美元）。
   *
   * **可选**：不是所有 agent 都报用量。ACP 的 `usage_update.cost` 是可选字段，
   * 没报就是 `undefined` —— 语义是「没测到」，不是「零」。
   *
   * 所以读它的地方必须区分 `undefined`（没测到）与 `0`（确实没花钱）：
   * 谎报 0 会让预算闸门变成一道**假闸门**（ADR-035 口径）。
   */
  costUsd?: number;
  /** 适配器名（问题恢复登记用，ADR-170）—— 老会话文件没有此字段是正常的。 */
  adapterName?: string | null;
}

/**
 * 会话存储 —— **绑定一个项目根**。
 *
 * ── 为什么要有「根」（ADR-161）───────────────────────────────────────
 *
 *   会话文件原来**只按相对路径**定位（`.zelto/sessions/<id>.json`），
 *   于是落点由 `process.cwd()` 决定 —— **调用方传进来的 `projectRoot`
 *   根本没参与**。
 *
 *   后果（实测，2026-12-07）：测试在**临时目录**里造了 `projectRoot`，
 *   适配器也确实用那个目录做写集判定，但**会话文件却写进了
 *   运行测试时的工作目录** —— 也就是**本仓库自己的 `.zelto/sessions/`**。
 *   一次全量测试写进几千个会话文件（本仓实测累计 **52,640** 个），
 *   而真切片对应的会话数是 **0** —— 全是测试污染。
 *
 *   污染不是「脏」，是**会坏**：
 *   - 活性判定（`core/activity/liveness.ts` 的 `newestRunningRecord`）
 *     每次判定都要 `readdirSync` 整个会话目录 —— 5 万个文件时每次都变慢；
 *   - 判定**按 sliceId 匹配** —— 测试切片的 id 一旦撞上真切片，
 *     测试残留就会被当成真切片的运行现场；
 *   - 「重复 agent 守卫」（`judgeDuplicateAgent`）也读这个目录。
 *
 * ── 为什么是「实例」而不是「进程内全局」──────────────────────────────
 *
 *   全局根会在**两个 root 不同的适配器并存**时互相踩：
 *   后构造的那个把前一个的落点改了 —— 前一个的会话文件就写错地方了。
 *   适配器本来就是「一个进程里可以有好几个、每个带自己的 projectRoot」
 *   的东西（ACP / Cursor / Claude Code 三家），
 *   所以**根必须是实例状态**，不是全局状态。
 *
 *   保留模块级函数是为了**不破坏既有调用方** —— 它们走
 *   「默认实例」，默认根 = `process.cwd()`，行为与改动前一致。
 *
 * C1: 状态只在文件里（.zelto/sessions/<sessionId>.json）
 * C2: 只用 Node 内置模块
 */
export class SessionStore {
  /** 会话目录的绝对路径。 */
  readonly dir: string;

  constructor(root: string = process.cwd()) {
    this.dir = join(root, SESSIONS_DIR);
  }

  /** 会话文件路径。 */
  path(sessionId: string): string {
    return join(this.dir, `${sessionId}.json`);
  }

  /** 写会话文件（覆盖 —— 这是一份「当前状态」快照，不是事件流）。 */
  save(data: PersistentSessionData): void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
    }
    writeFileSync(this.path(data.sessionId), JSON.stringify(data, null, 2), 'utf-8');
  }

  /** 读会话文件；读不到 / 坏掉 → null。 */
  load(sessionId: string): PersistentSessionData | null {
    const path = this.path(sessionId);
    if (!existsSync(path)) return null;
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as PersistentSessionData;
    } catch {
      return null;
    }
  }

  /** 列出盘上所有会话 id。 */
  list(): string[] {
    if (!existsSync(this.dir)) return [];
    try {
      return readdirSync(this.dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -5));
    } catch {
      return [];
    }
  }
}

/**
 * 默认实例 —— 根 = `process.cwd()`。
 *
 * 谁在用：`src/adapters/claude-agent/index.ts`（它没有 projectRoot 概念，
 * 落点就是 cwd）。
 */
const defaultStore = new SessionStore();

/** 会话文件路径（相对项目根）。 */
export function sessionPath(sessionId: string): string {
  return defaultStore.path(sessionId);
}

/** 写会话文件（覆盖 —— 这是一份「当前状态」快照，不是事件流）。 */
export function saveSession(data: PersistentSessionData): void {
  defaultStore.save(data);
}

/** 读会话文件；读不到 / 坏掉 → null。 */
export function loadSession(sessionId: string): PersistentSessionData | null {
  return defaultStore.load(sessionId);
}

/** 列出盘上所有会话 id。 */
export function listSessionIds(): string[] {
  return defaultStore.list();
}

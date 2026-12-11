// 起跑身份：这一轮是**哪个 zelto** 跑起来的。
//
// 为什么必须记在事件里（实战分诊的教训，nimrtc v1.4 演练 2026-12-11）：
// 缺陷记录里绝大多数条目是「某天在某个构建上踩到的」，而 `run.started`
// 原来只有 sliceId / agent / writes / runId —— **没有构建自身的版本**。
// 于是事后拿到一条 `run.aborted`，无法判定「这是还没修的旧构建，
// 还是修了又复发的同一个病」。人只能凭时间戳猜，而时间戳答不了这个问题
// （ZD-072 的教训：时间戳只能答「什么时候」，答不了「是什么」）。
//
// 记下 version 之后，分诊可以按版本切开：某个缺陷最后一次出现在哪个版本，
// 之后有没有再出现，都是可判定的。
//
// 只在 `run.started` / `run.resumed` 上带，不进每一次判定（那会让别处
// 也要 import 版本、并让无关事件膨胀）。

import { VERSION } from '../version.js';

/** `run.started` / `run.resumed` 的身份字段。 */
export interface RunStartedIdentity {
  /** 起跑这一轮的 zelto 版本（package.json 的 version）。 */
  zeltoVersion: string;
}

/**
 * 生成 `run.started` / `run.resumed` 的身份字段。
 *
 * 纯函数式取值（版本在模块加载时读一次），不做 I/O，也不影响判定（C3）：
 * 它只是**记录**这一轮是哪个构建，不参与任何 allow / deny。
 */
export function runStartedIdentity(): RunStartedIdentity {
  return { zeltoVersion: VERSION };
}

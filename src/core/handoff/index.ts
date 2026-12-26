// 交接单（ADR-190）—— core 出口
//
// 纯渲染：输入全部是事实，输出一份 Markdown。不读盘、不调模型、不写状态。

export {
  buildHandoff,
  type HandoffDocument,
  type HandoffEvent,
  type HandoffInput,
  type HandoffRebind,
  type HandoffStall,
} from './build.js';

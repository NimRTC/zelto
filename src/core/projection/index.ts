// 状态投影的模块出口
//
// 投影是**派生视图**，不是真源：它从事件链与切片状态算出来，
// 随时可以删掉重算，任何判定都不许读它。
//
// C2：core/ 内，只用 Node 内置，不 import adapters/。
// C3：纯计算 + 纯渲染，不调模型、不触网。

export {
  DEFAULT_RECENT_EVENTS,
  deriveNextStep,
  type NextStep,
  type ProjectedEvent,
  projectStatus,
  renderStatusProjection,
  type StatusProjection,
} from './status.js';

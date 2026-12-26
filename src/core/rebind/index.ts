// 跨后端改绑（ADR-189）—— core 出口
//
// 一句话：把「这个后端撞配额墙/钻牛角尖了，换另一个后端接着跑同一片」这件事，
// 记成一条**一次性、留痕、不自动执行**的指令。

export {
  describeRebind,
  type RebindRequest,
  type RunAdapterResolution,
  resolveRunAdapter,
  validateRebindRequest,
} from './plan.js';
export { REBIND_DIR, RebindStore } from './store.js';
export {
  isRebindReason,
  REBIND_REASONS,
  type RebindReason,
  type RebindRecord,
  SLICE_ID_PATTERN,
} from './types.js';

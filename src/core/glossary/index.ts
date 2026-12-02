// 领域词汇表 —— 项目的共享语言
//
// C3: 纯计算，不调模型、不触网
// C2: core/ 内，零第三方依赖，不 import adapters/

export type {
  Glossary,
  GlossaryCheckReport,
  GlossaryTerm,
} from './glossary.js';
export {
  checkGlossaryUsage,
  GLOSSARY_FILENAME,
  parseGlossary,
  renderGlossary,
} from './glossary.js';

export { GlossaryStore } from './store.js';

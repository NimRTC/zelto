// 一次性脚本：把 ADR-149 改动的路径登记进 landed-registry（ADR-144 单一真源）。
//
// 为什么是一次性脚本而不是手改 JSON：登记表有 200+ 条，
// 手改容易漏、也容易把 exempt 集合抄错。
//
// **关键**：模板必须取「九个套件全覆盖」的条目 ——
// 登记表里有些条目只豁免 5 个套件（那是因为那些路径只跟那 5 个套件相关）。
// 抄 5 套件的条目会让另外 4 个套件的红灯变成「写集越界」而不是「真问题」。
//
// 用法：node scripts/register-adr149-paths.mjs
// 幂等：已存在的路径会被**补齐**到全覆盖模板（不覆盖已有的更严豁免）。

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REG = join(process.cwd(), 'tests', 'acceptance', 'landed-registry.json');

/** ADR-149 改动的路径。 */
const NEW_PATHS = [
  // 事件上链的共享原语（ADR-149 决策一）—— 单一真源。
  'src/core/events/chain.ts',
  // 单片粒度的单写者锁（ADR-149 决策三之一）。
  'src/core/events/lock.ts',
  // hook 侧改走共享原语（ADR-149 决策二：窄依赖）。
  'src/hook/pretool.ts',
  // EventStream.append 改走共享原语；verifyChain 加断点时间（决策五）。
  'src/core/events/stream.ts',
  // audit verify 的 broken 输出带最早断点时间（决策五）。
  'src/cli/commands/audit.ts',
  // 适配器的信封构造改走共享原语（决策一）。
  'src/adapters/claude-agent-sdk/index.ts',
  // ADR-149 的验收测试（13 条验收标准）。
  'tests/event-chain-unified.test.ts',
  // ADR-149 提案本体。
  'docs/adr/adr-149-unified-event-append.md',
  // 本脚本自己（登记动作本身也要登记 —— 否则它自己就是越界）。
  'scripts/register-adr149-paths.mjs',
];

const reg = JSON.parse(readFileSync(REG, 'utf-8'));

// 模板：**九个套件全覆盖**的条目 —— 取第一个满覆盖的既有条目。
const full = reg.entries.find((e) => Object.keys(e.exempt ?? {}).length === 9);
if (!full) {
  console.error('找不到全覆盖模板条目');
  process.exit(1);
}

const existing = new Map(reg.entries.map((e) => [e.path, e]));
let added = 0;
let widened = 0;

for (const path of NEW_PATHS) {
  const existingEntry = existing.get(path);
  if (!existingEntry) {
    reg.entries.push({ path, owners: [], exempt: { ...full.exempt } });
    existing.set(path, reg.entries[reg.entries.length - 1]);
    added += 1;
    continue;
  }
  // 已有条目：把**缺**的套件补上，但不覆盖已有的（可能更严）。
  for (const [suite, mode] of Object.entries(full.exempt)) {
    if (!(suite in existingEntry.exempt)) {
      existingEntry.exempt[suite] = mode;
      widened += 1;
    }
  }
}

// 保持按 path 排序（既有登记表就是有序的）
reg.entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

writeFileSync(REG, `${JSON.stringify(reg, null, 2)}\n`);
console.log(
  `新增 ${added} 条、补齐 ${widened} 处豁免（登记表现共 ${reg.entries.length} 条，模板 ${full.path}）`,
);

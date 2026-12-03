// 一次性脚本：把 ADR-146 改动的路径登记进 landed-registry（ADR-144 单一真源）。
//
// 为什么是一次性脚本而不是手改 JSON：登记表有 200+ 条，
// 手改容易漏、也容易把 exempt 集合抄错。
//
// **关键**：模板必须取「九个套件全覆盖」的条目 ——
// 登记表里有些条目只豁免 5 个套件（那是因为那些路径只跟那 5 个套件相关）。
// 抄 5 套件的条目会让另外 4 个套件的红灯变成「写集越界」而不是「真问题」。
//
// 用法：node scripts/register-adr146-paths.mjs
// 幂等：已存在的路径会被**补齐**到全覆盖模板（不覆盖已有的更严豁免）。

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const REG = join(process.cwd(), 'tests', 'acceptance', 'landed-registry.json');

/** ADR-146 改动的路径。 */
const NEW_PATHS = [
  'src/core/requirements/types.ts',
  'src/core/requirements/store.ts',
  'src/core/design/types.ts',
  'src/core/version/types.ts',
  'src/core/events/stream.ts',
  'src/core/audit/trail.ts',
  'src/core/report/report-analyzer.ts',
  // 报告生成器：作废的必须单列，否则 total ≠ confirmed + draft，差额没人解释。
  'src/core/report/report-generator.ts',
  'src/cli/commands/draft-review.ts',
  'src/cli/commands/trace/trace.ts',
  'src/cli/commands/panoramic-project.ts',
  // 已登记但豁免面只有 5 个套件 —— 本次也改了它，得补齐到全覆盖。
  'src/cli/commands/ai-pipeline.ts',
  'tests/planning-draft-discard.test.ts',
  // 写集守卫对非 ASCII 路径失明的回归守卫（ADR-146 附带修掉的缺陷）。
  'tests/landed-registry.test.ts',
  // 作废计数的回归守卫。
  'tests/report-analyzer.test.ts',
  // 解码逻辑收敛到单一真源（ADR-144 的纪律）。
  'tests/acceptance/landed-registry.cjs',
  'scripts/register-adr146-paths.mjs',
  // 事件类型契约 + 事件数量对账的三份文档 + README。
  // 契约加一种事件 → 文档里的「N 种事件」必须跟着加一，
  // 否则 `tests/event-contract-parity.test.ts` 会红（它在对账）。
  'contracts/schemas/event-envelope.json',
  'docs/zelto-场景功能地图.md',
  'docs/zelto-技术架构.md',
  'docs/zelto-项目目标.md',
  'README.zh-CN.md',
  // 本 ADR 自己的文档。
  'docs/adr/adr-146-planning-draft-discarded.md',
  // ADR-110 决策六的跟踪副本（`VersionStore.save()` 双写出来的规格产物）。
  // 它**本来就该被 git 跟踪** —— 只是之前从没被提交过。
  'versions/plan-1795507341754.json',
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

// 不变量守卫（C2 / C3）—— 用真实源码图判，不靠「记得跑 arch check」
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// `zelto arch check` 是**要手跑**的：没人跑，就没有任何一条判定在拦。
// 而它在本仓本来就常年有红（examples/ 的文件无归属、设计声明的依赖缺失），
// 于是「红了」也不是信号 —— 真正的架构越界会淹没在已知偏离里。
//
// 所以这里不判「报告 ok」，只判**那几条不许破的不变量**：
//
//   C2  core/ 不得 import adapters/（依赖单向向下）
//   C3  core/policy/、core/gate/、core/sched/ 不得调模型、不得触网
//
// ── 为什么自带模块清单，不读 .zelto/design ───────────────────────────
//
// `.zelto/` 是本地状态（gitignore），CI / 新克隆里可能没有设计文件。
// 判据若依赖它，这条测试会在干净环境里**跳过或误红**。
// 写死几条 filePatterns 就够了：这几条不变量与「设计文档怎么写」无关。
//
// C3：扫描是纯计算（读文件 + 解析 import），同样的树永远得到同样的结论。

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseImports, scanArchitecture } from '../src/core/arch/index.js';

const ROOT = process.cwd();

/** 递归列出某个目录下的全部 .ts 文件（返回仓库相对路径，正斜杠）。 */
function filesUnder(root: string, dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(root, rel));
    else if (entry.name.endsWith('.ts')) out.push(rel);
  }
  return out.sort();
}

/** 只在本测试里用的最小模块清单（父范围盖住子范围，不算歧义）。 */
const MODULES = [
  { name: 'core', description: '', filePatterns: ['src/core/**'], dependencies: [] },
  { name: 'core/policy', description: '', filePatterns: ['src/core/policy/**'], dependencies: [] },
  { name: 'core/gate', description: '', filePatterns: ['src/core/gate/**'], dependencies: [] },
  { name: 'core/sched', description: '', filePatterns: ['src/core/sched/**'], dependencies: [] },
  { name: 'adapters', description: '', filePatterns: ['src/adapters/**'], dependencies: [] },
  { name: 'cli', description: '', filePatterns: ['src/cli/**'], dependencies: [] },
  { name: 'hook', description: '', filePatterns: ['src/hook/**'], dependencies: [] },
  { name: 'llm', description: '', filePatterns: ['src/llm/**'], dependencies: [] },
];

describe('不变量（C2 / C3）—— 用真实源码图判', () => {
  const scan = scanArchitecture(ROOT, MODULES);
  const edges = scan.edges.map((e) => `${e.from}→${e.to}`);

  it('扫描本身是有效的（否则下面的断言会因空图而假绿）', () => {
    // 正控：core 内部与 cli→core 必然有边。若为 0，说明扫描没读到源码，
    // 后面的「没有越界边」就毫无意义。
    assert.ok(
      scan.edges.some((e) => e.from === 'cli' && e.to === 'core'),
      `cli 必须 import core（正控失败，扫描结果可疑）：${edges.join(', ')}`,
    );
  });

  it('C2：core/ 不 import adapters/（也不 import cli/、hook/）', () => {
    const violations = scan.edges
      .filter((e) => e.from.startsWith('core') && ['adapters', 'cli', 'hook'].includes(e.to))
      .map((e) => `${e.from}→${e.to}（${e.files.join(', ')}）`);
    assert.deepEqual(
      violations,
      [],
      'core/ 不得 import adapters/、cli/、hook/（依赖单向向下，C2）',
    );
  });

  it('C3：core/policy、core/gate、core/sched 不依赖 llm/（不调模型）', () => {
    const violations = scan.edges
      .filter((e) => ['core/policy', 'core/gate', 'core/sched'].includes(e.from) && e.to === 'llm')
      .map((e) => `${e.from}→${e.to}（${e.files.join(', ')}）`);
    assert.deepEqual(violations, [], '判定层不得依赖 llm/（C3：判定只读文件、纯计算）');
  });

  it('C3：判定层没有网络 import', () => {
    // 不能靠模块边查这一条：`node:https` 是内置模块，不构成模块间依赖边，
    // 边上永远看不到它（实测：注入后边不变、测试仍绿 = 假绿）。
    // 所以直接扫判定层**源文件自己的 import 说明符**。
    const network = /^(node:)?(http|https|net|dns|tls|dgram)$/;
    const violations = [];
    for (const dir of ['src/core/policy', 'src/core/gate', 'src/core/sched']) {
      for (const file of filesUnder(ROOT, dir)) {
        for (const ref of parseImports(readFileSync(join(ROOT, file), 'utf-8'), 'ts')) {
          if (network.test(ref.specifier)) violations.push(`${file}:${ref.line}：${ref.specifier}`);
        }
      }
    }
    assert.deepEqual(violations, [], '判定层不得触网（C3）');
  });
});

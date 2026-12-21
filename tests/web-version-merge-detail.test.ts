// 版本合入明细守卫（ADR-114 延伸 / 路线图 #1 剩余②）
//
// 对照表每版只给计数（「本版分支有产物 A 片」）。这一块补的是
// 「**是哪几片**」：逐片按产物证据分三档，并给「盘上完成却查不到」的片
// 一条可复制的合并命令。
//
// 纪律（与 web-cockpit-readability 同口径：守源码形状，端到端要真浏览器）：
//   ① 判定不在前端 —— 证据只读服务端给的 `artifact*` 字段，不自己问 git；
//   ② 不自动合并 —— 只把命令复制到剪贴板（ADR-018：签字/提示都不碰主干）；
//   ③ 不合成一个「完成度」—— 三档分开列，随祖先并入不当成缺陷（ADR-126r2）。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function src(name: string): string {
  const root = join(here, '..');
  return readFileSync(join(root, 'src', 'adapters', 'web', 'frontend', name), 'utf-8');
}

const COVERAGE = src('views-coverage.js');
const VIEWS = src('views.js');
const APP = src('app.js');

describe('版本合入明细 —— 逐片列出，不自动合并', () => {
  it('每版对照表之后逐版展开明细', () => {
    assert.match(VIEWS, /for \(const v of plan\.versions \|\| \[\]\) \{/);
    assert.match(VIEWS, /versionMergeFold\(v\)/);
    assert.match(COVERAGE, /function versionMergeFold\(v\)/);
  });

  it('三档分开：已合入 / 随祖先并入 / 盘上完成却查不到', () => {
    assert.match(COVERAGE, /r\.artifactOnBranch === true/);
    assert.match(COVERAGE, /r\.artifactOnAncestor === true/);
    assert.match(COVERAGE, /r\.onDisk && r\.actualState === 'completed'/);
    // 三档都只读服务端事实 —— 前端不问 git、不算祖先关系
    assert.doesNotMatch(COVERAGE, /git |merge-base|rev-list/);
  });

  it('待处理的片给可复制的合并命令，但绝不自己执行合并', () => {
    assert.match(COVERAGE, /const cmd = `zelto merge \$\{r\.id\}`/);
    assert.match(COVERAGE, /copyText\(cmd\)/);
    // ADR-018：不自动合并 —— 前端不得直接 POST 合并
    assert.doesNotMatch(COVERAGE, /apiPost\([^)]*merge/);
    assert.doesNotMatch(COVERAGE, /\/api\/[^']*merge[^']*'/);
  });

  it('组装文件与模块保持一致（明细函数进了 app.js）', () => {
    assert.match(APP, /function versionMergeFold\(v\) \{/, 'app.js 必须由模块再生成');
  });
});

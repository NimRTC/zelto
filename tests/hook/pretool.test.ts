// Tests for the PreToolUse hook's decision logic (ADR-014 §3.2)
//
// The hook must fail closed: anything it cannot judge is a deny.

import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  extractBashWriteTargets,
  extractWriteTargets,
  isProtectedPath,
  judgeWriteTargets,
  normalizeShellPath,
  type PreToolContext,
  parsePolicyRules,
  relativizeTarget,
} from '../../src/hook/pretool.js';

const WORKTREE = join('/', 'repo', '.zelto', 'worktrees', 'slice-a');

function ctx(overrides: Partial<PreToolContext> = {}): PreToolContext {
  return {
    projectRoot: join('/', 'repo'),
    worktreeRoot: WORKTREE,
    sliceId: 'slice-a',
    writes: ['src/core/**'],
    rules: null,
    policyVersion: 'sha256:test',
    ...overrides,
  };
}

describe('relativizeTarget', () => {
  it('makes an absolute path relative to the worktree', () => {
    assert.equal(relativizeTarget(join(WORKTREE, 'src', 'a.ts'), WORKTREE), 'src/a.ts');
  });

  it('resolves a relative path against the worktree', () => {
    assert.equal(relativizeTarget('src/a.ts', WORKTREE), 'src/a.ts');
  });

  it('returns null when the target escapes the worktree', () => {
    assert.equal(relativizeTarget('/etc/passwd', WORKTREE), null);
    assert.equal(relativizeTarget('../outside.ts', WORKTREE), null);
  });
});

describe('isProtectedPath', () => {
  it('protects the policy, the state directory and the agent instructions', () => {
    assert.equal(isProtectedPath('policy/policy.yaml'), true);
    assert.equal(isProtectedPath('.zelto/slices/a.json'), true);
    assert.equal(isProtectedPath('AGENTS.md'), true);
    assert.equal(isProtectedPath('.cursor/rules/x.mdc'), true);
  });

  it('does not protect ordinary source files', () => {
    assert.equal(isProtectedPath('src/core/a.ts'), false);
  });
});

describe('extractWriteTargets', () => {
  it('reads the target of a Write tool call', () => {
    const targets = extractWriteTargets({
      tool_name: 'Write',
      tool_input: { file_path: '/repo/src/a.ts' },
    });
    assert.deepEqual(targets, ['/repo/src/a.ts']);
  });

  it('reads the target of an Edit tool call', () => {
    const targets = extractWriteTargets({
      tool_name: 'Edit',
      tool_input: { file_path: '/repo/src/a.ts' },
    });
    assert.deepEqual(targets, ['/repo/src/a.ts']);
  });

  it('reads the target of a NotebookEdit tool call', () => {
    const targets = extractWriteTargets({
      tool_name: 'NotebookEdit',
      tool_input: { notebook_path: '/repo/nb.ipynb' },
    });
    assert.deepEqual(targets, ['/repo/nb.ipynb']);
  });

  it('finds shell redirect targets', () => {
    const targets = extractBashWriteTargets('echo hi > out.txt');
    assert.deepEqual(targets, ['out.txt']);
  });

  it('finds the destination of mv and cp', () => {
    assert.ok(extractBashWriteTargets('mv a.ts b.ts').includes('b.ts'));
    assert.ok(extractBashWriteTargets('cp a.ts b.ts').includes('b.ts'));
  });

  it('finds in-place sed targets', () => {
    assert.ok(extractBashWriteTargets('sed -i "s/a/b/" file.ts').includes('file.ts'));
  });

  it('ignores commands that do not write', () => {
    assert.deepEqual(extractBashWriteTargets('ls -la'), []);
    assert.deepEqual(extractBashWriteTargets('cat README.md'), []);
  });

  it('只读工具**不产生**写入目标（ADR-087 §8）', () => {
    // 归一化的兜底是「工具名不认识 → 找路径字段」，
    // 而 Read / Grep / List **也带路径字段**。
    //
    // 不显式豁免的话，agent 读一个写集外的文件会被判成「越界写入」——
    // 把「不许写」误判成「不许看」，agent 连查资料都做不了。
    for (const tool of ['Read', 'ReadLints', 'Grep', 'List', 'Fetch']) {
      assert.deepEqual(
        extractWriteTargets({ tool_name: tool, tool_input: { file_path: '/repo/src/a.ts' } }),
        [],
        `${tool} 是只读工具，不该产生写入目标`,
      );
    }
  });

  it('归一化标了 read_only 的载荷同样豁免', () => {
    assert.deepEqual(
      extractWriteTargets({
        tool_name: 'SomeBrandNewReader',
        tool_input: { file_path: '/repo/src/a.ts' },
        read_only: true,
      }),
      [],
    );
  });

  it('未知工具**不豁免**（ADR-083 §2 的保守原则不变）', () => {
    // 只豁免「已知只读」，未知工具仍然退回「找路径字段」并判定 ——
    // 那等于给新 harness 开一个绕过闸门的后门。
    assert.deepEqual(
      extractWriteTargets({
        tool_name: 'brand_new_editor_tool',
        tool_input: { file_path: '/repo/src/secret.ts' },
      }),
      ['/repo/src/secret.ts'],
    );
  });
});

describe('extractRedirectTargets —— 重定向必须认引号（ADR-043）', () => {
  it('引号里的 > 不是重定向（回归点：awk 的 NR>100）', () => {
    // 原实现直接用正则扫原串，于是把 `NR>100` 读成「重定向到 100」，
    // 拿这个假目标去判写集 → 判定「越界写入」→ 把无害命令拦掉。
    assert.deepEqual(extractBashWriteTargets("awk 'NR>100 {print}' data.txt"), []);
  });

  it('双引号里的 > 同样不是重定向', () => {
    assert.deepEqual(extractBashWriteTargets('echo "a > b"'), []);
  });

  it('引号外的 > 仍然是重定向', () => {
    assert.deepEqual(extractBashWriteTargets('echo hi > out.txt'), ['out.txt']);
  });

  it('引号包裹的重定向目标能正确取出', () => {
    assert.deepEqual(extractBashWriteTargets('echo hi > "out file.txt"'), ['out file.txt']);
    assert.deepEqual(extractBashWriteTargets("echo hi > 'out file.txt'"), ['out file.txt']);
  });

  it('追加重定向 >> 也算写', () => {
    assert.deepEqual(extractBashWriteTargets('echo hi >> log.txt'), ['log.txt']);
  });

  it('文件描述符复制 >& 不是写文件', () => {
    assert.deepEqual(extractBashWriteTargets('cmd 2>&1'), []);
    assert.deepEqual(extractBashWriteTargets('cmd >&2'), []);
  });

  it('&> 是真重定向', () => {
    assert.deepEqual(extractBashWriteTargets('cmd &> all.log'), ['all.log']);
  });

  it('引号在前、后面才有真重定向时，两边都认', () => {
    assert.deepEqual(extractBashWriteTargets("echo 'x > y' > out.txt"), ['out.txt']);
  });
});

// 实测回归点（nimrtc v1.4.x，2026-12-10，s1-vp9-svc-send）：
// heredoc 的正文是字面文本，不是 shell 语法。
describe('extractBashWriteTargets —— heredoc 正文不是命令', () => {
  it('正文里的 #include <x.h> 不再造出假目标', () => {
    const command = [
      "cat > probe.c <<'EOF'",
      '#include <float.h>',
      'unsigned short f(void) { return (unsigned short)_control87(0, 0); }',
      'EOF',
    ].join('\n');
    assert.deepEqual(extractBashWriteTargets(command), ['probe.c']);
  });

  it('无引号的 <<EOF 同样剥掉', () => {
    const command = ['cat > out.txt <<EOF', 'a > b', 'EOF'].join('\n');
    assert.deepEqual(extractBashWriteTargets(command), ['out.txt']);
  });

  it('<<-EOF 去掉前导 tab 后再比结束标记', () => {
    const command = ['cat > out.txt <<-EOF', '\tcontent > x', '\tEOF'].join('\n');
    assert.deepEqual(extractBashWriteTargets(command), ['out.txt']);
  });

  it('heredoc 之后同一行的真重定向仍然认', () => {
    const command = ['cat > a.txt <<EOF', 'body > fake', 'EOF', 'echo hi > b.txt'].join('\n');
    assert.deepEqual(extractBashWriteTargets(command), ['a.txt', 'b.txt']);
  });

  it('here-string <<< 不是 heredoc（后面的内容照常解析）', () => {
    assert.deepEqual(extractBashWriteTargets('cat <<< "x" > out.txt'), ['out.txt']);
  });
});

describe('extractBashWriteTargets —— 目标词边界', () => {
  it('重定向目标是独立 token，不会被当成命令参数', () => {
    // 修复前 `out.c` 既被当重定向目标、又被当 cat 的第一个非选项参数
    assert.deepEqual(extractBashWriteTargets('cat > out.c'), ['out.c']);
  });

  it('输入重定向的文件不是写入目标', () => {
    assert.deepEqual(extractBashWriteTargets('sort < in.txt'), []);
    assert.deepEqual(extractBashWriteTargets('wc -l < in.txt'), []);
  });

  it('未加引号的右括号不粘在目标上（2>/dev/null) ）', () => {
    // 实测：`(cmd 2>/dev/null)` 曾造出目标 `/dev/null)`，
    // 它既不是 /dev/null（不被过滤）也不是合法路径 → 整条命令被拒。
    assert.deepEqual(extractBashWriteTargets('(cmd 2>/dev/null)'), []);
  });
});

describe('normalizeShellPath —— Windows 上的 shell 路径形态', () => {
  it('非 Windows 上原样返回', { skip: process.platform === 'win32' }, () => {
    assert.equal(normalizeShellPath('/tmp/a.log', 'cmd > /tmp/a.log'), '/tmp/a.log');
  });

  it('MSYS 的盘符形态映射回盘符路径', { skip: process.platform !== 'win32' }, () => {
    assert.equal(
      normalizeShellPath('/c/Users/x/AppData/Local/Temp/a.txt', 'cmd'),
      'C:/Users/x/AppData/Local/Temp/a.txt',
    );
  });

  it('/tmp 映射到系统临时目录', { skip: process.platform !== 'win32' }, () => {
    assert.equal(normalizeShellPath('/tmp/a.log', 'cmd'), join(tmpdir(), 'a.log'));
  });

  it('$TEMP 前缀在命令里没赋值时展开成临时目录', { skip: process.platform !== 'win32' }, () => {
    assert.equal(normalizeShellPath('$TEMP/a.log', 'cmd > $TEMP/a.log'), join(tmpdir(), '/a.log'));
  });

  it('命令里给 TEMP 赋过值就不展开（那是别的目录）', { skip: process.platform !== 'win32' }, () => {
    assert.equal(normalizeShellPath('$TEMP/a.log', 'TEMP=src; cmd > $TEMP/a.log'), '$TEMP/a.log');
  });
});

describe('judgeWriteTargets', () => {
  it('allows a write inside the write-set', () => {
    const verdict = judgeWriteTargets([join(WORKTREE, 'src/core/a.ts')], ctx());
    assert.equal(verdict.decision, 'allow');
  });

  it('denies a write outside the write-set', () => {
    const verdict = judgeWriteTargets([join(WORKTREE, 'src/policy/a.ts')], ctx());
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.ruleId, 'writes:slice-a');
  });

  it('denies a write that escapes the worktree', () => {
    const verdict = judgeWriteTargets(['/etc/passwd'], ctx());
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.basis, 'AGENTS.md#禁区');
  });

  it('denies a write into the protected domain even when it is inside the write-set', () => {
    const verdict = judgeWriteTargets(
      [join(WORKTREE, 'policy/policy.yaml')],
      ctx({
        writes: ['policy/**'],
      }),
    );
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.basis, 'AGENTS.md#禁区');
  });

  it('denies everything when the reservation is missing', () => {
    const verdict = judgeWriteTargets([join(WORKTREE, 'src/core/a.ts')], ctx({ writes: null }));
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.ruleId, 'reservation:missing');
  });

  it('allows when there are no targets to judge', () => {
    const verdict = judgeWriteTargets([], ctx());
    assert.equal(verdict.decision, 'allow');
    assert.equal(verdict.basis, 'hook:no-target');
  });

  it('applies policy rules when there are no slice constraints', () => {
    const rules = parsePolicyRules(
      [
        'rules:',
        '  - id: deny-docs',
        '    match: { path: "docs/**" }',
        '    action: deny',
        '    basis: "policy.yaml#docs"',
        '  - id: allow-src',
        '    match: { path: "src/**" }',
        '    action: allow',
        '    basis: "policy.yaml#src"',
      ].join('\n'),
    );

    const denied = judgeWriteTargets(
      [join(WORKTREE, 'docs/a.md')],
      ctx({
        sliceId: null,
        writes: null,
        rules,
      }),
    );
    assert.equal(denied.decision, 'deny');
    assert.equal(denied.ruleId, 'deny-docs');

    const allowed = judgeWriteTargets(
      [join(WORKTREE, 'src/a.ts')],
      ctx({
        sliceId: null,
        writes: null,
        rules,
      }),
    );
    assert.equal(allowed.decision, 'allow');
  });

  it('denies when the policy asks for confirmation (non-interactive run)', () => {
    const rules = parsePolicyRules(
      [
        '  - id: ask-docs',
        '    match: { path: "docs/**" }',
        '    action: ask',
        '    basis: "policy.yaml#docs"',
      ].join('\n'),
    );

    const verdict = judgeWriteTargets(
      [join(WORKTREE, 'docs/a.md')],
      ctx({
        sliceId: null,
        writes: null,
        rules,
      }),
    );
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /人工确认/);
  });

  it('denies when there is no policy file and no reservation', () => {
    const verdict = judgeWriteTargets(
      [join(WORKTREE, 'src/a.ts')],
      ctx({
        sliceId: null,
        writes: null,
        rules: null,
      }),
    );
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.ruleId, 'policy:missing');
  });

  it('falls back to the write-set when there is no policy file', () => {
    const verdict = judgeWriteTargets([join(WORKTREE, 'src/core/a.ts')], ctx({ rules: null }));
    assert.equal(verdict.decision, 'allow');
    assert.equal(verdict.basis, 'reservation:only');
  });
});

describe('judgeWriteTargets —— 符号链接感知（ADR-134 回归）', () => {
  it('worktree 内 junction 指向外部 → 拒绝，词法在写集内也拦（protected:0a）', () => {
    const base = mkdtempSync(join(tmpdir(), 'zelto-pretool-link-'));
    try {
      const wt = join(base, 'wt');
      const outside = join(base, 'outside');
      mkdirSync(wt);
      mkdirSync(outside);
      writeFileSync(join(outside, 'secret.txt'), 's', 'utf-8');
      symlinkSync(outside, join(wt, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');

      const verdict = judgeWriteTargets([join(wt, 'escape', 'secret.txt')], {
        projectRoot: base,
        worktreeRoot: wt,
        sliceId: 'slice-a',
        writes: ['**'],
        rules: null,
        policyVersion: 'sha256:test',
      });
      assert.equal(verdict.decision, 'deny');
      assert.equal(verdict.ruleId, 'protected:0a');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('普通相对路径 → 放行（canonical 与词法一致时的行为不变）', () => {
    const base = mkdtempSync(join(tmpdir(), 'zelto-pretool-link-'));
    try {
      const wt = join(base, 'wt');
      mkdirSync(wt);
      mkdirSync(join(wt, 'src'));
      const verdict = judgeWriteTargets(['src/a.ts'], {
        projectRoot: base,
        worktreeRoot: wt,
        sliceId: 'slice-a',
        writes: ['src/**'],
        rules: null,
        policyVersion: 'sha256:test',
      });
      assert.equal(verdict.decision, 'allow');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('judgeWriteTargets —— 读不全的写目标（ADR-135）', () => {
  it("入参是 'unknown' → 拒绝（acp:incomplete-targets），不得当「没写东西」", () => {
    const verdict = judgeWriteTargets('unknown', ctx());
    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.basis, 'acp:incomplete-targets');
    assert.equal(verdict.ruleId, 'acp:incomplete-targets');
    assert.match(verdict.reason, /读不完整/);
  });
});

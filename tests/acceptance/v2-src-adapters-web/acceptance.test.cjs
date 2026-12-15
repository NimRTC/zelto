// 验收测试 —— 切片 v2-src-adapters-web（specs/slices/v2-src-adapters-web.md）
//
// 驾驶舱 token 暴露风险的纯判定：非回环绑定 → 暴露风险 + 缓解提示；
// 回环 → 无风险；空串 → fail closed。判定复用 server.ts 的 isLoopbackHost。
//
// 本文件是 CommonJS（.cjs），直接由 node --test 执行，被测的是
// **真构建产物** `dist/adapters/web/index.js`（先 `npm run build`）：
// 不在测试里重抄判定逻辑，也不 mock。
// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const WEB = path.join(ROOT, 'dist', 'adapters', 'web', 'index.js');

// ─── 先断言被测产物存在，再导入 ──────────────────────────────────────────
//
// 直接 require 一个不存在的路径会给一句难懂的模块错误；
// 先说清「先构建」是这对测试的本意。
assert.ok(fs.existsSync(WEB), `缺少构建产物 ${WEB} —— 验收测试跑的是 dist/，请先 npm run build`);
const web = require(WEB);

// 归属判据（ADR-160）——「本片不越界」的唯一实现。
const { assertNoWriteSetViolation } = require('../write-set-guard.cjs');

/** 对目录做递归哈希（文件相对路径 + 内容 + 符号链接目标），用于「没写文件」的断言。 */
function hashTree(dir) {
  const hash = crypto.createHash('sha256');
  const walk = (current) => {
    const entries = fs
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      hash.update(rel).update('\0');
      if (entry.isSymbolicLink()) {
        hash.update(`link:${fs.readlinkSync(full)}`).update('\0');
      } else if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        hash.update('file:').update(fs.readFileSync(full)).update('\0');
      }
    }
  };
  walk(dir);
  return hash.digest('hex');
}

// ─── AC-01：回环地址 → 无风险 ─────────────────────────────────────────────

test('AC-01 回环地址判定为无 token 暴露风险', () => {
  assert.equal(typeof web.assessTokenExposure, 'function', 'assessTokenExposure 必须导出');
  // localhost / ::1 是固定回环；
  // 127.0.0.1 / 127.0.0.2 走 127.0.0.0/8 整段（可注入任意 127.x 地址）。
  for (const host of ['127.0.0.1', '127.0.0.2', '::1', 'localhost']) {
    const verdict = web.assessTokenExposure(host);
    assert.equal(verdict.level, 'none', `${host} 应判无风险，实际：${verdict.level}`);
    assert.equal(verdict.exposed, false, `${host} 的 exposed 应为 false`);
    assert.ok(
      verdict.reason === '' || /回环/.test(verdict.reason),
      `${host} 的 reason 应为空或明确说明是回环，实际：${verdict.reason}`,
    );
  }
  // 整段 127.0.0.0/8 都是回环（不只 127.0.0.1）—— 注入一个随机值。
  const third = 1 + Math.floor(Math.random() * 254);
  const fourth = 1 + Math.floor(Math.random() * 254);
  const injected = `127.${third}.${fourth}.7`;
  assert.equal(
    web.assessTokenExposure(injected).level,
    'none',
    `${injected} 属 127.0.0.0/8，应为回环`,
  );
});

// ─── AC-02：非回环地址 → 风险 + 非空缓解提示 ──────────────────────────────

test('AC-02 非回环地址判定为 token 暴露风险并给出缓解提示', () => {
  // 0.0.0.0 是通配（所有网卡）—— 最该警示的那种；
  // 192.168.1.10 与一个随机私网地址证明不是硬编码某一个值。
  const a = 1 + Math.floor(Math.random() * 254);
  const b = 1 + Math.floor(Math.random() * 254);
  const injected = `10.${a}.${b}.20`;
  for (const host of ['0.0.0.0', '192.168.1.10', injected]) {
    const verdict = web.assessTokenExposure(host);
    assert.equal(verdict.level, 'risk', `${host} 应判风险，实际：${verdict.level}`);
    assert.equal(verdict.exposed, true, `${host} 的 exposed 应为 true`);
    assert.ok(
      typeof verdict.mitigation === 'string' && verdict.mitigation.length > 0,
      `${host} 的缓解提示必须非空`,
    );
    assert.ok(
      verdict.mitigation.includes('回环') || verdict.mitigation.includes('--host'),
      `${host} 的缓解提示必须提到「回环」或「--host」，实际：${verdict.mitigation}`,
    );
  }
  // 具名网卡主机名（非 localhost）也是非回环。
  const named = web.assessTokenExposure('my-desktop');
  assert.equal(named.level, 'risk', '具名网卡主机名应判风险');
});

// ─── AC-03：空串 / 空白 → fail closed ─────────────────────────────────────

test('AC-03 空串与空白 host 的判定 fail closed', () => {
  for (const host of ['', '   ']) {
    const verdict = web.assessTokenExposure(host);
    assert.notEqual(
      verdict.level,
      'none',
      `host=${JSON.stringify(host)} 绝不能判为无风险（fail closed）`,
    );
    assert.equal(verdict.level, 'risk', `host=${JSON.stringify(host)} 应判风险`);
    assert.equal(verdict.exposed, true, `host=${JSON.stringify(host)} 的 exposed 应为 true`);
  }
});

// ─── AC-04：纯函数且稳定、无文件写入 ──────────────────────────────────────

test('AC-04 判定是纯函数：结果稳定且不写文件', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zelto-token-exposure-'));
  try {
    // 目录里放点内容，让「有没有被写入」有意义。
    fs.writeFileSync(path.join(tmp, 'sentinel.txt'), 'unchanged\n', 'utf-8');
    fs.mkdirSync(path.join(tmp, 'nested'));
    fs.writeFileSync(path.join(tmp, 'nested', 'inner.txt'), 'inner\n', 'utf-8');

    const before = hashTree(tmp);
    const first = web.assessTokenExposure('0.0.0.0');
    const second = web.assessTokenExposure('0.0.0.0');
    const after = hashTree(tmp);

    assert.deepEqual(first, second, '同一输入连续两次应深相等');
    assert.equal(before, after, '调用前后临时目录的递归哈希必须不变（不得写文件）');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ─── AC-05：既有导出无破坏性变更 ──────────────────────────────────────────

test('AC-05 既有对外导出仍可导入且行为不变', () => {
  assert.equal(typeof web.isLoopbackHost, 'function', 'isLoopbackHost 必须仍然导出');
  assert.equal(web.isLoopbackHost('127.0.0.1'), true, "isLoopbackHost('127.0.0.1') 应为 true");
  assert.equal(web.isLoopbackHost('0.0.0.0'), false, "isLoopbackHost('0.0.0.0') 应为 false");
  // 其余既有导出仍在（不逐一断言行为，只确认没被删 / 改名）。
  for (const name of ['WebServer', 'isSameOrigin', 'createWebRouter', 'WebApi']) {
    assert.ok(web[name] !== undefined, `既有导出 ${name} 仍必须存在`);
  }
});

// ─── AC-06：只落在写集内（状态读判据，ADR-075）────────────────────────────

test('AC-06 本片变更只落在写集内', () => {
  // ② 产物检查：用状态读（ADR-075）—— 与「是否已合并 / 合并策略」无关。
  assert.ok(
    fs.existsSync(path.join(ROOT, 'src', 'adapters', 'web', 'token-exposure.ts')),
    '新模块 src/adapters/web/token-exposure.ts 必须在树上',
  );
  assert.equal(
    typeof web.assessTokenExposure,
    'function',
    '新导出 assessTokenExposure 必须能从 index 导入',
  );
  assert.ok(
    fs.existsSync(path.join(ROOT, 'tests/acceptance/v2-src-adapters-web/acceptance.test.cjs')),
    '验收测试文件自身必须在树上',
  );

  // ① 越界检查：用历史读 —— 归属判据（ADR-160）。
  // 写集是 glob（src/adapters/web/**，见规格「范围」），这里把它展开成具体文件，
  // 因为归属判据按文件路径比对（状态与提交两个来源都是具体路径）。
  const webDir = path.join(ROOT, 'src', 'adapters', 'web');
  const webFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else webFiles.push(path.relative(ROOT, full).split(path.sep).join('/'));
    }
  };
  walk(webDir);
  assertNoWriteSetViolation({
    suite: 'v2-src-adapters-web',
    sliceId: 'v2-src-adapters-web',
    writeSet: [...webFiles, 'tests/acceptance/v2-src-adapters-web/acceptance.test.cjs'],
  });
});

// 验收测试 —— slice: v3-versions（版本/发布状态真源校验，以仓库真实文件为对象）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
function findRepoRoot(start) {
  if (fs.existsSync(path.join(start, 'release-status.json'))) return start;
  const parent = path.dirname(start);
  if (parent === start) throw new Error(`找不到 release-status.json（从 ${start} 向上找）`);
  return findRepoRoot(parent);
}
const REPO = findRepoRoot(ROOT);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'));

const PLAN = 'versions/plan-1797338362011.json';
const VALID_STATUS = new Set(['planned', 'in_progress', 'integrated', 'delivered']);

test('发布状态真源结构合法：release-status.json 可解析，published/publishedAt/npmVersion 类型正确', () => {
  const rs = readJson('release-status.json');
  assert.equal(typeof rs.published, 'boolean', 'published 必须是布尔');
  assert.ok(
    rs.publishedAt === null || typeof rs.publishedAt === 'string',
    'publishedAt 须为字符串或 null',
  );
  assert.ok(
    rs.npmVersion === null || typeof rs.npmVersion === 'string',
    'npmVersion 须为字符串或 null',
  );
});

test('发布状态语义一致：published=true 时 npmVersion 与 package.json 相等且 publishedAt 合法；false 时不宣称已发布版本', () => {
  const rs = readJson('release-status.json');
  const pkg = readJson('package.json');
  if (rs.published) {
    assert.ok(rs.npmVersion, 'published=true 时 npmVersion 必须非空');
    assert.equal(rs.npmVersion, pkg.version, 'npmVersion 必须与 package.json 版本相等');
    assert.ok(
      rs.publishedAt && !Number.isNaN(Date.parse(rs.publishedAt)),
      'publishedAt 须为合法时间',
    );
  } else {
    assert.ok(
      rs.npmVersion === null || rs.npmVersion !== pkg.version,
      'published=false 时不得宣称当前版本已发布（npmVersion 不得等于 package.json 版本）',
    );
    assert.equal(rs.publishedAt, null, 'published=false 时 publishedAt 应为 null');
  }
});

test('版本计划真源合法：versions/*.json 可解析，结构完整，状态合法，切片 id 全计划唯一', () => {
  const dir = path.join(REPO, 'versions');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 1, 'versions/ 应至少有一个计划文件');
  for (const f of files) {
    const plan = readJson(path.join('versions', f));
    assert.equal(typeof plan.id, 'string', `${f} 应有 id`);
    assert.ok(Array.isArray(plan.versions), `${f} 应有 versions 数组`);
    const sliceIds = new Set();
    for (const v of plan.versions) {
      assert.equal(typeof v.version, 'string', `${f} 每条版本应有 version`);
      assert.ok(VALID_STATUS.has(v.status), `${f} ${v.version} 状态 ${v.status} 不在合法集合内`);
      for (const s of v.slices ?? []) {
        assert.ok(!sliceIds.has(s.id), `${f} 切片 ${s.id} 重复`);
        sliceIds.add(s.id);
      }
    }
  }
});

test('状态流转合法：plan-1797338362011 中 v1/v2=integrated、状态单调不回退且依赖一致', () => {
  const plan = readJson(PLAN);
  const byLabel = new Map(plan.versions.map((v) => [v.version, v]));
  const rank = { planned: 0, in_progress: 1, integrated: 2, delivered: 3 };
  assert.equal(byLabel.get('v1')?.status, 'integrated');
  assert.equal(byLabel.get('v2')?.status, 'integrated');
  // v3/v4 是瞬时状态：交付后依次升 integrated，断言具体值会让已交付版本在全量测试里恒红。
  // 改为单调不变量：至少 in_progress、且后者不得领先于前者（状态序见上）。
  for (const label of ['v3', 'v4']) {
    assert.ok(rank[byLabel.get(label)?.status] >= 1, `${label} 至少 in_progress`);
  }
  assert.ok(rank[byLabel.get('v3')?.status] >= rank[byLabel.get('v4')?.status], 'v4 不得领先 v3');
  assert.deepEqual(byLabel.get('v2')?.dependsOn, ['v1']);
  assert.deepEqual(byLabel.get('v3')?.dependsOn, ['v2']);
  assert.deepEqual(byLabel.get('v4')?.dependsOn, ['v3']);
});

test('tag 命名空间不冲突：semver tag 与 plan 标签形态互不冒充；无 git 时跳过并注明', (t) => {
  const pkg = readJson('package.json');
  // package.json 版本形态必须是 semver，不得等于计划标签形态（v1/v2...）
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json 版本应为 semver');
  assert.ok(!/^v\d+$/.test(pkg.version), 'package.json 版本不得是计划标签形态');
  const res = spawnSync('git', ['tag', '-l'], { cwd: REPO, encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    t.skip?.('无 git，跳过 tag 分类断言');
    return;
  }
  const tags = (res.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const semverRe = /^v\d+\.\d+\.\d+$/;
  const planRe = /^plan-\d+\/v\d+$/;
  for (const tag of tags) {
    assert.ok(
      semverRe.test(tag) || planRe.test(tag),
      `tag ${tag} 形态应为 v<semver> 或 plan-<id>/v<n>`,
    );
  }
  const rs = readJson('release-status.json');
  if (!rs.published) {
    // 发布窗口例外：`v<semver>` tag 本身就是 release.yml 的发布触发器。
    // 打 tag → 流水线跑测试时 tag 已存在、而 release-status 要等 publish
    // 成功后才由流水线翻 true —— 窗口内「tag 在、published=false」是正常态，
    // 不是撒谎；撒谎的是「published=true 却没有对应 tag」或反向的版本错位。
    // 这里守真源不变量：未发布时 npmVersion 必须为空（不许宣称发过某个版本）。
    assert.equal(
      rs.npmVersion ?? null,
      null,
      `published=false 时 npmVersion 应为空，实际：${rs.npmVersion}`,
    );
  } else {
    assert.equal(rs.npmVersion, pkg.version, 'published=true 时 npmVersion 必须等于当前版本');
    assert.ok(
      tags.includes(`v${pkg.version}`),
      `published=true 时当前版本 v${pkg.version} 的发布 tag 必须存在`,
    );
  }
});

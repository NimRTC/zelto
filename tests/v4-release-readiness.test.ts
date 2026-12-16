// v4 release readiness aggregate: docs consistency, example e2e,
// release-status truth source, release ops smoke. Deliberately light:
// subprocess short commands only; destructive cases run in temp copies.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), 'utf-8');
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('NODE_TEST')) delete env[k];
  return env;
}

describe('v4 release readiness', () => {
  it('onboarding and migration docs exist with metadata and valid links', () => {
    const files = [
      'docs/onboarding/quickstart.md',
      'docs/onboarding/five-minute-tutorial.md',
      'docs/onboarding/takeover.md',
      'docs/onboarding/policy-pack-tutorial.md',
      'docs/migration/0.6.0-to-0.8.0.md',
    ];
    for (const f of files) {
      const t = read(f);
      assert.match(t, /版本：0\.8\.0/, `${f} missing version metadata`);
      assert.match(t, /适用范围/, `${f} missing scope metadata`);
      const base = dirname(join(ROOT, f));
      for (const m of t.matchAll(/\]\(([^)]+)\)/g)) {
        const href = m[1];
        if (/^(https?:|#|mailto:)/.test(href)) continue;
        const target = href.split('#')[0];
        if (target)
          assert.ok(
            existsSync(resolve(base, decodeURIComponent(target))),
            `${f} dead link ${href}`,
          );
      }
      assert.doesNotMatch(t, /提供 OS 沙箱|作为 OS 沙箱/, `${f} claims OS sandbox`);
    }
  });

  it('from-scratch example runs, its tests pass twice deterministically', () => {
    const ex = join(ROOT, 'examples/from-scratch');
    for (let i = 0; i < 2; i++) {
      const r = spawnSync(process.execPath, ['--test', 'test/greet.test.mjs'], {
        cwd: ex,
        encoding: 'utf-8',
        env: childEnv(),
      });
      assert.equal(r.status, 0, `run ${i + 1} failed: ${r.stderr}${r.stdout}`);
      assert.match(r.stdout, /pass 2/);
    }
    const g = spawnSync(process.execPath, ['src/greet.mjs'], { cwd: ex, encoding: 'utf-8' });
    assert.equal(g.stdout.trim(), 'hello, zelto');
  });

  it('release-status truth source parses with required fields', () => {
    const s = JSON.parse(read('release-status.json')) as Record<string, unknown>;
    assert.equal(typeof s.published, 'boolean');
    assert.ok('publishedAt' in s);
    assert.ok('npmVersion' in s);
  });

  it('release ops status works and publish refuses without live switches', () => {
    const ops = join(ROOT, 'tools/release/release-ops.mjs');
    assert.ok(existsSync(ops), 'tools/release/release-ops.mjs missing');
    const env = { ...childEnv(), ZELTO_RELEASE_LIVE: '' };
    const pub = spawnSync(process.execPath, [ops, 'publish'], {
      cwd: ROOT,
      encoding: 'utf-8',
      env,
    });
    assert.notEqual(pub.status, 0);
    const st = spawnSync(process.execPath, [ops, 'status'], { cwd: ROOT, encoding: 'utf-8', env });
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, /published=/);
  });
});

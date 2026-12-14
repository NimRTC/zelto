// ADR-158：合并拒绝的分类 —— 码表、归因与契约对账
//
// 为什么要这份测试：
//
// ADR-158 的第一条目标是「每个拒绝都要落到一个**稳定的原因码**上」。
// 码表进 `--json` 输出 = 进**契约**（前端不许解析人话，ADR-147 决策十二）。
// 契约一旦漂移，前端会**静默**瞎掉 —— 前端按老码分色，新码落到 default 分支。
//
// 所以这份测试守三件事：
//
// 1. **码表 ↔ 薄 schema 的 enum 一致**（`contracts/schemas/merge-refusal.json`）；
// 2. **每个码都有归因**（`actor`）—— 归因是驾驶舱分色与分组的依据，
//    缺一个码的归因 = 那个码在前端没有确定的行为；
// 3. **每个码都有人话** —— 「同一码给出同一人话」是本 ADR 的核心纪律，
//    各处各写一句 = D-11 的同款病。
//
// 另外钉住两条**语义**上的分界（这两条错了会误导人排查方向）：
//
// · 「工作区脏」与「真冲突」必须分得开 —— 前者只要提交，后者要解冲突；
// · `nothing-to-merge` 不是错误 —— 不该显示成红色。

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  actorOf,
  buildRefusal,
  formatRefusals,
  type MergeRemedyAction,
  messageOf,
  type RefusalActor,
  type RefusalCode,
  remedyNeedsConfirmation,
  remedyOf,
} from '../src/core/merge/refusal.js';

const SCHEMA_PATH = join(process.cwd(), 'contracts', 'schemas', 'merge-refusal.json');

/**
 * 码表的全集 —— **测试侧的独立清单**。
 *
 * **为什么要在这里再抄一遍**：这是**对账**用的两份真源。
 * 代码里的 `RefusalCode` 是联合类型（编译期能查），但
 * 「枚举 ↔ schema」的漂移只有运行时比对才抓得到 —— 而 schema 是给
 * 外部消费方看的，它才是真源（学 `event-envelope.json` 的同一纪律）。
 *
 * 若把这份清单从代码里 import 出来，这个测试就变成「自己和自己比」，
 * 永远绿 —— 那就没有牙齿了。
 */
const ALL_CODES: RefusalCode[] = [
  'slice-not-found',
  'invalid-strategy',
  'not-signed',
  'ownership-ambiguous',
  'ownership-unresolved',
  'target-divergent',
  'target-not-worktree',
  'artifacts-missing',
  'worktree-dirty',
  'merge-conflict',
  'merge-failed',
  'plan-build-failed',
  'no-slices-merged',
  'nothing-to-merge',
];

const ALL_ACTORS: RefusalActor[] = ['human', 'system', 'none'];

describe('ADR-158 · 码表与契约', () => {
  it('薄 schema 的 code enum 与码表逐项一致', async () => {
    const raw = await readFile(SCHEMA_PATH, 'utf-8');
    const schema = JSON.parse(raw) as { properties?: { code?: { enum?: string[] } } };
    const schemaCodes = schema.properties?.code?.enum;
    assert.ok(Array.isArray(schemaCodes), 'merge-refusal.json 的 properties.code.enum 必须是数组');

    assert.deepEqual(
      [...schemaCodes].sort(),
      [...ALL_CODES].sort(),
      '码表与契约的 enum 漂移了 —— 契约是真源，改码要先改契约（反过来也一样）',
    );
  });

  it('薄 schema 的 actor enum 与归因取值域一致', async () => {
    const raw = await readFile(SCHEMA_PATH, 'utf-8');
    const schema = JSON.parse(raw) as { properties?: { actor?: { enum?: string[] } } };
    const schemaActors = schema.properties?.actor?.enum;
    assert.ok(
      Array.isArray(schemaActors),
      'merge-refusal.json 的 properties.actor.enum 必须是数组',
    );
    assert.deepEqual([...schemaActors].sort(), [...ALL_ACTORS].sort());
  });

  it('每个码都有归因 —— 缺一个，前端对它就没有确定行为', () => {
    for (const code of ALL_CODES) {
      assert.ok(
        ALL_ACTORS.includes(actorOf(code)),
        `码 "${code}" 没有合法的归因（得到 "${actorOf(code)}"）`,
      );
    }
  });

  it('每个码都有人话 —— 「同一码同一人话」是本 ADR 的核心纪律', () => {
    for (const code of ALL_CODES) {
      const message = messageOf(code);
      assert.ok(message.length > 0, `码 "${code}" 没有人话`);
      assert.ok(!message.includes('{'), `码 "${code}" 的人话里有没被替换的占位符：${message}`);
    }
  });

  it('人话里不留模板残渣 —— 没传的占位符要么替换、要么去掉', () => {
    // `{sliceId}` 前置在消息开头，不进模板 ——
    // 模板里写它的话，没传 id 时会原样留在人话里（「切片 {sliceId} 不存在」）。
    const withId = messageOf('not-signed', { sliceId: 'v1-a' });
    assert.ok(withId.includes('v1-a'), `人话应带出片 id：${withId}`);
    assert.ok(!withId.includes('{'), `人话里有模板残渣：${withId}`);

    const withoutId = messageOf('not-signed');
    assert.ok(!withoutId.includes('{'), `人话里有模板残渣：${withoutId}`);
  });

  it('修法命令里的占位符要被替换 —— 命令要能直接粘贴', () => {
    const remedy = remedyOf('not-signed', { sliceId: 'v1-a' });
    assert.equal(remedy, 'zelto sign v1-a --approve');
    assert.ok(!remedy?.includes('{'), `修法里有模板残渣：${remedy}`);
  });

  it('没有修法的码返回 undefined —— 不给空字符串冒充「有修法」', () => {
    assert.equal(remedyOf('merge-conflict'), undefined);
    assert.equal(remedyOf('nothing-to-merge'), undefined);
  });

  it('人话与归因都是纯函数 —— 同一输入两次同一结论（C3 确定性）', () => {
    for (const code of ALL_CODES) {
      assert.equal(messageOf(code), messageOf(code));
      assert.equal(actorOf(code), actorOf(code));
    }
  });
});

describe('ADR-158 · 归因分界', () => {
  it('「工作区脏」与「真冲突」必须分得开 —— 排查方向完全不同', () => {
    // 前者只要提交，后者要解冲突 —— 合成一类会让人往错的方向查。
    assert.equal(actorOf('worktree-dirty'), 'human');
    assert.equal(actorOf('merge-conflict'), 'system');
  });

  it('「没签字」归人 —— 那是人要动的事', () => {
    assert.equal(actorOf('not-signed'), 'human');
  });

  it('「没什么可合」不是错误 —— 归 none，不该显示成红色', () => {
    assert.equal(actorOf('nothing-to-merge'), 'none');
  });

  it('「一片都没合进去」是汇总性结论 —— 归 system，不给一键修', () => {
    // 它的成因在每片各自的拒绝里 —— 没有单一修法，
    // 显示成可一键修的按钮会误导人。
    assert.equal(actorOf('no-slices-merged'), 'system');
    assert.equal(buildRefusal('no-slices-merged').remedyAction, undefined);
  });

  it('「参数写错」归人 —— 改一下参数就好', () => {
    assert.equal(actorOf('invalid-strategy'), 'human');
    assert.equal(actorOf('slice-not-found'), 'human');
  });
});

describe('ADR-158 · 修法与一键修', () => {
  it('「没签字」给一条能直接粘贴的命令', () => {
    const refusal = buildRefusal('not-signed', { sliceId: 'v1-a' });
    assert.equal(refusal.remedy, 'zelto sign v1-a --approve');
  });

  it('「真冲突」没有一键修 —— 解冲突是判断不是操作', () => {
    // 自动选一边 = 替人做技术决策（ADR-018 的精神延伸）。
    const refusal = buildRefusal('merge-conflict', { sliceId: 'v1-a' });
    assert.equal(refusal.remedyAction, undefined);
    assert.equal(refusal.remedy, undefined);
  });

  it('「工作区脏」的一键修是 stash —— 可逆，所以不确认', () => {
    const refusal = buildRefusal('worktree-dirty', { targetDir: '/tmp/work' });
    assert.deepEqual(refusal.remedyAction, { type: 'stash', targetDir: '/tmp/work' });
    assert.equal(remedyNeedsConfirmation(refusal.remedyAction as MergeRemedyAction), false);
  });

  it('「签字」的一键修必须走签字自己的闸门 —— 所以要二次确认', () => {
    const refusal = buildRefusal('not-signed', { sliceId: 'v1-a', signId: 'sign-v1-a-1' });
    assert.deepEqual(refusal.remedyAction, {
      type: 'sign',
      sliceId: 'v1-a',
      signId: 'sign-v1-a-1',
    });
    assert.equal(remedyNeedsConfirmation(refusal.remedyAction as MergeRemedyAction), true);
  });

  it('没有待签请求时**不给**签字的一键修 —— 不能指向虚空', () => {
    // 签字端点认的是 `signId`。没有待签请求时给了按钮，
    // 驾驶舱点了只会得到一个说不清的失败 —— 比没有按钮更糟。
    // 这时只留命令（`zelto sign <id> --approve`），让人自己发起签字。
    const refusal = buildRefusal('not-signed', { sliceId: 'v1-a' });
    assert.equal(refusal.remedyAction, undefined, '没有待签请求就不该有一键修');
    assert.equal(refusal.remedy, 'zelto sign v1-a --approve', '命令要留着');
  });

  it('「归属说不清」的一键修带 target —— 具体值要人挑，不能猜', () => {
    const refusal = buildRefusal('ownership-unresolved', { sliceId: 'v1-a' });
    const action = refusal.remedyAction as MergeRemedyAction;
    assert.equal(action.type, 'merge-with-target');
    assert.equal(
      (action as { target: string }).target,
      '',
      'target 不该被自动填 —— 人挑的值，猜了就错',
    );
  });

  it('一键修动作是判别联合 —— 前端的 default 分支能报「未知动作」', () => {
    // 每种动作都必须带自己的字段（`type` 判别）——
    // 若退化成 `{ kind: string }`，拼写错误编译期发现不了。
    const sign = buildRefusal('not-signed', { sliceId: 'v1-a', signId: 'sign-1' }).remedyAction;
    const stash = buildRefusal('worktree-dirty', { targetDir: '/tmp/w' }).remedyAction;
    assert.ok(sign && 'type' in sign);
    assert.ok(stash && 'type' in stash);
    assert.notEqual(sign?.type, stash?.type);
  });
});

describe('ADR-158 · 逐片粒度', () => {
  it('每条拒绝带自己的片 id —— 同一批里每片各自一个码', () => {
    const a = buildRefusal('not-signed', { sliceId: 'v1-a' });
    const b = buildRefusal('not-signed', { sliceId: 'v1-b' });
    assert.equal(a.sliceId, 'v1-a');
    assert.equal(b.sliceId, 'v1-b');
    assert.notEqual(a.message, b.message, '人话里要带片 id，否则人分不清是哪片卡住');
  });

  it('冲突类的证据（哪些文件撞了）跟着拒绝走', () => {
    const refusal = buildRefusal('merge-conflict', { sliceId: 'v1-a' }, { files: ['src/a.ts'] });
    assert.deepEqual(refusal.files, ['src/a.ts']);
  });

  it('没有证据时不塞空数组 —— 免得前端判「有冲突但没文件」', () => {
    const refusal = buildRefusal('merge-conflict', { sliceId: 'v1-a' });
    assert.equal(refusal.files, undefined);
  });
});

describe('ADR-158 决策七 · 按码渲染（CLI 与驾驶舱共用一份）', () => {
  it('渲染里**看得见码** —— 码是契约的一部分，人报障时会报码', () => {
    const lines = formatRefusals([buildRefusal('not-signed', { sliceId: 'v1-a' })]);
    const text = lines.join('\n');
    assert.ok(text.includes('not-signed'), '码要出现在渲染里');
    assert.ok(text.includes('v1-a'), '片 id 要出现在渲染里');
  });

  it('「该你动手」的排在「需要先解决」**前面** —— 终端没颜色，只能靠顺序', () => {
    // 驾驶舱靠颜色分，终端是单色的 —— 分法不一样，但**结论一样**：
    // 人打开就该先看到「哪件要我动手」。
    const lines = formatRefusals([
      buildRefusal('merge-conflict', { sliceId: 'v1-b' }),
      buildRefusal('not-signed', { sliceId: 'v1-a' }),
    ]);
    const text = lines.join('\n');
    const humanIdx = text.indexOf('not-signed');
    const systemIdx = text.indexOf('merge-conflict');
    assert.ok(humanIdx >= 0 && systemIdx >= 0);
    assert.ok(humanIdx < systemIdx, '人该动手的那条要排在前面');
  });

  it('渲染给出**修法命令** —— 人不该去猜下一步怎么做', () => {
    const lines = formatRefusals([
      buildRefusal('not-signed', { sliceId: 'v1-a', signId: 'sign-1' }),
    ]);
    const text = lines.join('\n');
    assert.ok(text.includes('zelto sign v1-a --approve'), '要给得出人话命令');
  });

  it('冲突的**文件清单**进渲染 —— 人得知道去改哪儿', () => {
    const lines = formatRefusals([
      buildRefusal('merge-conflict', { sliceId: 'v1-a' }, { files: ['src/a.ts', 'src/b.ts'] }),
    ]);
    const text = lines.join('\n');
    assert.ok(text.includes('src/a.ts'));
    assert.ok(text.includes('src/b.ts'));
  });

  it('文件很多时只列前 10 条并说清总数 —— 不刷屏，也不装全', () => {
    const files = Array.from({ length: 25 }, (_, i) => `src/f${i}.ts`);
    const lines = formatRefusals([buildRefusal('merge-conflict', { sliceId: 'v1-a' }, { files })]);
    const text = lines.join('\n');
    assert.ok(text.includes('src/f0.ts'));
    assert.ok(!text.includes('src/f24.ts'), '第 25 条不该列出来');
    assert.ok(text.includes('共 25 个'), '要说清总数');
  });

  it('空清单渲染成空 —— 不该输出「无」之类的噪声', () => {
    assert.deepEqual(formatRefusals([]), []);
  });

  it('「不用管」归 `none` —— 不该渲染成错误', () => {
    const lines = formatRefusals([buildRefusal('nothing-to-merge')]);
    const text = lines.join('\n');
    assert.ok(text.includes('不用管'));
    assert.ok(!text.includes('👤 该你动手'), 'nothing-to-merge 不该算「该你动手」');
  });
});

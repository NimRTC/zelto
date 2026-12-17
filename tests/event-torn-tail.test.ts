// 追加前修复**不完全尾行**（torn tail）
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// 进程在写一行事件时被 SIGKILL、或磁盘写满（ENOSPC），文件末尾会留下半行 JSON。
// 读的时候 `readEventRecords` 会跳过它，看着无害；但**下一次追加**是
// `appendFileSync`，它直接接在半行后面：
//
//   ...{"ts":"2026-01-01","runSe{"ts":"...","runSeq":7,...,"hash":"..."}\n
//                        ↑ 新事件被粘进半行
//
// 于是**新事件自己变成不可解析**。链尾从最后一个有效事件算，`prevHash` 还对，
// 但那条新事件从追溯链上凭空消失 —— 而 C4 说事件是追溯的唯一证据载体。
//
// 修复：在 appendChainedEvent 的锁内、读链尾之前，先把文件截到最后一条完整行
// （完整对象只缺换行时补换行，不丢数据）。
//
// ── 为什么单独一个文件 ────────────────────────────────────────────────
// event-chain-unified 已经很长了（ADR-149 的全部验收标准），
// 这是 ADR-100/149 之外的另一个病灶，混在一起会让两边都难读。

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  appendChainedEvent,
  eventFilePath,
  readEventRecords,
  repairEventTail,
} from '../src/core/events/chain.js';

function makeFixture(): { eventFile: string; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), 'zelto-torn-'));
  const eventsDir = join(root, '.zelto', 'events');
  const eventFile = eventFilePath(eventsDir, 'slice-x');
  mkdirSync(join(eventsDir, 'slice-x'), { recursive: true });
  return { eventFile, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function readEnvelopes(eventFile: string): Array<Record<string, unknown>> {
  return readEventRecords(eventFile) as unknown as Array<Record<string, unknown>>;
}

/** 写一条完整事件。 */
function writeComplete(eventFile: string, runSeq: number): string {
  const line = `${JSON.stringify({
    ts: '2026-01-01T00:00:00.000Z',
    runSeq,
    slice: 'slice-x',
    run: null,
    type: 'spec.drafted',
    actor: 'cli',
    payload: {},
    prevHash: null,
    hash: `h${runSeq}`,
  })}\n`;
  appendFileSync(eventFile, line, 'utf-8');
  return line;
}

function appendOne(eventFile: string): { hash?: string; runSeq: number; prevHash?: string | null } {
  return appendChainedEvent({
    eventFile,
    slice: 'slice-x',
    type: 'spec.drafted',
    actor: 'cli',
    payload: {},
  });
}

describe('追加前修复不完全尾行', () => {
  it('半行 JSON 被截掉：新事件仍可解析、链尾接得上', () => {
    const fx = makeFixture();
    try {
      writeComplete(fx.eventFile, 1);
      // 模拟写到一半被 SIGKILL：半行、无换行
      appendFileSync(fx.eventFile, '{"ts":"2026-01-01","runSeq":2,"sli', 'utf-8');

      const envelope = appendOne(fx.eventFile);

      const envs = readEnvelopes(fx.eventFile);
      assert.equal(envs.length, 2, '半行不是事件，不该被算进去');
      assert.equal(envs[1].runSeq, envelope.runSeq);
      assert.equal(envs[1].prevHash, 'h1', '链尾必须接上最后一条完整事件');
      // 关键：新事件自己能解析出来（修复前它会与半行粘成一行而消失）
      assert.ok(
        envs.some((e) => e.hash === envelope.hash),
        '新事件必须能从文件里读回来',
      );
    } finally {
      fx.cleanup();
    }
  });

  it('完整的末行只缺换行时补换行，不丢数据', () => {
    const fx = makeFixture();
    try {
      const line = writeComplete(fx.eventFile, 1);
      // 去掉末尾换行 —— 行是完整的，只是没换行
      writeFileSync(fx.eventFile, line.trimEnd(), 'utf-8');

      appendOne(fx.eventFile);

      const envs = readEnvelopes(fx.eventFile);
      assert.equal(envs.length, 2, '完整末行必须保留，不能当半行截掉');
      assert.equal(envs[0].runSeq, 1);
    } finally {
      fx.cleanup();
    }
  });

  it('文件只有半行（无任何换行）时被清空后正常追加', () => {
    const fx = makeFixture();
    try {
      writeFileSync(fx.eventFile, '{"ts":"2026-01-01","runSe', 'utf-8');
      const envelope = appendOne(fx.eventFile);
      const envs = readEnvelopes(fx.eventFile);
      assert.equal(envs.length, 1);
      assert.equal(envs[0].hash, envelope.hash);
      assert.equal(envs[0].prevHash, null, '没有有效链尾 → 创世');
    } finally {
      fx.cleanup();
    }
  });

  it('repairEventTail 的返回值如实反映做了什么', () => {
    const fx = makeFixture();
    try {
      assert.equal(repairEventTail(fx.eventFile), 'none', '文件不存在 → none');
      writeComplete(fx.eventFile, 1);
      assert.equal(repairEventTail(fx.eventFile), 'none', '完整文件 → none');
      appendFileSync(fx.eventFile, '{"half', 'utf-8');
      assert.equal(repairEventTail(fx.eventFile), 'truncated');
      assert.equal(repairEventTail(fx.eventFile), 'none');
      writeFileSync(fx.eventFile, '{"a":1}', 'utf-8');
      assert.equal(repairEventTail(fx.eventFile), 'newline', '完整对象缺换行 → 补换行');
    } finally {
      fx.cleanup();
    }
  });
});

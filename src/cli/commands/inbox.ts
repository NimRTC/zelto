// `zelto inbox` — 待签字队列，以及交互式批准/拒签。
//
// 从 gate-sign.ts 拆出来（文件大小棘轮：存量巨文件只许变小）。
// 拆的时机不是随意的：inbox 是**签字的第三个入口**，另两个是
// `sign --approve` 与 `sign --review`。三个入口必须过同一份闸门（D-48）,
// 放在一起才看得出它们是不是真的一致。

import { createInterface } from 'node:readline';
import { SignManager } from '../../core/gate/sign.js';
import { renderSignApprovalBlockers } from '../../core/sign-review/approval-gate.js';
import { evaluateSignApproval } from '../sign-review/approval.js';
import { events, register, store, ZELTO_DIR } from './shared.js';

register('inbox', async (args) => {
  const signManager = new SignManager(ZELTO_DIR, events, store);
  const pending = await signManager.list('pending');

  // 非交互（`--list`、非 TTY、被脚本调用）→ 只列，不问。
  if (args.includes('--list') || !process.stdout.isTTY) {
    if (pending.length === 0) {
      console.log('Inbox is empty. Nothing pending.');
      return 0;
    }
    console.log('Inbox — Pending Sign Requests:');
    console.log('');
    for (const req of pending) {
      console.log(`  [${req.id}]`);
      console.log(`    Slice:    ${req.sliceId}`);
      console.log(`    Requested: ${req.requestedAt}`);
      console.log(`    By:        ${req.requestedBy}`);
      console.log(`    Action:    zelto sign ${req.sliceId} --approve | --reject`);
      console.log('');
    }
    console.log(`${pending.length} pending request(s).`);
    return 0;
  }

  if (pending.length === 0) {
    console.log('📋 Inbox is empty. Nothing pending.');
    return 0;
  }

  console.log('📋 Inbox — Pending Sign Requests:');
  console.log('');
  for (let i = 0; i < pending.length; i++) {
    const req = pending[i];
    console.log(`  ${i + 1}. [${req.sliceId}] — requested ${req.requestedAt.slice(0, 10)}`);
  }
  console.log('');
  console.log('Enter number to review, or q to quit.');

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => {
    rl.question('> ', resolve);
  });
  rl.close();

  const idx = Number.parseInt(answer, 10) - 1;
  if (Number.isNaN(idx) || idx < 0 || idx >= pending.length) {
    if (answer === 'q' || answer === 'Q') {
      console.log('Bye.');
      return 0;
    }
    console.log('Invalid selection.');
    return 1;
  }

  const req = pending[idx];
  console.log('');
  console.log(`  Slice:    ${req.sliceId}`);
  console.log(`  Request:  ${req.requestedAt}`);
  console.log(`  By:       ${req.requestedBy}`);

  // ── 签字前确认闸门（D-48）────────────────────────────────────────────────
  //
  // inbox 原先问一句 `Approve? [Y/n]` 就直接签 —— 与 D-48 修掉的 --review
  // 后门是同一个形状：闸门装了，但有一条路绕过它。
  //
  // 这里**先渲染四项确认**，不通过的就不许签。这不是多问一次：
  // 原来那次 y/N 仍然在，只是在此之前先把人该看的东西摆出来。
  const gate = await evaluateSignApproval(req.sliceId);
  console.log('  签字前请确认四件事：');
  for (const check of [...gate.passed, ...gate.blockers]) {
    console.log(`  ${check.ok ? '✓' : '✗'} ${check.label} — ${check.evidence}`);
  }
  if (!gate.approvable) {
    console.error(renderSignApprovalBlockers(gate.blockers));
    return 1;
  }

  const rl2 = createInterface({ input: process.stdin, output: process.stdout });
  const decision = await new Promise<string>((resolve) => {
    // 默认 [y/N]：签字默认不签，与 `sign --review` 同一口径（原先这里回车即签）。
    rl2.question('  Approve? [y/N] ', resolve);
  });
  rl2.close();

  const reply = decision.trim().toLowerCase();
  if (reply === 'y' || reply === 'yes') {
    await signManager.approve(req.id, 'human', null);
    console.log(`  ✅ ${req.sliceId} approved`);
    // ADR-018: 签字只改状态。合并是显式动作 —— zelto merge <id>
    console.log(`  下一步：zelto merge ${req.sliceId}`);
  } else if (reply === 'n' || reply === 'no') {
    const rl3 = createInterface({ input: process.stdin, output: process.stdout });
    const comment = await new Promise<string>((resolve) => {
      rl3.question('  Rejection comment: ', resolve);
    });
    rl3.close();
    await signManager.reject(req.id, 'human', comment || null);
    console.log(`  ❌ ${req.sliceId} rejected`);
  } else {
    // 回车 = 不表态：既不是签，也不是拒（拒签要写理由，是正式动作）。
    console.log(`  · ${req.sliceId} unchanged`);
  }

  return 0;
});

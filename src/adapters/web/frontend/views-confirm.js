// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──

// ── ADR-147：网页动作的确认层 ─────────────────────────────────────────
//
// 合并与交付会**动主干**、打**不可变 tag** —— 误点的代价收不回来。
// 所以这两件事必须**两步**：先预览（只读），人看清了再点「确认」。
//
// 为什么自己写一个弹层而不用 `window.confirm`：
//   · `window.confirm` 只能显示**纯文本** —— 合并预览要显示
//     「哪几片、合到哪个分支、什么策略、会不会冲突」，那是一张**表**。
//   · `window.prompt` 只能收**一行** —— 理由要能写长（ADR-147 决策五）。
//   · 两个原生弹窗**串起来**用（先 confirm 再 prompt）会让人点三次，
//     而第三次点错就是真的合进主干了。
//
// 弹层是**一次性**的（DOM 里只有一份），用完即销。
//
// 2026-12-11：动作确认层改成了待办栏里的**就地详情**（见下方的
// openTodoDetail）—— 不再盖住页面、不再抢焦点、不会因为点到遮罩就消失。

// ── 待办栏里的就地详情（2026-12-11）──────────────────────────────────
//
// 待办行点开的预览 / 理由输入 / 确认按钮**不再做成弹层**：
// 弹层会盖住页面、抢焦点，还得靠遮罩/Esc 关掉（手一滑就没了）。
// 现在它们展开在固定栏里（#todo-detail），和待办本身待在一起：
// 不遮罩、不抢焦点、不会自己关 —— 想关就点 ✕。
//
// 保留 .modal-* 的类名只为复用样式（标题行 / 事实表 / 按钮行），
// 但不加 .modal-overlay，也不挂 aria-modal。

/** 当前展开在待办栏里的详情（同一时刻只有一个）。 */
var activeDetail = null;

/**
 * 在待办栏里就地展开一块详情。
 *
 * @param title 标题
 * @param body  内容节点（由调用方构造）
 * @param foot  底部按钮行（可为 null）
 * @returns 详情容器（外部要往里补内容时用）
 */
function openTodoDetail(title, body, foot) {
  if (!todoDetail) return null;
  clear(todoDetail);
  var box = el('div', 'modal todo-detail');
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', title);

  var head = el('div', 'modal-head');
  head.appendChild(el('h3', null, title));
  var x = el('button', 'modal-x', '✕');
  x.type = 'button';
  x.setAttribute('aria-label', '关闭');
  x.addEventListener('click', closeTodoDetail);
  head.appendChild(x);
  box.appendChild(head);

  var content = el('div', 'modal-body');
  content.appendChild(body);
  box.appendChild(content);

  if (foot) {
    const f = el('div', 'modal-foot');
    f.appendChild(foot);
    box.appendChild(f);
  }

  todoDetail.appendChild(box);
  activeDetail = box;
  // 让人能看到它展开了（栏可能滚在别处）。
  if (typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'nearest' });
  // 不加 focus trap，但**展开是有意图的**（人点了「合并…」「拉闸」）：
  // 里面若有输入框（拉闸理由 / 签字意见），直接聚焦它，省掉一串 Tab。
  // 只读预览（没有输入框）不聚焦任何东西。
  var firstInput = box.querySelector('textarea, input, select');
  if (firstInput && typeof firstInput.focus === 'function') firstInput.focus();
  return box;
}

/** 收起待办栏里的详情。 */
function closeTodoDetail() {
  if (!activeDetail) return;
  clear(todoDetail);
  activeDetail = null;
}

/**
 * 草稿处置的弹层 —— 确认 / 作废，**都要理由**（ADR-147 决策五）。
 *
 * 为什么理由必填：这两个都是**人做的决定**。
 * 没有理由，事后审计只能知道「有人点过」，不知道「为什么」。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function openDraftReasonModal(kind, id, action, title, btn, loc) {
  var isConfirm = action === 'confirm';
  var where = loc || currentLocation;

  var body = el('div');
  body.appendChild(
    el(
      'p',
      'modal-lead',
      isConfirm
        ? '确认这份' +
            draftKindLabel(kind) +
            '草稿 —— 确认后它是「人批准的出处」，下游代码都能追溯到这里。'
        : `作废这份${draftKindLabel(kind)}草稿 —— 作废是**终态**，之后不能再确认。`,
    ),
  );
  body.appendChild(el('p', 'muted small', `标识：${id}${title ? ` · ${title}` : ''}`));

  var label = el(
    'label',
    'modal-label',
    isConfirm ? '确认理由（批准的是什么）' : '作废理由（为什么不需要了）',
  );
  var input = el('textarea', 'modal-text');
  input.rows = 3;
  input.placeholder = isConfirm
    ? '例：范围已确认，验收标准可测'
    : '例：需求已由 req-xxxx 覆盖，不必重复实现';
  body.appendChild(label);
  body.appendChild(input);

  var errLine = el('p', 'modal-err');
  body.appendChild(errLine);

  var foot = el('div', 'modal-btns');
  var cancel = el('button', 'btn', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', closeTodoDetail);
  var ok = el(
    'button',
    `btn ${isConfirm ? 'ok' : 'bad'}`,
    isConfirm ? '✓ 确认这份草稿' : '✕ 作废这份草稿',
  );
  ok.type = 'button';
  foot.appendChild(cancel);
  foot.appendChild(ok);

  ok.addEventListener('click', async () => {
    var reason = input.value.trim();
    if (!reason) {
      errLine.textContent = '理由不能为空 —— 这是人做的决定，追溯链上要记这一笔。';
      input.focus();
      return;
    }
    ok.disabled = true;
    ok.textContent = isConfirm ? '确认中…' : '作废中…';
    errLine.textContent = '';

    var res = await apiPost(
      `/api/drafts/${encodeURIComponent(kind)}/${action}`,
      Object.assign({ id: id, reason: reason }, locBody(where)),
    );
    if (res.ok && res.body?.ok) {
      closeTodoDetail();
      showBanner('notice ok', `✅ ${res.body.reason || (isConfirm ? '已确认。' : '已作废。')}`);
      if (btn) {
        btn.disabled = false;
      }
      await render(currentView);
      return;
    }
    var msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
    errLine.textContent = msg;
    ok.disabled = false;
    ok.textContent = isConfirm ? '✓ 确认这份草稿' : '✕ 作废这份草稿';
  });

  openTodoDetail(isConfirm ? '确认草稿' : '作废草稿', body, foot);
}

/**
 * 合并预览弹层 —— **只读**，确认后才执行（ADR-147 决策二）。
 *
 * 预览里必须说清楚四件事：合哪几片、合到哪个分支、什么策略、会不会冲突。
 * 少了任何一件，人就是在**盲签**一次改主干的操作。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function openMergePreviewModal(sliceId, title, _btn, loc) {
  var where = loc || currentLocation;
  var body = el('div');
  body.appendChild(el('p', 'modal-lead', '正在算合并计划…'));

  openTodoDetail('合并预览', body, null);

  var res = await apiPost('/api/merge/preview', Object.assign({ ids: [sliceId] }, locBody(where)));
  if (!res.ok || !res.body?.ok) {
    const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
    clear(body);
    body.appendChild(el('p', 'notice bad', `预览失败：${msg}`));
    body.appendChild(
      el(
        'p',
        'muted small',
        '合并的前置条件由服务端判定（签字门、归属解析、产物是否在目标分支上）。' +
          '上面的原因就是它拒绝的理由。',
      ),
    );
    // ADR-158 决策八：预览失败也**按码呈现** —— 服务端在 409 里已经透传了
    // 结构化 refusals（码 + 归因 + 修法 + 一键修动作），别把它丢掉。
    // 之前这里只显示一行人话摘要：`worktree-dirty` 的人明明能一键暂存，
    // 却只能自己去敲 git。
    if (res.body?.refusals && res.body.refusals.length > 0) {
      body.appendChild(
        renderMergeRefusals(res.body.refusals, where, () =>
          openMergePreviewModal(sliceId, title, null, loc),
        ),
      );
    } else {
      // 没有结构化拒绝（比如归属解析的纯文本报错）—— 至少给一条能直接敲的
      // 重试命令，别让人对着「预览失败」四个字猜。
      const hint = el('div', 'refusal-remedy');
      hint.appendChild(el('span', 'muted small', '修法：'));
      hint.appendChild(el('code', null, `zelto merge ${sliceId} --dry-run`));
      body.appendChild(hint);
    }
    return;
  }

  const plan = res.body.plan || {};
  clear(body);
  body.appendChild(
    el('p', 'modal-lead', '下面是**将要**发生的合并。这一步只读 —— 不会改动任何 git 状态。'),
  );

  var facts = el('div', 'modal-facts');
  addFact(facts, '切片', (res.body.slices || plan.slices || [sliceId]).join('、'));
  addFact(
    facts,
    '合并目标',
    res.body.targetBranch ||
      plan.targetBranch ||
      res.body.targetLabel ||
      plan.targetLabel ||
      '（主仓当前分支）',
  );
  addFact(facts, '策略', res.body.strategy || plan.strategy || '—');
  addFact(facts, '阶段', String((plan.phases || []).length));
  body.appendChild(facts);

  if (title) body.appendChild(el('p', 'muted small', `标题：${title}`));

  var conflicts = plan.estimatedConflicts || [];
  if (conflicts.length > 0) {
    body.appendChild(
      el('p', 'modal-warn', `⚠️ 预估冲突（${conflicts.length}）：${conflicts.join('；')}`),
    );
  } else {
    body.appendChild(el('p', 'modal-ok', '没有预估到写集冲突。'));
  }

  var foot = el('div', 'modal-btns');
  var cancel = el('button', 'btn', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', closeTodoDetail);
  var ok = el('button', 'btn ok', '⚡ 确认合并');
  ok.type = 'button';
  foot.appendChild(cancel);
  foot.appendChild(ok);

  ok.addEventListener('click', async () => {
    ok.disabled = true;
    ok.textContent = '合并中…（可能要一会儿）';
    var run = await apiPost('/api/merge', Object.assign({ ids: [sliceId] }, locBody(where)));
    if (run.ok && run.body?.ok) {
      closeTodoDetail();
      showBanner('notice ok', `✅ ${run.body.reason || '合并完成。'}`);
      if (run.body.merged && run.body.merged.length > 0) {
        showBanner('notice', `已合入：${run.body.merged.join('、')}`);
      }
      await render(currentView);
      return;
    }
    var msg = (run.body && (run.body.error || run.body.reason)) || `HTTP ${run.status}`;
    var errLine = el('p', 'modal-err');
    errLine.textContent = msg;
    body.appendChild(errLine);
    if (run.body?.conflicts && run.body.conflicts.length > 0) {
      for (const c of run.body.conflicts) {
        body.appendChild(el('p', 'modal-err', `· ${c.sliceId}：${c.message || ''}`));
      }
    }
    // ADR-158 决策八：**按码呈现** —— 分色、分组、给一键修。
    //
    // 为什么不在这里解析人话：服务端给的是**结构化**的 `refusals`
    // （码 + 归因 + 修法 + 一键修动作）—— 前端照着摆出来就行。
    // 人话（`error`）只是摘要，不该是机器的输入。
    if (run.body?.refusals && run.body.refusals.length > 0) {
      body.appendChild(renderMergeRefusals(run.body.refusals, where));
    }
    // ZD-079：超时之后的**取证结论**（三态 + 证据 + 下一步）。
    if (run.body?.diagnosis) {
      body.appendChild(renderOperationDiagnosis(run.body.diagnosis));
    }
    ok.disabled = false;
    ok.textContent = '⚡ 确认合并';
  });

  // 预览已经算好了 —— 换成带按钮的底栏。
  // 就地详情没有遮罩层可找，直接挂进当前详情容器。
  if (activeDetail) {
    const oldFoot = activeDetail.querySelector('.modal-foot');
    if (oldFoot) oldFoot.parentNode.removeChild(oldFoot);
    const f = el('div', 'modal-foot');
    f.appendChild(foot);
    activeDetail.appendChild(f);
  }
}

/**
 * 按码渲染合并拒绝（ADR-158 决策八）。
 *
 * **前端不判断「谁该动手」** —— 服务端给的 `actor` 就是判据
 * （`core/merge/refusal.ts` 的归因表）。前端只负责按它**分色、分组、摆按钮**。
 *
 * 为什么这样分工：
 *   · `human` → 「该你动手」+ 修法按钮 —— 人能自己动手的；
 *   · `system` → 冲突文件清单 + diff 入口 —— 改代码才能过；
 *   · `none` → 不是错误，不该显示成红色。
 *
 * **前端不解析人话**：服务端给的是结构化的 `refusals`
 * （码 + 归因 + 修法 + 一键修动作）—— 照着摆出来就行。
 */
function renderMergeRefusals(refusals, where, onFixed) {
  var box = el('div', 'refusal-box');

  // 按归因分组 —— 顺序固定：**先人该动的**，再系统的。
  //
  // 为什么不是按服务端给的顺序：那是事件流顺序（时间），
  // 而人打开弹层时先看的是「**哪件要我动手**」。
  var order = ['human', 'system', 'none'];
  var groups = { human: [], system: [], none: [] };
  for (const r of refusals) {
    (groups[r.actor] || groups.system).push(r);
  }

  const labels = {
    human: '该你动手',
    system: '需要先解决',
    none: '不用管',
  };

  for (const actor of order) {
    const items = groups[actor];
    if (!items || items.length === 0) continue;

    const group = el('div', 'refusal-group');
    const head = el('div', 'refusal-head');
    // `none` 不是错误 —— 用中性色，别吓人。
    const tone =
      actor === 'human' ? 'live-stale' : actor === 'system' ? 'live-dead' : 'live-finished';
    head.appendChild(el('span', `badge ${tone}`, labels[actor]));
    head.appendChild(el('span', 'muted small', `（${items.length} 项）`));
    group.appendChild(head);

    for (const r of items) {
      group.appendChild(renderOneRefusal(r, where, onFixed));
    }
    box.appendChild(group);
  }

  return box;
}

/** 一条拒绝 —— 一行事实 + 可选的修法与一键修。 */
function renderOneRefusal(r, where, onFixed) {
  const row = el('div', 'refusal-row');

  // 码本身要**看得见** —— 它是契约的一部分，人报障时会说「码是 xxx」。
  const code = el('code', 'refusal-code', r.code);
  code.title = '原因码（契约的一部分）';
  row.appendChild(code);

  if (r.sliceId) {
    row.appendChild(el('span', 'refusal-slice', r.sliceId));
  }
  row.appendChild(el('span', 'refusal-msg', r.message || ''));

  // 冲突类的证据：哪些文件撞了 —— 人得知道去改哪儿。
  if (r.files && r.files.length > 0) {
    const files = el('div', 'refusal-files');
    for (const f of r.files.slice(0, 10)) {
      files.appendChild(el('code', null, f));
    }
    if (r.files.length > 10) {
      files.appendChild(el('span', 'muted small', `…（共 ${r.files.length} 个）`));
    }
    row.appendChild(files);
  }

  // 修法命令 —— 人能自己敲的那条。
  if (r.remedy) {
    const rem = el('div', 'refusal-remedy');
    rem.appendChild(el('span', 'muted small', '修法：'));
    rem.appendChild(el('code', null, r.remedy));
    row.appendChild(rem);
  }

  // 一键修 —— **只在服务端说该修时**才给。
  //
  // 服务端不给的有两种：一是不可逆且要走自己的闸门（签字），
  // 二是没有待办对象（没有待签请求时指不到具体的签字请求）。
  // 前端不自己判断「能不能一键修」—— 那会让两层各有一套判据。
  if (r.remedyAction && r.remedyAction.type === 'stash') {
    // 暂存要**按切片**发起 —— CLI 用切片来定位目标工作目录
    // （版本集成目录 vs 主仓），不能只靠目录路径。
    const stashIds = r.sliceId ? [r.sliceId] : [];
    if (stashIds.length > 0) {
      const fix = el('button', 'btn ok', '一键暂存改动');
      fix.type = 'button';
      fix.title = 'git stash —— 可逆（git stash pop 能撤销），所以不额外确认';
      fix.addEventListener('click', async () => {
        fix.disabled = true;
        fix.textContent = '暂存中…';
        const res = await apiPost(
          '/api/merge/stash',
          Object.assign({ ids: stashIds }, locBody(where)),
        );
        if (res.ok && res.body?.ok) {
          closeTodoDetail();
          showBanner('notice ok', `✅ ${res.body.reason || '已暂存挡路的改动。'}`);
          await render(currentView);
          // 预览里的一键修：暂存完**直接重算预览**，别让人再点一遍。
          if (typeof onFixed === 'function') onFixed();
          return;
        }
        const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
        showBanner('notice bad', `暂存失败：${msg}`);
        fix.disabled = false;
        fix.textContent = '一键暂存改动';
      });
      row.appendChild(fix);
    }
  }

  return row;
}

/**
 * 渲染**超时之后的取证结论**（ZD-079）。
 *
 * 超时不是「失败」也不是「成功」，是「**不知道**」——
 * 而「不知道」必须变成一个**三态结论 + 证据 + 下一步**：
 *
 * | 结论 | 含义 | 人该做什么 |
 * |---|---|---|
 * | `completed` | 已经做完了 | 收尾，**别重跑** |
 * | `partial` | 做了一半 | 按清单收尾，**别重跑** |
 * | `not-started` | 根本没动过 | 排查为什么卡，可以重跑 |
 * | `unknown` | 查不出来 | 只能人查 |
 *
 * **为什么值得单独渲染**：笼统一句「可能已经执行了一部分」会把一个
 * **已经成功**的交付说成「不确定的半成品」——
 * 人被这句话吓住：不敢重试（怕合两次）、不敢收尾、不敢确认 ——
 * 最坏的结果是这一版白跑（v9 实测）。
 *
 * **前端不判断结论**：服务端给的是结构化的 `diagnosis`
 * （码 + 三态 + 归因 + 证据 + 下一步）—— 前端照着摆出来。
 */
function renderOperationDiagnosis(diag) {
  var box = el('div', 'refusal-box');
  var code;
  var ev;
  var rem;

  // 三态 → 人话 + 颜色。
  //
  // `completed` 用**绿**（那是好消息，别做成红色）；
  // `partial` 用**黄**（要人收尾）；
  // `not-started` 用中性（可以重跑，不危险）；
  // `unknown` 用红（真的不知道 —— 别装作没事）。
  var states = {
    completed: { label: '已经做完了', tone: 'live-finished' },
    partial: { label: '做了一半', tone: 'live-stale' },
    'not-started': { label: '没有开始', tone: 'live-finished' },
    unknown: { label: '查不出来', tone: 'live-dead' },
  };
  var st = states[diag.outcome] || { label: diag.outcome || '未知', tone: 'live-dead' };

  var head = el('div', 'refusal-head');
  head.appendChild(el('span', `badge ${st.tone}`, st.label));
  // 码本身要看得见 —— 它是契约的一部分（与 ADR-158 的拒绝码同一纪律）。
  if (diag.code) {
    code = el('code', 'refusal-code', diag.code);
    code.title = '原因码（契约的一部分）';
    head.appendChild(code);
  }
  box.appendChild(head);

  if (diag.message) {
    box.appendChild(el('p', 'refusal-msg', diag.message));
  }

  // 证据 —— 「为什么这么判」的**事实**。
  if (diag.evidence && diag.evidence.length > 0) {
    ev = el('div', 'refusal-files');
    for (const e of diag.evidence) {
      ev.appendChild(el('div', 'muted small', `· ${e}`));
    }
    box.appendChild(ev);
  }

  // 下一步 —— 人能自己敲的那些命令。
  if (diag.remedy && diag.remedy.length > 0) {
    rem = el('div', 'refusal-remedy');
    rem.appendChild(el('span', 'muted small', '下一步：'));
    for (const r of diag.remedy) {
      rem.appendChild(el('div', null, r));
    }
    box.appendChild(rem);
  }

  return box;
}

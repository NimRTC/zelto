// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──
// ── ADR-084：可接管的三个动作 ───────────────────────────────────────────
//
// 共同纪律：调用的是**服务端已有的 core 实现**，前端不重写任何判定。
// 前端只负责收集输入、发请求、把结果说清楚。

/**
 * **拒签** —— 签字卡片上「确认签字」旁边的第二个按钮。
 *
 * 为什么驾驶舱要能拒签：签字队列是「人在被交还控制权的那一刻」看的页面。
 * 只能签不能拒，就等于把人赶回终端 —— 驾驶舱在最该起作用的时候失效。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function doReject(sliceId, btn) {
  btn.disabled = true;
  btn.textContent = '拒签中…';

  const reqs = await apiGet(`/api/sign-requests?status=pending${locQuery(currentLocation)}`);
  const req = reqs.find((r) => r.sliceId === sliceId);
  if (!req) {
    showBanner('notice bad', '找不到这条切片的待签字请求。');
    btn.disabled = false;
    btn.textContent = '拒签';
    return;
  }

  const comment = window.prompt('拒签理由（可留空）：') || null;
  const res = await apiPost(
    `/api/sign-requests/${encodeURIComponent(req.id)}/reject`,
    Object.assign({ comment: comment }, locBody(currentLocation)),
  );
  if (res.ok && res.body?.ok) {
    await render('signs');
    showBanner('notice ok', `⛔ 已拒签${comment ? `：${comment}` : '。'}`);
    return;
  }
  const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
  showBanner('notice bad', `拒签失败：${msg}`);
  btn.disabled = false;
  btn.textContent = '拒签';
}

/**
 * **退回重跑 / 退回上游**（ADR-094 §5.1）—— 签字卡片上的两个按钮。
 *
 * 为什么驾驶舱要能「退回」而不只是「签 / 拒」：
 * 「不批准」有三档，各回不同的状态：
 *
 *   | 动作 | 切片回到 | 意思 |
 *   |---|---|---|
 *   | 退回重跑 | `frozen` | 方向对，代码有问题 → 带着意见重跑 |
 *   | 退回上游 | `draft` | 方向不对 → 规格要改，改完重新冻结 |
 *   | 拒签 | `abandoned` | 整片作废 |
 *
 * 只给「签 / 拒」两个按钮时，人遇到「方向不对但代码没错」只能选拒签
 * —— 把一片不该作废的片作废掉 —— 或者切回终端。
 * 驾驶舱在最该起作用的时候失效。
 *
 * **意见是强制的**：不给意见就让人重跑 = 人自己也不清楚要改什么，
 * 重跑必然白跑（agent 拿到的信息与上一轮完全等价）。
 * 前端也拦一道（空意见不发请求），但**服务端同样强制** ——
 * 前端拦是省一次往返，不是判据。
 *
 * @param mode 'revise' = 退回重跑；'return' = 退回上游
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function doSendBack(sliceId, btn, mode, label) {
  const reqs = await apiGet(`/api/sign-requests?status=pending${locQuery(currentLocation)}`);
  let req = reqs.find((r) => r.sliceId === sliceId);
  if (!req) {
    // 已批准也能退（ADR-094 D11）—— 「签了字又发现方向不对」才是最该退的。
    const approved = await apiGet(`/api/sign-requests?status=approved${locQuery(currentLocation)}`);
    req = approved.find((r) => r.sliceId === sliceId);
  }
  if (!req) {
    showBanner('notice bad', '找不到这条切片的可退签字请求（待签或已批准都没有）。');
    return;
  }

  const promptText =
    mode === 'revise'
      ? '要改什么？（规格不动，带着这条意见重跑）'
      : '方向哪里不对？（片会回到 draft，规格可以改了）';
  const comment = window.prompt(promptText);
  if (comment === null) return; // 人取消了 —— 不当成空意见
  if (!comment.trim()) {
    showBanner('notice bad', `${label}必须带意见 —— 没有意见，重跑必然白跑。`);
    return;
  }

  btn.disabled = true;
  btn.textContent = `${label}中…`;

  const res = await apiPost(
    `/api/sign-requests/${encodeURIComponent(req.id)}/${mode}`,
    Object.assign({ comment: comment.trim() }, locBody(currentLocation)),
  );
  if (res.ok && res.body?.ok) {
    await render(currentView);
    showBanner('notice ok', `↩️ 已${label}。`);
    // 「批准被连带作废」这件事**必须明说** —— 不能悄悄做。
    if (res.body.revokedApproval) {
      showBanner('notice bad', '⚠️ 此前的批准已被作废 —— 否则它仍可被合并。');
    }
    if (res.body.nextStep) showBanner('notice', res.body.nextStep);
    return;
  }
  const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
  showBanner('notice bad', `${label}失败：${msg}`);
  btn.disabled = false;
  btn.textContent = `${label}…`;
}

/**
 * **回答 agent 的提问** —— 切片详情页里的一个输入框。
 *
 * 答案是否自动续跑由服务端裁决（ADR-183）：有可续会话的问题，服务端起一个
 * 脱离本进程的 `zelto answer <qid> "<text>"`（detached，判定不分叉 C3），
 * 答案由那个续跑进程一并落盘；没有可续会话的只记录答案。
 *
 * **必须带被回答那一条的 `questionId`** —— 一片有多个待答问题时，
 * 服务端按 qid 精确找，不带就答不了（ADR-183 缺陷 #1）。
 */
async function doAnswer(sliceId, questionId, input, btn) {
  const text = input.value.trim();
  if (!text) {
    showBanner('notice bad', '答案为空。');
    return;
  }
  btn.disabled = true;
  btn.textContent = '提交中…';

  const res = await apiPost(
    `/api/slices/${encodeURIComponent(sliceId)}/answer`,
    Object.assign(
      {
        answer: text,
        questionId: questionId,
      },
      locBody(currentLocation),
    ),
  );
  if (res.ok && res.body?.ok) {
    input.value = '';
    showBanner('notice ok', '✅ 答案已记录。');
    showBanner('notice', res.body.nextStep || '');
    await render(currentView);
    return;
  }
  const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
  showBanner('notice bad', `提交答案失败：${msg}`);
  btn.disabled = false;
  btn.textContent = '提交答案';
}

/**
 * 提问卡片 —— 带类型徽标、候选选项、恢复状态。
 *
 * 为什么要把 `type` / `options` 显示出来：
 *
 *  - **type**（`spec_gap` / `choice` / `blocker`）决定这件事**急不急** ——
 *    `blocker` 意味着 agent 已经卡住等这句话，
 *    而 `spec_gap` 可能只是一条记录。人分不出这个区别，
 *    就会把所有提问当成同一优先级 —— 那样「该先答哪个」又变成了人猜。
 *  - **options** 是 agent 给的**候选答案** ——
 *    只给一个空输入框，等于要人凭空想起有哪些可能。
 *    点一下就答，是最省步数的路径。
 *
 * 选候选项**不自动提交** —— 先填进输入框，让人确认/改写再发。
 * 直接一点就提交 = 人还没看清就把答案交出去了。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function renderQuestionBox(sliceId, q) {
  const box = el('div', 'notice question-box');

  // ── 头部：类型 + 状态 ──
  const head = el('div', 'q-head');
  head.appendChild(el('span', `q-type ${q.type || 'unknown'}`, questionTypeLabel(q.type)));
  if (q.severity) {
    head.appendChild(
      el('span', `q-sev ${q.severity}`, q.severity === 'blocking' ? '阻塞中' : '不阻塞'),
    );
  }
  head.appendChild(
    el('span', 'muted small', `问于 ${q.askedAt ? new Date(q.askedAt).toLocaleString() : '—'}`),
  );
  // 恢复状态 —— 答完之后能不能接着聊，靠的是会话 id 在不在。
  head.appendChild(
    el('span', 'muted small', q.agentSessionId ? '可恢复会话' : '无会话可恢复（只能记录答案）'),
  );
  box.appendChild(head);

  box.appendChild(el('div', 'q-text', q.question || q.text || q.prompt || '(问题内容为空)'));

  // ── 候选答案 ──
  const options = Array.isArray(q.options) ? q.options : [];
  if (options.length > 0) {
    const opts = el('div', 'q-options');
    for (const opt of options) {
      const chip = el('button', 'q-option', opt);
      chip.type = 'button';
      chip.title = '点一下填进输入框（确认后再提交）';
      chip.addEventListener('click', () => {
        const input = box.querySelector('.answer-input');
        if (input) {
          input.value = opt;
          input.focus();
        }
      });
      opts.appendChild(chip);
    }
    box.appendChild(opts);
  }

  // ── 回答 ──
  const row = el('div', 'answer-row');
  const input = el('input', 'answer-input');
  input.type = 'text';
  input.placeholder = '你的回答…';
  const send = el('button', 'btn', '提交答案');
  send.addEventListener('click', () => {
    // 带被点击卡片的问题 id —— 一片多个待答问题时服务端按它精确定位。
    doAnswer(sliceId, q.id, input, send);
  });
  row.appendChild(input);
  row.appendChild(send);
  box.appendChild(row);

  return box;
}

/** 提问类型 → 中文标签。 */
function questionTypeLabel(type) {
  const map = {
    spec_gap: '规格缺口',
    choice: '选择题',
    blocker: '阻塞',
  };
  return map[type] || type || '提问';
}

// ── ADR-086：油门（冻结 / 门禁 / 开跑 / 续跑）───────────────────────────
//
// 共同纪律（ADR-084 §2 / ADR-086 §1）：
// **前端不重写任何判定** —— 按钮只负责发请求、只负责把服务端回来的话显示出来。
// 「能不能做」「为什么不能做」全部由服务端的 core 编排决定。
//
// 前端**能**做的唯一一件事是「按状态把不该点的按钮置灰」——
// 那不是判定，那是把服务端一定会拒绝的动作提前说清楚，省人一次等待。

/**
 * 按切片状态渲染四个油门按钮。
 *
 * 置灰规则与服务端 core 的准入规则一一对应（ADR-086 §2）：
 *   - 冻结：draft / clarifying 可冻结；frozen 可「重新冻结」（改规格后）
 *   - 门禁：frozen 才能验（门禁要验的是「冻结基线上的产物」）
 *   - 开跑：frozen / completed 可跑
 *   - 续跑：只有停机片才需要续跑
 *
 * **置灰只是提示，不是门** —— 服务端照样会拒。前端猜错了也只是
 * 「按钮亮着但点了被拒」，反过来（该亮的没亮）才是真问题，
 * 所以规则宁可保守。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function renderThrottleButtons(row, sliceId, slice, summary) {
  clear(row);
  const state = slice.state;
  const stalled = !!summary?.stalled;

  // ── 冻结 ────────────────────────────────────────────────────────────
  if (state === 'draft' || state === 'clarifying') {
    const b = el('button', 'btn', '❄ 冻结规格');
    b.addEventListener('click', () => {
      doFreeze(sliceId, b, false);
    });
    row.appendChild(b);
  } else if (state === 'frozen') {
    // 已冻结 —— 「重新冻结」是改规格后的正常路径（最常见是扩写集）。
    // 不给这个路径，那个切片就永久卡住（规格改了、哈希对不上、又冻不了）。
    const b = el('button', 'btn', '❄ 重新冻结');
    b.addEventListener('click', () => {
      doFreeze(sliceId, b, true);
    });
    row.appendChild(b);
  }

  // ── 门禁 ────────────────────────────────────────────────────────────
  if (state === 'frozen') {
    const b = el('button', 'btn', '🛡 跑门禁');
    b.addEventListener('click', () => {
      doGate(sliceId, b);
    });
    row.appendChild(b);
  }

  // ── 开跑 ────────────────────────────────────────────────────────────
  if (state === 'frozen' || state === 'completed') {
    const b = el('button', 'btn ok', '▶ 开跑');
    b.addEventListener('click', () => {
      doRun(sliceId, b);
    });
    row.appendChild(b);
  }

  // ── 续跑 ────────────────────────────────────────────────────────────
  // `agent_question` 停机（ADR-183 缺陷 #3）不渲染「续跑」：resume 不回答
  // 问题，只把切片退回 frozen、清掉停机分类，之后没有任何 UI 路径能续上
  // 那个会话。提问片的主动作是上面的回答入口（问题卡片），不是续跑。
  if (stalled && summary?.stallClass !== 'agent_question') {
    const b = el('button', 'btn', '↻ 续跑');
    b.addEventListener('click', () => {
      doResume(sliceId, b);
    });
    row.appendChild(b);
  }

  // 一个按钮都不该出现时，说清为什么 —— 否则人以为驾驶舱坏了。
  if (row.childNodes.length === 0) {
    row.appendChild(
      el(
        'span',
        'muted',
        `当前状态（${state}）下没有可执行的动作 —— 动作按状态开放，不摆不能用的按钮。`,
      ),
    );
  }
}

/**
 * 详情页的「状态 / 活性 / 进度 / 花费」小块。
 *
 * 与列表页同源（服务端算一次，前端不另猜）——
 * liveness / progressLine / elapsedMs 全是服务端读的现场。
 */
function renderLiveBox(box, summary) {
  // 先画到离屏容器，内容没变就不换 DOM（2026-12-14）。
  //
  // 病灶：详情页每 3 秒轮询一次，这里无条件 clear + 重建。
  // 重建会丢掉文本选择、让正在看的数字闪一下 —— 而绝大多数轮询是「没变」的。
  // 与 main 的轮询（refreshSilently）、待办栏（updateTodoPanel）同一条判据：
  // 同样的数据就该是同样的文本，文本一样就什么都不做。
  const next = document.createElement('div');
  paintLiveBox(next, summary);
  if (next.textContent === box.textContent) return;
  clear(box);
  while (next.firstChild) box.appendChild(next.firstChild);
}

function paintLiveBox(box, summary) {
  if (!summary) return;
  const row = el('div', 'check');
  row.appendChild(el('span', 'label', '状态'));
  row.appendChild(el('span', null, summary.state));
  // 停机是独立于 state 的事实（ADR-047）：state 回到 frozen 可重跑，
  // stall 仍记着上次跑挂了。详情页要说出来，否则「frozen」会被读成「没跑过」。
  if (summary.stalled) {
    row.appendChild(document.createTextNode(' '));
    const w = el('span', 'badge live-stale', '⚠ 停机');
    w.title = `上次运行被停机（${summary.stallClass || '原因未分类'}）—— 可重跑 / 续跑`;
    row.appendChild(w);
  }
  // liveBadge / costCell / progressCell 返回的是**节点**，不是文本 ——
  // 必须 appendChild。传给 el() 的 text 会被 String() 成 "[object HTMLSpanElement]"
  // （2026-11-19 实测：详情页那一块真的显示了这串东西）。
  row.appendChild(liveBadge(summary));
  box.appendChild(row);

  if (summary.state === 'running') {
    const prog = progressCell(summary);
    if (prog) {
      const r2 = el('div', 'check');
      r2.appendChild(el('span', 'label', '进度'));
      r2.appendChild(prog);
      box.appendChild(r2);
    }
  }

  const cost = el('div', 'check');
  cost.appendChild(el('span', 'label', '花费'));
  cost.appendChild(costCell(summary));
  box.appendChild(cost);
}

/**
 * 详情页的小轮询 —— 只刷新那一小块，不动页面其余部分。
 *
 * 为什么不复用全局轮询：全局轮询在详情页是停用的（免得刷掉人正在看的内容）。
 * 但「点了开跑然后盯着看」正是驾驶舱最有用的场景 ——
 * 人盯着一个不动的页面会怀疑 agent 卡死（本可避免的焦虑）。
 *
 * 轮询失败**保留旧内容** —— 一次抖动不该把现场清空。
 */
let detailPollTimer = null;
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function startDetailPolling(sliceId, box) {
  stopDetailPolling();
  detailPollTimer = setInterval(() => {
    apiGet(`/api/slices/${encodeURIComponent(sliceId)}${locQuery(currentLocation)}`)
      .then((d) => {
        renderLiveBox(box, d.summary);
        noteConnected();
      })
      .catch((err) => {
        if (isConnectionError(err)) noteDisconnected(err);
      });
  }, 3000);
}
function stopDetailPolling() {
  if (detailPollTimer) {
    clearInterval(detailPollTimer);
    detailPollTimer = null;
  }
}

/**
 * **冻结** —— 把规格钉成基线。
 *
 * 与 CLI zelto freeze 同一份编排（服务端 core/lifecycle/freeze.ts）。
 */
async function doFreeze(sliceId, btn, refreeze, loc) {
  btn.disabled = true;
  btn.textContent = refreeze ? '重新冻结中…' : '冻结中…';
  const res = await apiPost(
    `/api/slices/${encodeURIComponent(sliceId)}/freeze`,
    Object.assign(refreeze ? { refreeze: true } : {}, locBody(loc || currentLocation)),
  );
  if (res.ok && res.body?.ok) {
    showBanner('notice ok', `✅ ${res.body.reason || '已冻结'}`);
    // 详情页 → 刷新详情；待办列表 → 刷新列表（别把人甩进详情页）。
    if (inDetail) await showSliceDetail(sliceId);
    else await render(currentView);
    return;
  }
  showFreezeFailure(res, btn, refreeze);
}

/** 冻结失败时把「哪条写集被挡了」说出来 —— 那是人能直接动手的地方。 */
function showFreezeFailure(res, btn, refreeze) {
  const body = res.body || {};
  const details = body.details || [];
  const advisories = body.advisories || [];
  const msg = body.error || body.reason || `HTTP ${res.status}`;
  showBanner('notice bad', `❌ ${msg}`);
  for (const d of details) showBanner('notice bad', `· ${d}`);
  for (const a of advisories) showBanner('notice', `· ${a}`);
  btn.disabled = false;
  btn.textContent = refreeze ? '❄ 重新冻结' : '❄ 冻结规格';
}

/**
 * **门禁** —— 验冻结基线上的产物。
 *
 * 与 CLI zelto gate 同一份编排（服务端 core/lifecycle/gate.ts）。
 */
async function doGate(sliceId, btn) {
  btn.disabled = true;
  btn.textContent = '门禁运行中…';
  const res = await apiPost(
    `/api/slices/${encodeURIComponent(sliceId)}/gate`,
    locBody(currentLocation),
  );
  if (res.ok && res.body?.ok) {
    showBanner('notice ok', `✅ ${res.body.reason || '门禁通过'}`);
    const facts = res.body.facts || {};
    if (facts.signRequestId) {
      showBanner('notice', '已发出签字请求 —— 去「待签字」页签逐片确认。');
    }
    await showSliceDetail(sliceId);
    return;
  }
  const body = res.body || {};
  const msg = body.error || body.reason || `HTTP ${res.status}`;
  showBanner('notice bad', `❌ ${msg}`);
  for (const d of body.details || []) showBanner('notice bad', `· ${d}`);
  btn.disabled = false;
  btn.textContent = '🛡 跑门禁';
}

/**
 * **开跑** —— 起一个后台 agent（fire-and-forget）。
 *
 * 关键：**HTTP 请求不挂着 agent 会话**（ADR-086 §3）。
 * 服务端拉起独立的监督进程（zelto run --detach），
 * 请求立刻返回，进度在详情页那块小面板上自己更新。
 */
async function doRun(sliceId, btn, loc) {
  btn.disabled = true;
  btn.textContent = '起跑中…';
  const res = await apiPost(
    `/api/slices/${encodeURIComponent(sliceId)}/run`,
    locBody(loc || currentLocation),
  );
  if (res.ok && res.body?.ok) {
    showBanner('notice ok', `🚀 ${res.body.reason || '已在后台起跑'}`);
    if (res.body.nextStep) showBanner('notice', res.body.nextStep);
    // 详情页 → 刷新详情；待办列表 → 刷新列表。
    if (inDetail) await showSliceDetail(sliceId);
    else await render(currentView);
    return;
  }
  const body = res.body || {};
  const msg = body.error || body.reason || `HTTP ${res.status}`;
  showBanner('notice bad', `❌ 起跑失败：${msg}`);
  btn.disabled = false;
  btn.textContent = '▶ 开跑';
}

/**
 * **续跑** —— 恢复一片停机的切片。
 *
 * 三个选项对应 CLI 的三个旗标。这里用 confirm 一次问清楚 ——
 * 「放弃」是不可逆的（abandoned 是终态），不该由一个误点的按钮决定。
 */
async function doResume(sliceId, btn, loc) {
  btn.disabled = true;
  const choice = window.confirm(
    '续跑这片停机的切片：\n\n' +
      '确定 = 恢复以便重跑（保留停机记录）\n' +
      '取消 = 放弃这片（不可逆）\n\n' +
      '想「只标记已解决、不重跑」请用终端：zelto resume ' +
      sliceId +
      ' --skip',
  );
  if (choice === null) {
    btn.disabled = false;
    btn.textContent = '↻ 续跑';
    return;
  }
  const res = await apiPost(
    `/api/slices/${encodeURIComponent(sliceId)}/resume`,
    Object.assign(choice ? {} : { abandon: true }, locBody(loc || currentLocation)),
  );
  if (res.ok && res.body?.ok) {
    showBanner('notice ok', `✅ ${res.body.reason || '已恢复'}`);
    for (const a of res.body.advisories || []) showBanner('notice', `· ${a}`);
    // 已经在详情页 → 回到详情刷新；不在（从待办列表点的）→ 刷新列表。
    //
    // 为什么要分两种：从待办列表点「续跑」，却把人**甩进**详情页 ——
    // 那是把「做一件事」变成「换了个页面」，人做完还得自己找回来。
    if (inDetail) await showSliceDetail(sliceId);
    else await render(currentView);
    return;
  }
  const body = res.body || {};
  const msg = body.error || body.reason || `HTTP ${res.status}`;
  showBanner('notice bad', `❌ 续跑失败：${msg}`);
  btn.disabled = false;
  btn.textContent = '↻ 续跑';
}

/**
 * **重置重试预算** —— 对应 `zelto resume <id> --reset-retry`。
 *
 * 只清 `stall.autoResolved`，不重跑、不推进状态。
 * 预算清零后「自动恢复过」这条待办自然消失（它的判据就是预算耗尽）。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function doResetRetry(sliceId, btn, loc) {
  btn.disabled = true;
  const res = await apiPost(
    `/api/slices/${encodeURIComponent(sliceId)}/resume`,
    Object.assign({ resetRetry: true }, locBody(loc || currentLocation)),
  );
  if (res.ok && res.body?.ok) {
    showBanner('notice ok', `✅ ${res.body.reason || '重试预算已重置'}`);
    if (inDetail) await showSliceDetail(sliceId);
    else await render(currentView);
    return;
  }
  const body = res.body || {};
  const msg = body.error || body.reason || `HTTP ${res.status}`;
  showBanner('notice bad', `❌ 重置失败：${msg}`);
  btn.disabled = false;
}

/**
 * **拉闸** —— 顶栏按钮（ADR-084）。
 *
 * 拉闸是**刹车**：把控制权从 agent 手里收回来。
 *
 * 驾驶舱现在刹车油门都有（ADR-086 补上了 freeze / gate / run / resume），
 * 但**拉闸的语义没变** —— 它只交回控制权，不推进任何东西。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function doHalt(btn) {
  // 拉闸理由要能写长（ADR-147 决策五的同一理由）—— 用现成的
  // 就地详情 + textarea，不再用只能收一行的 window.prompt。
  const body = el('div');
  body.appendChild(
    el('p', 'modal-lead', '拉闸会暂停当前批次，把控制权交回给你。理由会记进事件流，事后能查。'),
  );
  const input = el('textarea', 'modal-reason');
  input.rows = 3;
  input.value = '人工拉闸';
  input.setAttribute('aria-label', '拉闸理由');
  body.appendChild(input);
  const foot = el('div', 'modal-btns');
  const cancel = el('button', 'btn', '取消');
  cancel.type = 'button';
  const confirm = el('button', 'btn bad', '确认拉闸');
  confirm.type = 'button';
  foot.appendChild(cancel);
  foot.appendChild(confirm);

  await new Promise((resolve) => {
    const finish = (value) => {
      document.removeEventListener('keydown', onEsc);
      closeTodoDetail();
      resolve(value);
    };
    // 取消按钮、点 X 都走 closeTodoDetail；Esc 是键盘用户的「取消」
    // （全局 Esc 处理器会关面板，但这里还要把 promise 收尾，否则一直悬着）。
    const onEsc = (ev) => {
      if (ev.key === 'Escape') finish(null);
    };
    document.addEventListener('keydown', onEsc);
    cancel.addEventListener('click', () => finish(null));
    confirm.addEventListener('click', () => finish(input.value.trim() || '人工拉闸'));
    openTodoDetail('拉闸', body, foot);
  }).then((reason) => {
    if (reason === null) return;
    return performHalt(btn, reason);
  });
}

async function performHalt(btn, reason) {
  btn.disabled = true;
  const res = await apiPost('/api/halt', { scope: 'all', reason: reason });
  if (res.ok && res.body?.ok) {
    showBanner('notice ok', '⏸ 已拉闸 —— 批次暂停，控制权交回给你。');
    showBanner('notice', '处理完现场后：zelto halt --clear 解除暂停。');
    await render(currentView);
    return;
  }
  const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
  showBanner('notice bad', `拉闸失败：${msg}`);
  btn.disabled = false;
}

/**
 * 在主区域**上方**追加一条横幅。
 *
 * 为什么单独一个容器而不是插进主区域：
 * 主区域每 5 秒被轮询刷新清空一次 —— 插进去的提示活不过一轮。
 * 横幅容器在主区域外面，轮询碰不到它。
 *
 * 为什么是**追加**而不是「先清空再放」：
 * 一次签字要显示两条（已签字 + 签字不等于合并），
 * 清空式的写法会让后一条把前一条冲掉 —— 实测只剩最后一条。
 */
function showBanner(className, text) {
  const banner = document.getElementById('banner');
  banner.appendChild(el('p', className, text));
  // 固定定位的横幅一直在屏幕上，不清掉就会永远挂着旧结果：
  // 失败/提醒留 10 秒（要读得完），成功留 6 秒。
  // 之后再出现新提示会重新计时；切视图（clearBanner）也会立即清掉。
  clearTimeout(bannerTimer);
  const ms = /bad|warn/.test(className) ? 10_000 : 6_000;
  bannerTimer = setTimeout(() => {
    while (banner.firstChild) banner.removeChild(banner.firstChild);
  }, ms);
}

/** 清空横幅 —— 用户主动切换视图时调用（轮询刷新不清，否则提示活不过一轮）。 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function clearBanner() {
  clearTimeout(bannerTimer);
  clear(document.getElementById('banner'));
}

/** 动作结果横幅自动消失的计时器。 */
let bannerTimer = null;

// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function showSliceDetail(id, forSign, loc) {
  // 详情页也是异步渲染 —— 快速点两个切片行会有同样的竞态。
  // 领一个代号，把正在飞的 render 作废（否则详情页画完了，
  // 又被一个慢的列表渲染盖掉）。
  const myToken = ++renderToken;
  const isCurrent = () => myToken === renderToken;

  clear(main);
  inDetail = true;
  currentSliceId = id;
  // ADR-112：记住这个详情页看的是哪个根 —— 轮询、签字、门禁都落回同一个根
  currentLocation = loc?.scope
    ? { scope: loc.scope, label: loc.label || null }
    : { scope: 'root', label: null };
  writeHash();
  const back = el('button', 'back', '← 返回');
  back.addEventListener('click', () => {
    stopDetailPolling();
    render(currentView);
  });
  main.appendChild(back);

  let d;
  let planIndexForDetail = null;
  // 渐进渲染：详情与规格先画，plan-coverage（最慢）到位后补产物证据行。
  // 计划索引拿不到就不显示那一行（不编）—— 与原来的 try/catch 同语义。
  const planCoverageP = apiGet('/api/plan-coverage').catch(() => null);
  const [detailResult, specResult] = await Promise.all([
    apiGet(`/api/slices/${encodeURIComponent(id)}${locQuery(currentLocation)}`)
      .then((v) => ({ ok: true, v: v }))
      .catch((err) => ({ ok: false, err: err })),
    apiGet(`/api/slices/${encodeURIComponent(id)}/spec${locQuery(currentLocation)}`)
      .then((v) => v)
      .catch(() => null),
  ]);
  if (!detailResult.ok) {
    if (!isCurrent()) return;
    main.appendChild(el('p', 'notice bad', `加载失败：${friendlyError(detailResult.err)}`));
    if (isConnectionError(detailResult.err)) noteDisconnected(detailResult.err);
    return;
  }
  // 拿数据这段时间里人可能已经切走了 —— 别把旧切片的内容画出来。
  if (!isCurrent()) return;
  d = detailResult.v;
  const slice = d.slice;
  main.appendChild(el('h2', null, slice.title && slice.title !== id ? slice.title : id));

  // ADR-126：产物证据需要计划索引（所属版本分支从计划来）——
  // 渐进补位：先留空槽，plan-coverage 到位后填；拿不到就不显示（不编）。
  //
  // 2026-12-11：这段原来写了两遍（这里一个槽 + 下面又同步画一遍）——
  // 同步那遍执行时计划索引还没回来，恒为 null，是死代码；
  // 而且槽排在「所在根 / 分支证据」之前，顺序也不对。
  // 现在只有这一处，槽挪到分支证据之后。
  //
  // 2026-12-14：先用**记忆里的上一份**同步画出这一行（见 slowSlot 上方）——
  // 否则每次进详情页这一段都要空白等 4–42 秒，看起来像"内容后来才冒出来"。
  const artifactSlot = el('div');
  const paintArtifact = (pc) => {
    planIndexForDetail = pc ? buildPlanIndex(pc) : null;
    const next = document.createElement('div');
    if (planIndexForDetail?.[id]) {
      next.appendChild(artifactEvidenceLine(planIndexForDetail, id));
    }
    if (next.textContent === artifactSlot.textContent) return;
    clear(artifactSlot);
    while (next.firstChild) artifactSlot.appendChild(next.firstChild);
  };
  const rememberedCoverage = slowMemory.get('plan-coverage');
  if (rememberedCoverage) paintArtifact(rememberedCoverage);
  planCoverageP.then((pc) => {
    if (!isCurrent() || !pc) return;
    slowMemory.set('plan-coverage', pc);
    paintArtifact(pc);
  });
  // ADR-112：说清这片看的是哪个根 —— 同一个 id 可能在好几个根里都有副本
  if (d.summary?.scope) {
    const roots = (d.summary.roots || [])
      .map((r) => (r === 'root' ? '仓库根' : `版本目录 ${r}`))
      .join('、');
    main.appendChild(
      el(
        'p',
        'muted small',
        '所在根：' +
          rootName(d.summary.scope, d.summary.label) +
          (roots ? ` · 这片在以下根有记录：${roots}` : ''),
      ),
    );
  }

  // ADR-114：分支证据 —— 「completed」是不是在版本分支里完成的
  if (d.summary) {
    const bLine = el('p', 'small');
    bLine.appendChild(el('span', null, '分支证据：'));
    bLine.appendChild(branchCell(d.summary));
    if (d.summary.onBranch === false) {
      bLine.appendChild(
        el(
          'span',
          'muted small',
          ' 状态文件 .zelto/slices/' +
            id +
            '.json 未提交进所属分支（.zelto/ 在 .gitignore 里）' +
            ' —— 这项恒为「仅在盘上」不是缺陷；产物证据见下一行。',
        ),
      );
    }
    main.appendChild(bLine);
  }
  // ADR-126：产物证据的落点（由上面的 planCoverageP 补位）
  main.appendChild(artifactSlot);

  // ── ADR-086：油门 ────────────────────────────────────────────────────
  //
  // 驾驶舱从「只有刹车的看板」变成「能踩油门的驾驶舱」。
  //
  // 纪律不变（ADR-084 §2 / ADR-086 §1）：
  // **前端不重写任何判定** —— 按钮只发请求、只把服务端回来的话显示出来。
  // 能不能做、为什么不能做，全由服务端的 core 编排说了算。
  const throttleRow = el('div', 'throttle-row');
  main.appendChild(throttleRow);
  renderThrottleButtons(throttleRow, id, slice, d.summary);

  // ── ADR-086：详情页自己轮询「状态 / 活性 / 进度」────────────────────
  //
  // 为什么详情页要单独轮询：
  // 全局轮询在详情页上是**停用**的（免得把人正在看的内容刷掉）。
  // 但「点了开跑，然后盯着这一页看进度」正是驾驶舱最有用的场景 ——
  // 人盯着一个不动的页面，会怀疑 agent 卡死了（本可避免的焦虑）。
  //
  // 所以这里只轮询**一小块**（状态 / 活性 / 进度 / 花费），
  // 不动页面其余部分 —— 既给出「它还活着」的证据，又不抢人的视线。
  const liveBox = el('div', 'live-box');
  main.appendChild(liveBox);
  renderLiveBox(liveBox, d.summary);
  startDetailPolling(id, liveBox);

  const dl = el('dl', 'kv');
  const kv = (k, v) => {
    dl.appendChild(el('dt', null, k));
    const dd = el('dd');
    setValue(dd, v);
    dl.appendChild(dd);
  };
  kv('类型', slice.type || '—');
  kv('写集', `${String((slice.writes || []).length)} 项`);
  kv('运行', `${String((slice.runs || []).length)} 次`);
  kv('创建', new Date(slice.createdAt).toLocaleString());
  kv('更新', new Date(slice.updatedAt).toLocaleString());
  main.appendChild(dl);

  // ── 回答 agent 的提问（ADR-084）────────────────────────────────────
  //
  // 只在**有提问时**才显示 —— 没有提问就摆一个空输入框，
  // 是在给界面加噪音（而驾驶舱的噪音就是「看不出哪儿需要你」）。
  //
  // 答案只**记录**，不续跑：续跑要拉起 agent 会话，
  // 驾驶舱不该在 HTTP 请求里挂着它（ADR-084 §1.1）。
  try {
    // ADR-112：提问在仓库根的问题 store 里读 —— 不按切片根路由，
    // 版本目录里的提问暂不在驾驶舱归集（见 ADR-112 边界）。
    const pending = await apiGet(`/api/questions?status=pending&slice=${encodeURIComponent(id)}`);
    if (!isCurrent()) return;
    if (pending && pending.length > 0) {
      main.appendChild(el('h2', null, `agent 在问你（${pending.length}）`));
      for (const q of pending) {
        main.appendChild(renderQuestionBox(id, q));
      }
    }
  } catch (err) {
    // 拿不到提问不致命 —— 详情页其它内容照常显示
    void err;
  }

  // ── 规格说了什么（正文）─────────────────────────────────────────────
  //
  // 驾驶舱以前只能「审批」不能「查阅」：签字时能看「改了什么」（diff），
  // 却看不到规格本身写了什么 —— 而追溯链的第一环正是规格。
  // 正文按原文呈现（textContent，不拼 innerHTML，ADR-072 §7）。
  const specText = specResult?.spec;
  const specFold = collapsible(
    '规格说了什么',
    specText ? `${slice.spec?.path || '规格文件'} · ${specText.length} 字` : '规格文件不存在',
  );
  if (specText) {
    const pre = el('pre', 'spec-body', specText);
    specFold.foldBody.appendChild(pre);
  } else {
    specFold.foldBody.appendChild(
      el('p', 'notice', '规格文件读不到 —— 无法在驾驶舱里查阅正文，请到终端查看。'),
    );
  }
  main.appendChild(specFold);

  // ── 签字前确认项 ────────────────────────────────────────────────────
  //
  // 能不能签由**服务端**给（`d.approvable`）—— 它跑的是与 CLI 同一份闸门
  // （`evaluateSignApprovalGate`，含「产物真落地」的签字阶段豁免）。
  // 前端自己拼 `checks.every(c => c.ok)` 会把豁免丢掉：产物要合并后才进主干
  // （ADR-059），于是那一项永远是 ✗，「确认签字」永久灰色、驾驶舱签不了字。
  main.appendChild(el('h2', null, '签字前请确认四件事'));
  const blockerLabels = new Set((d.blockers || []).map((c) => c.label));
  const allOk = d.approvable === true;
  for (const c of d.checks) {
    const row = el('div', `check ${c.ok ? 'ok' : 'no'}`);
    row.appendChild(el('span', 'mark', c.ok ? '✓' : '✗'));
    row.appendChild(el('span', 'label', c.label));
    row.appendChild(el('span', 'ev', c.evidence));
    row.appendChild(el('span', 'adr', c.adrRef));
    // 不过但不拦（签字阶段豁免）的项必须说出来，否则人看到 ✗ 却还能签
    // 会以为界面坏了。
    if (!c.ok && !blockerLabels.has(c.label)) {
      row.appendChild(el('span', 'muted small', '签字阶段豁免 —— 合并时才确认'));
    }
    main.appendChild(row);
  }

  // ── 改了什么（文件级清单）──────────────────────────────────────────
  //
  // 与 CLI `zelto sign --review` 的「改动」段**同一份事实**
  // （core/sign-review/diff.ts）—— 同一个结论，两处呈现。
  //
  // 为什么必须给**文件**而不只是三个数字：
  // 人签字时要回答的是「这个改动该不该签」，
  // 而「改了 3 个文件 +120 -10」回答不了这个问题 ——
  // 「哪些文件」才回答得了（ADR-072 §5.2）。
  renderDiffSection(main, d.facts?.diff);

  // ── 签字 ────────────────────────────────────────────────────────────
  if (forSign) {
    const btn = el('button', 'btn ok', '确认签字');
    // 前端这道只是「看过才解锁」；真正的门在服务端（ADR-072 §5.2）
    btn.disabled = !allOk;
    if (!allOk) {
      main.appendChild(el('p', 'notice bad', '有确认项未通过 —— 服务端也会拒绝签字。'));
    }
    // 把这四项传给服务端 —— 当「人确认过了」的凭据。
    // 服务端不信任内容（自己重算），但「有没有带」是信号：
    // 没带就说明人没在页面上看过这四项（ADR-072 §5.2）。
    btn.addEventListener('click', () => {
      doApprove(id, btn, d.checks);
    });
    main.appendChild(btn);

    // ADR-084：**拒签** —— 驾驶舱要能拒签，否则只能签不能拒，
    // 等于把人赶回终端（驾驶舱在最该起作用的时候失效）。
    //
    // 注意它**不受确认项的约束**：确认项是「批准前要核对的四件事」，
    // 拒签是「不批准」—— 没有要核对的东西。
    const rejBtn = el('button', 'btn bad', '拒签');
    rejBtn.addEventListener('click', () => {
      doReject(id, rejBtn);
    });
    main.appendChild(rejBtn);

    // ADR-094 §5.1：**退回重跑 / 退回上游** —— 「不批准」还有两档，
    // 只给「拒签」一个出口的话，人发现「方向不对但代码没错」时
    // 只能选拒签（把整片作废）或切回终端（驾驶舱在最该起作用时失效）。
    //
    // 两档的区别在**回哪个状态**：
    //   - 退回重跑 → frozen（规格不动，重跑即可）
    //   - 退回上游 → draft（规格要改，得重新走门禁① + 冻结）
    //
    // **意见是强制的**（服务端也强制）：不给意见就让人重跑
    // = 人自己也不清楚要改什么，重跑必然白跑。
    const revBtn = el('button', 'btn warn', '退回重跑…');
    revBtn.addEventListener('click', () => {
      doSendBack(id, revBtn, 'revise', '退回重跑');
    });
    main.appendChild(revBtn);

    const retBtn = el('button', 'btn warn', '退回上游…');
    retBtn.addEventListener('click', () => {
      doSendBack(id, retBtn, 'return', '退回上游');
    });
    main.appendChild(retBtn);
  }

  // ── 追溯链 ──────────────────────────────────────────────────────────
  main.appendChild(el('h2', null, '追溯链'));
  const trace = d.trace || { requirements: [], contracts: [], tests: [] };
  const tdl = el('dl', 'kv');
  const tk = (k, list) => {
    tdl.appendChild(el('dt', null, k));
    const dd = el('dd');
    if (!list || list.length === 0) dd.appendChild(el('span', 'muted', '（空）'));
    for (const item of list) dd.appendChild(el('span', 'tag', item));
    tdl.appendChild(dd);
  };
  tk('需求', trace.requirements);
  tk('契约', trace.contracts);
  tk('测试', trace.tests);
  main.appendChild(tdl);

  // ── 写集 ────────────────────────────────────────────────────────────
  main.appendChild(el('h2', null, '写集'));
  const wdiv = el('div');
  for (const w of d.writes || []) wdiv.appendChild(el('span', 'tag', w));
  if ((d.writes || []).length === 0) wdiv.appendChild(el('span', 'muted', '（空）'));
  main.appendChild(wdiv);

  // ── 事件 ────────────────────────────────────────────────────────────
  main.appendChild(el('h2', null, '事件'));
  try {
    const events = await apiGet(
      `/api/slices/${encodeURIComponent(id)}/events?limit=100${locQuery(currentLocation)}`,
    );
    if (!isCurrent()) return;
    main.appendChild(
      table(
        ['时间', '类型', '操作者'],
        events.map((e) => ({
          cells: [
            new Date(e.ts).toLocaleString(),
            e.type === 'gate.result' ? gateResultCell(e) : e.type,
            e.actor,
          ],
        })),
      ),
    );
  } catch (err) {
    main.appendChild(el('p', 'muted', `事件加载失败：${err.message}`));
  }

  // ── 审计 ────────────────────────────────────────────────────────────
  //
  // ADR-072 §1 摘要里驾驶舱含「审计」，§6 端点表也列了
  // GET /api/slices/:id/audit —— 但之前前端从没调用过它。
  // 端点实现了却没人用，等于没实现（ADR-010 §5.4 详情页的「📋 审计」按钮）。
  main.appendChild(el('h2', null, '审计'));
  try {
    const audit = await apiGet(
      `/api/slices/${encodeURIComponent(id)}/audit${locQuery(currentLocation)}`,
    );
    if (!isCurrent()) return;
    const entries = audit?.entries || [];
    if (entries.length === 0) {
      main.appendChild(el('p', 'muted', '没有审计记录。'));
    } else {
      main.appendChild(
        table(
          ['序号', '时间', '事件', '摘要'],
          entries.map((e) => ({
            cells: [String(e.seq), new Date(e.timestamp).toLocaleString(), e.eventType, e.summary],
          })),
        ),
      );
    }
  } catch (err) {
    main.appendChild(el('p', 'muted', `审计加载失败：${friendlyError(err)}`));
  }
}

async function doApprove(sliceId, btn, checks) {
  btn.disabled = true;
  btn.textContent = '签字中…';

  // 先找这条切片的 pending 签字请求 —— ADR-112：只在该切片所在的根里找
  const reqs = await apiGet(`/api/sign-requests?status=pending${locQuery(currentLocation)}`);
  const req = reqs.find((r) => r.sliceId === sliceId);
  if (!req) {
    // 用**横幅**而不是往主区域里 append —— 主区域每 5 秒被轮询清空一次，
    // 提示插进去活不过一轮（人点了「确认签字」，什么都没看到）。
    // 与下面 doReject 的同一处错误用**同一个写法**（原先两个写法不一致，
    // 签字这条是往 main 里塞的，提示会被轮询清掉）。
    showBanner('notice bad', '找不到这条切片的待签字请求。');
    btn.disabled = false;
    btn.textContent = '确认签字';
    return;
  }

  // 必须带上四项确认项 —— 服务端拿它当「人确认过了」的凭据。
  // 服务端不信任内容（自己重算一遍），但「有没有带」本身是信号。
  const res = await apiPost(
    `/api/sign-requests/${encodeURIComponent(req.id)}/approve`,
    Object.assign({ checks: checks || [] }, locBody(currentLocation)),
  );
  if (res.ok && res.body?.ok) {
    // 提示必须在视图切换**之后**追加 —— 切换会 clear(main)，
    // 追加在前面的话提示会被一起清掉，人点了按钮却什么都没看到
    // （实测：签字成功了，但「已签字」的提示一闪就没）。
    //
    // 用一个**独立的横幅容器**放提示，而不是插进主区域 ——
    // 主区域会被轮询刷新清空，横幅不会。这样提示至少活过一次轮询。
    await render('signs');
    showBanner('notice ok', '✅ 已签字。');
    showBanner('notice', res.body.nextStep);
    return;
  }
  const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
  showBanner('notice bad', `签字被拒绝：${msg}`);
  btn.disabled = false;
  btn.textContent = '确认签字';
}

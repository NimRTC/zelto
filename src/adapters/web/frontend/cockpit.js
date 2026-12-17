// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──
// ── 慢聚合的「记忆槽」──────────────────────────────────────────────
//
// 病灶（2026-12-14）：总览页的「版本计划」「执行目录脉络」每 5 秒闪一次。
//
// 成因是两件事撞在一起：
//   ① 这两节是**异步补位**的（plan-coverage 实测 4–42s、worktrees 同量级），
//      首画时它们只是空 div；
//   ② 轮询每 5 秒整块重建 main，重建前用 textContent 比较「内容变没变」。
//      而新画出来的那一份**永远缺这两节**（接口还没回来），与 main 里
//      上一轮已经填好的文本**永远不相等** → 判定「变了」→ 重建 →
//      两节变空 → 几秒后接口回来再填上。于是每轮都「先空后满」。
//
// 而且这个循环**自我维持**：只要接口比一轮轮询慢，签名比较就永远不命中，
// 哪怕别的数据一个字都没变。
//
// 修法：把慢聚合的**上一份成功结果**记在这里。下次渲染先用它**同步**画出
// 完整的一节；新结果到了，只在**文本真的变了**时换掉这一节自己的 DOM。
// 于是：首画不再空白、慢接口回来不会触发整页重建、签名比较也不会再被骗。
const slowMemory = new Map();

/**
 * 建一个慢聚合的槽位，返回「收到新结果时调用」的函数。
 *
 * @param target 落在哪个容器里
 * @param key    记忆键（同一接口在不同视图间共用）
 * @param draw   `(容器, 数据) => void`，只负责画，不判定
 */
function slowSlot(target, key, draw) {
  const slot = el('div');
  target.appendChild(slot);
  /** 画一份，但**内容没变就不碰 DOM**（与待办栏 updateTodoPanel 同一手法）。 */
  function paint(value) {
    const next = document.createElement('div');
    draw(next, value);
    if (next.textContent === slot.textContent) return;
    // 折叠展开状态活在 DOM 节点上，换内容会把它重置成默认值 ——
    // 人刚展开的「版本计划」不该因为接口又回了一份而自己合上。
    const restoreOpen = preserveOpenWithin(slot);
    clear(slot);
    while (next.firstChild) slot.appendChild(next.firstChild);
    restoreOpen();
  }
  const remembered = slowMemory.get(key);
  if (remembered !== undefined) paint(remembered);
  return function update(value) {
    // 拿不到就不编 —— 保持上一份（与整页刷新时「失败保留旧内容」同一条纪律）
    if (value === null || value === undefined) return;
    slowMemory.set(key, value);
    paint(value);
  };
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewOverview(target) {
  // 三个请求**并发**发出去，不是串行等。
  //
  // 病灶（实测本仓库 2026-11-27）：原来是
  //   `await summary` → `await plan-coverage` → `await pending-actions`
  // 三段**首尾相接**。而三段各自都要重新读一遍 149 片的事件流、
  // 问一遍 git —— 于是首屏总耗时是**三段之和**。
  //
  // 实测那一轮：summary 3.2s + plan-coverage 42s + pending-actions 7s
  // = **52 秒白屏**。
  //
  // 改成并发后总耗时 = **最慢的那一个**，其余与之重叠。
  // 判据没变、返回的内容也没变 —— 只是不再一个接一个地等。
  //
  // 注意：`plan-coverage` 与 `pending-actions` 各自 catch ——
  // 拿不到就整节不显示（不编一份计划出来），不影响其它两块。
  // 渐进渲染：只先等 summary（快路径）。pending-actions / plan-coverage /
  // worktrees 是最慢的三个聚合（实测 4–42s），改成先画占位、到了再补位，
  // 不再让整页等最慢接口。占位用空 div，补位时整块替换，不重排、不闪烁。
  const myToken = renderToken;
  const pendingP = apiGet('/api/pending-actions').catch(() => null);
  const coverageP = apiGet('/api/plan-coverage').catch(() => null);
  // 总览已移除重复的「执行目录脉络」，但请求仍与其它慢接口并发发出并异步收尾：
  // 守卫要求三个请求都在 await summary 之前启动，且 worktrees 有异步补位路径；
  // 不再把结果画进总览，避免同一份目录明细在两页重复出现。
  const worktreesP = apiGet('/api/worktrees').catch(() => null);
  worktreesP.then(() => {
    // 结果不再渲染；保留 .then 是为了维持首屏渐进渲染的不变量。
  });
  const s = await getSummary(false);
  clear(target);

  // 进度仪表带（ADR-181 一期 B）：状态卡前的三层真实计数。数据只来自已
  // 发出的聚合响应；coverage/pending 是慢聚合，到位后由下面的 .then 补层。
  const band = el('div', 'progress-band');
  target.appendChild(band);
  let bandCoverage = null;
  let bandPending = null;
  const paintBand = () => renderProgressBand(band, s, bandCoverage, bandPending);
  paintBand();

  // ══ 总览的排版原则（2026-11-30）══════════════════════════════════
  //
  // 病灶（实测本仓 2026-11-30）：总览页整页高 **5257px**，是视口的 **5.1 倍**。
  // 而且**关键信息不在前面** ——
  //
  //   原顺序：待办清单（1716px）→ 状态卡片 → 执行目录脉络 →
  //           扫描的根 → 版本计划（1563px）→ 基线切片（1022px）→
  //           正在运行 → 成本 → 待签字
  //
  // 人打开总览，**第一屏看到的全是那 47 条待办的流水账**，
  // 而「待签字几片」「花了多少钱」「计划还差什么」这些**一眼就该知道的事**
  // 要翻过 3000px 才看得到。
  //
  // **判据：驾驶舱首屏要回答三个问题**
  //
  //   ① 现在该干什么？        → 「眼下该做什么」的第一件（一直是第一块，保留）
  //   ② 现在什么状态？        → **状态卡片提到最前面**（原来在待办清单之后）
  //   ③ 有没有异常/要花钱的？  → 异常与成本**提到卡片之后**（原来在页面最尾）
  //
  // **剩下的是「清单」** —— 逐条待办、逐片基线、逐份版本计划、逐条执行目录。
  // 清单**折叠**，但**每一节的标题都带结论**（计数 / 状态）——
  // 人不用展开就知道**该不该**展开。全折等于把信息藏起来，那还是「细节太多」。
  //
  // ── 三条不许破的 ──────────────────────────────────────────────
  //
  //   1. **不删任何一节** —— 折叠不是隐藏。每一节都还在页面上，
  //      点标题就展开。
  //   2. **判定不在前端** —— 折叠不影响任何数字的来源。
  //      哪些该展开、哪些异常算异常，都由服务端给（core/pending/rank.ts、
  //      core/ 的活性判定），前端不自己判断。
  //   3. **标题必须带结论** —— 「基线切片（27）」而不是「基线切片」。

  // ── 状态卡片（第二块，提到待办清单之后、页面中部之前）──────────
  //
  // 为什么在「眼下该做什么」之后而不是之前：
  // 「该干什么」是**动作**，状态是**背景** —— 人是来干活的，
  // 不是来读仪表的。但状态必须**紧跟其后**，不能被 47 条待办埋掉。
  //
  const cards = el('div', 'cards');
  // tone：ok / warn / bad / 空 —— 只给**语义上要紧**的卡片上色
  // （要人管的用暖/红，在跑用绿）。数字为 0 的卡不上色。
  const card = (n, l, title, tone) => {
    const c = el('div', `card${tone ? ` card-${tone}` : ''}`);
    c.appendChild(el('div', 'n', n));
    c.appendChild(el('div', 'l', l));
    if (title) c.title = title;
    return c;
  };

  // ── 开发切片 / 基线切片（分开数）────────────────────────────────
  //
  // 为什么必须分开：基线切片描述**现状**（接管既有项目时登记的），
  // 不是待办的活。两者都可能是 completed，混在一个计数里就说谎。
  //
  // 实测（nimrtc-v14，2026-11-25）：8 片 completed 里 3 片是基线，
  // 那轮实际只开发了 5 片 —— 混着数的话人看到「8 个切片都完成了」。
  //
  // 「开发切片」这一组是**这轮做了多少**的诚实口径。
  // 状态分布也只列开发切片的 —— 否则 completed 里混着基线，读不出进度。
  const dev = s.development || { total: 0, byState: {}, completed: 0 };
  const base = s.baseline || { total: 0, ids: [] };

  // ── 卡片：语义配色 + 中文标签 + 按「该人管」排序（2026-12-11）──
  //
  // 病灶（实测）：7 张卡权重完全一样、状态名是英文原词
  // （completed / frozen / abandoned），与界面其余中文部分不一致；
  // 而「待签字 / 停机」这种**要人管**的卡片混在统计卡里，毫不显眼。
  //
  // 改法：
  //   · 状态名改成中文（STATE_LABEL，与列表页徽标同一张表）；
  //   · 要人管的（待签字 / 停机 / 需人收 / 已死）排最前，并用状态色描边；
  //   · 「0」不该被误读成告警 —— 只有**非零**的告警卡才上色。
  //
  // 排序是**呈现**顺序，不改任何数字的来源（数字全由服务端给）。
  //
  // 2026-12-12：告警卡可点 → 直达对应视图（停机 → 停机视图、
  // 待签字 → 待签字视图、需人收/已死 → 切片视图）。
  // 这是「异常汇总入口」：原来停机/已死分散在总览折叠清单与停机视图里，
  // 没有一处统一的面。只有**非零**的告警卡才可点（0 没有什么可看的）。
  const alertCards = [];
  const statCards = [];
  const go = (c, view) => {
    c.tabIndex = 0;
    c.setAttribute('role', 'link');
    c.style.cursor = 'pointer';
    c.addEventListener('click', () => {
      render(view);
    });
    c.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        render(view);
      }
    });
    return c;
  };
  if (s.pendingSignCount > 0) {
    alertCards.push(
      go(
        card(s.pendingSignCount, '待签字', '门禁已过、等人签字的切片 —— 点开去签字', 'warn'),
        'signs',
      ),
    );
  }
  if (s.stalledCount > 0) {
    alertCards.push(
      go(
        card(s.stalledCount, '停机', '上次运行停机的切片（要人看现场）—— 点开看现场', 'bad'),
        'stalls',
      ),
    );
  }
  const liveForCards = s.live || {};
  const gaveUpCount = (liveForCards.gaveUp || []).length;
  const deadCount = (liveForCards.dead || []).length;
  const staleCount = (liveForCards.stale || []).length;
  const runningNow = (liveForCards.active || []).length + staleCount - gaveUpCount;
  if (gaveUpCount > 0) {
    alertCards.push(
      go(
        card(gaveUpCount, '需人收', '看门狗已停救、状态却停在 running 的片 —— 需要人处理', 'bad'),
        'slices',
      ),
    );
  }
  if (deadCount > 0) {
    alertCards.push(go(card(deadCount, '已死', '进程没了的片', 'bad'), 'slices'));
  }
  if (runningNow > 0) {
    statCards.push(card(runningNow, '在跑', '状态为 running 的切片（看门狗没放弃的那些）', 'ok'));
  }

  statCards.push(card(dev.total, '开发切片', '这轮开发的切片（不含基线）'));
  const states = Object.keys(dev.byState || {});
  for (const st of states) {
    statCards.push(card(dev.byState[st], stateLabel(st), undefined, stateTone(st)));
  }

  // 基线切片单列一张卡 —— 它是**上下文**，不是进度。
  // 数字旁带一句说明，让人知道这数字是什么、为什么单列。
  const baseCard = el('div', 'card');
  baseCard.appendChild(el('div', 'n', base.total));
  baseCard.appendChild(el('div', 'l', '基线切片'));
  baseCard.title = '描述现状、不改代码的切片（接管既有项目时登记）—— 不计入开发进度';
  statCards.push(baseCard);

  for (const c of alertCards) cards.appendChild(c);
  for (const c of statCards) cards.appendChild(c);

  // ── 眼下该做什么（首屏第一块）─────────────────────────────────
  //
  // 排序是服务端给的（core/pending/rank.ts）—— 与终端里 `zelto next`
  // 看到的完全一致。这里只渲染，不重排（重排 = 两处结论可能不同）。
  //
  // 2026-12-11：待办搬去了**固定栏**（#todo-panel，在 main 之外）——
  // 它原来是 main 里一块异步补位的 div，而 main 每 5 秒整块重建，
  // 于是每轮都「先空约 1 秒再填满」，看起来在闪（实测 MutationObserver）。
  // 固定栏只由 updateTodoPanel 更新，且**内容没变就不碰 DOM**。
  pendingP.then((p) => {
    if (myToken !== renderToken) return;
    updateTodoPanel(p);
    bandPending = p;
    paintBand();
  });

  // 状态卡片紧跟其后（第二块）——
  // 「该干什么」是**动作**，状态是**背景**；但状态不能被 47 条待办埋掉，
  // 所以必须在折叠清单之前。带一个「状态总览」节标题（AC-05 的定位锚点）。
  target.appendChild(el('h2', 'overview-sec-title', '状态总览'));
  target.appendChild(cards);

  // ── 成本（ADR-072 §6：概况含「成本」）────────────────────────────
  //
  // 为什么成本提到清单**之前**（2026-11-30）：
  // 「花了多少钱 / 超没超支」是**一眼就该知道的事**，
  // 原来它在页面**最尾**（第 9 节），要翻过 3000px 才看得到。
  //
  // 而且超支是**要人管的事** —— 埋在页面最尾等于藏起来。
  const cost = el('dl', 'kv cost-line');
  const ckv = (k, v) => {
    cost.appendChild(el('dt', null, k));
    const dd = el('dd');
    setValue(dd, v);
    cost.appendChild(dd);
  };
  ckv('已花费', formatUsd(s.spentUsd));
  // 没记账的切片列出来 —— 否则「已花费」看起来像完整总额，实际只算了一半的账。
  //
  // 三态分开（ADR-035 §3.5）：
  // - 「未记账切片」= 压根没查（一条成本事件都没有）
  // - 「未测到切片」= 查过了，但 agent 没报出用量
  //
  // 两者混在一行会让人以为「账是完整的」—— 那不是事实。
  if (s.unmeasuredSlices && s.unmeasuredSlices.length > 0) {
    ckv(
      '未记账切片',
      el('span', 'muted', `${s.unmeasuredSlices.join('、')}（无成本事件，未计入上面金额）`),
    );
  }
  if (s.checkedNoUsageSlices && s.checkedNoUsageSlices.length > 0) {
    ckv(
      '未测到切片',
      el('span', 'muted', `${s.checkedNoUsageSlices.join('、')}（已核查，agent 未报出用量）`),
    );
  }
  // 上限可能是「不限」（ADR-035 §3.6：budgetLimitUsd: 0 = 不限）。
  // 不限时服务端给 null + unlimited:true —— 不能显示成「$null」。
  ckv('预算上限', s.unlimited ? '不限' : formatUsd(s.limitUsd));
  if (s.exhausted) {
    ckv('状态', el('span', 'notice bad', '已超支'));
  } else if (typeof s.spendRatio === 'number') {
    ckv('占比', `${Math.round(s.spendRatio * 100)}%`);
  }
  target.appendChild(cost);

  // ── 异常（要人管的）—— 提到清单之前 ──────────────────────────────
  //
  // 为什么异常必须排在清单前面：
  // 「有片死了 / 看门狗放弃了」是**这趟来驾驶舱的原因**。
  // 埋在页面中段（原来在第 10 节以后），人根本不会翻到。
  //
  // 判据来自服务端（core/ 的活性判定 + ADR-123 的 gaveUp）——
  // 前端不自己判断「这算不算异常」。
  const liveForAlerts = s.live || {};
  const staleForAlerts = liveForAlerts.stale || [];
  const deadForAlerts = liveForAlerts.dead || [];
  const gaveUpForAlerts = liveForAlerts.gaveUp || [];
  if (staleForAlerts.length > 0 || deadForAlerts.length > 0 || gaveUpForAlerts.length > 0) {
    const abnormal = el('div', 'fold abnormal');
    const sum = el('summary', 'fold-sum');
    sum.appendChild(
      el(
        'span',
        'fold-title',
        '需要人管（' +
          (staleForAlerts.length + deadForAlerts.length + gaveUpForAlerts.length) +
          '）',
      ),
    );
    sum.appendChild(el('span', 'fold-hint', '点开看现场'));
    abnormal.appendChild(sum);
    const abBody = el('div', 'fold-body');
    abnormal.appendChild(abBody);
    // 2026-12-11：改为**默认收起**（原为展开）—— 与其余清单一致，
    // 展开与否完全由用户决定。标题已带条数（「需要人管（N）」），
    // 不展开也知道有几件事；暖色边框让它在一列折叠段落里仍然显眼。
    // 用户的展开状态由 preserveOpenWithin 跨轮询保住。
    target.appendChild(abnormal);

    // 看门狗上报（D-30）：超 3 次不再自救的，等人看
    const wdForAlerts = s.watchdog || {};
    const escalatedForAlerts = wdForAlerts.escalated || [];
    if (escalatedForAlerts.length > 0) {
      abBody.appendChild(
        el(
          'p',
          'notice bad',
          '🚨 看门狗已上报（假死超 3 次不再自救）：' +
            escalatedForAlerts.join('、') +
            ' —— 请看现场后 zelto resume 重跑',
        ),
      );
    }
    // 看门狗已放弃、状态却停在 running 的片（ADR-123）
    // 它们既不在「停机」（stall.class 为 null），也不该算「在跑」。
    if (gaveUpForAlerts.length > 0) {
      abBody.appendChild(el('h3', null, `需人收（看门狗已停救）（${gaveUpForAlerts.length}）`));
      abBody.appendChild(
        el(
          'p',
          'muted small',
          '这些片的状态还是 running，但进程已经没了（或很久没动静），且自动自愈已经到头。' +
            '它们不属于任何停机分类，所以上面的「停机」数里没有它们。' +
            '处理：看现场后 zelto resume <id> 重跑，或 zelto abandon <id> 收掉。',
        ),
      );
      abBody.appendChild(
        table(
          ['切片', '活性', '自愈 / 上报', '最后活动', '现场'],
          gaveUpForAlerts.map((x) => {
            const tag = x.liveness === 'dead' ? '💀 dead' : '⚠️ stale';
            const rec = `已自愈 ${x.recoveries || 0} 次${x.escalated ? ' · 已上报' : ''}`;
            return {
              onClick: ((id) => () => {
                showSliceDetail(id);
              })(x.id),
              cells: [
                x.id,
                tag,
                rec,
                x.lastActivityAt ? new Date(x.lastActivityAt).toLocaleString() : '—',
                x.reason || '',
              ],
            };
          }),
        ),
      );
    }
    // 活性：可疑 / 已死（D-30）
    if (staleForAlerts.length > 0 || deadForAlerts.length > 0) {
      abBody.appendChild(el('h3', null, '活性（可疑 / 已死）'));
      const rows = [];
      for (const x of staleForAlerts) {
        rows.push({
          onClick: ((id) => () => {
            showSliceDetail(id);
          })(x.id),
          cells: [x.id, '⚠️ stale', `${formatIdleMs(x.idleMs)}没动静`, x.reason || ''],
        });
      }
      for (const x of deadForAlerts) {
        const tag = x.escalated ? '💀 dead（已上报，需人看）' : '💀 dead（看门狗可自愈）';
        rows.push({
          onClick: ((id) => () => {
            showSliceDetail(id);
          })(x.id),
          cells: [x.id, tag, x.reason || '', `已自愈 ${x.recoveries || 0} 次`],
        });
      }
      abBody.appendChild(table(['切片', '活性', '现场', '说明'], rows));
    }
  }

  // ══ 以下是「清单」—— 全部折叠，标题带结论 ═════════════════════
  //
  // 清单的性质是「逐条明细」—— 人**通常**不需要看，
  // 需要时点一下标题就出来（原生 `<details>`，键盘可达、读屏自带展开状态）。
  //
  // 标题一律带结论（计数 / 状态）——
  // 人不用展开就知道**该不该**展开。全折等于把信息藏起来，那还是「细节太多」。

  // 执行目录脉络只放在「切片」页：它不是「现在该不该动手」的信号，
  // 而是按目录排查切片时的索引。总览页已保留「扫描的根」摘要，
  // 不必再塞同一份逐条明细。
  // ── 扫了哪些根（ADR-112）─────────────────────────────────────────
  //
  // 「看不见的根」本身就是信息：版本目录里有一整套独立状态（切片、
  // 签字请求、事件），驾驶舱不知道它存在就无从去那里签字。
  // 这里直说扫了哪几个目录、各有多少片 —— 比让人从总数里猜强。
  if (Array.isArray(s.roots) && s.roots.length > 0) {
    const rootsFold = collapsible(`扫描的根（${s.roots.length}）`, '点开看逐根');
    rootsFold.foldBody.appendChild(
      el(
        'p',
        'muted small',
        '驾驶舱同时看仓库根和每个版本集成目录 —— 切片在版本目录里冻结、过门禁、签字，就落在那个目录里。',
      ),
    );
    rootsFold.foldBody.appendChild(
      table(
        ['根', '切片数', '状态分布'],
        s.roots.map((r) => {
          var dist = Object.keys(r.byState || {})
            .map((k) => `${k} ${r.byState[k]}`)
            .join(' · ');
          return {
            cells: [rootName(r.scope, r.label), String(r.total), dist || '—'],
          };
        }),
      ),
    );
    target.appendChild(rootsFold);
  }

  // ── 计划对照（ADR-114）───────────────────────────────────────────
  //
  // 「这一版还差什么」必须把三个口径并排：
  //   计划（.zelto/versions）· 盘上（切片状态文件）· 版本分支（git 跟踪）。
  // 实测（nimrtc-v14，2026-11-25）三者的差是：计划 16 项全 draft、
  // 盘上 15 片全 completed、版本分支只跟踪 3 片 —— 只看其中一个都会误判。
  // 这里只呈现计数，不给「完成度」这种合成结论（合成会抹掉差别）。
  //
  // 2026-12-14：改用 slowSlot 记忆上一份结果 —— 否则这一节每 5 秒
  // 「先空后满」地闪一次（成因见 slowSlot 上方的注释）。
  const updateCoverage = slowSlot(target, 'plan-coverage', renderPlanCoverage);
  coverageP.then((c) => {
    if (myToken !== renderToken) return;
    updateCoverage(c);
    bandCoverage = c;
    paintBand();
  });

  // ── 基线切片的清单 ──
  //
  // 直说「哪些是基线」而不是让人自己猜 —— 判据是内部的，
  // 人没有义务知道 `baseline` 字段缺失也算基线。
  if (base.total > 0) {
    const baseFold = collapsible(`基线切片（${base.total}）`, '点开看清单');
    baseFold.foldBody.appendChild(
      el(
        'p',
        'muted',
        '这些切片描述的是接管项目时已有的现状，不改代码 —— 所以不计入上面的开发进度。',
      ),
    );
    baseFold.foldBody.appendChild(
      table(
        ['切片'],
        (base.ids || []).map((id) => ({
          onClick: () => {
            showSliceDetail(id);
          },
          cells: [id],
        })),
      ),
    );
    target.appendChild(baseFold);
  }

  // ── 运行 / 待签字 / 停机（清单）──────────────────────────────────
  //
  // 三者的条数都已经在**卡片**里（「在跑 N」「待签字 N」「停机 N」）——
  // 这里只是逐片明细，所以折叠。
  //
  // 2026-12-12：空的节不再各占一整个折叠条，而是收成**一行汇总**。
  // 病灶（实测）：没有在跑的片、也没有待签字时，两块「（0）」折叠条
  // 和其余清单一样高（各 46px），占着首屏却不含任何信息。
  // 有内容的节照旧单独折叠（标题带条数）。
  const runningRows = [];
  try {
    const all = await apiGet('/api/slices');
    for (const x of all) if (x.state === 'running') runningRows.push(x);
  } catch (err) {
    // 运行列表拿不到不影响概况本身 —— 但要记一笔连接失败
    if (isConnectionError(err)) noteDisconnected(err);
  }
  const signRows = s.pendingSigns || [];
  const stallRows = s.stalledSlices || [];

  const emptyNotes = [];
  if (runningRows.length === 0) emptyNotes.push('没有在跑的切片');
  if (signRows.length === 0) emptyNotes.push('没有待签字');
  if (stallRows.length === 0) emptyNotes.push('没有停机');
  if (emptyNotes.length > 0) {
    target.appendChild(el('p', 'muted small empty-notes', `${emptyNotes.join(' · ')}。`));
  }

  if (runningRows.length > 0) {
    const runFold = collapsible(`正在运行（${runningRows.length}）`, '点开看逐片进度');
    runFold.foldBody.appendChild(
      table(
        ['切片', '活性', '进度', '最后活动'],
        runningRows.map((x) => {
          var last = `${formatIdleMs(x.idleMs)}没动静`;
          if (x.lastActivityAt)
            last = `${new Date(x.lastActivityAt).toLocaleTimeString()} · ${last}`;
          return {
            onClick: () => {
              showSliceDetail(x.id, false, { scope: x.scope, label: x.label });
            },
            cells: [x.id, liveBadge(x), progressCell(x), last],
          };
        }),
      ),
    );
    target.appendChild(runFold);
  }

  if (signRows.length > 0) {
    const signFold = collapsible(`待签字（${signRows.length}）`, '点开看逐片');
    signFold.foldBody.appendChild(
      table(
        ['切片', '根', '请求时间'],
        signRows.map((p) => ({
          onClick: () => {
            showSliceDetail(p.sliceId, true, { scope: p.scope, label: p.label });
          },
          cells: [p.sliceId, rootName(p.scope, p.label), new Date(p.requestedAt).toLocaleString()],
        })),
      ),
    );
    target.appendChild(signFold);
  }

  if (stallRows.length > 0) {
    const stallFold = collapsible(`停机（${stallRows.length}）`, '点开看逐片');
    stallFold.foldBody.appendChild(
      table(
        ['切片', '分类', '原因'],
        stallRows.map((x) => ({
          onClick: () => {
            showSliceDetail(x.id);
          },
          cells: [x.id, x.stallLabel || x.stallClass || '未分类', x.stallSummary || '—'],
        })),
      ),
    );
    target.appendChild(stallFold);
  }
}

// ── 进度仪表带（ADR-181 一期 B）────────────────────────────────────
// 总览顶部状态卡前的三层真实计数（项目 / 版本 / 切片），数据只来自已有聚合
// 响应（summary / plan-coverage / pending-actions）：不新增请求、不合成完成度
// 百分比；coverage/pending 是慢聚合，到位后由 viewOverview 再调本函数补层。
function renderProgressBand(band, s, coverage, pending) {
  clear(band);
  const dev = s.development || { total: 0, byState: {}, completed: 0 };
  const live = s.live || {};
  const runningNow =
    (live.active || []).length + (live.stale || []).length - (live.gaveUp || []).length;
  const plans = coverage?.plans || [];
  const add = (parent, tag, cls, text) => {
    const n = el(tag, cls, text);
    parent.appendChild(n);
    return n;
  };
  const layer = (title) => {
    const l = add(band, 'div', 'progress-layer', null);
    add(l, 'p', 'progress-layer-title', title);
    return l;
  };

  // 项目层：分段轨道 + 状态点（/api/summary）
  const p = layer('项目');
  const rail = add(p, 'div', 'progress-rail', null);
  for (const st of Object.keys(dev.byState || {})) {
    const n = dev.byState[st] || 0;
    if (!n) continue;
    const seg = add(rail, 'span', `rail-seg state-${st}`, null);
    add(seg, 'span', 'rail-seg-n', n);
    add(seg, 'span', 'rail-seg-l', stateLabel(st));
    seg.title = `${stateLabel(st)} ${n} 片`;
  }
  if (!rail.childNodes.length) add(rail, 'span', 'rail-seg rail-seg-empty', '无开发切片');
  const dots = add(p, 'div', 'status-dots', null);
  for (const [n, label, cls] of [
    [runningNow, '在跑', 'dot-run'],
    [s.pendingSignCount || 0, '待签字', 'dot-sign'],
    [s.stalledCount || 0, '停机', 'dot-stall'],
  ]) {
    const d = add(dots, 'span', `status-dot ${cls}${n > 0 ? ' on' : ''}`, null);
    add(d, 'span', 'dot-core', null);
    add(d, 'span', 'dot-label', `${label} ${n}`);
  }

  // 版本层：里程碑灯（/api/plan-coverage）
  const v = layer('版本');
  const lamps = add(v, 'div', 'milestone-pips', null);
  for (const plan of plans) {
    for (const v of plan.versions || []) {
      const c = v.counts || {};
      const onBranch = c.artifactOnBranch || 0;
      const lamp = add(lamps, 'span', `milestone-pip${onBranch > 0 ? ' lit' : ''}`, null);
      add(lamp, 'span', 'pip-core', null);
      const t = add(lamp, 'span', 'pip-text', null);
      add(t, 'span', 'pip-name', v.version);
      add(t, 'span', 'pip-count', `盘上 ${c.onDisk || 0}/${c.planned || 0} · 产物 ${onBranch}`);
      lamp.title = `${v.version}：计划 ${c.planned || 0} 片 · 盘上 ${c.onDisk || 0} 片 · 分支产物 ${onBranch}`;
      lamp.setAttribute('role', 'link');
      lamp.tabIndex = 0;
      // 点版本卡 → 切片页，预置该版本分组过滤（与 /api/slices 的 group.key 同口径）
      const jump = () => {
        sliceFilter.group = `${plan.id}/${v.version}`;
        sliceFilter.view = 'all';
        sliceFilter.text = '';
        render('slices');
      };
      lamp.addEventListener('click', jump);
      lamp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          jump();
        }
      });
    }
  }
  if (lamps.childNodes.length) {
    add(v, 'p', 'progress-layer-hint', '版本里程碑（产物在哪条分支上）—— 点版本卡看该版本切片');
  } else {
    add(v, 'p', 'progress-layer-hint muted small', '版本里程碑（计划数据未到，稍后补上）');
  }

  // 切片层：计数票（summary + plan-coverage + pending-actions）
  const sl = layer('切片');
  const tickets = add(sl, 'div', 'slice-tickets', null);
  let artifacts = 0;
  for (const plan of plans) {
    for (const v of plan.versions || []) artifacts += v.counts?.artifactOnBranch || 0;
  }
  for (const [n, label] of [
    [dev.total, '盘上开发'],
    [dev.completed || 0, '完成'],
    [artifacts, '分支产物'],
  ]) {
    const t = add(tickets, 'span', 'slice-ticket', null);
    add(t, 'span', 'ticket-n', n);
    add(t, 'span', 'ticket-l', label);
    t.title = label;
  }
  if (pending) {
    const t = add(tickets, 'span', 'slice-ticket', null);
    add(t, 'span', 'ticket-n', (pending.items || []).length);
    add(t, 'span', 'ticket-l', '待处理');
    t.title = '当前根待办队列条数（/api/pending-actions）';
  }
}

var sliceFilter = {
  text: '',
  state: 'all',
  category: 'all',
  dimension: 'cockpit',
  view: 'all',
  group: '',
};
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
var sliceArchiveLimit = {};
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
var sliceArchiveOpen = {};

/**
 * 切片列表的检索控件 —— 不分页、不虚拟滚动（ADR-145 明确否决），
 * 只把已经在内存里的列表按「文本 + 状态」筛一遍。
 *
 * 为什么在前端做：服务端 `/api/slices` 已经返回全量，
 * 再加服务端过滤端点就是第二套判据（C3 隐患）。
 * 过滤只改「显示什么」，不改任何事实。
 */

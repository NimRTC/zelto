// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──
// ── 视图 ───────────────────────────────────────────────────────────────

/**
 * 把 `/api/plan-coverage` 的结果摊平成「切片 id → 计划位置」的索引（ADR-114）。
 *
 * 同一 id 出现在多份计划里时（少见：仓库根与版本目录各有一份计划），
 * 取**第一份**（服务端顺序：仓库根在前）—— 这是展示，不参与判定；
 * 真正消歧归 CLI（`resolveSliceOwnership` 命中多个会明确报错）。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function buildPlanIndex(coverage) {
  var idx = {};
  var __groups = [];
  var plans = coverage?.plans || [];
  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];
    for (let j = 0; j < (plan.versions || []).length; j++) {
      const v = plan.versions[j];
      for (let k = 0; k < (v.slices || []).length; k++) {
        const row = v.slices[k];
        if (idx[row.id]) continue;
        idx[row.id] = {
          planId: plan.id,
          version: v.version,
          versionStatus: v.status,
          plannedState: row.plannedState,
          onDisk: row.onDisk,
          actualState: row.actualState,
          onBranch: row.onBranch,
          // ADR-126：产物证据（所属版本分支上有没有 Refs-Slice 提交）
          artifactOnBranch: row.artifactOnBranch,
          artifactCommit: row.artifactCommit,
          artifactSubject: row.artifactSubject,
          artifactOnAncestor: row.artifactOnAncestor,
          artifactAncestorCommit: row.artifactAncestorCommit,
          // Fix 2：查不到的原因（'not-merged-yet' / 'branch-missing' / 'misplaced' / 'unknown'）
          artifactMissReason: row.artifactMissReason,
          versionBranch: v.branch,
          anchorTag: v.anchorTag || null,
          releaseTag: v.releaseTag || null,
        };
      }
    }
  }
  // ADR-181: preserve server array order (plan -> version -> slices) for grouping.
  var plans2 = coverage?.plans || [];
  for (let i = 0; i < plans2.length; i++) {
    const plan = plans2[i];
    const g = { planId: plan.id, title: plan.title, status: plan.status, versions: [] };
    for (let j = 0; j < (plan.versions || []).length; j++) {
      const v = plan.versions[j];
      g.versions.push({
        version: v.version,
        status: v.status,
        branch: v.branch,
        dependsOn: v.dependsOn || [],
        anchorTag: v.anchorTag || null,
        releaseTag: v.releaseTag || null,
        counts: v.counts || {},
        backportPending: v.backportPending || [],
        slices: (v.slices || []).map((r) => ({
          id: r.id,
          title: r.title,
          plannedState: r.plannedState,
          onDisk: r.onDisk,
          actualState: r.actualState,
          scope: r.scope,
          label: r.label,
          // 逐版合入明细要的证据（与 idx[row.id] 同一份服务端事实）
          artifactOnBranch: r.artifactOnBranch,
          artifactCommit: r.artifactCommit,
          artifactOnAncestor: r.artifactOnAncestor,
          artifactAncestorCommit: r.artifactAncestorCommit,
          artifactMissReason: r.artifactMissReason,
        })),
      });
    }
    __groups.push(g);
  }
  idx.__groups = __groups;
  return idx;
}

/**
 * 计划对照表（ADR-114）—— 「这一版还差什么」的三个口径并排。
 *
 * 为什么每版一行而不是把切片全铺开：版本层面的人问的是「这一版推得怎样」，
 * 展开到片会让页面淹没；切片级的「计划 vs 盘上」在切片列表的「计划」列里。
 *
 * 计数口径（与 API 同口径，**不做合成**）：
 *   计划 N 片 · 盘上 M 片 · 盘上完成 C 片 · 分支上有产物 A 片
 *
 * **为什么「分支上有产物」取代了 ADR-114 那列「分支上完成」**（ADR-126）：
 * ADR-114 问的是「切片**状态文件**是否已提交进所属分支」——
 * 但 `.zelto/` 整体在 `.gitignore` 里，状态文件**永远**不进版本分支，
 * 于是那列恒为 0。它不仅没有信息量，还给出误导性结论：
 * 「分支上完成 0 / 盘上完成 10」读起来像「这版什么都没做完」，
 * 而真相是「这版的产物**就在**分支上，只是状态文件没进 git」。
 *
 * 产物证据问的是另一件事：**这个切片 id 有没有在所属版本的分支上
 * 留下过 `Refs-Slice:` 标记的提交** —— 那才是「这版做完没有」的
 * 可查证凭据，且不依赖 `.zelto/` 是否进 git。
 *
 * ADR-114 那列**保留**（叫「状态文件进分支」）—— 它仍是事实，
 * 只是它现在诚实地说自己是 0，而不是冒充「完成度」。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function renderPlanCoverage(target, coverage) {
  var plans = coverage?.plans || [];
  if (plans.length === 0) return;

  // 折叠（2026-11-30）：实测本仓有 **10 份计划**、每份一张 10 列表 ——
  // 平铺占 **1563px**。这是「逐份逐版」的结构性明细，属清单。
  //
  // 标题带结论（份数）—— 人不用展开就知道该不该展开。
  const fold = collapsible(
    `迭代计划（${plans.length} 份）—— 计划内的 v1 / v2 ≠ 正式发布 semver`,
    '点开看逐版对照',
  );
  fold.foldBody.appendChild(
    el(
      'p',
      'muted small',
      '计划 vs 盘上 vs 分支：分开数、不合成。计划里的状态来自 .zelto/versions，' +
        '盘上是切片状态文件，「分支上有产物」= 该片在所属版本分支上留过 ' +
        'Refs-Slice 标记的提交（ADR-126）。',
    ),
  );

  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];
    const where = plan.scope === 'version' ? `（版本目录 ${plan.label}）` : '（仓库根）';
    fold.foldBody.appendChild(el('h3', null, `${plan.title} ${where} · ${plan.id}`));

    const rows = (plan.versions || []).map((v) => {
      var c = v.counts || {};
      var gap = (c.completed || 0) - (c.artifactOnBranch || 0) - (c.artifactOnAncestor || 0);
      var bp = v.backportPending || [];
      var cells = [
        v.version,
        String(v.status || '?'),
        String(c.planned || 0),
        String(c.onDisk || 0),
        String(c.completed || 0),
        artifactCountCell(c.artifactOnBranch || 0, c.artifactOnAncestor || 0, gap),
        String(c.onBranch || 0),
        bp.length
          ? bp.map((x) => `${x.id}${x.fixesRef ? `（修 ${x.fixesRef}）` : ''}`).join('、')
          : '—',
        (v.dependsOn || []).join(', ') || '—',
        v.branch || '—',
        v.anchorTag || '—',
        v.releaseTag || '—',
      ];
      return {
        // 版本里程碑 → 切片页，预置该版本的 group 过滤（与 /api/slices 的
        // group.key 同口径：planId + version，ADR-181 §5.2）。过滤状态写进 hash。
        onClick: () => {
          sliceFilter.group = `${plan.id}/${v.version}`;
          sliceFilter.view = 'all';
          sliceFilter.text = '';
          render('slices');
        },
        cells: cells,
      };
    });
    fold.foldBody.appendChild(
      table(
        [
          '版本',
          '版本状态',
          '计划片数',
          '盘上有片',
          '盘上完成',
          '本版分支有产物（随祖先并入另标）',
          '状态文件进分支',
          '待回移植',
          '依赖',
          '分支',
          '交付锚点',
          '正式发布 tag',
        ],
        rows,
      ),
    );
    // 逐版展开：是**哪几片**合入了、哪几片还欠着（见 versionMergeFold 的说明）
    for (const v of plan.versions || []) {
      const detail = versionMergeFold(v);
      if (detail) fold.foldBody.appendChild(detail);
    }
  }
  target.appendChild(fold);
}

/**
 * 「分支上有产物」单元格 —— 本版分支命中 / 随祖先版本并入 / 盘上完成却两边都查不到。
 *
 * 为什么拆两列（ADR-126r2）：栈式版本（v2 从 v1 切出）里，本版**没有**
 * 祖先片的 trailer 提交 —— 只报「本版 0 片」会把「这版什么都没做」当成结论。
 * 实测 nimrtc-v14 v3：本版命中 1 片，祖先分支上另有 20 片。
 *
 * 两边都查不到**不是**坏事：产物可能在别的版本分支上（归属错位），
 * 或者这版还没合。这一格只说事实，不下结论（ADR-114 决策二的精神）。
 */
function artifactCountCell(own, anc, gap) {
  var box = el('span', null, String(own));
  if (anc > 0) {
    const a = el('span', 'badge live-active', `+ ${anc} 随祖先版本`);
    a.title = '这些片的产物在祖先版本分支上（栈式版本的常态）—— 已随祖先进入本版';
    box.appendChild(document.createTextNode(' '));
    box.appendChild(a);
  }
  if (gap > 0) {
    const w = el('span', 'badge live-stale', `${gap} 片两边都查不到`);
    w.title =
      '这些片在盘上是 completed，但所属版本分支与它的祖先分支上都没有它们的 Refs-Slice 提交' +
      '—— 可能合到了别的分支（归属错位），也可能还没合。逐片看产物证据列。';
    box.appendChild(document.createTextNode(' '));
    box.appendChild(w);
  }
  return box;
}

/**
 * 「眼下该做什么」—— 总览页的第一块。
 *
 * **判定不在前端**：服务端给的是 `core/pending/` 排好序的清单
 * （与 CLI 的 `zelto next` / `zelto suggest` / `zelto dashboard` 同一份）。
 * 这里只渲染 —— 前端不重排、不自己判断「什么更急」。
 *
 * 为什么这么设计：
 *
 *   1. **一处结论**：以前驾驶舱首屏只有状态（在跑几片、待签几片），
 *      没有动作 —— 人看到「3 片待签」还得自己回想该敲哪条命令。
 *   2. **异常优先**：zelto 的北极星是无人值守完成率 —— 人来得越少越好，
 *      来了只看需要人管的事。清单按「越该人管越靠前」排，
 *      「正在顺利跑」排在最后（core/pending/types.ts 的优先级表）。
 *   3. **不编**：拿不到清单就整块不显示，不自己编一份出来。
 *
 * @param pending `/api/pending-actions` 的返回；null = 拿不到
 */
function renderNextActions(target, pending) {
  if (!pending || !Array.isArray(pending.items)) return;

  const items = pending.items;
  const block = el('div', `next-block${pending.top ? ' top' : ''}`);

  if (items.length === 0) {
    // 「没事要做」是**好消息**，值得明说 —— 别让人对着空页面猜。
    block.appendChild(el('div', 'next-top', '眼下没有需要人管的事'));
    block.appendChild(el('p', 'next-why', 'agent 自己跑着；跑完会出现在这一页。'));
    target.appendChild(block);
    return;
  }

  // ── 大号提示：就这一件 ──
  const top = pending.top;
  if (top) {
    const line = el('div', 'next-top');
    line.appendChild(el('span', `next-kind ${top.kind}`, pendingKindLabel(top.kind)));
    line.appendChild(el('span', 'what', top.prepare || top.title));
    if (top.id) line.appendChild(el('span', 'who', top.id));
    block.appendChild(line);

    // ── ADR-147：大号提示这一处**也**给按钮 ──
    //
    // 「眼下最该做的一件事」是整个首屏的核心 ——
    // 只在这里给命令，人还是要切终端。所以这里给**同一个**动作按钮。
    //
    // 用同一份 `pendingActions` —— 大号提示与其余待办**同源**，
    // 不许两处各写一套（那会漂移）。
    const topActions = pendingActions(top);
    if (topActions.length > 0) {
      const topBox = el('div', 'next-actions next-actions-top');
      for (const a of topActions) {
        const b = el('button', `btn ${a.tone || ''}`, a.label);
        b.type = 'button';
        b.title = a.hint || a.label;
        b.addEventListener('click', (ev) => {
          ev.stopPropagation();
          a.run(b);
        });
        topBox.appendChild(b);
      }
      block.appendChild(topBox);
    }

    // 命令做成可点的 —— 人看完就该能开工，而不是抄一行命令。
    if (top.action) {
      const cmd = el('code', 'next-cmd', top.action);
      cmd.title = '点一下复制这条命令';
      cmd.addEventListener('click', () => {
        copyText(cmd.textContent);
      });
      block.appendChild(cmd);
    }
    if (top.reason) block.appendChild(el('p', 'next-why', top.reason));
  }

  // ── 其余待办（2026-11-30：按类别分组 + 折叠）──────────────────────
  //
  // 病灶（实测本仓 2026-11-30）：这一块原本平铺 **47 条**待办，
  // 占 **1606px** —— 而总览页整页高 5257px（视口的 5.1 倍）。
  //
  // 人打开总览，**第一屏看到的全是流水账**，
  // 而「待签字几片」「花了多少钱」这些一眼就该知道的事要翻 3000px 才看得到。
  //
  // 改法：**按类别分组，组内折叠**。
  //
  // 为什么按**类别**分组、而不是简单折叠成一坨：
  // 服务端已经给了 `groups`（类别 → 标签 + 条数 + 条目）——
  // 与 CLI `zelto suggest` 的分段**同一份**（core/pending/rank.ts）。
  // 前端不重排、不自己分档 —— 那会造出第二套结论。
  //
  // 为什么**每一组都默认展开 / 收起**而不是全展或全折：
  // 「该人管的那一类」是这次来的目的 —— 它应该直接看得见；
  // 而「待合并 24 条」这种**清单性**的，标题已经给了条数，
  // 人想看时点开即可。全折等于把结论也藏起来了。
  //
  // 但「该人管的」是哪一类，前端**不判断** ——
  // 判据在服务端（`core/pending/rank.ts` 的优先级表）。
  // 前端只按服务端给的**顺序**（优先级从高到低）呈现，全部默认收起。
  const rest = items.slice(1);
  if (rest.length > 0) {
    // ── 分组：顺序与标签取自服务端，成员取自 `rest` ──────────────────
    //
    // 2026-12-11 修：原来直接用 `pending.groups`，而它是按**全部** items
    // 分组的（含大号提示那一条）—— 于是同一条待办被画两遍：
    // 顶部「待发签 v2-completion-help」，下面分组里又是「待发签 v2-completion-help」。
    //
    // 为什么不是「从 groups 里按 id 剔掉 top」：id 不唯一
    // （同一片可能同时有「待签」和「待合」两类），按 id 剔会误伤。
    // 也不能按对象身份剔：groups 与 items 过了一趟 JSON，不是同一批对象。
    //
    // 改成**按 kind 重新分桶**：服务端仍决定「有哪些组、什么顺序、叫什么」
    // （那是排序口径的真源），前端只把 rest 按 kind 装进去。
    // 不重排、不自己分类、也不可能重复。
    const serverGroups = Array.isArray(pending.groups) ? pending.groups : [];
    let groups = [];
    if (serverGroups.length > 0) {
      const byKind = new Map();
      for (const it of rest) {
        if (!byKind.has(it.kind)) byKind.set(it.kind, []);
        byKind.get(it.kind).push(it);
      }
      for (const g of serverGroups) {
        const gItems = byKind.get(g.kind) || [];
        if (gItems.length === 0) continue;
        groups.push({ kind: g.kind, label: g.label, items: gItems });
      }
      // 服务端没给到的类别（老服务 / 新类别）别丢掉。
      const covered = new Set(groups.map((g) => g.kind));
      for (const g of groupRestLocally(rest)) {
        if (!covered.has(g.kind)) groups.push(g);
      }
    } else {
      groups = groupRestLocally(rest);
    }
    // 第一组原来默认展开（那是「最该人管的」那一类）——
    // 2026-12-11 改为**全部默认收起**：展开与否完全由用户决定。
    // 大号提示（就这一件）本来就摆在分组之上，最要紧的那件事没有被藏起来；
    // 而分组标题自带条数，不展开也知道各组有几条。
    // 用户点开/收起之后，状态由 preserveOpenWithin 跨轮询保住，不会被重置。
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const gItems = g.items || [];
      if (gItems.length === 0) continue;
      const fold = collapsible(
        `${g.label || pendingKindLabel(g.kind)}（${gItems.length}）`,
        '点开看逐条',
      );
      for (const it of gItems) {
        fold.foldBody.appendChild(pendingRow(it));
      }
      block.appendChild(fold);
    }
  }

  target.appendChild(block);

  // ── 其它根的待办（ADR-112）──
  //
  // 仓库根之外的版本目录各有各的待办 —— 不列出来，人不知道「那边也有活」。
  // 折叠成一行计数，点开才看 —— 别让它抢首屏的注意力。
  if (Array.isArray(pending.byRoot)) {
    const others = pending.byRoot.filter(
      (r) => r.scope !== 'root' && r.items && r.items.length > 0,
    );
    for (const r of others) {
      const details = el('details');
      details.appendChild(
        el('summary', 'muted small', `版本目录 ${r.label || '?'}：还有 ${r.items.length} 件待办`),
      );
      const list = el('div', 'next-list');
      for (const it of r.items) {
        list.appendChild(pendingRow(it, false));
      }
      details.appendChild(list);
      target.appendChild(details);
    }
  }
}

/**
 * 待办固定栏的更新入口（2026-12-11）。
 *
 * 病灶：待办原来是 main 里一块异步补位的 div，而 main 每 5 秒轮询整块重建
 * —— 每轮都「先空约 1 秒再填满」，看起来在闪（实测 MutationObserver：
 * 12 秒里 next-block 出现两次 ABSENT）。
 *
 * 修法：待办搬进 main 之外的固定栏（#todo-panel），并在这里做两件事：
 *   1. **内容没变就不碰 DOM** —— 轮询数据没变时连重建都不发生；
 *   2. 真要重画时，**保住折叠的展开状态**（人点开的那一折不自己合上）。
 *
 * 判据：新内容与上次渲染的文本完全相同 → 跳过。
 * 用整块文本而不是逐项比较 —— 待办是服务端排好序的清单，
 * 同样的清单就该是同样的 DOM；逐项比较只会多出一份容易漂的判定。
 */
let lastTodoSignature = null;
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function updateTodoPanel(pending) {
  if (!todoBody) return;
  if (!pending || !Array.isArray(pending.items)) return; // 拿不到就不编（保持上一份）
  const holder = document.createElement('div');
  renderNextActions(holder, pending);
  const signature = holder.textContent;
  if (signature === lastTodoSignature) return; // 没变 —— 不闪
  const restoreOpen = preserveOpenWithin(todoBody);
  clear(todoBody);
  while (holder.firstChild) todoBody.appendChild(holder.firstChild);
  restoreOpen();
  lastTodoSignature = signature;
}

/**
 * 记住一组 `<details>` 的展开状态，返回「重建后还原」的函数。
 *
 * 键用 summary 的文本（重复的标题再加一个出现序号）——
 * 列表顺序稳定，且同一折的标题在两次渲染间不变；
 * 用序号而不是纯下标，是因为条目增减时下标会整体错位，
 * 而「第 2 个『执行目录脉络』」不会。
 */
function preserveOpenWithin(root) {
  const keyOf = () => {
    const seen = new Map();
    const keys = new Map();
    for (const d of root.querySelectorAll('details')) {
      const base = d.querySelector('summary')?.textContent || '';
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      keys.set(d, `${base}#${n}`);
    }
    return keys;
  };
  const before = keyOf();
  const state = new Map();
  for (const [d, k] of before) state.set(k, d.open);
  return function restore() {
    for (const [d, k] of keyOf()) {
      if (state.has(k)) d.open = state.get(k);
    }
  };
}

/**
 * 一条待办 —— 一行。
 *
 * 拆出来是因为同一份行在两个地方用（其余待办的分组折叠里、
 * 其它根的待办里），以前是两份**抄写**的代码 ——
 * 改一处忘另一处，样式就两边不一样了。
 *
 * @param withCmd 是否带可点的命令（根的待办带，其它根的不带 —— 那边是别人的活）
 */
function pendingRow(it, withCmd) {
  const row = el('div', 'next-item');
  row.appendChild(el('span', `next-kind ${it.kind}`, pendingKindLabel(it.kind)));
  row.appendChild(el('span', 'id', it.id || it.title));
  row.appendChild(el('span', 'prep', it.prepare || ''));

  // ── ADR-147：待办直接可操作 ────────────────────────────────────────
  //
  // 之前只有一行可点的命令 —— 人的动线是「看网页 → 复制 → 切终端 → 粘贴」。
  // 驾驶舱在最该起作用的时候把人赶走了。
  //
  // **按语义配操作，不按类别配**（ADR-147 决策六）：
  // 只读类（自动恢复过）配「执行」按钮是骗人 —— 点了什么都不会变。
  var actions = pendingActions(it);
  if (actions.length > 0) {
    const box = el('span', 'next-actions');
    for (const a of actions) {
      const b = el('button', `btn ${a.tone || ''}`, a.label);
      b.type = 'button';
      b.title = a.hint || a.label;
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        a.run(b);
      });
      box.appendChild(b);
    }
    row.appendChild(box);
  }

  if (withCmd !== false && it.action) {
    const cmd = el('code', 'next-cmd', it.action);
    cmd.title = '点一下复制这条命令';
    cmd.addEventListener('click', () => {
      copyText(cmd.textContent);
    });
    row.appendChild(cmd);
  }
  return row;
}

/**
 * 一条待办该配哪些操作 —— **按语义**，不按类别（ADR-147 决策六）。
 *
 * 每条待办的语义不同，能做的事也不同：
 *   · 草稿      → 确认 / 作废（两个方向相反的决定，各自带理由）
 *   · 待合并    → 合并（两步：预览 → 确认）
 *   · 版本      → 交付（视 versionAction 而定）
 *   · 待签/待发签 → 去签字页签
 *   · 切片状态  → 冻结 / 开跑（视状态而定）
 *   · 自动恢复过 → **没有**操作（那是「看一眼」，不是「做一件事」）
 *
 * **前端不预判「能不能做」**（ADR-147 决策七）——
 * 真正的门在服务端，前端只负责把该做的入口摆出来。
 *
 * @returns Array<{ label, tone, hint, run(btn) }>
 */
function pendingActions(it) {
  // ADR-147 决策十：版本目录里的片**不在这里合** ——
  // 那边合的是版本分支（那是 ship 的内部步骤），不是主干。
  // 所以版本目录的待办只给「只读类」的动作。
  const inVersionRoot = it.scope === 'version';

  // 这条待办属于哪个根 —— 动作必须落回**那个**根（ADR-112）。
  //
  // 为什么不能用 `currentLocation`：待办清单里混着别的根的条目
  // （「版本目录 v3：还有 N 件待办」那一段）——
  // 用当前视图的位置发请求，就是把 A 根的活干到 B 根上。
  const loc = it.scope ? { scope: it.scope, label: it.label || null } : currentLocation;

  switch (it.kind) {
    case 'draft': {
      // 决策五：确认与作废是**两个**按钮（语义相反，后果都不可逆）。
      if (!it.draftKind) return [];
      const kind = it.draftKind;
      const id = it.id;
      return [
        {
          label: '✓ 确认',
          tone: 'ok',
          hint: `确认这份${draftKindLabel(kind)}草稿 —— 需要写明理由`,
          run: (btn) => {
            openDraftReasonModal(kind, id, 'confirm', it.title, btn, loc);
          },
        },
        {
          label: '✕ 作废',
          tone: 'bad',
          hint: `作废这份${draftKindLabel(kind)}草稿 —— 终态，不能再确认`,
          run: (btn) => {
            openDraftReasonModal(kind, id, 'discard', it.title, btn, loc);
          },
        },
      ];
    }

    case 'merge': {
      // 决策二：合并是**两步** —— 这里的按钮只开预览，不直接合。
      if (inVersionRoot) return [];
      const mergeId = it.id;
      return [
        {
          label: '合并…',
          tone: 'ok',
          hint: '先看合并预览（哪些片、合到哪、会不会冲突），确认后才真的合',
          run: (btn) => {
            openMergePreviewModal(mergeId, it.title, btn, loc);
          },
        },
      ];
    }

    case 'version': {
      // 决策四：ship 要显式确认，且预览必须显示**要打的 tag**。
      //
      // 只有 ship 能在网页上做 —— deliver（版本级验收）要跑门禁，
      // 那是服务端的事；adopt / status 只是查看。
      if (it.versionAction !== 'ship') return [];
      if (inVersionRoot) return [];
      const vLabel = it.versionLabel || it.id;
      const vPlan = it.versionPlanId || null;
      return [
        {
          label: '交付…',
          tone: 'ok',
          hint: '先看交付预览（版本分支、合入目标、要打的 tag），确认后才真的交付',
          run: (btn) => {
            openShipPreviewModal(vLabel, vPlan, it.title, btn, loc);
          },
        },
      ];
    }

    case 'sign':
    case 'requestSign': {
      // 签字有专门的页签，且签字要逐项确认 —— 待办行只做「跳过去」。
      return [
        {
          label: '去签字',
          tone: '',
          hint: '去「待签字」页签逐片确认',
          run: () => {
            render('signs');
          },
        },
      ];
    }

    case 'sliceState': {
      // 未开始的片：冻结（draft）或开跑（frozen）。
      //
      // ZD-078：具体是哪个**由服务端给的 `actionKind` 决定** —— 前端不猜，
      // 也不许去解析 `action` 那句人话（`indexOf('freeze')` 这种）。
      // 人话会改（文案调整、命令加旗标），解析人话 = 前端一份随时会失效的判定。
      const kind = it.actionKind;
      if (kind === 'freeze') {
        const fid = it.id;
        return [
          {
            label: '❄ 冻结',
            tone: '',
            hint: '冻结规格（与 zelto freeze 同一份编排）',
            run: (btn) => {
              doFreeze(fid, btn, false, loc);
            },
          },
        ];
      }
      if (kind === 'run') {
        const rid = it.id;
        return [
          {
            label: '▶ 开跑',
            tone: 'ok',
            hint: '起一个后台 agent（与 zelto run 同一份编排）',
            run: (btn) => {
              doRun(rid, btn, loc);
            },
          },
        ];
      }
      return [];
    }

    case 'rerun': {
      // 退回待重跑 —— **重跑**，不是「续跑」。
      //
      // ZD-078：这里的原实现是 `doResume`（「↻ 续跑」），
      // 而「退回待重跑」这一类是**人说了要改**（`sign --revise`）——
      // 这片**从来没停机过**（`stall.class === null`）。
      // `resume` 的判据恰恰是「停过机」→ 走 resume **必然失败**，
      // 而且与 CLI 对同一片给出的命令**相反**（CLI 给的是 `zelto run <id>`）。
      //
      // 动作由服务端给的 `actionKind` 决定（`run` / `freeze`）——
      // 前端不按 `kind` 猜，也不解析 `action` 人话。
      const rrKind = it.actionKind;
      const rrId = it.id;
      if (rrKind === 'run') {
        return [
          {
            label: '▶ 重跑',
            tone: 'warn',
            hint: '带着评审意见重跑这片（不是「恢复」—— 它没停机过）',
            run: (btn) => {
              doRun(rrId, btn, loc);
            },
          },
        ];
      }
      if (rrKind === 'freeze') {
        return [
          {
            label: '❄ 重新冻结',
            tone: 'warn',
            hint: '改完规格重新钉基线（退回上游 —— 方向不对，改规格去）',
            run: (btn) => {
              doFreeze(rrId, btn, true, loc);
            },
          },
        ];
      }
      // 没有 `actionKind` —— **不配按钮**。
      //
      // 宁可这一行没有按钮，也不要给一个**必然失败**的按钮：
      // 人点一下报错，会以为驾驶舱坏了（ZD-078 的原始病灶）。
      return [];
    }

    case 'autoResolved': {
      // 重试预算耗尽（自愈过多次）—— 下一步失败就会直接停机。
      // 唯一有意义的动作是**重置预算**（与 `zelto resume --reset-retry` 同一份编排）。
      //
      // 为什么配按钮而不是像以前那样什么都没有：预算耗尽时这一行
      // 是「需要人做一件事」，不是「看一眼」；而计数器只在人显式重置时清零，
      // 没有按钮它就永远挂在待办里（ADR-147 决策六的语义判据）。
      const arid = it.id;
      return [
        {
          label: '↻ 重置重试预算',
          tone: 'warn',
          hint: '清零自动重试计数，让这片能再次自动重试（不重跑，只重置预算）',
          run: (btn) => {
            doResetRetry(arid, btn, loc);
          },
        },
      ];
    }

    default:
      // 长跑 / 停机 —— 只读类，**不配按钮**（决策六）。
      return [];
  }
}

/** 草稿种类的中文名。 */
function draftKindLabel(kind) {
  var map = { require: '需求', design: '设计', plan: '版本计划' };
  return map[kind] || kind;
}

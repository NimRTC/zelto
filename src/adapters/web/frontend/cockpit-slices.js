// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewSlices(target, planReady) {
  // ── 三个接口并发取（2026-11-28）────────────────────────────────────
  //
  // 原来这里是**串行**的：`slices` → `plan-coverage` → `worktrees`，
  // 实测三者相加约 840ms（197 + 539 + 100），一个接一个等。
  //
  // 但这三个接口**互不依赖** —— 切片列表不需要计划索引才能渲染，
  // 工作区脉络也不需要切片列表。所以直接并发。
  //
  // 口径与总览页一致（viewOverview 已经是 Promise.all）：
  // **能并发就并发**，不要把三个独立请求串成一条链。
  //
  // 注意「失败就当没有」的语义保持不变 —— 计划索引拿不到就不出「计划」列，
  // 工作区脉络拿不到就整节不显示（不编）。
  // 渐进渲染：先画列表（slices 快），plan-coverage 到了再补「计划」列与产物证据。
  // 先以无计划索引画出表格（产物证据格暂为「—」），补位时重建表格节点——
  // 表格不大，重建比逐格找节点简单且不会错位。
  const myToken = renderToken;
  const planCoverageP = apiGet('/api/plan-coverage').catch(() => null);
  const worktreesP = apiGet('/api/worktrees').catch(() => null);
  const specOnlyP = apiGet('/api/slices/spec-only').catch(() => []);
  const slices = await apiGet('/api/slices');
  const specSlices = await specOnlyP;
  // 计划索引优先用**记忆里的上一份**（与总览页同一个 slowMemory）。
  //
  // 为什么不能每轮都从空开始（2026-12-14）：plan-coverage 要 4–42 秒，
  // 首画时它必然还没回来 → 表格少了「计划」「产物证据」两列 →
  // 与 main 里上一轮的内容不同 → 轮询判定「变了」→ 整块重建 →
  // 两列消失 → 接口回来再画上去。每 5 秒一轮，看起来就是一直在闪。
  const rememberedCoverage = slowMemory.get('plan-coverage');
  let planIndex = rememberedCoverage ? buildPlanIndex(rememberedCoverage) : null;
  if (planReady && !planIndex) {
    // 「补位那一轮」—— 只在记忆里确实没有时才真的等一次。
    const pc = await planCoverageP;
    if (pc) {
      slowMemory.set('plan-coverage', pc);
      planIndex = buildPlanIndex(pc);
    }
  }
  if (!planReady && !planIndex) {
    // 首画：不让慢接口拖住列表 —— 到了再**补画一次**。
    planCoverageP.then((pc) => {
      if (!pc) return; // 拿不到就不编（不出「计划」列）
      slowMemory.set('plan-coverage', pc);
      // 补画走与轮询**同一条**离屏替换路径（requestRedraw）。
      //
      // 不能直接把重画落到 `target`（2026-12-14 顺带发现的旧 bug）：
      // `target` 是这一轮的离屏容器，`render()` / `refreshSilently()` 在
      // 视图函数返回后就把它搬进 main 并清空了 —— 对着它重画等于画进一个
      // 已经不在文档里的节点，「计划」列要等到下一轮轮询才碰巧出现。
      if (myToken === renderToken) requestRedraw('slices');
    });
  }
  clear(target);
  target.appendChild(el('h2', null, `全部切片（${slices.length}）`));
  // ── 筛选：**原地重画表格**，不重新取数、不重画整页 ────────────────
  //
  // 2026-12-14 修（两个叠在一起的旧 bug）：
  //   ① 原来写的是 `() => viewSlices(target, ...)` —— `target` 是这一轮的
  //      **离屏容器**，视图函数一返回，它的子节点就被搬进 main 并清空了。
  //      那个闭包捕获的是一个**已经脱离文档的空节点**：人在搜索框里打字，
  //      表格照算，却画进了谁也看不见的地方 —— 屏幕上一个字都不变。
  //   ② 就算改对容器，每次按键重跑整个视图也要重新取一次 `/api/slices`
  //      （几百毫秒），人打字就是一顿一顿的。
  //
  // 所以：筛选只重画**表格那一段**（`listSlot` 常驻 main 里），
  // 数据是已经在内存里的那一份（服务端已返回全量，见 sliceFilterBar 说明）。
  // 输入框在 `listSlot` 之外 —— 重画表格不会碰到它，焦点与光标位置都保住。
  const listSlot = el('div');
  /** 命中的行 —— 过滤只改「显示什么」，不改任何事实。 */
  const shown = slices.filter(sliceMatches);
  const filter = sliceFilterBar(
    slices.length,
    () => {
      // 重新筛一遍（用内存里那一份，服务端已返回全量）——
      // 计数与表格必须来自**同一次**判定，否则「显示 12 / 15 片」
      // 与表格里的行数会在极端情况下对不上。
      const rows = slices.filter(sliceMatches);
      sliceArchiveLimit = {};
      sliceArchiveOpen = {};
      drawList(listSlot, rows, specSlices);
      if (filter.refreshCounts) filter.refreshCounts();
      filter.count.textContent = `${rows.length} / ${slices.length} 片`;
      if (typeof writeHash === 'function') writeHash();
    },
    { slices, specSlices },
  );
  target.appendChild(filter.bar);

  // ── 执行目录脉络（多工作区进展）─────────────────────────────────
  //
  // 切片表只分「仓库根 / 版本目录」两类根；同一仓库在盘上还有别的工作区
  // （zelto run 建的执行目录、git 额外工作区）。先把「几条战线」摆出来，
  // 每条战线附上它名下的切片与分支/HEAD —— 再往下才是逐片明细。
  // 拿不到就整节不显示（不编）—— 但上一份成功的会先画出来（见 slowSlot）。
  const updateWorktrees = slowSlot(target, 'worktrees', renderWorktreeMap);
  worktreesP.then((m) => {
    if (myToken !== renderToken) return;
    updateWorktrees(m);
  });

  // ── ADR-112：按「根」分组 ────────────────────────────────────────
  //
  // 合并后的总数会让人以为「都在一个地方」。实际上 v3 集成目录里的
  // 那十几片是**另一份 zelto 状态**（`zelto web` 以前根本看不到它们）——
  // 「哪片在哪个根」是一个要人去做决定的事实（签字/门禁去哪个目录）。
  //
  // 分组判据是列表行上的 scope + label（服务端给的归属），不按 id 猜。
  target.appendChild(listSlot);
  drawList(listSlot, shown, specSlices);
  filter.count.textContent = `${shown.length} / ${slices.length} 片`;

  /**
   * 把「按根分组 → 开发切片 / 基线切片」两张表画进 `into`。
   *
   * 抽成函数是为了筛选能**原地重画**（见上面 listSlot 的说明）——
   * 这样按键时不再重新取数，也不会把输入框连同焦点一起重建掉。
   */
  function drawByOwnership(into, rows) {
    if (!planIndex) {
      into.appendChild(
        el('p', 'muted', '正在按归属分组…（计划索引加载中，先按开发/基线 + 更新时间显示）'),
      );
    }
    const byId = new Map(rows.map((s) => [s.id, s]));
    // Filter respects category/text/state already applied in rows; but ghost/planned ordering comes from plan groups.
    const catFilter =
      sliceFilter.category && sliceFilter.category !== 'all' ? sliceFilter.category : null;
    var rendered = new Set();
    function headers(withPlan) {
      const h = ['切片', '标题', '状态', '所在根'];
      if (withPlan) h.push('计划');
      h.push(
        '分支证据',
        '产物证据',
        '活性 / 进度',
        '追溯(需/契/测)',
        '写集',
        '运行',
        '花费',
        '更新',
      );
      return h;
    }
    function renderRows(list) {
      return list.map((s) => devRow(s, !!planIndex));
    }
    // Planned groups in server order
    if (
      planIndex?.__groups &&
      (!catFilter || catFilter === 'planned' || catFilter === 'baseline')
    ) {
      into.appendChild(el('h2', null, '计划内'));
      for (const plan of planIndex.__groups) {
        const planVersions = [];
        for (const ver of plan.versions) {
          const dev = [];
          const base = [];
          const ghosts = [];
          for (const ps of ver.slices) {
            const s = byId.get(ps.id);
            if (s) {
              rendered.add(s.id);
              if (ownershipCategoryOf(s) === 'baseline') base.push(s);
              else dev.push(s);
            } else if (ps.onDisk === false) ghosts.push(ps);
          }
          if (dev.length || base.length || ghosts.length)
            planVersions.push({ ver, dev, base, ghosts });
        }
        if (!planVersions.length) continue;
        into.appendChild(el('h3', null, `计划：${plan.title}（${plan.planId}，${plan.status}）`));
        for (const pv of planVersions) {
          const v = pv.ver;
          into.appendChild(
            el(
              'h4',
              null,
              `${v.version} · ${v.status} · ${v.branch || ''} · 可见 ${pv.dev.length + pv.base.length} 片 / 计划共 ${(v.slices || []).length} 片 · 分支有产物 ${v.counts?.artifactOnBranch ?? '—'} · 盘上完成 ${v.counts?.completed ?? '—'}`,
            ),
          );
          if (pv.dev.length) {
            into.appendChild(el('p', 'small', `开发切片（${pv.dev.length}）`));
            into.appendChild(table(headers(!!planIndex), renderRows(pv.dev)));
          }
          if (pv.base.length) {
            into.appendChild(
              el(
                'p',
                'small muted',
                `基线切片（${pv.base.length}）（现状登记，不计进度，ADR-111）`,
              ),
            );
            into.appendChild(table(headers(!!planIndex), renderRows(pv.base)));
          }
          if (pv.ghosts.length && !sliceFilter.text && !catFilter) {
            const grow = pv.ghosts.map((ps) => ({
              cells: [ps.id, ps.title, el('span', 'muted', '未落盘')],
            }));
            into.appendChild(el('p', 'small muted', `未落盘（${pv.ghosts.length}）`));
            into.appendChild(table(['切片', '标题', '状态'], grow));
          }
        }
      }
    } else if (!planIndex) {
      into.appendChild(el('h2', null, '开发切片（临时排序）'));
      const dev = rows.filter(
        (s) => s.kind !== 'baseline' && ownershipCategoryOf(s) !== 'baseline',
      );
      if (dev.length) into.appendChild(table(headers(false), renderRows(dev)));
      // mark planned as rendered so they do not duplicate below (they still appear in their category sections if not marked)
      // Instead: when no planIndex, fall through to category sections for all.
    }
    function section(title, list, note) {
      if (
        catFilter &&
        title.indexOf(catFilter) === -1 &&
        !(catFilter === 'unassigned' && title.indexOf('待处理') >= 0)
      ) {
        /* allow below checks */
      }
      const rest = list.filter((s) => !rendered.has(s.id));
      if (!rest.length) return;
      rest.forEach((s) => {
        rendered.add(s.id);
      });
      into.appendChild(el('h2', null, `${title}（${rest.length}）`));
      if (note) into.appendChild(el('p', 'muted small', note));
      into.appendChild(
        table(
          headers(!!planIndex && title !== '基线（未入计划）'),
          rest.map((s) => {
            const r = devRow(s, !!planIndex);
            // append ownership/delivery note into title cell via badge in status? keep simple: title already; add root badge already present
            return r;
          }),
        ),
      );
    }
    // Only sections matching catFilter (or all)
    const all = rows;
    const hotfix = all.filter((s) => ownershipCategoryOf(s) === 'hotfix');
    const standalone = all.filter((s) => ownershipCategoryOf(s) === 'standalone');
    const baselineUnplanned = all.filter((s) => ownershipCategoryOf(s) === 'baseline');
    const plannedRest = all.filter((s) => ownershipCategoryOf(s) === 'planned');
    const unassigned = all.filter((s) => ownershipCategoryOf(s) === 'unassigned');
    if (!catFilter || catFilter === 'planned') section('计划内（未分组）', plannedRest);
    if (!catFilter || catFilter === 'hotfix')
      section(
        'Hotfix',
        hotfix,
        hotfix.length
          ? `修复对象 ${hotfix.map((s) => s.delivery?.fixesRef || '?').join(', ')} · 目标 ${hotfix.map((s) => s.delivery?.targetBranch || 'main').join(', ')}`
          : '',
      );
    if (!catFilter || catFilter === 'standalone')
      section(
        '独立主干',
        standalone,
        standalone.length
          ? standalone
              .map((s) => s.delivery?.reason || '')
              .filter(Boolean)
              .join('；')
          : '',
      );
    if (!catFilter || catFilter === 'baseline')
      section('基线（未入计划）', baselineUnplanned, '描述现状，不计进度（ADR-111）');
    if (!catFilter || catFilter === 'unassigned') {
      // sub-counts by reason
      const counts = {};
      unassigned.forEach((s) => {
        const r = s.ownership?.reason || 'draft';
        counts[r] = (counts[r] || 0) + 1;
      });
      const summary = Object.entries(counts)
        .map(([k, v]) => `${k} ${v}`)
        .join(' · ');
      section('待处理', unassigned, summary ? `按原因：${summary}` : '');
    }
    // If planIndex absent, planned section above already rendered; baseline dev split in temporary view may duplicate — rendered set prevents.
    if (!planIndex) {
      const rest = rows.filter((s) => !rendered.has(s.id));
      if (rest.length) {
        into.appendChild(el('h2', null, `其余（${rest.length}）`));
        into.appendChild(table(headers(false), renderRows(rest)));
      }
    }
  }
  function rootBadgeCell(s) {
    var b = el('span', 'badge', rootName(s.scope, s.label));
    b.title = '状态所在根（物理位置）；归属分组看计划/类别';
    return b;
  }
  function devRow(s, withPlan) {
    var wd = '';
    if (s.escalated) wd = ' 🚨已上报';
    else if (s.recoveries > 0) wd = ` 自愈${s.recoveries}次`;
    var cells = [s.id, s.title, stateBadge(s.state, s)];
    cells.push(rootBadgeCell(s));
    if (withPlan) cells.push(planCell(planIndex, s.id));
    cells.push(
      branchCell(s),
      artifactCell(planIndex, s.id),
      livenessCell(s),
      traceCounts(s.trace),
      String(s.writeCount),
      s.runCount === 0 ? '—' : (s.lastRunOk ? `✅ ${s.runCount}` : `❌ ${s.runCount}`) + wd,
      costCell(s),
      new Date(s.updatedAt).toLocaleString(),
    );
    return {
      onClick: () => {
        showSliceDetail(s.id, false, { scope: s.scope, label: s.label });
      },
      cells: cells,
    };
  }

  function titleCellOf(s) {
    const box = el('span');
    if (!s.title || s.title === s.id) {
      box.appendChild(el('span', 'muted', '（标题同 id）'));
    } else {
      box.appendChild(el('span', 'slice-title', s.title));
    }
    const n = s.trace?.counts?.requirements;
    if (typeof n === 'number') box.appendChild(el('div', 'muted small', `验收 ${n} 条`));
    return box;
  }
  function cockpitRow(s) {
    const nextBox = el('span');
    nextBox.appendChild(el('span', null, nextLabelOf(s)));
    const btnLabel = actionButtonLabel(s);
    if (btnLabel && needsOf(s)) {
      const b = el('button', 'btn small slice-action', btnLabel);
      b.type = 'button';
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        showSliceDetail(s.id, false, { scope: s.scope, label: s.label });
      });
      nextBox.appendChild(document.createTextNode(' '));
      nextBox.appendChild(b);
    }
    const idBox = el('span', 'slice-id-root');
    idBox.appendChild(document.createTextNode(s.id));
    idBox.appendChild(rootBadgeCell(s));
    return {
      onClick: () => showSliceDetail(s.id, false, { scope: s.scope, label: s.label }),
      cells: [stateDot(s), idBox, titleCellOf(s), nextBox, timeCell(s), cockpitCost(s)],
    };
  }
  function sortAttention(list) {
    const rank = (x) =>
      typeof x.attentionPriority === 'number'
        ? x.attentionPriority
        : ({ answer: 0, gate: 1, resume: 1, sign: 2, view: 3 }[nextKindOf(x)] ?? 99);
    return [...list].sort((a, b) => {
      const d = rank(a) - rank(b);
      if (d) return d;
      const ta = Date.parse(a.attentionSince || a.lastActivityAt || a.updatedAt || '') || 0;
      const tb = Date.parse(b.attentionSince || b.lastActivityAt || b.updatedAt || '') || 0;
      return ta - tb;
    });
  }
  function sortGroupRows(list) {
    // 服务端已按 group.order 排好序（ADR-181 §5.2：计划内行序 = 计划文件序位，
    // 与 updatedAt 无关）—— 前端只读取呈现，不重排。只有拿不到 group
    // （服务端未附加，退回「未分组」桶）时才用稳定排序兜底。
    if (list[0]?.group) return list;
    const rank = (x) =>
      x.state === 'running' ? 0 : needsOf(x) ? 1 : x.state === 'completed' ? 3 : 2;
    return [...list].sort(
      (a, b) =>
        rank(a) - rank(b) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
    );
  }
  function archiveTable(into, key, list, rowFn) {
    const limit = sliceArchiveLimit[key] || 25;
    const shownRows = list.slice(0, limit);
    into.appendChild(table(COCKPIT_HEADERS, shownRows.map(rowFn)));
    if (list.length > shownRows.length) {
      const more = el(
        'button',
        'btn small archive-more',
        `加载更多（已显示 ${shownRows.length} / ${list.length}）`,
      );
      more.type = 'button';
      more.addEventListener('click', () => {
        sliceArchiveLimit[key] = limit + 25;
        if (!sliceFilter.text) sliceArchiveOpen[key] = true;
        drawList(
          into.closest('[data-slices-list]') || into.parentNode,
          currentCockpitRows,
          currentCockpitSpecs,
        );
      });
      into.appendChild(more);
    }
  }
  var currentCockpitRows = [];
  var currentCockpitSpecs = [];
  function specRow(sp) {
    return {
      cells: [
        el('span', 's-dot s-dot-spec'),
        sp.id,
        sp.title === sp.id ? el('span', 'muted', '仅规格未启动') : `${sp.title}（仅规格未启动）`,
        '仅规格未启动',
        '—',
        '未计量',
      ],
    };
  }
  function drawCockpit(into, rows, specSlices) {
    currentCockpitRows = rows;
    currentCockpitSpecs = specSlices || [];
    const view = sliceFilter.view || 'all';
    const searching = !!sliceFilter.text;
    const specs = (specSlices || []).filter(specMatches);
    if (!rows.length && !specs.length) {
      into.appendChild(
        el('p', 'muted', searching ? '没有找到匹配的切片。试试 id 或标题关键词。' : '暂无切片。'),
      );
      return;
    }
    const runningCount = rows.filter((x) => x.state === 'running').length;
    // 第 1 层：需要我处理（搜索/筛选到非 all 时仍显示命中的需要我行，但不强行展开归档）
    if (view === 'all' || view === 'needs') {
      const needs = sortAttention(rows.filter(needsOf));
      into.appendChild(el('h2', 'layer-title', `需要我处理（${needs.length}）`));
      if (!needs.length) {
        into.appendChild(
          el(
            'p',
            'muted empty-attention',
            `没有需要你处理的事。正在跑的 ${runningCount} 片在下面。`,
          ),
        );
      } else {
        const needsFold = collapsible(`需要我处理（${needs.length}）`, '按该你动手的优先');
        needsFold.open = true;
        needsFold.classList.add('abnormal');
        for (const s of needs.slice(0, 8)) needsFold.foldBody.appendChild(attentionRow(s));
        into.appendChild(needsFold);
        if (needs.length > 8)
          into.appendChild(el('p', 'muted small', `其余 ${needs.length - 8} 片在下方分组中。`));
      }
    }
    // 第 2 层：当前版本（进行中版本；历史/已完成组进归档）
    //
    // 分组只消费服务端 `group`（ADR-181 §5.2）—— 前端不读计划文件、
    // 不自算归属。`group.key` 是分组键，`group.order.group` 是服务端序位。
    const byGroup = new Map();
    for (const r of rows) {
      const g = r.group?.key ?? '未分组';
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(r);
    }
    const groupKeys = [...byGroup.keys()].sort((a, b) => {
      const ga = byGroup.get(a)[0]?.group?.order?.group;
      const gb = byGroup.get(b)[0]?.group?.order?.group;
      if (typeof ga === 'number' && typeof gb === 'number') return ga - gb;
      return a.localeCompare(b);
    });
    if (
      view === 'all' ||
      view === 'needs' ||
      view === 'running' ||
      view === 'stalled' ||
      view === 'completed'
    ) {
      let anyGroup = false;
      for (const g of groupKeys) {
        const list = byGroup.get(g);
        const inProgress = list.some((x) => x.state !== 'completed' && x.state !== 'abandoned');
        if (!inProgress && view !== 'completed' && !searching) continue;
        if (view === 'completed' && inProgress && !searching) continue;
        anyGroup = true;
        const done = list.filter((x) => x.state === 'completed').length;
        const running = list.filter((x) => x.state === 'running').length;
        const fold = collapsible(
          `${g}（${list.length} 片）`,
          `已完成 ${done} / 共 ${list.length} · 在跑 ${running} · 共 ${list.length}`,
        );
        if (inProgress || searching || view === 'completed') fold.open = true;
        const sorted = sortGroupRows(list);
        // 懒渲染仅用于纯归档；当前版本组直接渲染（组行数有限）
        fold.foldBody.appendChild(table(COCKPIT_HEADERS, sorted.map(cockpitRow)));
        into.appendChild(fold);
      }
      if (!anyGroup) into.appendChild(el('p', 'muted small', '当前版本没有匹配的切片。'));
    }
    // 第 3 层：全部归档（默认折叠，懒渲染首 25 行，展开状态记住）
    if (view === 'all' || view === 'completed' || view === 'spec-only' || searching) {
      // 归档只收终态：completed / abandoned 才进来。
      // frozen 是「待执行」不是归档 —— 它留在所属组的待执行行里（ADR-181 一期 AC-02）。
      const archived = rows.filter((x) => x.state === 'completed' || x.state === 'abandoned');
      const sub = (key, title, list, rowFn) => {
        if (!list.length) return;
        const fold = collapsible(title, `${list.length} 片`);
        fold.dataset.archiveKey = key;
        const openWanted =
          searching || view === 'spec-only' || view === 'completed' || sliceArchiveOpen[key];
        if (openWanted) fold.open = true;
        let rendered = false;
        const render = () => {
          if (rendered) return;
          rendered = true;
          clear(fold.foldBody);
          archiveTable(fold.foldBody, key, list, rowFn);
        };
        if (openWanted) render();
        fold.addEventListener('toggle', () => {
          if (fold.open) {
            sliceArchiveOpen[key] = true;
            render();
          }
        });
        into.appendChild(fold);
      };
      sub(
        'completed',
        `已完成 (${archived.filter((x) => x.state === 'completed').length})`,
        archived.filter((x) => x.state === 'completed'),
        cockpitRow,
      );
      sub(
        'abandoned',
        `已废弃 (${archived.filter((x) => x.state === 'abandoned').length})`,
        archived.filter((x) => x.state === 'abandoned'),
        cockpitRow,
      );
      if (view !== 'completed') sub('spec-only', `仅规格未启动 (${specs.length})`, specs, specRow);
    }
    if (view === 'spec-only' && specs.length) {
      into.appendChild(
        el('p', 'muted small', '仅规格未启动：规格存在但从未启动跟踪，不计入在册切片总数。'),
      );
    }
  }

  function drawList(into, rows, specSlices) {
    clear(into);
    into.setAttribute('data-slices-list', '');
    if ((sliceFilter.dimension || 'cockpit') === 'cockpit') {
      drawCockpit(into, rows, specSlices || []);
      return;
    }
    if ((sliceFilter.dimension || 'ownership') === 'ownership') {
      drawByOwnership(into, rows);
      return;
    }
    if ((sliceFilter.dimension || 'ownership') === 'flat') {
      into.appendChild(el('h2', null, `全部切片（${rows.length}）`));
      const headers = ['切片', '标题', '状态', '所在根'];
      if (planIndex) headers.push('计划');
      headers.push(
        '分支证据',
        '产物证据',
        '活性 / 进度',
        '追溯(需/契/测)',
        '写集',
        '运行',
        '花费',
        '更新',
      );
      into.appendChild(
        table(
          headers,
          rows.map((s) => devRow(s, !!planIndex)),
        ),
      );
      return;
    }

    var byRoot = {};
    var rootOrder = [];
    for (const s of rows) {
      const key = `${s.scope || 'root'}/${s.label || ''}`;
      if (!byRoot[key]) {
        byRoot[key] = { scope: s.scope || 'root', label: s.label || null, rows: [] };
        rootOrder.push(key);
      }
      byRoot[key].rows.push(s);
    }
    // 仓库根排第一，版本目录按 label 排 —— 与服务端根发现顺序一致
    rootOrder.sort((a, b) => {
      var A = byRoot[a];
      var B = byRoot[b];
      if (A.scope !== B.scope) return A.scope === 'root' ? -1 : 1;
      return String(A.label || '') < String(B.label || '')
        ? -1
        : String(A.label || '') > String(B.label || '')
          ? 1
          : 0;
    });

    for (const key of rootOrder) {
      const group = byRoot[key];
      // 这一组里的开发 / 基线分开 —— 与全量口径同一套理由（基线不算进度）
      const devSlices = group.rows.filter((s) => s.kind !== 'baseline');
      const baseSlices = group.rows.filter((s) => s.kind === 'baseline');

      into.appendChild(
        el('h2', null, `${rootName(group.scope, group.label)}（${group.rows.length}）`),
      );
      if (group.scope === 'version') {
        into.appendChild(
          el(
            'p',
            'muted small',
            '这个版本集成目录里有自己独立的 .zelto 状态 —— 在这里冻结、过门禁、签字的切片，都落在这个目录里。',
          ),
        );
      }

      if (devSlices.length > 0) {
        into.appendChild(el('h3', null, `开发切片（${devSlices.length}）`));
        const devHeaders = ['切片', '标题', '状态'];
        if (planIndex) devHeaders.push('计划');
        devHeaders.push(
          '分支证据',
          '产物证据',
          '活性 / 进度',
          '追溯(需/契/测)',
          '写集',
          '运行',
          '花费',
          '更新',
        );
        into.appendChild(
          table(
            devHeaders,
            devSlices.map((s) => {
              var wd = '';
              if (s.escalated) wd = ' 🚨已上报';
              else if (s.recoveries > 0) wd = ` 自愈${s.recoveries}次`;
              var cells = [s.id, s.title, stateBadge(s.state, s)];
              if (planIndex) cells.push(planCell(planIndex, s.id));
              cells.push(
                branchCell(s),
                artifactCell(planIndex, s.id),
                livenessCell(s),
                traceCounts(s.trace),
                String(s.writeCount),
                s.runCount === 0
                  ? '—'
                  : (s.lastRunOk ? `✅ ${s.runCount}` : `❌ ${s.runCount}`) + wd,
                costCell(s),
                new Date(s.updatedAt).toLocaleString(),
              );
              return {
                onClick: () => {
                  showSliceDetail(s.id, false, { scope: s.scope, label: s.label });
                },
                cells: cells,
              };
            }),
          ),
        );
      }

      if (baseSlices.length > 0) {
        into.appendChild(el('h3', null, `基线切片（${baseSlices.length}）`));
        into.appendChild(
          el('p', 'muted', '描述接管项目时已有的现状，不改代码 —— 不计入开发进度。'),
        );
        into.appendChild(
          table(
            ['切片', '标题', '状态', '追溯(需/契/测)', '写集', '更新'],
            baseSlices.map((s) => ({
              onClick: () => {
                showSliceDetail(s.id, false, { scope: s.scope, label: s.label });
              },
              cells: [
                s.id,
                s.title,
                stateBadge(s.state, s),
                traceCounts(s.trace),
                String(s.writeCount),
                new Date(s.updatedAt).toLocaleString(),
              ],
            })),
          ),
        );
      }
    }
  }
}

/**
 * 活性 + 最后活动 —— 一个单元格说清「活没活、多久没动」。
 *
 * 为什么不能只显示 updatedAt：那是**状态文件被写入**的时间，
 * 不是 agent 干活的时间。一个死掉 19 小时的空壳，updatedAt 也会
 * 停在它死前那一刻 —— 看着像"刚更新过"。活性判定 + 闲置时长
 * 才能让人一眼看出「这片已经没人在管了」。
 */
function livenessCell(s) {
  var box = el('span');
  if (s.state !== 'running') {
    // 非 running 片一般没有活性概念（显示「—」）。但**停机过**的片例外：
    // 它不是「没在运行」这么简单，而是「上次跑挂了、等人处理」。
    // 只显示「—」会让人误以为这片还没跑过（实测 2026-11-26）。
    if (s.stalled) {
      const warn = el('span', 'badge live-stale', '停机');
      warn.title =
        (s.stallLabel || s.stallClass || '原因未分类') +
        (s.stallSummary ? `：${s.stallSummary}` : '') +
        ' —— 可重跑 / 续跑';
      box.appendChild(warn);
      if (s.lastRunOk === false && typeof s.runCount === 'number') {
        box.appendChild(el('div', 'muted small', `上次运行失败（共 ${s.runCount} 次）`));
      }
      return box;
    }
    box.appendChild(el('span', 'muted', '—'));
    return box;
  }
  box.appendChild(liveBadge(s));
  var parts = [];
  if (typeof s.idleMs === 'number') parts.push(`${formatIdleMs(s.idleMs)}没动静`);
  if (s.lastActivityAt) parts.push(`最后活动 ${new Date(s.lastActivityAt).toLocaleString()}`);
  if (parts.length > 0) {
    box.appendChild(el('div', 'muted small', parts.join(' · ')));
  } else if (s.liveReason) {
    box.appendChild(el('div', 'muted small', s.liveReason));
  }
  // 进度（已跑时长 + 最后一条输出）—— 让「在推进」可见，
  // 不只是「没死」。列表页给紧凑版，总览页给完整表格。
  var prog = progressCell(s);
  if (prog) box.appendChild(prog);
  return box;
}

/**
 * 花费单元格 —— 「没记账」与「花到 0」严格分开（ADR-035 §3.5）。
 *
 * 老切片（事件流没保留）根本没有成本事件，服务端给 costMeasured=false。
 * 显示 $0.0000 等于告诉人「这片没花钱」，
 * 而真相是「账本里没有这片」—— 那是假数据。
 *
 * 三态（服务端给 costMeasurement）：
 * - unmeasured —— 压根没查 → 「未记账」
 * - unavailable —— 查过了但 agent 没报出用量 → 「未测到」
 * - measured —— 测到了 → 显示金额（哪怕正好是 $0.0000）
 *
 * unavailable 与 measured 差在「$0.0000」和「未测到」之间 ——
 * 一个说「确实没花钱」，一个说「没测出来」。混同就是假账。
 */
function costCell(s) {
  var state = s.costMeasurement;
  // 老服务端没有 costMeasurement 字段 → 退回布尔判据。
  if (state === undefined || state === null) {
    state = s.costMeasured ? 'measured' : 'unmeasured';
  }
  if (state === 'unmeasured') return el('span', 'muted', '未记账');
  if (state === 'unavailable') return el('span', 'muted', '未测到');
  return document.createTextNode(formatUsd(s.spentUsd));
}

/**
 * 追溯计数 —— 列表页显示「需/契/测」三个数字。
 *
 * 明细（具体是哪几个 REQ / 契约 / 测试）不在这里展开 ——
 * 列表页塞不下，也不该塞（那会让人没法扫读）。
 * 但**明细是可查的**：点进详情页看完整追溯链。
 */
function traceCounts(trace) {
  const c = trace?.counts || { requirements: 0, contracts: 0, tests: 0 };
  return `${c.requirements}/${c.contracts}/${c.tests}`;
}

/** 金额格式化 —— 保留 4 位小数（成本通常很小）。 */
function formatUsd(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `$${v.toFixed(4)}`;
}

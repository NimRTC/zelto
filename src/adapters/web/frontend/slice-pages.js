// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──

// ── 度量 / 停机 / 策略 / 预算 / 全链 ────────────────────────────────────
//
// 这几个视图对应 ADR-010 §5.3 里 ADR-072 §4 **没有砍掉**的只读端点。
// ADR-072 砍掉的只是**写操作**（run/gate/freeze/...）——
// 只读的度量与状态展示原本就在 ADR-010 的范围里，ADR-072 §1 的摘要
// 也写着「只读驾驶舱（切片总览 / 切片详情 / 事件流 / 审计 / 签字复查）」。
//
// （写操作后来由 ADR-084 / ADR-086 补上了，见上面的油门按钮组。）

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewMetrics(target) {
  const m = await apiGet('/api/metrics');
  clear(target);
  target.appendChild(el('h2', null, '度量'));
  target.appendChild(
    el(
      'p',
      'muted',
      '切片 ' +
        m.sliceCount +
        ' 片 · 事件 ' +
        m.eventCount +
        ' 条 · 生成于 ' +
        new Date(m.generatedAt).toLocaleString(),
    ),
  );

  const metrics = m.metrics || [];
  if (metrics.length === 0) {
    target.appendChild(el('p', 'muted', '还没有度量数据。'));
    return;
  }

  // 按指标名分组 —— 同一个切片会产出好几个指标
  const byName = {};
  for (const x of metrics) {
    if (!byName[x.name]) byName[x.name] = [];
    byName[x.name].push(x);
  }
  for (const name of Object.keys(byName)) {
    // 按切片排序：与切片列表同一个顺序，长列表才扫得动。
    const rows = byName[name]
      .slice()
      .sort((a, b) => (a.sliceId < b.sliceId ? -1 : a.sliceId > b.sliceId ? 1 : 0));
    target.appendChild(el('h2', null, `${name}（${rows.length}）`));
    const summary = metricSummary(name, rows);
    if (summary) target.appendChild(el('p', 'muted', summary));
    // 不再有单独的「单位」列：值列已经带了单位（`50.0%` / `12 分 30 秒`），
    // 两列并排只会互相矛盾（ADR-179）。
    target.appendChild(
      table(
        ['切片', '值', '时间'],
        rows.map((x) => ({
          onClick: () => {
            showSliceDetail(x.sliceId);
          },
          cells: [
            x.sliceId,
            formatMetricValue(x.value, x.unit),
            // 时间列是**指标自身**的时间（如 cycle_time 的结束时刻），
            // 读不出来就留空 —— 不拿报告生成时刻冒充（ADR-179）。
            x.timestamp ? new Date(x.timestamp).toLocaleString() : '—',
          ],
        })),
      ),
    );
  }
}

/** 每组指标的一行汇总 —— 长列表不必一行行心算。 */
function metricSummary(name, rows) {
  const vals = rows.map((x) => x.value).filter((v) => typeof v === 'number');
  if (vals.length === 0) return '';
  if (name === 'cycle_time') {
    const total = vals.reduce((a, b) => a + b, 0);
    const max = Math.max.apply(null, vals);
    return `合计 ${formatDuration(total)} · 平均 ${formatDuration(total / vals.length)} · 最长 ${formatDuration(max)}`;
  }
  if (name === 'rework_rate') {
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    return `平均返工率 ${(avg * 100).toFixed(1)}%`;
  }
  if (name === 'stall_counts') {
    const total = vals.reduce((a, b) => a + b, 0);
    return `停机合计 ${total} 次`;
  }
  return '';
}

/** 度量值的显示 —— 比率转百分比，时间转可读时长。 */
function formatMetricValue(value, unit) {
  if (typeof value !== 'number') return String(value);
  if (unit === 'ratio') return `${(value * 100).toFixed(1)}%`;
  if (unit === 'seconds') return formatDuration(value);
  if (unit === 'count') return `${value} 次`;
  return String(value);
}

/** 秒 → 人看得懂的时长。 */
function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '—';
  const s = Math.round(seconds);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分 ${s % 60} 秒`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return `${h} 小时 ${m} 分`;
}

// ── 复盘（ADR-175 D13 = B：**只读**）───────────────────────────────────
//
// 驾驶舱在这里做两件事：**列出来**、**点开看证据**。
// 采纳与拒绝**不在这里做** —— 它们要求人认真读过完整证据，
// 而按钮会让「认真读过」变成「点了一下」（ADR-175 §9 的建议 B）。
// 每一处可采纳的提示都把终端命令写出来，人的动线是「看网页 → 去终端做决定」。
//
// 证据**默认展开、不折叠**：若折叠，人只会看到一句「建议改 X」就去做决定，
// 那正是 `accept` 想防的事（ADR-175 §9 末段）。

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewDebriefs(target) {
  const data = await apiGet('/api/debriefs');
  clear(target);
  const scopes = data.scopes || [];
  target.appendChild(el('h2', null, '复盘'));

  target.appendChild(
    el(
      'p',
      'muted',
      '每份 scope 取最新一份草稿。这里**只读** —— 采纳与拒绝在终端做，' +
        '因为那要求人先读过证据。',
    ),
  );

  if (scopes.length === 0) {
    target.appendChild(el('p', 'muted', '还没有复盘草稿。'));
    target.appendChild(
      el(
        'p',
        'muted small',
        '生成一份：zelto debrief <slice-id> 或 zelto debrief --version <label>',
      ),
    );
    return;
  }

  target.appendChild(
    table(
      ['报告', '范围', '生成时刻', '建议', '已决', '切片数'],
      scopes.map((s) => ({
        onClick: () => {
          showDebriefDetail(s.debriefId);
        },
        cells: [
          s.debriefId,
          describeScopePath(s.scope),
          new Date(s.generatedAt).toLocaleString(),
          s.insightCount > 0
            ? el('span', 'badge live-stale', `${s.insightCount} 条`)
            : el('span', 'muted', '0 条'),
          s.decisionCount > 0 ? `${s.decisionCount} 条` : el('span', 'muted', '0 条'),
          String(s.sliceCount),
        ],
      })),
    ),
  );

  // 待办提示（T3 的落点）—— 它「只影响呈现」，所以照实标出来。
  const hints = data.hints || [];
  if (hints.length > 0) {
    const fold = collapsible(`已采纳的待办提示（${hints.length}）`, '只影响呈现，不影响任何判定');
    fold.foldBody.appendChild(
      table(
        ['提示', '归属切片', '来源报告', '采纳时刻'],
        hints.map((h) => ({
          cells: [h.text, h.sliceId || '—', h.debriefId, new Date(h.at).toLocaleString()],
        })),
      ),
    );
    target.appendChild(fold);
  }
}

/** scope 的人话描述（报告里的 scope 是 `{kind, id|label}`）。 */
function describeScopePath(scope) {
  if (!scope) return '—';
  if (scope.kind === 'slice') return `切片 ${scope.id}`;
  if (scope.kind === 'version') return `版本 ${scope.label}`;
  if (scope.kind === 'plan') return `计划 ${scope.id}`;
  return '—';
}

/**
 * 一份复盘草稿的详情 —— 建议 + **完整证据**（不折叠）。
 *
 * 与切片详情同一条纪律：领渲染代号，慢的那一轮不许盖掉新的；
 * 进详情页时停掉全局轮询（见 `inDetail`）。
 */
async function showDebriefDetail(debriefId) {
  const myToken = ++renderToken;
  const isCurrent = () => myToken === renderToken;

  clear(main);
  inDetail = true;
  currentSliceId = null;
  currentDebriefId = debriefId;
  writeHash();
  const back = el('button', 'back', '← 返回');
  back.addEventListener('click', () => {
    // 离开详情页必须停掉详情页轮询 —— 否则每进一次就多一个计时器。
    // 复盘页本身不轮询（它是静态草稿），但别的详情页可能留下过计时器。
    stopDetailPolling();
    inDetail = false;
    currentDebriefId = null;
    render(currentView);
  });
  main.appendChild(back);

  let data;
  try {
    data = await apiGet(`/api/debriefs/${encodeURIComponent(debriefId)}`);
  } catch (err) {
    if (!isCurrent()) return;
    main.appendChild(el('p', 'notice bad', `加载失败：${friendlyError(err)}`));
    if (isConnectionError(err)) noteDisconnected(err);
    return;
  }
  if (!isCurrent()) return;

  const report = data.report || {};
  const labels = data.kindLabels || {};
  main.appendChild(el('h2', null, `复盘：${describeScopePath(report.scope)}`));

  const dl = el('dl', 'kv');
  const kv = (k, v) => {
    dl.appendChild(el('dt', null, k));
    const dd = el('dd');
    setValue(dd, v);
    dl.appendChild(dd);
  };
  kv('报告 id', report.id || debriefId);
  kv('生成时刻', report.generatedAt ? new Date(report.generatedAt).toLocaleString() : '—');
  kv('参与切片', `${report.sliceCount || 0} 片`);
  kv('事实摘要', report.factsDigest || '—');
  if (report.window) kv('时间窗', `${report.window.from} ~ ${report.window.to}`);
  main.appendChild(dl);

  // 采纳 / 拒绝的命令 —— 只列出来，**不**提供按钮（D13=B）。
  const insightIds = (report.insights || []).map((i) => i.id);
  if (insightIds.length > 0) {
    main.appendChild(
      el(
        'p',
        'muted small',
        '采纳与拒绝在终端做（本页只读）。看完整证据之后再决定 —— ' +
          '采纳只写三类位置：计划备注 / 规格片段 / 待办提示。',
      ),
    );
    const cmdBox = el('div', 'kv');
    for (const cmd of [
      `zelto debrief show ${report.id}`,
      `zelto debrief accept ${report.id} <insight-id>`,
      `zelto debrief reject ${report.id} <insight-id> --reason "为什么不采纳"`,
    ]) {
      const row = el('div');
      const btn = el('button', 'linklike', cmd);
      btn.addEventListener('click', () => copyText(cmd));
      row.appendChild(btn);
      cmdBox.appendChild(row);
    }
    main.appendChild(cmdBox);
  }

  // ── 建议（每条**证据全展开**）────────────────────────────────────
  const insights = report.insights || [];
  const decisions = {};
  for (const d of report.decisions || []) decisions[d.insightId] = d;

  main.appendChild(el('h2', null, `建议（${insights.length}）`));
  if (insights.length === 0) {
    main.appendChild(el('p', 'muted', '本轮没有命中的归因类别 —— 空报告是合法结果，不凑数。'));
  }

  for (const insight of insights) {
    const card = el('div', 'insight-card');
    const head = el('div', 'stall-head');
    head.appendChild(el('span', 'badge live-stale', labels[insight.kind] || insight.kind));
    const decided = decisions[insight.id];
    if (decided) {
      head.appendChild(
        el(
          'span',
          decided.decision === 'accepted' ? 'badge state-completed' : 'badge state-abandoned',
          decided.decision === 'accepted' ? '✅ 已采纳' : '❌ 已拒绝',
        ),
      );
    }
    card.appendChild(head);
    card.appendChild(el('p', 'stall-reason', insight.title));

    const facts = el('dl', 'stall-details');
    facts.appendChild(el('dt', null, 'id'));
    facts.appendChild(el('dd', null, insight.id));
    if (insight.sliceId) {
      facts.appendChild(el('dt', null, '切片'));
      const dd = el('dd');
      const link = el('button', 'linklike', insight.sliceId);
      link.addEventListener('click', () => showSliceDetail(insight.sliceId));
      dd.appendChild(link);
      facts.appendChild(dd);
    }
    facts.appendChild(el('dt', null, '采纳落点'));
    facts.appendChild(el('dd', null, insight.target));
    card.appendChild(facts);

    // 证据：来源 / 条数 / 时间窗 / 样本 —— 四要素一样不缺（D4）
    card.appendChild(el('h3', null, '证据'));
    for (const ev of insight.evidence || []) {
      const evBox = el('div', 'insight-evidence');
      evBox.appendChild(
        el(
          'p',
          'muted small',
          `来源 ${ev.source} · 命中 ${ev.count} 条` +
            (ev.window ? ` · ${ev.window.from} ~ ${ev.window.to}` : ''),
        ),
      );
      if (Array.isArray(ev.sample) && ev.sample.length > 0) {
        const ul = el('ul');
        for (const s of ev.sample) ul.appendChild(el('li', null, s));
        evBox.appendChild(ul);
      }
      card.appendChild(evBox);
    }

    card.appendChild(el('h3', null, '建议内容'));
    const pre = el('pre', 'spec-body', insight.proposal || '');
    card.appendChild(pre);

    // LLM 补的说明（C7：不参与判定）—— 有才显示，且标明它不参与判定
    const narration = report.narration?.[insight.id];
    if (narration) {
      card.appendChild(el('p', 'muted small', '补一段说明（LLM 生成，不参与判定）：'));
      card.appendChild(el('pre', 'spec-body', narration));
    }

    if (decided?.reason) {
      card.appendChild(el('p', 'stall-next', `拒绝理由：${decided.reason}`));
    }
    if (decided?.writtenTo) {
      card.appendChild(el('p', 'stall-next', `写到了：${decided.writtenTo}`));
    }
    main.appendChild(card);
  }

  // ── 判不了的事实（不是「没问题」）────────────────────────────────
  const advisories = report.advisories || [];
  if (advisories.length > 0) {
    main.appendChild(el('h2', null, `判不了的事实（${advisories.length}）`));
    main.appendChild(el('p', 'muted small', '这不是「没问题」，是「测不出」—— 不要把它读成通过。'));
    const ul = el('ul');
    for (const a of advisories) ul.appendChild(el('li', null, a));
    main.appendChild(ul);
  }

  // ── 已做的决定（追溯）─────────────────────────────────────────────
  if ((report.decisions || []).length > 0) {
    main.appendChild(el('h2', null, `已做的决定（${report.decisions.length}）`));
    main.appendChild(
      table(
        ['建议', '决定', '时刻', '操作者', '理由 / 写入'],
        report.decisions.map((d) => ({
          cells: [
            d.insightId,
            d.decision === 'accepted' ? '采纳' : '拒绝',
            new Date(d.at).toLocaleString(),
            d.actor,
            d.reason || d.writtenTo || '—',
          ],
        })),
      ),
    );
  }

  main.appendChild(el('p', 'muted small', `落盘：${data.paths?.json || '—'}（另有同名 .md）`));
}

// ── 复盘视图结束 ──────────────────────────────────────────────────────

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewStalls(target) {
  const stalls = await apiGet('/api/stalls');
  clear(target);
  target.appendChild(el('h2', null, `停机（${stalls.length}）`));
  if (stalls.length === 0) {
    target.appendChild(el('p', 'muted', '没有停机的切片。'));
    return;
  }
  // 每片一张卡片：分类（中文）+ 原因 + 细节 + 下一步。
  // 之前只有一行原始英文串，人看不出「为什么停」。
  for (const x of stalls) {
    const box = el('div', 'stall-card');
    const head = el('div', 'stall-head');
    const link = el('button', 'linklike', x.id);
    link.addEventListener('click', () => showSliceDetail(x.id));
    head.appendChild(link);
    head.appendChild(el('span', 'badge live-stale', x.stallLabel || x.stallClass || '未分类'));
    if (x.state) head.appendChild(stateBadge(x.state));
    box.appendChild(head);
    box.appendChild(el('p', 'stall-reason', x.stallSummary || '原因未分类'));
    if (Array.isArray(x.stallDetails) && x.stallDetails.length > 0) {
      const dl = el('dl', 'stall-details');
      for (const d of x.stallDetails) {
        dl.appendChild(el('dt', null, d.key));
        dl.appendChild(el('dd', null, d.value));
      }
      box.appendChild(dl);
    }
    if (x.nextStep) box.appendChild(el('p', 'stall-next', `下一步：${x.nextStep}`));
    box.appendChild(el('p', 'muted small', `更新：${new Date(x.updatedAt).toLocaleString()}`));
    target.appendChild(box);
  }
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewPolicy(target) {
  const p = await apiGet('/api/policy');
  clear(target);

  if (!p.exists) {
    target.appendChild(el('h2', null, '策略'));
    target.appendChild(el('p', 'muted', '本项目还没有 policy/policy.yaml。'));
    return;
  }

  target.appendChild(el('h2', null, `策略规则（${p.rules.length}）`));
  target.appendChild(el('p', 'muted', `来源：${p.path} · 版本 ${p.version}`));
  if (p.rules.length === 0) {
    target.appendChild(el('p', 'muted', '策略里没有规则。'));
  } else {
    target.appendChild(
      table(
        ['id', '动作', '匹配路径', '操作', '依据'],
        p.rules.map((r) => ({
          cells: [r.id, r.action, r.match?.path || '—', r.match?.operation || '—', r.basis || '—'],
        })),
      ),
    );
  }

  // arch: 段也是策略的一部分 —— 只给 rules 会让人以为策略只有一条规则
  if (p.arch && p.arch.length > 0) {
    target.appendChild(el('h2', null, `架构护栏（${p.arch.length}）`));
    target.appendChild(
      table(
        ['种类', '动作', '依据'],
        p.arch.map((a) => ({ cells: [a.kind, a.action, a.basis || '—'] })),
      ),
    );
  }
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewBudget(target) {
  const b = await apiGet('/api/budget');
  clear(target);
  target.appendChild(el('h2', null, '预算'));

  const dl = el('dl', 'kv');
  const kv = (k, v) => {
    dl.appendChild(el('dt', null, k));
    const dd = el('dd');
    setValue(dd, v);
    dl.appendChild(dd);
  };
  kv('已花费', formatUsd(b.spentUsd));
  kv('上限', b.unlimited ? '不限' : formatUsd(b.limitUsd));
  if (b.exhausted) {
    kv('状态', el('span', 'notice bad', '已超支'));
  } else if (typeof b.spendRatio === 'number') {
    kv('占比', `${Math.round(b.spendRatio * 100)}%`);
  }
  target.appendChild(dl);

  if (b.topSpenders && b.topSpenders.length > 0) {
    target.appendChild(el('h2', null, '花费最高的切片'));
    target.appendChild(
      table(
        ['切片', '标题', '花费'],
        b.topSpenders.map((x) => ({
          onClick: () => {
            showSliceDetail(x.id);
          },
          cells: [x.id, x.title, formatUsd(x.spentUsd)],
        })),
      ),
    );
  }
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewPipeline(target) {
  const p = await apiGet('/api/pipeline');
  clear(target);
  target.appendChild(el('h2', null, '全链状态'));

  // 需求 → 设计 → 计划 → 版本 → 切片
  const stages = [
    ['需求', p.requirements],
    ['设计', p.designs],
    ['计划', p.plans],
    ['版本', p.versions],
    ['切片', p.slices],
  ];
  const cards = el('div', 'cards');
  for (const pair of stages) {
    const c = el('div', 'card');
    c.appendChild(el('div', 'n', pair[1] ? pair[1].count : 0));
    c.appendChild(el('div', 'l', pair[0]));
    cards.appendChild(c);
  }
  target.appendChild(cards);

  // 各版本的切片归属
  const byVersion = p.slices?.byVersion || {};
  const versionKeys = Object.keys(byVersion);
  if (versionKeys.length > 0) {
    target.appendChild(el('h2', null, '切片的版本归属'));
    target.appendChild(
      table(
        ['版本', '切片数'],
        versionKeys.map((k) => ({ cells: [k, String(byVersion[k])] })),
      ),
    );
  }

  // 不属于任何版本的切片 —— 直说，别让人以为漏了
  const unassigned = p.slices?.unassigned || [];
  if (unassigned.length > 0) {
    target.appendChild(el('h2', null, `未归属版本（${unassigned.length}）`));
    target.appendChild(el('p', 'muted', '这些切片没进任何版本计划，也不是版本切片。'));
    target.appendChild(
      table(
        ['切片'],
        unassigned.map((id) => ({
          onClick: () => {
            showSliceDetail(id);
          },
          cells: [id],
        })),
      ),
    );
  }
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewSigns(target) {
  const reqs = await apiGet('/api/sign-requests?status=pending');
  clear(target);
  target.appendChild(el('h2', null, `待签字（${reqs.length}）`));
  if (reqs.length === 0) {
    target.appendChild(el('p', 'muted', '没有待签字的切片。'));
    return;
  }
  for (const r of reqs) {
    target.appendChild(el('h2', null, r.sliceId));
    // ADR-112：签字请求在哪个根，就去哪个根的详情页签 —— 不靠 id 猜
    target.appendChild(el('p', 'muted small', `所在根：${rootName(r.scope, r.label)}`));
    const btn = el('button', 'btn ok', '查看并签字');
    btn.addEventListener('click', () => {
      showSliceDetail(r.sliceId, true, { scope: r.scope, label: r.label });
    });
    target.appendChild(btn);
  }
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function viewEvents(target) {
  const events = await apiGet('/api/events?limit=200');
  clear(target);
  target.appendChild(el('h2', null, `最近事件（${events.length}）`));

  // 去重说明必须写出来：服务端把「相邻的完全重复」折叠成一条（带次数），
  // 人得知道这一行代表 N 条，否则会以为事件真的只有这么少。
  const collapsed = events.filter((e) => (e.count || 1) > 1);
  if (collapsed.length > 0) {
    target.appendChild(
      el(
        'p',
        'muted small',
        '相同事件已折叠：一行代表 N 条连续的完全重复（展开看次数）。共折叠 ' +
          collapsed.reduce((n, e) => n + ((e.count || 1) - 1), 0) +
          ' 条。',
      ),
    );
  }

  target.appendChild(
    table(
      ['时间', '切片', '类型', '操作者', '次数'],
      events.map((e) => {
        var count = e.count || 1;
        return {
          onClick: () => {
            showSliceDetail(e.slice);
          },
          cells: [
            new Date(e.ts).toLocaleString(),
            e.slice,
            e.type,
            e.actor,
            count > 1 ? el('span', 'badge live-stale', `×${count}`) : el('span', 'muted', '1'),
          ],
        };
      }),
    ),
  );
}

/**
 * `gate.result` 事件的一格：类型 + 失败用例清单（ADR-180 阶段一）。
 *
 * 失败时事件 payload 里有 `failedTests`（各失败命令的失败用例名聚合）。
 * 逐条列出，抽不出名字时退回原文声明的失败总数 —— 不许把「抽不出」
 * 显示成「没有失败」。通过的事件没有该字段，只显示类型。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function gateResultCell(e) {
  const p = e.payload || {};
  const box = el('div');
  box.appendChild(el('span', null, 'gate.result'));
  if (p.passed === false) {
    box.appendChild(el('span', 'badge live-stale', '失败'));
    const failed = Array.isArray(p.failedTests) ? p.failedTests : [];
    const reported = (p.results || []).reduce(
      (n, r) => n + (typeof r.reportedFailureCount === 'number' ? r.reportedFailureCount : 0),
      0,
    );
    if (failed.length > 0) {
      const ul = el('ul', 'muted small');
      for (const name of failed) ul.appendChild(el('li', null, name));
      box.appendChild(ul);
    }
    if (reported > failed.length) {
      box.appendChild(el('span', 'muted small', `另有 ${reported - failed.length} 条没抽到名字`));
    }
  }
  return box;
}

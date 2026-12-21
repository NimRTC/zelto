// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──
function needsOf(s) {
  if (typeof s.needsAttention === 'boolean') return s.needsAttention;
  if (s.stallClass === 'agent_question' || s.stalled || s.watchdogGaveUp) return true;
  return s.state === 'running' && typeof s.elapsedIdleMs === 'number' && s.elapsedIdleMs >= 3600000;
}
function nextKindOf(s) {
  if (s.nextActionKind) return s.nextActionKind;
  if (s.stallClass === 'agent_question') return 'answer';
  if (s.stallClass === 'gate_retry') return 'gate';
  if (s.stalled || s.watchdogGaveUp) return s.stallClass ? 'resume' : 'view';
  return null;
}
function nextLabelOf(s) {
  if (s.nextActionLabel) return s.nextActionLabel;
  if (s.stallClass === 'agent_question') return 'agent 提问，等待回答';
  if (s.stallClass === 'gate_retry') return '门禁重试耗尽';
  if (s.stalled) return `已卡住：${s.stallReasonLine || s.stallLabel || s.stallClass || ''}`;
  if (s.state === 'running') return '正在跑';
  if (s.state === 'frozen') return '待执行';
  return '—';
}
function relativeTime(iso) {
  if (!iso) return '时间未知';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '时间未知';
  const diff = Date.now() - t;
  if (diff < 0) return '刚刚';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day === 1) return '昨天';
  if (day < 30) return `${day} 天前`;
  return new Date(t).toLocaleDateString();
}
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function timeCell(s) {
  const iso = s.lastActivityAt || s.updatedAt;
  const cell = el('span', 'rel-time', relativeTime(iso));
  cell.title = iso ? new Date(iso).toLocaleString() : '时间未知';
  return cell;
}
function stateDot(s) {
  let cls = 's-dot s-dot-other';
  let label = s.state;
  if (s.stalled || s.stallClass) {
    cls = 's-dot s-dot-stalled';
    label = '卡住';
  } else if (needsOf(s)) {
    cls = 's-dot s-dot-sign';
    label = '待处理';
  } else if (s.state === 'running') {
    cls = 's-dot s-dot-running';
    label = '运行中';
  } else if (s.state === 'completed') {
    cls = 's-dot s-dot-done';
    label = '已完成';
  } else if (s.state === 'frozen') {
    cls = 's-dot s-dot-frozen';
    label = '已冻结';
  }
  const d = el('span', cls);
  d.title = label;
  d.setAttribute('aria-label', label);
  return d;
}
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function cockpitCost(s) {
  const st = s.costMeasurement ?? (s.costMeasured ? 'measured' : 'unmeasured');
  if (st === 'unmeasured') return el('span', 'muted', '未计量');
  if (st === 'unavailable') return el('span', 'muted', '未测到');
  return document.createTextNode(formatUsd(s.spentUsd));
}
function actionButtonLabel(s) {
  const k = nextKindOf(s);
  if (k === 'answer') return '去回答';
  if (k === 'gate') return '看门禁';
  if (k === 'resume') return '去恢复';
  if (k === 'sign') return '去签字';
  if (k === 'view') return '去查看';
  return null;
}
function specMatches(s) {
  const hay = [s.id, s.title, '仅规格未启动', s.specPath || ''].join(' ').toLowerCase();
  return !sliceFilter.text || hay.includes(sliceFilter.text);
}

// 驾驶舱三层的表头 —— 文件级常量。
//
// 原先它声明在 `viewSlices` 内部、`cockpitRow` 之后。但 `viewSlices`
// 一进来就同步 `drawList` → `drawCockpit` → `cockpitRow`，此时那条
// `const` 还没执行到 —— 时间死区（TDZ）直接抛
// 「Cannot access 'COCKPIT_HEADERS' before initialization」，整页显示加载失败。
// 常量提到文件级就没有求值顺序问题了。
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const COCKPIT_HEADERS = ['状态', '切片', '标题', '下一步', '时间', '花费'];

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function sliceFilterBar(total, onchange, ctx) {
  const bar = el('div', 'filter-bar');
  const text = el('input', 'filter-text');
  text.type = 'search';
  text.placeholder = '按 id / 标题 / 追溯 id 筛选…';
  text.value = sliceFilter.text;
  text.setAttribute('aria-label', '筛选切片');
  text.addEventListener('input', () => {
    sliceFilter.text = text.value.trim().toLowerCase();
    if (typeof writeHash === 'function') writeHash();
    onchange();
  });
  bar.appendChild(text);
  const state = el('select', 'filter-state');
  state.setAttribute('aria-label', '按状态筛选');
  for (const [v, label] of [
    ['all', '全部状态'],
    ['draft', '草稿'],
    ['frozen', '已冻结'],
    ['running', '在跑'],
    ['completed', '已完成'],
    ['stalled', '停机'],
  ]) {
    const opt = el('option', null, label);
    opt.value = v;
    if (sliceFilter.state === v) opt.selected = true;
    state.appendChild(opt);
  }
  state.addEventListener('change', () => {
    sliceFilter.state = state.value;
    onchange();
  });
  bar.appendChild(state);
  const dim = el('select', 'filter-dimension');
  dim.setAttribute('aria-label', '分组维度');
  for (const [v, label] of [
    ['cockpit', '驾驶舱三层'],
    ['ownership', '按归属分组'],
    ['root', '按所在根分组'],
    ['flat', '平铺（更新时间）'],
  ]) {
    const opt = el('option', null, label);
    opt.value = v;
    if (sliceFilter.dimension === v) opt.selected = true;
    dim.appendChild(opt);
  }
  dim.addEventListener('change', () => {
    sliceFilter.dimension = dim.value;
    onchange();
  });
  bar.appendChild(dim);
  const cat = el('select', 'filter-category');
  cat.setAttribute('aria-label', '按归属类别筛选');
  for (const [v, label] of [
    ['all', '全部归属'],
    ['planned', '计划内'],
    ['hotfix', 'Hotfix'],
    ['standalone', '独立主干'],
    ['baseline', '基线'],
    ['unassigned', '未归属'],
  ]) {
    const opt = el('option', null, label);
    opt.value = v;
    if (sliceFilter.category === v) opt.selected = true;
    cat.appendChild(opt);
  }
  cat.addEventListener('change', () => {
    sliceFilter.category = cat.value;
    onchange();
  });
  bar.appendChild(cat);
  const chips = el('div', 'filter-chips');
  const chipDefs = [
    ['all', '全部'],
    ['needs', '需要我'],
    ['running', '正在跑'],
    ['stalled', '已卡住'],
    ['completed', '已完成'],
    ['spec-only', '仅规格'],
  ];
  const chipEls = {};
  function refreshCounts() {
    const all = ctx?.slices || [];
    const specs = (ctx?.specSlices || []).filter(specMatches);
    const byText = (fn) => all.filter(fn).length;
    const counts = {
      all: all.length,
      needs: byText(needsOf),
      running: byText((x) => x.state === 'running'),
      stalled: byText((x) => x.stalled || x.stallClass),
      completed: byText((x) => x.state === 'completed'),
      'spec-only': specs.length,
    };
    for (const [v, label] of chipDefs) {
      const c = chipEls[v];
      if (!c) continue;
      c.textContent = `${label}(${counts[v] ?? 0})`;
      c.classList.toggle('chip-active', (sliceFilter.view || 'all') === v);
    }
  }
  for (const [v, label] of chipDefs) {
    const b = el('button', 'chip', `${label}(0)`);
    b.type = 'button';
    b.dataset.filter = v;
    b.addEventListener('click', () => {
      sliceFilter.view = v;
      sliceFilter.state = 'all';
      refreshCounts();
      onchange();
    });
    chipEls[v] = b;
    chips.appendChild(b);
  }
  if (sliceFilter.group) {
    const g = el('button', 'chip chip-active', `分组：${sliceFilter.group} ×`);
    g.type = 'button';
    g.setAttribute('aria-label', '清除分组过滤');
    g.addEventListener('click', () => {
      sliceFilter.group = '';
      render('slices');
    });
    chips.appendChild(g);
  }
  bar.appendChild(chips);
  const count = el('span', 'filter-count', `${total} 片`);
  bar.appendChild(count);
  refreshCounts();
  return { bar, count, refreshCounts };
}

/** 一条切片是否命中当前的文本 + 状态筛选。 */
function ownershipCategoryOf(s) {
  if (s.ownership?.category) return s.ownership.category;
  if (s.kind === 'baseline') return 'baseline';
  if (s.delivery?.kind) return s.delivery.kind;
  return 'unassigned';
}
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function sliceMatches(s) {
  const v = sliceFilter.view || 'all';
  if (v === 'spec-only') return false;
  if (v === 'needs' && !needsOf(s)) return false;
  if (v === 'running' && s.state !== 'running') return false;
  if (v === 'stalled' && !(s.stalled || s.stallClass)) return false;
  if (v === 'completed' && s.state !== 'completed') return false;
  if (
    sliceFilter.category &&
    sliceFilter.category !== 'all' &&
    ownershipCategoryOf(s) !== sliceFilter.category
  )
    return false;
  if (sliceFilter.state === 'stalled') {
    if (!s.stalled) return false;
  } else if (sliceFilter.state !== 'all' && s.state !== sliceFilter.state) {
    return false;
  }
  if (sliceFilter.group && s.group?.key !== sliceFilter.group) return false;
  if (!sliceFilter.text) return true;
  const hay = [
    s.id,
    s.title,
    s.ownership?.planId || '',
    s.ownership?.version || '',
    s.delivery?.fixesRef || '',
    s.delivery?.reason || '',
    ownershipCategoryOf(s),
    s.nextActionLabel || '',
    s.stallReasonLine || '',
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(sliceFilter.text);
}
/** 切片「所在根」徽标（物理位置）—— 归属分组另外看计划/类别。 */
function rootBadgeCell(s) {
  const b = el('span', 'badge', rootName(s.scope, s.label));
  b.title = '状态所在根（物理位置）；归属分组看计划/类别';
  return b;
}
/**
 * 回移植待办提示（ADR-181 三期）—— 只提示，不自动 cherry-pick。
 *
 * 「落没落入」的判定在服务端（查 git 祖先关系，core 探针）：
 * 这里只读 `backportPending`（那里只收**未落入**的）与声明本身。
 * 通报口径刻意区分「声明了」与「还欠着」：
 *   - 全部已落入：说一句「已回移植」
 *   - 还有欠着的：逐个列出目标，并说明只是提示、要点开切片看详情
 * 没有声明 backportTo 的 hotfix 不出这一段（不编）。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function backportHintOf(list) {
  const declared = list.filter((s) => (s.delivery?.backportTo || []).length > 0);
  if (!declared.length) return '';
  const pending = declared.filter((s) => (s.backportPending || []).length > 0);
  if (!pending.length) {
    return ` · 回移植：已全部落入 ${declared
      .flatMap((s) => s.delivery.backportTo)
      .filter((v, i, all) => all.indexOf(v) === i)
      .join('、')}`;
  }
  return ` · 回移植待办：${pending
    .map(
      (s) =>
        `${s.id} → ${
          s.backportPending
            .map((x) => x.to || '')
            .filter(Boolean)
            .join('、') || s.delivery.backportTo.join('、')
        }`,
    )
    .join('；')}（只提示，不自动 cherry-pick）`;
}
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function attentionRow(s) {
  const box = el('div', 'attention-row');
  box.appendChild(stateDot(s));
  const idBox = el('span', 'att-id');
  idBox.appendChild(document.createTextNode(s.id));
  idBox.appendChild(rootBadgeCell(s));
  box.appendChild(idBox);
  box.appendChild(el('span', 'att-title', s.title === s.id ? '（标题同 id）' : s.title));
  box.appendChild(el('span', 'att-next', nextLabelOf(s)));
  const btnLabel = actionButtonLabel(s);
  if (btnLabel && needsOf(s)) {
    const b = el('button', 'btn small slice-action', btnLabel);
    b.type = 'button';
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      showSliceDetail(s.id, false, { scope: s.scope, label: s.label });
    });
    box.appendChild(b);
  }
  return box;
}

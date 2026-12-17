const TOKEN = window.__ZELTO_TOKEN__;
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const main = document.getElementById('main');
// 待办固定栏 —— 它**不在** main 里（见 frontend.ts 的注释）：
// main 每 5 秒轮询重建，待办跟着重建就会「先空后满」地闪。
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const todoBody = document.getElementById('todo-body');
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const todoDetail = document.getElementById('todo-detail');
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const summaryLine = document.getElementById('summary-line');
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const projectName = document.getElementById('project-name');
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const projectRoot = document.getElementById('project-root');
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const refreshLine = document.getElementById('refresh-line');
// 连接状态条 —— **与动作横幅分开**（见下方 noteDisconnected）。
// 分开的原因：动作横幅是「追加」语义（一次签字要显示两条），
// 连接状态是「独占」语义（一条状态，反复更新）。
// 混在一个容器里，连接提示的 textContent 赋值会把动作横幅冲掉。
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const conn = document.getElementById('conn');
// 出过错的提示 —— **独立**于 conn（连接状态）。
// 两件事必须分开：conn 说「服务没了，该重启」，
// crashLine 说「服务还在，但出过错，数据可能不新鲜」。
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const crashLine = document.getElementById('crash-line');
// biome-ignore lint/style/useConst: 跨模块重赋值（拼接后同一全局作用域）
let currentView = 'overview';

// ── URL 状态 ────────────────────────────────────────────────────────────
//
// 视图与详情页以前只活在内存变量里：刷新回到总览，
// 「我看到的这一片」也没法发给同事（ADR-145 的信息架构再好，
// 分享不了就等于不存在）。用 location.hash 记三件事：
//   #view=<视图>              列表视图
//   #slice=<id>[&scope=…&label=…]  详情页（含根定位，ADR-112）
// 只写 hash、不发请求 —— 浏览器历史可前进后退，服务端零负担（C1）。
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function writeHash() {
  if (typeof location === 'undefined' || typeof history === 'undefined') return;
  let h;
  if (inDetail && currentDebriefId) {
    // 复盘详情（ADR-175 D13=B）—— 只读页也要能分享：「这份复盘我看过」
    h = `#${new URLSearchParams({ debrief: currentDebriefId }).toString()}`;
  } else if (inDetail && currentSliceId) {
    const p = new URLSearchParams({ slice: currentSliceId });
    if (currentLocation?.scope) p.set('scope', currentLocation.scope);
    if (currentLocation?.label) p.set('label', currentLocation.label);
    h = `#${p.toString()}`;
  } else if (
    currentView === 'slices' &&
    (sliceFilter.text || (sliceFilter.view && sliceFilter.view !== 'all') || sliceFilter.group)
  ) {
    const p2 = new URLSearchParams({ view: 'slices' });
    if (sliceFilter.view && sliceFilter.view !== 'all') p2.set('filter', sliceFilter.view);
    if (sliceFilter.text) p2.set('q', sliceFilter.text);
    if (sliceFilter.group) p2.set('group', sliceFilter.group);
    h = `#${p2.toString()}`;
  } else {
    h = `#view=${encodeURIComponent(currentView)}`;
  }
  if (location.hash !== h) history.replaceState(null, '', h);
}

/** 从 hash 还原视图/详情；返回 null 表示「没有可还原的东西」。 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function readHash() {
  if (typeof location === 'undefined' || typeof location.hash !== 'string') return null;
  const raw = location.hash.replace(/^#/, '');
  if (!raw) return null;
  const p = new URLSearchParams(raw);
  const debrief = p.get('debrief');
  if (debrief) return { kind: 'debrief', id: debrief };
  const slice = p.get('slice');
  if (slice) {
    return {
      kind: 'slice',
      id: slice,
      loc: {
        scope: p.get('scope') || 'root',
        label: p.get('label') || null,
      },
    };
  }
  const view = p.get('view');
  if (view === 'slices') {
    const f = p.get('filter');
    if (f) sliceFilter.view = f;
    sliceFilter.text = (p.get('q') || '').toLowerCase();
    sliceFilter.group = p.get('group') || '';
  }
  if (view && document.querySelector(`#nav-list button[data-view="${CSS.escape(view)}"]`)) {
    return { kind: 'view', view };
  }
  return null;
}
// ── ADR-112：当前详情页看的是哪个「根」上的那片 ──────────────────────
//
// 同一个 id 可能同时存在于仓库根和版本目录里（基线切片实测 4 份）。
// 详情页、事件、审计、签字、门禁……必须**都落在同一个根**上 ——
// 否则「详情里说的」和「列表里看的」不是同一份事实。
// 路由凭据就是列表行上的 scope/label，不靠 id 去猜（ADR-112 决策三）。
// biome-ignore lint/style/useConst: 跨模块重赋值（拼接后同一全局作用域）
let currentLocation = { scope: 'root', label: null };

/** 把 scope/label 拼成查询串 / 请求体里那两项（不传时返回空）。 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function locQuery(loc) {
  if (!loc?.scope) return '';
  var q = `?scope=${encodeURIComponent(loc.scope)}`;
  if (loc.label) q += `&label=${encodeURIComponent(loc.label)}`;
  return q;
}
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function locBody(loc) {
  if (!loc?.scope) return {};
  return { scope: loc.scope, label: loc.label || null };
}

/**
 * 根的人类可读名 —— 「仓库根」或「版本目录 v3」。
 *
 * 版本目录的名字必须出现在列表上：它回答的是「这片在哪个目录里等人」，
 * 而签字、门禁、开跑都得去那个目录（或经驾驶舱路由过去）。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function rootName(scope, label) {
  if (scope === 'version') return `版本目录 ${label || '?'}`;
  return '仓库根';
}
// 当前是否停在**切片详情页**。
//
// 为什么单独一个变量，而不是看 currentView：
// 详情页是从总览/切片列表点进去的 —— 那时 currentView 仍然是 'overview'，
// 靠它判断「在不在详情页」会判错，于是轮询把详情页整个换掉
// （实测：进详情后 4 秒被刷回总览，人正在看的东西被抢走）。
// biome-ignore lint/style/useConst: 跨模块重赋值（拼接后同一全局作用域）
let inDetail = false;
// biome-ignore lint/style/useConst: 跨模块重赋值（拼接后同一全局作用域）
let _pollTimer = null;

// ── 轮询在飞标记 ────────────────────────────────────────────────────────
//
// 病灶（实测本仓库 2026-11-27，机器满载时更明显）：
// 轮询是 `setInterval(…, 5000)`，而**每一轮要等 3 个请求**
// （`/api/summary` + `/api/plan-coverage` + `/api/pending-actions`），
// 慢的一轮能跑十几秒。于是**新的一轮在旧的还没结束时又发起了** ——
// 请求越堆越多，服务端越堵，人看到的页面越旧。
//
// 实测：一次首屏加载期间 `/api/summary` 被发了 **4 次**，
// 30 秒稳态里 `/api/summary` 发了 **8 次**（5 秒一轮 = 6 次，
// 多出来的就是重叠的那些）。
//
// 这不是「刷新勤一点」，是**自我拥塞**：每一轮都比上一轮更堵，
// 于是永远追不上。慢的那个不是 git，是**自己叠自己**。
//
// 修法：上一轮没跑完就不发起新一轮（**跳过**，不是排队 ——
// 排队会让延迟越积越长）。
//
// 为什么不用「等上一轮结束再计时 5 秒」：那会让空闲时也慢半拍。
// 「跳过」在空闲时行为完全不变（上一轮早就结束了），
// 只在堵的时候止住雪崩。
// biome-ignore lint/style/useConst: 跨模块重赋值（拼接后同一全局作用域）
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
let pollInFlight = false;

// ── 改动段的展示限额 ────────────────────────────────────────────────────
//
// 一次改动动到几百个文件是常事。全渲染出来会把总览页撑爆 ——
// 而驾驶舱是**总览**，人在这儿要回答的是「这个改动该不该签」，
// 不是逐行读 diff。
//
// 与 CLI `zelto sign --review` 同一套限额思路（ADR-070 §5.3）：
// 给前 N 个 + 一行「还有 M 个」。
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
const DIFF_FILE_BUDGET = 20;

// 当前详情页看的切片 id —— 「看全部」那行提示要指名道姓。
// biome-ignore lint/style/useConst: 跨模块重赋值（拼接后同一全局作用域）
let currentSliceId = null;

// 当前详情页看的是哪份复盘草稿（ADR-175 D13=B）。
// 与 `currentSliceId` 分开：复盘详情没有「根」的概念（草稿只在仓库根），
// 混用一个变量会让签字 / 门禁的路由凭据跟着漂。
// biome-ignore lint/style/useConst: 跨模块重赋值（拼接后同一全局作用域）
let currentDebriefId = null;

// ── HTTP ───────────────────────────────────────────────────────────────

/**
 * 把 fetch 的底层异常翻译成人能直接行动的话。
 *
 * 为什么必须翻译：fetch 失败时抛的是 TypeError: Failed to fetch ——
 * 这句话对人**毫无帮助**。人看到它只知道「失败了」，
 * 不知道是「服务器停了」还是「网络断了」还是「我地址打错了」。
 * 实际排查时最容易踩的坑恰恰是：
 * **浏览器还开着上一个会话的页面，但那个服务早就退了**
 * （服务是前台进程，Ctrl+C 就停；标签页却留在那儿）。
 * 这时人看到的是一句没有指向的「Failed to fetch」，
 * 得自己想到「哦那个服务可能已经关了」。
 *
 * 所以这里把最常见的两种区分开：
 * - TypeError（fetch 本身抛的）→ 连接根本建立不起来
 *   → 明确告诉人「服务可能已经停了，去终端重新跑 zelto web」
 * - 其它异常（HTTP 层的）→ 保留原话，那是服务端给的正经错误
 */
function friendlyError(err) {
  if (err instanceof TypeError) {
    return (
      '连不上 zelto 服务（' +
      err.message +
      '）。' +
      '多半是服务已经停了 —— 回到终端重新跑 zelto web，然后刷新本页。'
    );
  }
  return err?.message ? err.message : String(err);
}

/**
 * 标记「这是连接层面的失败」。
 *
 * 为什么需要标记而不是靠 instanceof TypeError 判断：
 * apiGet 会把 fetch 的 TypeError **包装**成普通 Error 再抛，
 * 一路传到 UI 时早就不是 TypeError 了 —— 判断依据必须跟着错误走。
 *
 * 用一个自定义属性而不是子类：UI 侧的判断只需要一个布尔，
 * 子类会让人误以为可以在上面 catch 出更精确的类型。
 */
function markConnectionError(err) {
  err.isConnectionError = true;
  return err;
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function isConnectionError(err) {
  return !!err?.isConnectionError;
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function apiGet(path) {
  let res;
  try {
    res = await fetch(path, { headers: { Accept: 'application/json' } });
  } catch (err) {
    // fetch 连不上时抛 TypeError —— 先翻译再抛，别把裸异常漏给 UI
    throw markConnectionError(new Error(friendlyError(err)));
  }
  const body = await res.json().catch(() => ({ error: '响应不是 JSON' }));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
async function apiPost(path, payload) {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Zelto-Token': TOKEN,
      },
      body: JSON.stringify(payload || {}),
    });
  } catch (err) {
    throw markConnectionError(new Error(friendlyError(err)));
  }
  const body = await res.json().catch(() => ({ error: '响应不是 JSON' }));
  return { ok: res.ok, status: res.status, body: body };
}

// ── DOM 帮手 ───────────────────────────────────────────────────────────
//
// 只用 createElement + textContent —— 不用 innerHTML 拼数据。

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/**
 * 折叠段落 —— 细节默认收起，点标题才展开。
 *
 * **为什么要这个**（2026-11-30 实测）：
 *
 * 总览页原本是「所有段落平铺」—— 实测本仓（152 片切片）：
 * 页面高 **5257px**，是视口的 **5.1 倍**。
 * 而且**关键信息不在前面**：
 *
 *   · 眼下该做什么：第 1 块（1716px，其中「其余待办」47 条占 1606px）
 *   · 状态卡片：第 2 块
 *   · 版本计划：第 8 节（10 份计划 × 每份一张表，1563px）
 *   · 基线切片：第 9 节（27 行清单，1022px）
 *
 * 也就是说：人打开总览，**第一屏看到的全是那 47 条待办的流水账**，
 * 而「待签字几片」「花了多少钱」「计划还差什么」这些**一眼就该知道的事**
 * 要翻过 3000px 才看得到。
 *
 * 折叠是解法，但**不能全折** —— 全折等于把信息藏起来，
 * 人得挨个点开才知道有没有事，那还是「细节太多」。
 *
 * **折叠的是「清单」，展开的是「结论」**：
 *   · 清单（逐条待办、逐片基线、逐份版本计划、逐条执行目录）→ 折
 *   · 结论（计数、状态、预算、异常）→ 留在外面
 *
 * 所以每一节都带一个**结论进标题**：
 * 「基线切片（27）」而不是「基线切片」——
 * 人不用展开就知道**该不该**展开。
 *
 * 用原生 `<details>` / `<summary>`：键盘可达、读屏自带展开状态、
 * 浏览器自带「查找」与「打印」行为，且**不需要任何 JS**。
 *
 * @param title 标题（**要含结论** —— 计数 / 状态）
 * @param hint  标题右侧的补充说明（一行小字）
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function collapsible(title, hint) {
  const d = el('details', 'fold');
  const s = el('summary', 'fold-sum');
  s.appendChild(el('span', 'fold-title', title));
  if (hint) s.appendChild(el('span', 'fold-hint', hint));
  d.appendChild(s);
  const body = el('div', 'fold-body');
  d.appendChild(body);
  // body 由调用方填 —— 返回它，调用方往里 append。
  d.foldBody = body;
  return d;
}

/**
 * 把一段文本复制到剪贴板。
 *
 * 为什么用 `navigator.clipboard` 而不是自己写 `document.execCommand('copy')`：
 * 前者是标准 API（且剪贴板写权限要**用户手势**才给 —— 点击正好是手势）。
 * 后者在现代浏览器里被废弃，且要临时造一个 textarea 来兜底。
 *
 * 拿不到剪贴板权限时**不静默失败**：给个提示，
 * 否则人点了没反应，以为自己看漏了。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function copyText(text) {
  const value = String(text == null ? '' : text);
  if (!value) return;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(value)
      .then(() => {
        flashHint(`已复制：${value}`);
      })
      .catch(() => {
        flashHint('复制失败 —— 请手动选中命令文本复制');
      });
    return;
  }
  flashHint('复制失败 —— 请手动选中命令文本复制');
}

/**
 * 一个「值」可以是文本，也可以是一个已经建好的 DOM 节点。
 *
 * 为什么需要它：el(tag, cls, text) 只收文本 —— 传节点进去会被
 * String(text) 变成 "[object HTMLSpanElement]"。
 * （2026-11-19 实测：预算页的「状态」、详情页的活性徽标真的这么显示过。）
 *
 * 判据是 nodeType 而不是 instanceof Node —— 后者在假 DOM / 跨窗口
 * 场景下不可靠。数字 0、空串仍然照常当文本。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function setValue(parent, value) {
  if (value && typeof value === 'object' && typeof value.nodeType === 'number') {
    parent.appendChild(value);
  } else {
    parent.appendChild(el('span', null, value));
  }
}

/**
 * 造一张表格。
 *
 * ── 窄屏适配（ADR-109 决策四）──────────────────────────────────────
 *
 * 每个 `td` 挂一个 `data-label`（值 = 对应列名）——
 * 窄屏下表格整体转成**卡片**（CSS `display: block`），
 * 列名靠 `td::before { content: attr(data-label) }` 显示出来。
 *
 * **为什么用 CSS 断点而不是渲染两套 DOM**：
 * `table()` 是**唯一**的表格构造入口，驾驶舱 13 处表格全由它生成 ——
 * 所以一个断点就能覆盖全部。而两套 DOM 会让「桌面版与手机版内容不一致」
 * 成为可能（改了一处忘了另一处）。CSS 断点是**同一份 DOM 的两种排版**。
 *
 * **为什么用 data 属性而不是改可见结构**：
 * 不改 DOM 结构 = 不改 XSS 防线（前端只用 textContent）、
 * 不改事件流契约、不改 API 契约。
 *
 * ── 键盘可达（2026-11-28 实测补齐）──────────────────────────────────
 *
 * 实测：驾驶舱列表页有 **154 个可点击行**，但一个都没有 `tabindex`、
 * 一个都没有 `role` —— 也就是说**键盘用户和读屏用户完全进不去**。
 *
 * 驾驶舱的主交互恰恰是键盘（签字 / 拒签 / 拉闸 / 回答提问，
 * 全是「Tab 到某个按钮 → 回车」）。行不可聚焦 = 列表页对键盘用户
 * 只是一堆静态文字。
 *
 * ── 2026-11-28 修正：不要在 `<tr>` 上挂 `role="button"` ──────────────
 *
 * 第一版修法是「`tabindex="0"` + `role="button"` 挂在 `<tr>` 上」。
 * 实测**这是错的，而且错得很隐蔽**：
 *
 * `role="button"` 会**顶掉** `<tr>` 原生的 `row` 角色。
 * 无障碍树实测（CDP `Accessibility.getFullAXTree`）：
 *   改动前：row=6,  cell=15,   columnheader=23,  table=3
 *   改动后：row=6,  cell=15,   button=164,        table=3
 * 154 个可点击行全部变成了「按钮」，而表格的**行/单元格结构几乎消失**
 * （cell 只剩 15 个 —— 读屏软件再也没法按行按列浏览表格）。
 *
 * 也就是说：第一版修法把「键盘用户进不去」换成了
 * 「**读屏用户没法浏览表格**」—— 一个换另一个，没修好。
 *
 * 正确做法（W3C 的标准建议）：**在第一格里放一个真 `<button>`**。
 *   - 原生按钮自带焦点、Enter/Space 触发、role=button ——
 *     不用手写任何键盘语义
 *   - `<tr>` 保持原生 `row` 角色 → 表格结构完好，读屏可按行按列浏览
 *   - 整行仍然可点（鼠标用户的肌肉记忆不丢）
 *
 * 为什么放**第一格**：第一格是「标识列」（切片 id / 版本号 / 路径），
 * 它本来就是这一行唯一需要「点进去」的东西 ——
 * 语义上与 W3C 建议一致，也符合「每行一个主链接」的表格惯例。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function table(headers, rows) {
  const t = el('table');
  const thead = el('thead');
  const htr = el('tr');
  for (const h of headers) htr.appendChild(el('th', null, h));
  thead.appendChild(htr);
  t.appendChild(thead);
  const tbody = el('tbody');
  for (const r of rows) {
    const tr = el('tr');
    if (r.onClick) {
      tr.className = 'clickable';
      // 整行可点（鼠标）。但**第一格里的真按钮**自己处理点击 ——
      // 否则行处理器与按钮处理器会**各触发一次**（点一下打开两次）。
      tr.addEventListener('click', (ev) => {
        if (ev.target?.closest?.('.row-open')) return;
        r.onClick(ev);
      });
      // 注意：`<tr>` 上**不挂** tabindex / role / keydown ——
      // 键盘语义由第一格里的真按钮承担（见上面的说明）。
    }
    r.cells.forEach((cell, i) => {
      const td = el('td');
      // 列名挂进 data-label —— 窄屏转卡片时用 ::before 显示
      if (headers[i] !== undefined) td.setAttribute('data-label', String(headers[i]));
      if (cell instanceof Node) td.appendChild(cell);
      else td.textContent = cell === null || cell === undefined ? '' : String(cell);
      // 第一格 → 包一个真按钮（键盘可达 + 读屏可辨）。
      // 按钮里放原本的单元格内容 —— 不改内容，只改「怎么触达它」。
      if (r.onClick && i === 0) {
        const btn = el('button', 'row-open');
        btn.type = 'button';
        if (td.firstChild) {
          while (td.firstChild) btn.appendChild(td.firstChild);
        } else {
          btn.textContent = td.textContent;
        }
        if (!btn.textContent.trim() && !btn.firstChild) {
          // 标识列是空的 —— 给个能念出来的名字
          btn.textContent = '打开详情';
        }
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          r.onClick(ev);
        });
        td.appendChild(btn);
      }
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  t.appendChild(tbody);
  return t;
}

/**
 * 状态徽标。
 *
 * 第二参 `slice` 可选：传进来时，若这片**停机过**（`stalled`）就在状态
 * 徽标后追加一个「⚠ 停机(分类)」标记。
 *
 * 为什么必须标：停机（stall）与状态（state）是**两件事** ——
 * `run.aborted` 之后切片回到 `frozen`（可重跑），但 `stall` 仍记着
 * 「上次跑挂了」这一事实（ADR-047）。只显示 `frozen` 而不说停机，
 * 人会以为「这片还没开始跑」，实际是「跑了、挂了、可重跑」。
 * 实测（2026-11-26，v1-rtcp-processor-collaborator）：agent 因未登录
 * exit 1，列表行只显示 `frozen` + 活性「—」，看不出它跑挂过。
 */
/**
 * 切片状态 → 中文名。
 *
 * 状态值是**契约**（英文枚举，见 contracts/schemas/slice.json）——
 * 只在**显示**这一层翻译，不改任何数据、不改 class 名（`state-*` 仍用原值）。
 * 未知状态原样显示（不编一个中文名）。
 */
const STATE_LABELS = {
  draft: '草稿',
  clarifying: '澄清中',
  frozen: '已冻结',
  running: '在跑',
  completed: '已完成',
  abandoned: '已作废',
};
function stateLabel(state) {
  return STATE_LABELS[state] || state;
}

/** 状态 → 卡片色调：完成的绿、在跑的黄、作废的红、其余中性。 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function stateTone(state) {
  if (state === 'completed') return 'ok';
  if (state === 'running') return 'warn';
  if (state === 'abandoned') return 'bad';
  return undefined;
}
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function stateBadge(state, slice) {
  var wrap = el('span');
  wrap.appendChild(el('span', `badge state-${state}`, stateLabel(state)));
  if (slice?.stalled) {
    const s = el('span', 'badge live-stale', '⚠ 停机');
    s.title =
      '上次运行被停机（' +
      (slice.stallLabel || slice.stallClass || '原因未分类') +
      (slice.stallSummary ? `：${slice.stallSummary}` : '') +
      '）—— 可重跑 / 续跑，不是「还没跑」';
    wrap.appendChild(document.createTextNode(' '));
    wrap.appendChild(s);
  }
  return wrap;
}

/**
 * 分支证据徽标（ADR-114）—— 「完成」是在盘上完成，还是在版本分支里完成。
 *
 * 为什么必须有这一列：实测 nimrtc-v14 的 v3 目录 15 片全 completed，
 * 而 `version/v3` 分支只跟踪了 3 片基线 —— 另外 12 片的「完成」
 * 只存在于那台机器的磁盘上（`.zelto/` 在 .gitignore 里）。
 * 只显示盘上状态，页面就在说一句**没有分支依据**的话。
 *
 * 三态（与 API 同口径）：
 * - true：状态文件已进所属根的 git 跟踪（提交里的 state 一并给出）
 * - false：只在盘上 —— 换台机器就查不到
 * - null：拿不到 git 证据（目录不是 git 仓库）—— 说「未知」，不说「没有」
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function branchCell(s) {
  if (s.onBranch === true) {
    const b = el('span', 'badge live-active', '✔ 在分支');
    if (s.committedState && s.committedState !== s.state) {
      b.appendChild(el('span', 'muted small', ` (提交里: ${s.committedState})`));
    }
    return b;
  }
  if (s.onBranch === false) {
    const b2 = el('span', 'badge live-stale', '⚠ 仅在盘上');
    b2.title =
      '状态文件没有提交进所属分支（.zelto/ 在 .gitignore 里）—— 换台机器或换 worktree 就查不到';
    return b2;
  }
  return el('span', 'muted', '未知');
}

/**
 * 产物证据徽标（ADR-126）—— 这一片的**产物**在所属版本分支上吗。
 *
 * 与「分支证据」（ADR-114）是两件事：
 *   - 分支证据：切片**状态文件**是否已提交进所属分支
 *     （`.zelto/` 在 .gitignore 里 → 这一项通常恒为「仅在盘上」）；
 *   - 产物证据：这一片有没有在所属版本分支上留下过 `Refs-Slice:` 提交
 *     —— 那才是「这版做完没有」的**可查证凭据**。
 *
 * 三态（与 API 同口径）：
 * - true：分支上有产物提交（给出短哈希与标题）
 * - false：查不到 —— 可能合到了别的分支（归属错位），也可能还没合
 * - null：拿不到证据（不是 git 仓库 / 分支不存在）—— 说「未知」，不说「没有」
 */
function artifactCell(planIndex, id) {
  var p = planIndex?.[id];
  if (!p) return el('span', 'muted', '—');
  if (p.artifactOnBranch === true) {
    const b = el('span', 'badge live-active', '✔ 有产物');
    if (p.artifactCommit) {
      b.title =
        (p.artifactSubject ? `${p.artifactSubject}\n` : '') +
        '提交 ' +
        p.artifactCommit +
        '（分支 ' +
        (p.versionBranch || '?') +
        '）';
    }
    return b;
  }
  if (p.artifactOnBranch === false) {
    // ADR-126r2：栈式版本里，本版自己没有这一片的 trailer 提交，
    // 但它随祖先版本进了本版 —— 那不是「查不到」，是「在祖先上」。
    if (p.artifactOnAncestor === true) {
      const b3 = el('span', 'badge live-active', '✔ 随祖先版本并入');
      b3.title =
        '本版分支上没有这一片自己的 Refs-Slice 提交，但它在**祖先版本分支**上' +
        (p.artifactAncestorCommit ? `（提交 ${p.artifactAncestorCommit}）` : '') +
        ' —— 产物已随栈进入本版';
      return b3;
    }
    // ── Fix 2：把「查不到」拆成三种可行动的事实 ────────────────────
    //
    // 病灶（实测 nimrtc，2026-12-04）：三片 v8 切片一律显示
    // 「⚠ 分支上查不到」。但「还没合并」（正常推进）与
    // 「所属分支不存在」（要先建分支）是完全不同的两件事 ——
    // 扁平成一个告警，会把常态当成病，也会让人忽略真正要管的那个。
    const reason = p.artifactMissReason;
    if (reason === 'not-merged-yet') {
      const nb = el('span', 'muted small', '尚未合并');
      nb.title =
        '这一片还没合并进所属版本分支（' +
        (p.versionBranch || '?') +
        '）—— 产物确实还不在分支上。正常推进即可，不用管。';
      return nb;
    }
    if (reason === 'branch-missing') {
      const mb = el('span', 'badge live-stale', '⚠ 版本分支不存在');
      mb.title =
        '所属版本分支（' +
        (p.versionBranch || '?') +
        '）在本地和远端都找不到 —— 产物没有落点。要先把这条分支建出来。';
      return mb;
    }
    if (reason === 'misplaced') {
      const pb = el('span', 'badge live-stale', '⚠ 归属错位');
      pb.title =
        '所属版本分支（' +
        (p.versionBranch || '?') +
        '）存在，但这一片的产物提交不在它上面，祖先分支上也没有' +
        ' —— **产物已经落在别的分支上**（别的版本分支或主干）。' +
        '要查产物实际落在哪，并修计划里的归属。';
      return pb;
    }
    // `unknown` —— 拿不到证据（不是 git 仓库 / 读分支失败）。
    // 措辞必须说「不知道」而不是猜一个原因 —— 与 ADR-126 的口径一致。
    const b2 = el('span', 'badge live-stale', '⚠ 查不到证据');
    b2.title =
      '所属版本分支（' +
      (p.versionBranch || '?') +
      '）与祖先分支上的 Refs-Slice 提交**拿不到证据**（不是 git 仓库 / 读取失败）' +
      ' —— 说不出「为什么查不到」，既不报「还没合并」也不报「归属错位」。';
    return b2;
  }
  return el('span', 'muted', '未知');
}

/**
 * 「产物证据」整行（徽标 + 一句解释）—— 详情页用。
 *
 * 抽出来是因为这行原来在详情页里**写了两遍**（一处渐进补位、一处同步渲染）：
 * 同步那遍执行时计划索引还没回来，恒为空，是死代码；两处还各自维护同一段
 * 解释文案，改一处忘另一处就会漂。现在只有一个来源。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function artifactEvidenceLine(planIndex, id) {
  var pa = planIndex?.[id];
  var aLine = el('p', 'small');
  aLine.appendChild(el('span', null, '产物证据：'));
  aLine.appendChild(artifactCell(planIndex, id));
  if (!pa) return aLine;
  if (pa.artifactOnBranch === false) {
    aLine.appendChild(
      el(
        'span',
        'muted small',
        pa.artifactOnAncestor === true
          ? ' 本版分支上没有它自己的 Refs-Slice 提交，但产物在**祖先版本分支**上' +
              (pa.artifactAncestorCommit ? `（提交 ${pa.artifactAncestorCommit}）` : '') +
              ' —— 已随栈进入本版。'
          : ' 所属版本分支（' +
              (pa.versionBranch || '?') +
              '）和它的祖先分支上都没有这一片的 Refs-Slice 提交' +
              ' —— 可能合到了别的分支（归属错位），也可能还没合。',
      ),
    );
  } else if (pa.artifactOnBranch === true && pa.artifactCommit) {
    aLine.appendChild(
      el(
        'span',
        'muted small',
        ` ${pa.artifactCommit}${pa.artifactSubject ? ` ${pa.artifactSubject}` : ''}`,
      ),
    );
  }
  return aLine;
}

/**
 * 一个切片的「计划对照」单元格（ADR-114）—— 计划里的状态 vs 盘上。
 *
 * 数据来自 `/api/plan-coverage`（按 id 索引后递进来）；不在任何计划里时
 * 如实显示「不在计划」—— 不在计划里本身是事实，不是错误。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function planCell(planIndex, id) {
  var p = planIndex?.[id];
  if (!p) return el('span', 'muted', '不在计划');
  var txt = `${p.version || '?'} · 计划 ${p.plannedState || '?'}`;
  if (p.status && p.status !== 'planned') txt += `（版本 ${p.status}）`;
  return el('span', 'small', txt);
}

/**
 * 被动活性徽标（D-30）：running 到底活没活，一眼看出来。
 * 非 running 片没有活性概念 —— 显示 muted 的「—」，别误导人。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function liveBadge(s) {
  if (s.state !== 'running') return el('span', 'muted', '—');
  const st = s.liveness || 'unknown';
  if (st === 'active') return el('span', 'badge live-active', '🔄 active');
  if (st === 'stale') return el('span', 'badge live-stale', '⚠️ stale');
  if (st === 'dead') return el('span', 'badge live-dead', '💀 dead');
  return el('span', 'badge live-finished', s.state);
}

/** idle 毫秒说成人话 —— 服务端给数字，前端只做展示（不判定）。 */
function formatIdleMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分 ${sec % 60} 秒`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

/**
 * 实时进度 —— 「在跑多久了 · 最后一条输出」。
 *
 * 解决的问题：一个 active 的切片，如果界面只显示「最后活动 3 秒前」，
 * 人盯几分钟看不到任何变化，就会怀疑它卡死了（本可避免的焦虑）。
 * 页面上必须有一个**每轮都在变**的东西：已运行时长在走秒，
 * 最后一条输出在推进 —— 那才是「它还活着」的直接证据。
 *
 * 数据全部来自服务端（进度行是 agent 的真实输出），前端不猜。
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function progressCell(s) {
  if (s.state !== 'running') return el('span', 'muted', '—');
  const box = el('div');
  const head = el('div', 'small');
  if (typeof s.elapsedMs === 'number') {
    head.appendChild(el('span', null, `已跑 ${formatIdleMs(s.elapsedMs)}`));
  }
  if (s.progressAt) {
    head.appendChild(
      el(
        'span',
        'muted',
        `${head.firstChild ? ' · ' : ''}更新于 ${new Date(s.progressAt).toLocaleTimeString()}`,
      ),
    );
  }
  // 输出静默时长（ADR-074）：agent 活着但很久没吐字 —— 如实说，不留空白让人猜。
  // 不是「死了」（死了有活性徽标说），而是「在跑，只是没产出」。
  if (typeof s.elapsedIdleMs === 'number' && s.elapsedIdleMs >= 60000) {
    head.appendChild(el('span', 'muted', ` · ${formatIdleMs(s.elapsedIdleMs)}无输出`));
  }
  if (!head.firstChild) head.appendChild(el('span', 'muted', '等待 agent 输出…'));
  box.appendChild(head);
  if (s.progressLine) {
    box.appendChild(el('div', 'progress-line', s.progressLine));
  } else if (s.state === 'running' && s.liveness !== 'dead') {
    // 没输出 ≠ 没在跑：claude --output-format json 下 agent 只在结束时吐一次 stdout。
    // 说清这一点，人才不会把「安静的进度行」当成「死掉」。
    const hint =
      s.liveness === 'stale'
        ? '很久没有动静 —— 看一眼 zelto status'
        : 'agent 运行中（当前模式下输出会在结束时一次性给出）';
    box.appendChild(el('div', 'progress-line muted', hint));
  }
  return box;
}

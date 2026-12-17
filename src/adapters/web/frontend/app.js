const TOKEN = window.__ZELTO_TOKEN__;
const main = document.getElementById('main');
// 待办固定栏 —— 它**不在** main 里（见 frontend.ts 的注释）：
// main 每 5 秒轮询重建，待办跟着重建就会「先空后满」地闪。
const todoBody = document.getElementById('todo-body');
const todoDetail = document.getElementById('todo-detail');
const summaryLine = document.getElementById('summary-line');
const projectName = document.getElementById('project-name');
const projectRoot = document.getElementById('project-root');
const refreshLine = document.getElementById('refresh-line');
// 连接状态条 —— **与动作横幅分开**（见下方 noteDisconnected）。
// 分开的原因：动作横幅是「追加」语义（一次签字要显示两条），
// 连接状态是「独占」语义（一条状态，反复更新）。
// 混在一个容器里，连接提示的 textContent 赋值会把动作横幅冲掉。
const conn = document.getElementById('conn');
// 出过错的提示 —— **独立**于 conn（连接状态）。
// 两件事必须分开：conn 说「服务没了，该重启」，
// crashLine 说「服务还在，但出过错，数据可能不新鲜」。
const crashLine = document.getElementById('crash-line');
let currentView = 'overview';

// ── URL 状态 ────────────────────────────────────────────────────────────
//
// 视图与详情页以前只活在内存变量里：刷新回到总览，
// 「我看到的这一片」也没法发给同事（ADR-145 的信息架构再好，
// 分享不了就等于不存在）。用 location.hash 记三件事：
//   #view=<视图>              列表视图
//   #slice=<id>[&scope=…&label=…]  详情页（含根定位，ADR-112）
// 只写 hash、不发请求 —— 浏览器历史可前进后退，服务端零负担（C1）。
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
let currentLocation = { scope: 'root', label: null };

/** 把 scope/label 拼成查询串 / 请求体里那两项（不传时返回空）。 */
function locQuery(loc) {
  if (!loc?.scope) return '';
  var q = `?scope=${encodeURIComponent(loc.scope)}`;
  if (loc.label) q += `&label=${encodeURIComponent(loc.label)}`;
  return q;
}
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
let inDetail = false;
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
let pollInFlight = false;

// ── 改动段的展示限额 ────────────────────────────────────────────────────
//
// 一次改动动到几百个文件是常事。全渲染出来会把总览页撑爆 ——
// 而驾驶舱是**总览**，人在这儿要回答的是「这个改动该不该签」，
// 不是逐行读 diff。
//
// 与 CLI `zelto sign --review` 同一套限额思路（ADR-070 §5.3）：
// 给前 N 个 + 一行「还有 M 个」。
const DIFF_FILE_BUDGET = 20;

// 当前详情页看的切片 id —— 「看全部」那行提示要指名道姓。
let currentSliceId = null;

// 当前详情页看的是哪份复盘草稿（ADR-175 D13=B）。
// 与 `currentSliceId` 分开：复盘详情没有「根」的概念（草稿只在仓库根），
// 混用一个变量会让签字 / 门禁的路由凭据跟着漂。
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

function isConnectionError(err) {
  return !!err?.isConnectionError;
}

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
function stateTone(state) {
  if (state === 'completed') return 'ok';
  if (state === 'running') return 'warn';
  if (state === 'abandoned') return 'bad';
  return undefined;
}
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
// ── 视图 ───────────────────────────────────────────────────────────────

/**
 * 把 `/api/plan-coverage` 的结果摊平成「切片 id → 计划位置」的索引（ADR-114）。
 *
 * 同一 id 出现在多份计划里时（少见：仓库根与版本目录各有一份计划），
 * 取**第一份**（服务端顺序：仓库根在前）—— 这是展示，不参与判定；
 * 真正消歧归 CLI（`resolveSliceOwnership` 命中多个会明确报错）。
 */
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
        slices: (v.slices || []).map((r) => ({
          id: r.id,
          title: r.title,
          plannedState: r.plannedState,
          onDisk: r.onDisk,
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
      var cells = [
        v.version,
        String(v.status || '?'),
        String(c.planned || 0),
        String(c.onDisk || 0),
        String(c.completed || 0),
        artifactCountCell(c.artifactOnBranch || 0, c.artifactOnAncestor || 0, gap),
        String(c.onBranch || 0),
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
          '本版分支有产物',
          '随祖先版本并入',
          '状态文件进分支',
          '依赖',
          '分支',
          '交付锚点',
          '正式发布 tag',
        ],
        rows,
      ),
    );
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
/**
 * 交付预览弹层 —— 显示**要打的 tag**（ADR-147 决策四 / D-63）。
 *
 * tag 是不可变锚点 —— 打错了改不回来。所以预览必须显示确切的 tag 名。
 */
async function openShipPreviewModal(versionLabel, planId, title, _btn, loc) {
  var where = loc || currentLocation;
  var body = el('div');
  body.appendChild(el('p', 'modal-lead', '正在算交付预览…'));

  openTodoDetail('交付预览', body, null);

  var payload = Object.assign({ version: versionLabel }, locBody(where));
  if (planId) payload.plan = planId;

  var res = await apiPost('/api/version/ship/preview', payload);
  if (!res.ok || !res.body?.ok) {
    const msg = (res.body && (res.body.error || res.body.reason)) || `HTTP ${res.status}`;
    clear(body);
    body.appendChild(el('p', 'notice bad', `预览失败：${msg}`));
    return;
  }

  clear(body);
  body.appendChild(
    el('p', 'modal-lead', '下面是**将要**发生的交付。这一步只读 —— 不会合入主干，也不会打 tag。'),
  );

  var facts = el('div', 'modal-facts');
  addFact(facts, '版本', res.body.version || versionLabel);
  addFact(facts, '版本分支', res.body.branch || '—');
  addFact(facts, '合入目标', res.body.targetBranch || '（主仓当前分支）');
  addFact(facts, '要打的 tag', res.body.tag || '（不打）');
  body.appendChild(facts);

  if (title) body.appendChild(el('p', 'muted small', `标题：${title}`));
  body.appendChild(
    el('p', 'modal-warn', 'tag 是**不可变**的 —— 打错了改不回来。请核对上面的 tag 名。'),
  );

  var foot = el('div', 'modal-btns');
  var cancel = el('button', 'btn', '取消');
  cancel.type = 'button';
  cancel.addEventListener('click', closeTodoDetail);
  var ok = el('button', 'btn ok', '⚡ 确认交付');
  ok.type = 'button';
  foot.appendChild(cancel);
  foot.appendChild(ok);

  ok.addEventListener('click', async () => {
    ok.disabled = true;
    ok.textContent = '交付中…（可能要一会儿）';
    var run = await apiPost('/api/version/ship', payload);
    if (run.ok && run.body?.ok) {
      closeTodoDetail();
      showBanner('notice ok', `✅ ${run.body.reason || '交付完成。'}`);
      if (run.body.tag) showBanner('notice', `tag：${run.body.tag}`);
      await render(currentView);
      return;
    }
    var msg = (run.body && (run.body.error || run.body.reason)) || `HTTP ${run.status}`;
    var errLine = el('p', 'modal-err');
    errLine.textContent = msg;
    body.appendChild(errLine);
    // ZD-079：超时之后的**取证结论**（三态 + 证据 + 下一步）。
    //
    // v9 实测：交付其实**成功**了（tag 打了、合并完成了），
    // 只是驾驶舱这边的等待被掐断。笼统的「超时」会让人不敢收尾 ——
    // 最坏是这一版白跑。所以要把「已经做完了」明确说出来。
    if (run.body?.diagnosis) {
      body.appendChild(renderOperationDiagnosis(run.body.diagnosis));
    }
    ok.disabled = false;
    ok.textContent = '⚡ 确认交付';
  });

  // 预览是异步补位的（先开详情、后拿数据）—— 底部按钮要在数据到了之后再挂上。
  // 就地详情没有遮罩层可找，直接挂进当前详情容器。
  if (activeDetail) {
    const oldFoot = activeDetail.querySelector('.modal-foot');
    if (oldFoot) oldFoot.parentNode.removeChild(oldFoot);
    const f = el('div', 'modal-foot');
    f.appendChild(foot);
    activeDetail.appendChild(f);
  }
}

/** 预览弹层里的一行事实。 */
function addFact(box, label, value) {
  var row = el('div', 'modal-fact');
  row.appendChild(el('span', 'modal-fact-k', label));
  row.appendChild(el('span', 'modal-fact-v', value));
  box.appendChild(row);
}

/**
 * 服务端没给 groups 时的兜底归并 —— **只归并，不重排**。
 *
 * 顺序仍按 `items` 的原序（那就是服务端的优先级排序）。
 * 为什么要有兜底：`/api/pending-actions` 的 `groups` 字段是**新增**的，
 * 老服务 / 拿不到时前端不能整个塌掉。
 */
function groupRestLocally(rest) {
  var out = [];
  var byKind = new Map();
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i].kind;
    if (!byKind.has(k)) {
      byKind.set(k, []);
      out.push({ kind: k, label: pendingKindLabel(k), items: [] });
    }
    byKind.get(k).push(rest[i]);
  }
  for (let j = 0; j < out.length; j++) out[j].items = byKind.get(out[j].kind);
  return out;
}

/** 待办类别的中文标签 —— 与 CLI 的 `PENDING_KIND_LABEL` 同一份事实。 */
function pendingKindLabel(kind) {
  const map = {
    stalled: '停机',
    draft: '草稿',
    rerun: '退回',
    sign: '待签',
    requestSign: '待发签',
    merge: '待合',
    version: '版本',
    autoResolved: '自愈过',
    sliceState: '未开始',
    longRunning: '长跑',
  };
  return map[kind] || kind;
}

/**
 * 改动段 —— 文件级清单（与 CLI `zelto sign --review` 同一份事实）。
 *
 * **为什么给文件而不只给数字**：
 * 「改了 3 个文件 +120 -10」回答不了「这个改动该不该签」；
 * 「哪些文件被改了」才回答得了（ADR-072 §5.2）。
 *
 * **为什么不给全文 diff**：
 * 驾驶舱是**总览**，不是代码评审器 —— 全文 diff 会把这一页撑爆，
 * 反而让人看不见其它该看的。人要看全文去终端 `zelto diff <id>`。
 *
 * @param diff `facts.diff`；null = 拿不到（整节不显示，不编）
 */
function renderDiffSection(target, diff) {
  if (!diff || typeof diff.filesChanged !== 'number') return;

  target.appendChild(
    el(
      'h2',
      null,
      '改了什么（' +
        diff.filesChanged +
        ' 文件 · +' +
        diff.addedLines +
        ' -' +
        diff.deletedLines +
        '）',
    ),
  );

  if (diff.baseNote) {
    target.appendChild(el('p', 'muted small', `基准：${diff.baseNote}`));
  }

  const files = diff.files || [];
  if (files.length === 0) {
    target.appendChild(
      el(
        'p',
        'muted',
        diff.filesChanged === 0
          ? '没有查到文件级改动。'
          : `查到 ${diff.filesChanged} 个文件，但没有文件级明细。`,
      ),
    );
    return;
  }

  // ── 只渲染前 N 个文件 ──────────────────────────────────────────────
  //
  // 一次改动动到几百个文件是常事（重构、批量搬迁）。全渲染出来
  // 这一页就撑爆了 —— 而驾驶舱是**总览**，人在这儿要回答的是
  // 「这个改动该不该签」，不是逐行读 diff。
  //
  // 与 CLI `zelto sign --review` 同一套限额思路（ADR-070 §5.3）：
  // **给前 N 个 + 一行「还有 M 个」**。
  //
  // 但**不能只有上限没有出口**：真要看全部（比如要逐个核对某个
  // 大重构动了哪些文件）时，人不该被迫切回终端 ——
  // 驾驶舱是给人看东西的地方，不是给人「只许看一半」的地方。
  //
  // 所以给一个「展开全部」按钮：点了就地渲染剩余的，
  // 再点收起回到封顶视图。
  //
  // 注意「展开」是**纯前端**行为 —— 文件清单已经在 payload 里了
  // （`facts.diff.files`），不需要再请求一次服务端
  // （服务端那份已经是全部，只是渲染时截了）。
  const budget = DIFF_FILE_BUDGET;

  const list = el('div', 'diff-list');
  target.appendChild(list);

  /** 渲染一批文件行（追加到 list）。 */
  const renderRows = (items) => {
    for (const f of items) {
      const row = el('div', 'diff-file');
      row.appendChild(el('span', `diff-status ${f.status}`, diffStatusLabel(f.status)));
      row.appendChild(el('code', 'diff-path', f.path));
      const delta = el('span', 'diff-delta');
      if (f.added) delta.appendChild(el('span', 'add', `+${f.added}`));
      if (f.deleted) delta.appendChild(el('span', 'del', `-${f.deleted}`));
      row.appendChild(delta);
      list.appendChild(row);
    }
  };

  let expanded = false;
  renderRows(files.slice(0, budget));

  if (files.length > budget) {
    // 文本与按钮**分成两个节点**。
    //
    // 为什么不能写成「一个 <p>，点的时候 note.textContent = '...'」：
    // 在真 DOM 里赋 `textContent` 会**替换掉所有子节点** ——
    // 按钮自己也被抹掉了，于是点第一次能展开、再点就没得可点了。
    // （这是那种「浏览器里一用就露馅、但代码读起来完全合理」的坑。）
    //
    // 所以：文本在 span 里改，按钮独立存在。
    const note = el('p', 'muted small');
    const noteText = el('span');
    const toggle = el('button', 'btn link', '展开全部');
    const countText = `还有 ${files.length - budget} 个文件。`;

    toggle.addEventListener('click', () => {
      if (expanded) {
        // 收起 —— 把超出封顶的行删掉，回到首屏友好的样子。
        const rows = list.querySelectorAll('.diff-file');
        for (let i = budget; i < rows.length; i++) rows[i].remove();
        expanded = false;
        toggle.textContent = '展开全部';
        noteText.textContent = `${countText} 想看全部：`;
      } else {
        renderRows(files.slice(budget));
        expanded = true;
        toggle.textContent = '收起';
        noteText.textContent = `已展开全部 ${files.length} 个文件。`;
      }
    });

    noteText.textContent = `${countText} 想看全部：`;
    note.appendChild(noteText);
    note.appendChild(toggle);
    note.appendChild(document.createTextNode(` 或终端跑 zelto diff ${currentSliceId || '<id>'}`));
    target.appendChild(note);
  }
}

/** 改动类型 → 中文标签。 */
function diffStatusLabel(status) {
  const map = {
    added: '新增',
    modified: '修改',
    deleted: '删除',
    renamed: '改名',
    copied: '复制',
    untracked: '未跟踪',
    unknown: '未知',
  };
  return map[status] || status;
}

/**
 * 执行目录脉络（多工作区进展）—— 只在「切片」页出现的一节。
 *
 * 为什么要有它：ADR-112 只让人看见「仓库根 + 版本集成目录」这两种根；
 * 但同一个仓库在盘上常常还有**别的检出**——
 *
 *   - `.zelto/worktrees/<sliceId>/`：`zelto run` 建的切片执行目录规；
 *   - `git worktree list` 里那些**不是 zelto 建的**工作区
 *     （实测 nimrtc-v14：`D:/MyOpen/_wt_v14_code`、`D:/MyOpen/_wt_v14_docs`）。
 *
 * 看不见它们 = 人在那条工作区里做的事情，驾驶舱一个字也不会提。
 * 这一节只**摆事实**（种类 / 路径 / 分支 / HEAD / 它名下的切片），
 * 不判定「哪条好、哪条该收」。
 */
function renderWorktreeMap(target, map) {
  if (!map || !Array.isArray(map.entries) || map.entries.length === 0) return;
  const kindName = {
    root: '仓库根',
    version: '版本集成目录',
    slice: '切片执行目录',
    extra: '额外工作区',
  };
  // 折叠（2026-11-30）：这是「盘上有几份检出」的**逐条**明细。
  //
  // 2026-12-11：改为**默认收起**（原来是默认展开）。
  // 理由：条目会长（实测 11 条），默认展开时它把首屏挤下去一大截；
  // 而它回答的是「有哪几条战线」这类**按需**问题，不是「现在出没出事」。
  // 标题自带条数（「执行目录脉络（11）」），不展开也知道规模。
  const fold = collapsible(`执行目录脉络（${map.entries.length}）`, '点开看逐条战线');
  fold.foldBody.appendChild(
    el(
      'p',
      'muted small',
      '同一个仓库在盘上有几份检出 —— 仓库根、版本集成目录（version/<v>）、' +
        '切片执行目录（slice/<id>，zelto run 建的）、以及 git 记录的额外工作区。' +
        '切片状态只从 .zelto 根读；执行目录里的是基线快照，不当状态用。',
    ),
  );
  fold.foldBody.appendChild(
    table(
      ['种类', '路径', '分支 / HEAD', '本目录状态', '本片位置'],
      map.entries.map((e) => {
        const kindCell = el('span', 'badge', kindName[e.kind] || e.kind);
        const bh = el('span');
        if (e.branch) bh.appendChild(el('code', null, e.branch));
        else bh.appendChild(el('span', 'muted', e.head ? 'detached' : '未知'));
        if (e.head) bh.appendChild(el('span', 'muted small', ` @${String(e.head).slice(0, 8)}`));
        // 「这条战线的活是否已在主干里」—— 只是 git 祖先关系（HEAD ⊆ 主干），
        // 不是版本交付状态。全列出来的时候 v1/v2/v3 早就合进主干，
        // 不标的话人会把「5 条版本战线」读成「5 个版本在并行」。
        if (e.kind === 'version') {
          if (e.mergedIntoTrunk === 'merged') {
            bh.appendChild(el('span', 'badge', ' 已并入主干'));
          } else if (e.mergedIntoTrunk === 'diverged') {
            // 中性徽标，不是告警色：版本分支比主干跑得快是常态（v3 delivered 时
            // 可能还领先主干几十个提交）。红字会让人读成「和 delivered 矛盾」。
            // 真正该警惕的是「有未合并提交**且**版本状态说已交付」—— 那种由
            // 版本状态单元格自己去对照，这里只摆 git 事实。
            const d = el('span', 'badge', ' 主干之外');
            d.title =
              '这条版本分支/HEAD 有主干还没有的提交（git 祖先关系）' +
              (e.version ? `；版本状态是 ${e.version}` : '') +
              ' —— 只是 git 事实，不代表台账错了';
            bh.appendChild(d);
          }
        }
        const stateCell = el('span', 'muted small', e.hasZeltoState ? '有 .zelto 状态' : '无');
        const sliceCell = el('span');
        if (!e.slices || e.slices.length === 0) {
          sliceCell.textContent = '—';
        } else if (e.kind === 'slice') {
          const s = e.slices[0];
          sliceCell.appendChild(stateBadge(s.state, s));
          sliceCell.appendChild(el('span', null, ` ${s.id}`));
          // 执行目录自己的 .zelto 只是基线快照 —— 状态借自它真正所在的根
          sliceCell.appendChild(
            el('span', 'muted small', `（状态取自${rootName(s.scope, s.label)}）`),
          );
        } else {
          sliceCell.appendChild(
            el(
              'span',
              null,
              e.slices.length +
                ' 片 · ' +
                e.slices.filter((s) => s.state === 'completed').length +
                ' 完成',
            ),
          );
          // 状态分布：一眼看出这条战线卡在哪一段（frozen = 待跑，running = 在跑）
          const dist = {};
          e.slices.forEach((s) => {
            dist[s.state] = (dist[s.state] || 0) + 1;
          });
          const parts = Object.keys(dist).map((k) => `${k} ${dist[k]}`);
          if (parts.length > 0) {
            const line = el('div', 'muted small', parts.join(' · '));
            sliceCell.appendChild(line);
          }
        }
        const row = {
          cells: [kindCell, el('code', null, e.dir), bh, stateCell, sliceCell],
        };
        if (e.slices && e.slices.length > 0) {
          row.onClick = () => {
            const s = e.slices[0];
            showSliceDetail(s.id, false, { scope: s.scope, label: s.label });
          };
        }
        return row;
      }),
    ),
  );
  target.appendChild(fold);
}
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

  // ── 进度仪表带（ADR-181 一期 B）──────────────────────────────────────
  //
  // 状态卡之前的三层真实计数（项目 / 版本 / 切片），数据全部来自
  // 本次已经发出的聚合响应（/api/summary、/api/plan-coverage、
  // /api/pending-actions）—— 不新增请求、不合成完成度百分比。
  // coverage / pending 是慢聚合（实测 4–42s）：首画先用 summary 画
  // 项目层，慢聚合到位后由下面的 .then 再画对应层（拿不到就不显示）。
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
  // 所以必须在折叠清单之前。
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

// ── 进度仪表带（ADR-181 一期 B）────────────────────────────────────────
//
// 总览顶部、状态卡之前的三层真实计数：项目 / 版本 / 切片。
// 数据全部来自已有聚合响应（/api/summary、/api/plan-coverage、
// /api/pending-actions）—— 不新增请求、不合成完成度百分比（AC-01）。
//
// 游戏化只做「真实数据的隐喻」（AC-02）：
//   · 分段轨道 —— 项目层的开发切片按状态分段（CSS 轨道）
//   · 状态点 —— 在跑 / 待签字 / 停机 的圆点
//   · 里程碑灯 —— 每个版本的「分支上有产物」灯
//   · 切片票 —— 盘上 / 完成 / 分支产物 / 待处理 的计数票
// 没有 canvas、没有图表库、没有 SSE/WebSocket、没有成就持久化。
// `prefers-reduced-motion` 下所有过渡关闭（样式层处理）。
//
// coverage / pending 是慢聚合 —— 本函数可被多次调用（数据齐了多画一层，
// 不齐就先空着），与慢聚合「拿不到就不显示」是同一条纪律（AC-04）。
//
function renderProgressBand(band, s, coverage, pending) {
  clear(band);
  const dev = s.development || { total: 0, byState: {}, completed: 0 };
  const live = s.live || {};
  const runningNow =
    (live.active || []).length + (live.stale || []).length - (live.gaveUp || []).length;

  // ══ 第一层：项目（/api/summary）═════════════════════════════════
  const projectLayer = el('div', 'progress-layer');
  projectLayer.appendChild(el('p', 'progress-layer-title', '项目'));
  const rail = el('div', 'progress-rail');
  if (dev.total > 0) {
    for (const st of Object.keys(dev.byState || {})) {
      const n = dev.byState[st] || 0;
      if (n <= 0) continue;
      const seg = el('span', `rail-seg state-${st}`);
      seg.appendChild(el('span', 'rail-seg-n', n));
      seg.appendChild(el('span', 'rail-seg-l', stateLabel(st)));
      seg.title = `${stateLabel(st)} ${n} 片`;
      rail.appendChild(seg);
    }
  } else {
    rail.appendChild(el('span', 'rail-seg rail-seg-empty', '无开发切片'));
  }
  projectLayer.appendChild(rail);

  const dots = el('div', 'status-dots');
  const dot = (n, label, cls, title) => {
    const d = el('span', `status-dot ${cls}${n > 0 ? ' on' : ''}`);
    d.appendChild(el('span', 'dot-core'));
    d.appendChild(el('span', 'dot-label', `${label} ${n}`));
    if (title) d.title = title;
    return d;
  };
  dots.appendChild(dot(runningNow, '在跑', 'dot-run', '看门狗没放弃的 running 片'));
  dots.appendChild(dot(s.pendingSignCount || 0, '待签字', 'dot-sign', '门禁已过、等人签字'));
  dots.appendChild(dot(s.stalledCount || 0, '停机', 'dot-stall', '要人看现场的停机片'));
  projectLayer.appendChild(dots);
  band.appendChild(projectLayer);

  // ══ 第二层：版本（/api/plan-coverage）══════════════════════════
  const versionLayer = el('div', 'progress-layer');
  const lamps = el('div', 'milestone-pips');
  const plans = coverage?.plans || [];
  for (const plan of plans) {
    for (const v of plan.versions || []) {
      const c = v.counts || {};
      const planned = c.planned || 0;
      const onDisk = c.onDisk || 0;
      const onBranch = c.artifactOnBranch || 0;
      const lamp = el('span', `milestone-pip${onBranch > 0 ? ' lit' : ''}`);
      lamp.appendChild(el('span', 'pip-core'));
      const pipText = el('span', 'pip-text');
      pipText.appendChild(el('span', 'pip-name', v.version));
      pipText.appendChild(el('span', 'pip-count', `盘上 ${onDisk}/${planned} · 产物 ${onBranch}`));
      lamp.appendChild(pipText);
      lamp.title =
        `${v.version}：计划 ${planned} 片 · 盘上 ${onDisk} 片 · 分支有产物 ${onBranch} 片` +
        (onBranch > 0 ? '' : '（尚无产物上分支）');
      // 点版本卡 → 切片页，预置该版本的分组过滤（与 /api/slices 的
      // group.key 同口径：planId + version，ADR-181 §5.2）。
      lamp.setAttribute('role', 'link');
      lamp.tabIndex = 0;
      lamp.addEventListener('click', () => {
        sliceFilter.group = `${plan.id}/${v.version}`;
        sliceFilter.view = 'all';
        sliceFilter.text = '';
        render('slices');
      });
      lamp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          render('slices');
        }
      });
      lamps.appendChild(lamp);
    }
  }
  if (lamps.childNodes.length > 0) {
    versionLayer.appendChild(
      el('p', 'progress-layer-hint', '版本里程碑（产物在哪条分支上）—— 点版本卡看该版本切片'),
    );
    versionLayer.appendChild(lamps);
  } else {
    versionLayer.appendChild(
      el('p', 'muted small progress-layer-hint', '版本里程碑（计划数据未到，稍后补上）'),
    );
  }
  band.appendChild(versionLayer);

  // ══ 第三层：切片（summary + plan-coverage + pending-actions）════
  const sliceLayer = el('div', 'progress-layer');
  sliceLayer.appendChild(el('p', 'progress-layer-title', '切片'));
  const tickets = el('div', 'slice-tickets');
  const ticket = (n, label, title) => {
    const t = el('span', 'slice-ticket');
    t.appendChild(el('span', 'ticket-n', n));
    t.appendChild(el('span', 'ticket-l', label));
    if (title) t.title = title;
    return t;
  };
  let artifacts = 0;
  for (const plan of plans) {
    for (const v of plan.versions || []) {
      artifacts += v.counts?.artifactOnBranch || 0;
    }
  }
  tickets.appendChild(ticket(dev.total, '盘上开发', '开发切片数（不含基线）'));
  tickets.appendChild(ticket(dev.completed || 0, '完成', '盘上状态为 completed 的开发切片'));
  tickets.appendChild(ticket(artifacts, '分支产物', '在所属版本分支留下 Refs-Slice 提交的片'));
  const pendingCount = pending ? (pending.items || []).length : -1;
  if (pendingCount >= 0) {
    tickets.appendChild(
      ticket(pendingCount, '待处理', '当前根待办队列条数（/api/pending-actions）'),
    );
  }
  sliceLayer.appendChild(tickets);
  band.appendChild(sliceLayer);
}

var sliceFilter = {
  text: '',
  state: 'all',
  category: 'all',
  dimension: 'cockpit',
  view: 'all',
  group: '',
};
var sliceArchiveLimit = {};
var sliceArchiveOpen = {};

/**
 * 切片列表的检索控件 —— 不分页、不虚拟滚动（ADR-145 明确否决），
 * 只把已经在内存里的列表按「文本 + 状态」筛一遍。
 *
 * 为什么在前端做：服务端 `/api/slices` 已经返回全量，
 * 再加服务端过滤端点就是第二套判据（C3 隐患）。
 * 过滤只改「显示什么」，不改任何事实。
 */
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
const COCKPIT_HEADERS = ['状态', '切片', '标题', '下一步', '时间', '花费'];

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
// ── 度量 / 停机 / 策略 / 预算 / 全链 ────────────────────────────────────
//
// 这几个视图对应 ADR-010 §5.3 里 ADR-072 §4 **没有砍掉**的只读端点。
// ADR-072 砍掉的只是**写操作**（run/gate/freeze/...）——
// 只读的度量与状态展示原本就在 ADR-010 的范围里，ADR-072 §1 的摘要
// 也写着「只读驾驶舱（切片总览 / 切片详情 / 事件流 / 审计 / 签字复查）」。
//
// （写操作后来由 ADR-084 / ADR-086 补上了，见上面的油门按钮组。）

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
function clearBanner() {
  clearTimeout(bannerTimer);
  clear(document.getElementById('banner'));
}

/** 动作结果横幅自动消失的计时器。 */
let bannerTimer = null;
// ── 路由与轮询 ──────────────────────────────────────────────────────────

const VIEWS = {
  overview: viewOverview,
  slices: viewSlices,
  signs: viewSigns,
  events: viewEvents,
  metrics: viewMetrics,
  debriefs: viewDebriefs,
  stalls: viewStalls,
  policy: viewPolicy,
  budget: viewBudget,
  pipeline: viewPipeline,
};

/**
 * 渲染**代号** —— 用来识别「这一轮的渲染结果还该不该落地」。
 *
 * 为什么需要它（2026-11-28 实测复现）：
 * `render(view)` 是 async —— 它要等接口回来才画内容。
 * 人在这期间又点了另一个视图，于是**两个 render 同时在飞**。
 * 谁后画谁赢 —— 哪怕**先点的那个**后画，它也会把后点的那个覆盖掉。
 *
 * 实测（MutationObserver 抓顺序）：
 *   点「切片」（慢，3 个接口 ≈965ms）→ 20ms 后点「停机」（快，1 个接口）
 *   渲染顺序: ["停机（0）", "全部切片（152）"]
 *   结果: 导航高亮停在「停机」，屏幕内容却是「全部切片」
 *         —— **人看到的和导航说的不是一回事**。
 *
 * 对驾驶舱来说这是硬伤：导航说「停机」，屏幕上却是切片列表，
 * 人会以为点错了，或者以为「停机视图显示的是切片列表」。
 *
 * 修法：每次 render 领一个**递增代号**；画之前问一句
 * 「我这个代号还是最新的吗」—— 不是就直接放弃。
 * 慢的那一轮自然被丢弃，正解是快的先落地、慢的后来也不覆盖。
 */
let renderToken = 0;

async function render(view) {
  // 领代号 —— 这一轮的身份。
  const myToken = ++renderToken;
  // 「我还是最新那一轮吗」—— 不最新就别画了。
  const isCurrent = () => myToken === renderToken;

  currentView = view;
  writeHash();
  // 回到列表视图 —— 详情页的状态不再成立
  inDetail = false;
  currentDebriefId = null;
  // 详情页自己的小轮询也要停 —— 离开详情页后它还在往一个已被清空的
  // DOM 节点里写，那只会白费一次请求（而且可能把连接状态误判为断了）。
  stopDetailPolling();
  // 用户主动切换视图 → 旧提示过期，清掉。
  // （轮询刷新走 refreshSilently，不经过这里 —— 提示要活过轮询。）
  clearBanner();
  // 视图按钮的高亮 —— 范围是 `#nav-list button[data-view]`。
  // 不能用 `nav button`：折叠后 nav 里还有 `#nav-current` 与 `#nav-toggle`，
  // 它们没有 data-view，会被这一句把 className 清空（连「当前视图名」都清掉）。
  for (const b of document.querySelectorAll('#nav-list button[data-view]')) {
    b.className = b.getAttribute('data-view') === view ? 'active' : '';
  }
  // 「更多」按钮：当前视图收在菜单里时给它一个标记 ——
  // 否则人在「度量」视图里，导航上没有任何按钮是亮的，像断线。
  if (navMoreBtn && navMoreMenu) {
    const inMenu =
      typeof navMoreMenu.querySelector === 'function'
        ? navMoreMenu.querySelector(`button[data-view="${CSS.escape(view)}"]`)
        : null;
    navMoreBtn.classList.toggle('active', !!inMenu);
    navMoreBtn.textContent = inMenu ? `${inMenu.textContent} ▾` : '更多 ▾';
  }
  if (navMoreMenu) closeNavMore();
  // 窄屏折叠态的「当前视图名」—— 人得知道自己站在哪个视图，
  // 否则展开菜单之前是盲的。
  //
  // 它是 `<span aria-live="polite">`（不是按钮）——
  // 2026-11-28 修正：它是**状态播报**，切视图时读屏软件念出新名字。
  // 但 aria-live 只播报「变化」，不解释「这是什么」——
  // 所以还要一个视觉隐藏的前缀（sr-only），让播报变成
  // 「当前视图：总览」而不是干巴巴一个「总览」。
  if (navCurrent) {
    const activeBtn = document.querySelector('#nav-list button[data-view].active');
    const label = activeBtn ? activeBtn.textContent : view;
    clear(navCurrent);
    navCurrent.appendChild(el('span', 'sr-only', '当前视图：'));
    navCurrent.appendChild(document.createTextNode(label));
  }
  clear(main);
  main.appendChild(el('p', 'muted', '加载中…'));
  // 画到**离屏容器**里 —— 不要直接画进 main。
  //
  // 为什么（2026-11-28 实测复现）：
  // 视图函数要等接口回来才画（await），所以渲染是**异步**的。
  // 人在这期间点了别的视图 → 两个 render 同时在飞。
  // 若都往 main 里画，谁后画谁赢 —— **哪怕先点的那个后画**，
  // 它也会把后点的那个覆盖掉。
  //
  // 实测（MutationObserver 抓顺序）：
  //   点「切片」（慢，3 个接口 ≈965ms）→ 20ms 后点「停机」（快，1 个接口）
  //   渲染顺序: ["停机（0）", "全部切片（152）"]
  //   结果: 导航高亮停在「停机」，屏幕内容却是「全部切片」
  //         —— 人看到的和导航说的不是一回事。
  //
  // 离屏容器 + 代号校验，两道一起上：
  //   离屏容器 → 慢的那一轮画在自己的容器里，不碰 main
  //   代号校验 → 慢的那一轮画完了，发现自己过期，**连换都不换**
  //
  // 只做代号校验是不够的（慢的那轮会先 clear(main) 再画，闪一下）；
  // 只做离屏容器也是不够的（慢的那轮照样会把 main 换掉）。
  const holder = document.createElement('div');
  try {
    await VIEWS[view](holder);
  } catch (err) {
    clear(holder);
    holder.appendChild(el('p', 'notice bad', `加载失败：${friendlyError(err)}`));
    // 连接层面的失败要在状态条上也说一声 —— 主区域会被下一次轮询换掉，
    // 但状态条会一直在
    if (isConnectionError(err)) noteDisconnected(err);
  }
  // 画完了 —— 但我可能已经过期了（人又点了别的视图）。
  // 过期就**什么都不做**：main 里已经是新那一轮的内容了。
  if (!isCurrent()) return;
  clear(main);
  while (holder.firstChild) main.appendChild(holder.firstChild);
  await refreshSummary();
}

/**
 * 轮询用的刷新 —— **不清空主区域**。
 *
 * 为什么不用 render()：render() 会先 clear(main) 再放「加载中…」，
 * 于是每 5 秒页面塌陷成一行字再重建 —— 表格行会跳、滚动位置会丢。
 * （实测：MutationObserver 抓到每 5 秒一次「加载中」闪现。）
 *
 * 这里改成：先把新内容构建到**离屏容器**里，成功了再整体替换。
 * 失败就保留旧内容 —— 一次网络抖动不该把屏幕清空。
 *
 * 但整体替换有个副作用：**焦点会丢**（旧节点被丢弃）。
 * 所以替换前后要把焦点放回同一个位置 —— 见下面的 preserveFocus。
 */
/**
 * 记住「焦点落在哪个元素上」—— 用**路径**而不是元素引用。
 *
 * 为什么不用元素引用：轮询会把整块内容重建（clear(main) + 重新 append），
 * 重建后的元素是**新对象** —— 旧引用指向的是已被丢弃的节点。
 * 所以记引用没有意义，要记「位置」。
 *
 * 路径怎么算：从 main 往下数第几个子节点、每个节点第几个子节点。
 * 人正在看的那个表格行、那个按钮，重建后位置不变 ——
 * 于是可以把焦点放回**同一个位置的新节点**上。
 */
function focusPath(node) {
  if (!node || node === document.body) return null;
  const path = [];
  let cur = node;
  while (cur && cur !== document.body && cur.parentNode) {
    const parent = cur.parentNode;
    const idx = Array.prototype.indexOf.call(parent.childNodes, cur);
    path.unshift(idx);
    cur = parent;
  }
  return path.length ? path : null;
}

/** 按路径找回节点（重建后用）。 */
function nodeAtPath(path) {
  let cur = document.body;
  for (const idx of path) {
    if (!cur?.childNodes?.[idx]) return null;
    cur = cur.childNodes[idx];
  }
  return cur && cur !== document.body ? cur : null;
}

/**
 * 轮询刷新时**保住焦点**。
 *
 * 为什么必须做（2026-11-28 实测）：
 * 轮询每 5 秒把整块内容重建一次（clear(main) + 重新渲染）。
 * 重建 = 旧的 DOM 节点全被丢弃 —— 焦点跟着节点一起没了，
 * 浏览器把焦点退回 body。
 *
 * 实测后果：键盘用户 Tab 到第 12 个切片行，正准备回车打开详情，
 * 5 秒后焦点没了 —— 得重新 Tab 12 次。
 * 更糟的是**读屏用户**：焦点一丢，读屏软件直接停止朗读当前内容。
 *
 * 所以这里在替换内容**之前**记住焦点位置，替换**之后**放回去。
 *
 * 放不回去也没关系（页面结构变了）—— 那时焦点落回 body，
 * 与不加这段代码的现状一样，不算退步。
 */
function preserveFocus() {
  const path = focusPath(document.activeElement);
  return function restore() {
    if (!path) return;
    const node = nodeAtPath(path);
    if (!node || typeof node.focus !== 'function') return;
    try {
      node.focus({ preventScroll: true });
    } catch {
      // 老浏览器不支持 options —— 不带参数再试一次
      try {
        node.focus();
      } catch {
        /* 放弃就算了 */
      }
    }
  };
}

async function refreshSilently(view) {
  // 轮询也可能是**过期**的（2026-11-29 实测复现）。
  //
  // 病灶：轮询在飞的时候，人点了别的视图。
  // 轮询回来时会把**它那个视图**的内容搬进 main ——
  // 而 main 里已经是新视图的内容了。于是导航说「事件」，
  // 屏幕上却是「全部切片」。
  //
  // 上一轮（c682d81）只给 `render()` 加了代号校验，**漏了轮询这条路** ——
  // 于是那个 bug 只被修好了一半：从「手动切换」修好了，
  // 「切换时正好赶上轮询」照样坏。
  //
  // 修法：轮询开始时记下代号，画完校验 —— 过期就**什么都不做**。
  // 轮询画的是 currentView，所以只要 currentView 变了，它就过期了。
  const myToken = renderToken;
  const holder = document.createElement('div');
  try {
    await VIEWS[view](holder);
  } catch (err) {
    // 渲染失败 —— 保留屏幕上原有的内容，别把人正在看的东西弄没
    noteDisconnected(err);
    return;
  }
  // 画完了 —— 但这期间人可能已经切到别的视图了。
  // 过期就**什么都不做**：main 里已经是新视图的内容了，
  // 这一轮的内容不该再覆盖上去。
  if (myToken !== renderToken) return;
  // ── 内容没变就不碰 DOM（2026-12-11）────────────────────────────────
  //
  // 病灶：每 5 秒整块 clear + 重建，哪怕数据一个字都没变。
  // 重建会丢文本选择、重置滚动、闪一下 —— 而绝大多数轮询是「没变」的。
  //
  // 判据用 textContent（与待办栏 updateTodoPanel 同一手法）：
  // 同一次轮询里同样的数据就该是同样的文本；比较整块文本而不是逐节点，
  // 是因为逐节点比较只会多出一份容易漂的判定。
  //
  // 注意比较的是**新的离屏内容**与**当前的 main**：
  // 两者都被 preserveOpenWithin 折叠过也不会影响文本，
  // 因为 <details> 收起时正文仍在 textContent 里。
  const nextText = holder.textContent;
  if (nextText === main.textContent) {
    noteConnected();
    await refreshSummary();
    return;
  }
  const restoreFocus = preserveFocus();
  // 折叠状态也要保住：轮询重建整块内容，<details> 的展开状态会跟着旧节点丢掉。
  const restoreOpen = preserveOpenWithin(main);
  clear(main);
  while (holder.firstChild) main.appendChild(holder.firstChild);
  restoreOpen();
  restoreFocus();
  noteConnected();
  await refreshSummary();
}

// ── 慢聚合到达后的「补画一次」──────────────────────────────────────
//
// 病灶（2026-12-14）：`viewSlices` 本来在 plan-coverage 到位后直接
// `void viewSlices(target, true)` 重画 —— 但 `target` 是**这一轮的离屏
// 容器**，`render()` / `refreshSilently()` 在视图函数返回后就把它搬进 main
// 并清空了。于是那次重画画进了一个已经不在文档里的节点：
// 「计划」列要等到下一轮轮询才碰巧出现，人看到的是它「一会儿有一会儿没有」。
//
// 所以补画必须走与轮询**同一条**路径（离屏构建 + 内容签名 + 保住焦点与折叠）。
// 顺带做两件防抖：
//   · **合并**：一轮里有好几个慢接口同时到达时，只补画一次；
//   · **推迟到微任务之后**：别在某个视图函数的执行过程中就地重入渲染。
let redrawTimer = null;
function requestRedraw(view) {
  if (view !== currentView || redrawTimer) return;
  redrawTimer = setTimeout(() => {
    redrawTimer = null;
    // 排队期间人可能已经切走 / 进了详情页 —— 那时不该重画
    if (view !== currentView || inDetail) return;
    void refreshSilently(view);
  }, 0);
}

// ── 连接状态 ───────────────────────────────────────────────────────────
//
// 为什么要有这个：服务是**前台进程**（ADR-072 §10，不是常驻 daemon），
// Ctrl+C 就停 —— 但浏览器标签页还留在那儿，屏幕上还是上一次渲染的样子。
// 人看着一个「看起来正常但其实已经不更新」的页面，
// 会以为那就是当前状态 —— **这比直接报错更危险**。
//
// 所以：连续若干次拿不到数据，就在横幅上明确说「连接断了」。
// 一次抖动不报（网络本来就会抖），连续失败才算数。

const OFFLINE_AFTER = 3; // 连续失败几次就判定为「断了」
let failStreak = 0;

function noteDisconnected(err) {
  failStreak++;
  if (failStreak < OFFLINE_AFTER) return;
  const msg = friendlyError(err);
  if (conn.dataset.msg === msg) return;
  conn.dataset.msg = msg;
  conn.textContent = `⚠️ 与 zelto 服务的连接已断开：${msg}`;
  conn.className = 'banner bad';
  conn.style.display = '';
  // 顶端心跳也要变红 —— 页面中间的内容还是旧的，光靠底部横幅
  // 容易被忽略（尤其是滚动到下方时）
  refreshLine.className = 'small bad';
  clear(refreshLine);
  refreshLine.appendChild(el('span', 'dot'));
  refreshLine.appendChild(el('span', null, '已停止刷新（连接断开）'));
}

function noteConnected() {
  failStreak = 0;
  if (conn.dataset.msg === '') return;
  // 「已复制」那条提示不是连接状态 —— 断线重连后别把它抹掉。
  if (conn.dataset.msg.startsWith('已复制')) return;
  conn.dataset.msg = '';
  conn.textContent = '';
  conn.className = 'banner';
  conn.style.display = 'none';
}

/**
 * 闪一下提示（「已复制：…」）—— 3 秒后自动淡掉。
 *
 * 为什么不用 `window.alert`：它会打断人正在做的事，而且一次动作弹一次框很烦。
 *
 * 为什么不用 `conn` 那条横幅：那是**连接状态**（独占语义，反复更新）。
 * 但这里有个矛盾 —— `conn` 是现成的横幅容器，另造一个又要动 HTML。
 *
 * 折中：**只在连接正常时**借 `conn` 闪一下（连接正常时它本来就是空的），
 * 连接已经断了就不动它（那时它正在说更要紧的话）。
 */
let hintTimer = null;
function flashHint(msg) {
  if (!conn) return;
  // 连接已经断了 —— 那条横幅正在说更要紧的事，别覆盖它。
  if (failStreak > 0) return;
  clearTimeout(hintTimer);
  conn.dataset.msg = msg;
  conn.textContent = msg;
  conn.className = 'banner';
  conn.style.display = '';
  hintTimer = setTimeout(() => {
    // 只清掉自己写的那条 —— 别把期间发生的连接提示抹掉。
    if (conn.dataset.msg !== msg) return;
    conn.dataset.msg = '';
    conn.textContent = '';
    conn.style.display = 'none';
  }, 3000);
}
// ── 概况的共享取数 ──────────────────────────────────────────────────────
//
// 病灶（实测 2026-11-27）：一轮轮询里 `/api/summary` 被取了**两次** ——
//
//   ① `viewOverview()` 取一次（要 `s` 里的计数来渲染卡片）
//   ② `refreshSummary()` 又取一次（要同一份 `s` 里的计数来渲染顶栏那行字）
//
// 两边要的**是同一个响应**。而这个响应不便宜 ——
// 服务端要为 149 片读事件流 + 问 git。
//
// 修法：把取数收敛成**一次**，两个渲染点共用。
//
// 怎么做才不引入「读到过期数据」：
//   - **在飞共享**：同一时刻只发一个请求，后来者等它（`summaryInflight`）
//   - **极短 TTL**：取到后 1 秒内复用（`summaryCachedAt`）
//
// 为什么 TTL 只给 1 秒：`viewOverview` 与 `refreshSummary` 是**同一轮**
// 里前后脚调的，间隔远小于 1 秒 —— 复用窗口只需要覆盖「同一轮」。
// 1 秒之后一定重新取，所以「看到的是最新数据」这件事不受影响。
//
// 为什么不用更长的 TTL：那会把「页面在更新」变成假的 ——
// 顶栏的时间戳在跳，数字却是几十秒前的。
const SUMMARY_TTL_MS = 1000;
let summaryCached = null;
let summaryCachedAt = 0;
let summaryInflight = null;

/**
 * 取 `/api/summary` —— 同一时刻只发一个请求。
 *
 * @param {boolean} fresh 强制重新取（绕过缓存）。
 *   默认 false：短 TTL 内复用上一份。
 */
async function getSummary(fresh) {
  const now = Date.now();
  if (!fresh && summaryCached && now - summaryCachedAt < SUMMARY_TTL_MS) {
    return summaryCached;
  }
  if (summaryInflight) return summaryInflight;
  summaryInflight = apiGet('/api/summary')
    .then((s) => {
      summaryCached = s;
      summaryCachedAt = Date.now();
      return s;
    })
    .finally(() => {
      summaryInflight = null;
    });
  return summaryInflight;
}

async function refreshSummary() {
  // 工程名只在还没拿到时才重试 —— 第一次可能赶上服务/文件没就绪，
  // 一次性失败不该让标题永远停在「…」（函数内部由 projectLoaded 防重）
  if (!projectLoaded) void loadProjectInfo();
  try {
    const s = await getSummary(false);
    // 在跑 / 可疑 / 已死分开说（D-30）：只报 active 的话，
    // 一片进程早就没了的 running 片会从总览行里彻底消失，人以为一切正常。
    const live = s.live || {};
    const gaveUp = (live.gaveUp || []).length;
    // 「在跑」只算看门狗没放弃的 —— gaveUp 那批进程都没了，算进在跑就是说谎
    const runningNow = (live.active || []).length + (live.stale || []).length - gaveUp;
    // 口径与卡片一致：开发切片数（不含基线，s.development.total），
    // 不是 totalSlices —— 后者混着 27 片基线，会让人以为这轮做了 168 片。
    // 括号里的数是**全部**切片（含基线、含其它根），用来交代「盘上共多少」。
    const devTotal = s.development?.total ?? s.totalSlices;
    const parts = [
      `${devTotal} 片开发切片`,
      s.pendingSignCount > 0 ? `${s.pendingSignCount} 待签字` : '无待签字',
      s.stalledCount > 0 ? `${s.stalledCount} 停机` : '无停机',
    ];
    if (runningNow > 0) parts.push(`${runningNow} 在跑`);
    if ((live.dead || []).length > 0) parts.push(`${live.dead.length} 已死`);
    if (gaveUp > 0) parts.push(`${gaveUp} 需人收（看门狗已停救）`);
    if (s.totalSlices > devTotal) parts.push(`共 ${s.totalSlices} 片（含基线）`);
    summaryLine.textContent = parts.join(' · ');
    noteConnected();
  } catch (err) {
    // 概况拿不到不影响主视图 —— 但要记一笔，连续失败会判定为「断了」
    noteDisconnected(err);
    return;
  }
  // 刷新心跳 —— 「页面还在更新」的最直接证据。
  // 只更新时间戳不够显眼：配一个绿点 + 秒级时间，人一眼就能看出它在跳。
  // 断连时（noteDisconnected 已设样式）这一行由 markRefresh 覆盖成告警色。
  markRefresh(false);
  // 服务端自己报一下有没有出过错 —— 见下方 refreshHealth。
  void refreshHealth();
}

/**
 * 问服务端「你出过错没有」。
 *
 * ── 为什么需要这个 ──────────────────────────────────────────────────
 *
 * 人对着一个不动的页面时，有两种完全不同的处境：
 *
 *   ① **服务真的死了** —— 终端窗口被关了 / Ctrl+C 了。
 *      页面连不上，`noteDisconnected` 会报「连接已断开」。
 *   ② **服务活着，但出过一次错** —— 崩溃兜底接住了，
 *      服务继续跑、页面继续刷新，**但数据可能不新鲜**。
 *
 * 原来这两者在人眼里是**同一个画面**：一个不动的页面。
 * 于是人会做同一个动作：关标签页、重新跑 zelto web。
 * 对 ② 来说这是多余的 —— 而且**可能丢掉正开着的东西**
 * （比如那个已经起跑的 agent 的监控页面）。
 *
 * 所以这里让服务端自己报状态：出过错就把顶栏标黄，
 * 并说清「最后出错的时刻与原因」。人一眼能分清该重启还是该等等。
 *
 * 只在出错时才改 DOM —— 没出错就什么都不做，不打扰人。
 */
async function refreshHealth() {
  try {
    const h = await apiGet('/api/health');
    if (!h?.crashes) {
      noteHealthy();
      return;
    }
    const last = h.lastCrash || {};
    noteUnhealthy(h.crashes, last);
  } catch (err) {
    // 健康检查拿不到不算「不健康」—— 概况接口还通着就说明服务活着。
    // 这里静默即可，别把噪音混进断连判定。
    void err;
  }
}

/** 服务出过错的提示（顶栏独占一行 —— 与「连接断开」分开）。 */
function noteUnhealthy(count, last) {
  const key = `crashes:${count}:${last.at || ''}`;
  if (crashLine.dataset.crashKey === key) return;
  crashLine.dataset.crashKey = key;
  const when = last.at ? new Date(last.at).toLocaleTimeString() : '未知时刻';
  crashLine.textContent =
    '⚠️ 出过错 ' +
    count +
    ' 次（最后一次 ' +
    when +
    '：' +
    (last.message || '原因不明') +
    '）—— 服务仍在运行，数据可能不新鲜。完整栈见终端。';
  crashLine.className = 'small bad';
  crashLine.title = '驾驶舱出过错，但服务还活着 —— 不必重启 zelto web';
}

/** 服务没出错 —— 撤掉提示。 */
function noteHealthy() {
  if (!crashLine.dataset.crashKey) return;
  crashLine.dataset.crashKey = '';
  crashLine.textContent = '';
  crashLine.className = 'muted small';
}

/**
 * 更新顶端「最后刷新」行。
 *
 * 为什么必须有这件事：轮询是静默的（不清屏、不闪），代价是
 * **页面看起来一动不动**。一个内容没变化的驾驶舱，和一个死掉的页面，
 * 在视觉上完全一样 —— 这正是「误以为死掉」的根源。
 * 一个会走的心跳时间戳把「静默」和「死掉」区分开。
 */
function markRefresh(stale) {
  const now = new Date();
  refreshLine.className = stale ? 'muted small' : 'small';
  clear(refreshLine);
  refreshLine.appendChild(el('span', 'dot'));
  refreshLine.appendChild(
    el('span', null, `最后刷新 ${now.toLocaleTimeString()}${stale ? '（内容未变）' : ''}`),
  );
}

/**
 * 加载工程信息 —— 驾驶舱标题必须说清「这是哪个项目」。
 *
 * 同时开几个项目的驾驶舱（各自一个端口）时，标题若只有
 * 「zelto 驾驶舱」，切标签页就分不清哪个是哪个。
 * 只加载一次（工程名不会在会话中途变），失败也不影响其他内容。
 */
let projectLoaded = false;
async function loadProjectInfo() {
  if (projectLoaded) return;
  try {
    const p = await apiGet('/api/project');
    if (p.name) {
      projectName.textContent = p.name;
      document.title = `${p.name} · zelto 驾驶舱`;
    }
    if (p.root) {
      projectRoot.textContent = p.root;
      projectRoot.title = p.root;
    }
    projectLoaded = true;
  } catch {
    // 拿不到工程名就保持「…」 —— 不编一个名字
  }
}

// 视图按钮的绑定范围是 `#nav-list button[data-view]` —— **不是** `nav button`。
//
// 为什么（2026-11-28 窄屏导航折叠时踩到的坑）：
// 折叠后 nav 里多了两个按钮 —— `#nav-current`（当前视图名）与 `#nav-toggle`（☰ 菜单）。
// 它们**没有 data-view**，如果用 `nav button` 选中它们，
// 点击就会 `render(null)` —— 直接把视图渲染搞崩。
const viewButtons = document.querySelectorAll('#nav-list button[data-view]');
for (const b of viewButtons) {
  b.addEventListener('click', () => {
    render(b.getAttribute('data-view'));
    // 窄屏下选完视图就收起菜单 —— 否则菜单一直占着屏幕，
    // 把刚选中的视图内容顶到屏幕外。
    closeNavMenu();
  });
}

// ── 窄屏导航折叠（ADR-109 决策四补充，2026-11-28）────────────────────
//
// 实测（390px）：9 个视图按钮 + 拉闸占 **3 行**（约 145px），
// 首屏内容被挤没了。所以窄屏折成「当前视图名 + ☰ 菜单」。
//
// 桌面端（≥721px）：`#nav-toggle` / `#nav-current` 被 CSS 隐藏，
// `#nav-list` 是普通 flex —— **排版与改动前完全一致**。
// 这里的 JS 只是把状态同步好，不影响桌面观感。
const nav = document.getElementById('nav');
const navToggle = document.getElementById('nav-toggle');
const navCurrent = document.getElementById('nav-current');

// ── 顶栏高度 → CSS 变量（2026-12-11）──────────────────────────────────
//
// #todo-panel 是 sticky 的，必须停在顶栏**下面**。顶栏高度不是常数：
// 桌面实测 119px，窄屏导航折叠/换行后更高，窗口缩放也会变。
// 写死一个数字必然在某个视口下错位（原来写死 84px，实测差了 35px）。
//
// 所以由 JS 量实际高度写进 --header-h，CSS 只引用变量。
// ResizeObserver 跟着顶栏的尺寸变化走（不只是 window.resize）——
// 字体加载、导航换行都会改变它。
const headerEl = document.querySelector('header');
function syncHeaderHeight() {
  if (!headerEl) return;
  document.documentElement.style.setProperty(
    '--header-h',
    `${Math.round(headerEl.getBoundingClientRect().height)}px`,
  );
}
syncHeaderHeight();
if (headerEl && typeof ResizeObserver === 'function') {
  new ResizeObserver(syncHeaderHeight).observe(headerEl);
} else if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('resize', syncHeaderHeight);
}

function closeNavMenu() {
  if (!nav) return;
  nav.classList.remove('open');
  if (navToggle) {
    navToggle.setAttribute('aria-expanded', 'false');
    navToggle.setAttribute('aria-label', '展开视图菜单');
  }
  closeNavMore();
}
// ── 「更多 ▾」菜单（低频视图，2026-12-12）────────────────────────────────
//
// 为什么不用 <details>：它的 <summary> 会出现在
// `#nav-list button[data-view]` 之外，却又要参与高亮/绑定约定，
// 容易混淆。一个按钮 + 一个菜单，状态最少。
const navMore = document.getElementById('nav-more');
const navMoreBtn = document.getElementById('nav-more-btn');
const navMoreMenu = document.getElementById('nav-more-menu');

function closeNavMore() {
  if (!navMoreMenu || !navMoreBtn) return;
  navMoreMenu.hidden = true;
  navMoreBtn.setAttribute('aria-expanded', 'false');
}

function toggleNavMore() {
  if (!navMoreMenu || !navMoreBtn) return;
  const open = navMoreMenu.hidden;
  navMoreMenu.hidden = !open;
  navMoreBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

if (navMoreBtn && navMoreMenu) {
  navMoreBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleNavMore();
  });
  // 点菜单外面就收起
  document.addEventListener('click', (ev) => {
    if (!navMore || navMoreMenu.hidden) return;
    if (navMore.contains(ev.target)) return;
    closeNavMore();
  });
}

if (navToggle && nav) {
  navToggle.addEventListener('click', () => {
    var open = nav.classList.toggle('open');
    navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    navToggle.setAttribute('aria-label', open ? '收起视图菜单' : '展开视图菜单');
  });
  // 点菜单外面就收起 —— 手机上没有「点外面」这个概念太别扭了。
  document.addEventListener('click', (ev) => {
    if (!nav.classList.contains('open')) return;
    if (nav.contains(ev.target)) return;
    closeNavMenu();
  });
  // Esc 也收起 —— 键盘用户的惯例。
  // 同时关掉待办栏里的就地详情（草稿理由 / 合并预览 / 拉闸理由）：
  // 它没有遮罩、没有弹层语义，Esc 是它唯一的「取消而不确认」的键盘出口。
  // 先关详情再收菜单：菜单在窄屏时才展开，两者互不影响。
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (activeDetail) closeTodoDetail();
      closeNavMore();
      closeNavMenu();
    }
  });
}

// ADR-084：顶栏的拉闸按钮 —— 交回控制权是**随时可能需要**的动作，
// 不该藏在某个视图里让人先找到那个视图。
const haltBtn = document.getElementById('halt-btn');
if (haltBtn) {
  haltBtn.addEventListener('click', () => {
    doHalt(haltBtn);
  });
}

// 工程名先于一切加载 —— 标题得先正确，别让人看到「…」几分钟
markRefresh(false);
loadProjectInfo();
// 从 URL 还原状态：刷新/分享链接要落在同一视图/同一片上。
const restored = readHash();
if (restored?.kind === 'slice') {
  void showSliceDetail(restored.id, false, restored.loc);
} else if (restored?.kind === 'debrief') {
  void showDebriefDetail(restored.id);
} else {
  void render(restored?.kind === 'view' ? restored.view : 'overview');
}
// 浏览器前进/后退也要还原（replaceState 不产生历史记录，
// 但用户手动改 hash / 从别处点过来时会触发）。
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('hashchange', () => {
    const r = readHash();
    if (r?.kind === 'slice') {
      void showSliceDetail(r.id, false, r.loc);
    } else if (r?.kind === 'debrief') {
      void showDebriefDetail(r.id);
    } else {
      void render(r?.kind === 'view' ? r.view : 'overview');
    }
  });
}

// 轮询（不是 SSE —— ADR-072 §6：服务端不留连接状态）
_pollTimer = setInterval(() => {
  // 「刷新心跳」无条件走 —— 否则进详情页几分钟后顶端时间戳停住，
  // 看着又像页面死了。数据是否刷新是另一回事（下一行）。
  // 断连时**不能**把它刷成绿的：那等于用假心跳掩盖连接已断（比不刷更糟）。
  if (failStreak < OFFLINE_AFTER) markRefresh(false);
  // 停在切片详情页时不轮询 —— 免得把人正在看的内容刷掉
  if (inDetail) return;
  // 上一轮还没跑完就**不发起新一轮** —— 见下方 pollInFlight 的注释。
  if (pollInFlight) return;
  pollInFlight = true;
  refreshSilently(currentView).finally(() => {
    pollInFlight = false;
  });
}, 5000);

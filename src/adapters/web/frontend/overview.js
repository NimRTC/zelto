// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──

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

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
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
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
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

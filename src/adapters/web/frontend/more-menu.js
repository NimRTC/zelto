// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──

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

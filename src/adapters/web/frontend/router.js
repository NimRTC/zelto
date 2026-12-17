// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──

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

// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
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
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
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
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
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

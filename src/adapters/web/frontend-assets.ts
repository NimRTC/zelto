// 前端静态资源 —— 从独立源文件读入并嵌入首页（ADR-093 / ADR-182）
//
// ── 为什么是「读文件」而不是「模板字符串」────────────────────────────
//
// 2026-11-19 这层原本是一个外层模板字符串。它让整个驾驶舱不可用了一次
// （修复见 `e8e2f26`）：模板字符串会**先求值一次**，于是「源码里写下的字符」
// 与「浏览器收到的字符」不是同一串。内层的 `'\n'` 被外层吃掉变成真换行，
// 字符串字面量跨行 → 45KB 脚本整段被浏览器拒绝，页面永远停在「加载中…」，
// 而且**没有任何错误提示**。
//
// 根因不是谁手滑，是结构：两层转义叠在同一个位置，规则还不一样，
// 「该写一个还是两个反斜杠」只能靠猜。ADR-093 把它改成独立 `.js` 文件 ——
// **让前端代码作为代码被解析，而不是作为字符串被拼接**。
//
// ── ADR-182：app.js / styles.css 拆成按职责划分的模块 ─────────────────
//
// 单文件时代的问题是「并行切片没写集」：几千行挤在一个文件里，任何改动
// 都只能整文件独占。ADR-182 把 app.js 沿章节注释的天然边界切成 8 个模块
// （core / views / cockpit / slice-detail / actions / router / overview /
// more-menu），styles.css 拆进 `styles/` 子目录。
//
// 这里是**唯一**拼接点：顺序由下面两个显式清单固定，**不靠目录扫描**。
// 分隔符用 `\n;\n` —— 让模块边界上的 ASI 不会把两个模块粘成一句。
//
// ── 与 ADR-072 §7「服务端不读任意文件」的关系 ─────────────────────────
//
// 读的是**包内写死的相对路径**，不接受配置 / 请求 / 环境变量的任何输入。
// 等价于以前读一个常量字符串；路径穿越防线不变（C5 同一思路：
// 配置不能越权）。
//
// ── 读不到就抛错，不许静默返回空串 ────────────────────────────────────
//
// 空脚本会让页面白屏且毫无提示 —— 那正是本次故障的另一种形态。
// 与其让「文件没复制进 dist/」变成一个人看不出原因的空白页面，
// 不如在这里直接崩掉并说清楚缺哪个文件。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * 读一份随包发布的静态资源。
 *
 * 资源与编译产物同目录（`dist/adapters/web/frontend/`），由 `build-dist.mjs`
 * 从 `src/` 复制过来。`src/` 下直接跑（单元测试）时读到的也是同一路径。
 */
function readAsset(name: string): string {
  const path = join(here, 'frontend', name);
  try {
    return readFileSync(path, 'utf-8');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `前端资源缺失：${path}\n` +
        `这不是运行时问题，是构建问题 —— 构建时要把 src/adapters/web/frontend/ ` +
        `复制到 dist/ 旁边。原始错误：${reason}`,
    );
  }
}

/**
 * 浏览器端脚本的模块清单（ADR-182）—— 顺序固定，追加新模块改这里。
 *
 * 依赖单向：第一个模块 `core.js` 是地基（URL 状态 / HTTP / DOM 帮手），
 * 不含任何视图渲染入口；视图模块各管自己的渲染入口。
 *
 * 超过 800 行的视图模块再沿章节空行边界切细（views → views-confirm /
 * views-ship，cockpit → cockpit-helpers / cockpit-slices，slice-detail →
 * slice-pages / slice-detail）—— 每一行仍是拆分前 app.js 的逐字切片。
 */
export const APP_MODULES = [
  'core.js',
  'views.js',
  'views-coverage.js',
  'views-confirm.js',
  'views-ship.js',
  'cockpit.js',
  'cockpit-helpers.js',
  'cockpit-slices.js',
  'slice-pages.js',
  'slice-detail.js',
  'actions.js',
  'router.js',
  'overview.js',
  'more-menu.js',
] as const;

/** 样式表模块清单（ADR-182）—— 同 APP_MODULES，顺序固定、显式列出。 */
export const STYLE_MODULES = [
  'styles/base.css',
  'styles/layout.css',
  'styles/overview.css',
  'styles/actions.css',
  'styles/responsive.css',
] as const;

/**
 * 模块间的分隔符 —— `\n;\n`，让相邻模块在解析器眼里是两条独立语句。
 * JS 的 ASI 一旦把上一模块结尾与下一模块开头粘起来，行为就会悄悄变掉。
 *
 * **只用于 JS。** CSS 不能用它：顶层一个孤立的 `;` 会开启一条无效规则，
 * 把紧随其后的第一条规则整条吞掉（实测：`#content { display:grid }`
 * 正好在模块边界后，被吞 → 待办栏掉到页面顶部、布局退回单列）。
 * CSS 的规则本身是自定界的，换行足够。
 */
const SEP = '\n;\n';

/** 样式表模块间的分隔符 —— 见上面 SEP 的说明，CSS 不能用 `;`。 */
const CSS_SEP = '\n';

/** 样式表 —— 深色终端风，与 `zelto dashboard` 的 HTML 看板同一套视觉语言。 */
export function renderStyles(): string {
  return STYLE_MODULES.map(readAsset).join(CSS_SEP);
}

/**
 * 浏览器端脚本。
 *
 * 纪律（与以前一致，只是代码搬家了）：
 *   1. API 数据一律 `textContent` 写入（不拼 innerHTML）—— XSS 防线
 *   2. 写操作带 `X-Zelto-Token` 头 —— CSRF 防线（ADR-072 §3）
 *   3. 签字按钮的启用条件由**服务端返回的判定**决定 —— 前端只是呈现
 */
export function renderAppJs(): string {
  return APP_MODULES.map(readAsset).join(SEP);
}

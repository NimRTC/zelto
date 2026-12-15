// `zelto run` 期间顺带启动驾驶舱（v2-cockpit 需求的前置能力）
//
// 形态：**一次性前台服务的附属**，不是常驻 daemon（C1 / ADR-072 §10）。
// 只在这一条 `zelto run` 的进程活着时存活，run 结束（正常 / 失败 / Ctrl+C）
// 就关掉 —— 生命周期与 run 完全相同，不留任何后台进程。
//
// 何时启动（默认开、可关）：
//   - 默认启动，但只在**交互终端**里（非 TTY 不启动）
//   - `--no-web` 显式关闭
//   - `--json` 不启动（JSON 输出必须是纯 JSON，不能被横幅污染）
//   - `--dry-run` / `--detach` 不启动（一个不起跑，一个在后台跑）
//
// 为什么默认开：人开着驾驶舱才能看到进度、接管签字 / 拉闸；
// 每次都要另开一个终端跑 `zelto web` 是重复劳动。
//
// 为什么端口用 0（系统分配）：多开驾驶舱是常态（zelto 自身 + 其它项目），
// 固定 4321 会撞；端口由系统分配、启动时把真实地址打出来，人不需要记端口
// （与 `zelto web --port 0` 同一口径，见 web.ts 的 parsePort 注释）。
//
// 失败不拦 run：驾驶舱只是「看板」，起不来不该让切片跑不了。
// 起不来时明确告警并给出修法。

import { installCockpitCrashGuard, WebServer } from '../../adapters/web/index.js';

export interface RunCockpit {
  /** 驾驶舱地址（已启动时） */
  url: string;
  /** 停止驾驶舱（幂等） */
  stop: () => Promise<void>;
}

/**
 * 判断这次 run 要不要启动驾驶舱。
 *
 * 所有条件都写在注释里（见文件头）—— 尤其是 `--json`：
 * 那一条不是「更干净」，而是**契约**：脚本按 JSON 解析 stdout，
 * 一行横幅就会让它解析失败。
 */
export function shouldStartCockpit(args: string[]): boolean {
  if (args.includes('--no-web')) return false;
  if (args.includes('--json')) return false;
  if (args.includes('--dry-run')) return false;
  // `--detach` 与 `--foreground` 同时给时，detach 优先（与 run 的起跑判据一致）。
  if (args.includes('--detach')) return false;
  // 非交互终端（CI / 管道 / 后台）里起驾驶舱没有意义：
  // 没人看得到地址，进程却要多活一份。
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * 启动驾驶舱并打印地址。
 *
 * 返回 null 表示没启动（不满足条件，或启动失败）。
 * 调用方在 run 结束时对返回值调 `stop()`。
 */
export async function startRunCockpit(args: string[]): Promise<RunCockpit | null> {
  if (!shouldStartCockpit(args)) return null;

  const guard = installCockpitCrashGuard();
  const server = new WebServer({ port: 0, repoRoot: process.cwd(), crashGuard: guard });

  try {
    await server.start();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`  ⚠️  驾驶舱启动失败（不影响切片执行）：${message}`);
    guard.dispose();
    return null;
  }

  console.log('');
  console.log(`🌐 驾驶舱已启动：${server.url}`);
  console.log('   （执行期间可在此看进度、接管签字 / 拉闸；本命令结束时自动关闭）');
  console.log('   （不想开：zelto run ... --no-web）');
  console.log('');

  let stopped = false;
  return {
    url: server.url,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      guard.dispose();
      await server.stop().catch(() => undefined);
    },
  };
}

// MCP 服务器 —— stdio 传输 + 协议分发 + core 状态装配
//
// 生命周期（spec R1 / AC-01 / AC-06）：
//   - 随前台进程一起活：`zelto mcp serve` 挂着 stdin 监听，
//     stdin 关闭（客户端退出）即结束，不常驻、不留后台进程（C1）；
//   - 所有非协议输出走 stderr —— stdout 是协议通道，掺一句人话就污染帧。
//
// 判定纪律（R5 / C3）：本层只做 IO 与分发，判定全部在 tools.ts 里调 core 实现。

import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { AuditTrail } from '../../core/audit/trail.js';
import { BudgetCollector } from '../../core/budget/collector.js';
import { EventStream } from '../../core/events/stream.js';
import { SignManager } from '../../core/gate/sign.js';
import { QuestionStore } from '../../core/question/index.js';
import { SliceStore } from '../../core/slice/store.js';
import {
  handleProtocolMessage,
  type McpResponse,
  type ProtocolHandlers,
  parseErrorResponse,
  requestIdOf,
} from './protocol.js';
import { callTool, TOOL_DEFINITIONS, type ToolContext } from './tools.js';

export interface McpServerOptions {
  /** 项目根 —— 状态文件都在它下面的 .zelto/ 里。 */
  repoRoot: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  serverInfo?: { name: string; version: string };
}

const DEFAULT_SERVER_INFO = { name: 'zelto-mcp', version: '1.0.0' };

export class McpServer {
  private readonly repoRoot: string;
  private readonly stdin: NodeJS.ReadableStream;
  private readonly stdout: NodeJS.WritableStream;
  private readonly stderr: NodeJS.WritableStream;
  private readonly serverInfo: { name: string; version: string };

  constructor(options: McpServerOptions) {
    this.repoRoot = options.repoRoot;
    this.stdin = options.stdin ?? process.stdin;
    this.stdout = options.stdout ?? process.stdout;
    this.stderr = options.stderr ?? process.stderr;
    this.serverInfo = options.serverInfo ?? DEFAULT_SERVER_INFO;
  }

  /**
   * 开始服务，直到 stdin 关闭。
   *
   * @returns 退出码（0 = 正常结束）。CLI 用它当进程退出码。
   */
  async start(): Promise<number> {
    const zeltoDir = join(this.repoRoot, '.zelto');
    // 与 Web 驾驶舱同构：core 模块只读文件、绑定项目根（C1）。
    const store = new SliceStore(join(zeltoDir, 'slices'));
    const events = new EventStream(join(zeltoDir, 'events'));
    // 调用者归因（ADR-184）：clientInfo 在 initialize 时才到达，
    // 而 ctx 在握手前就建好了 —— 所以这里放一个**可变**的引用，
    // initialize 到达时由协议层回填。写工具读它。
    const caller: { name?: string; version?: string } = {};
    const ctx: ToolContext = {
      repoRoot: this.repoRoot,
      store,
      events,
      signs: new SignManager(zeltoDir, events, store),
      audit: new AuditTrail(events),
      budget: new BudgetCollector(events, zeltoDir),
      questions: new QuestionStore({ baseDir: join(zeltoDir, 'questions') }),
      // 写工具记的是「经 MCP 的调用」，不是「人」。
      actor: 'mcp-client',
      caller,
    };

    const handlers: ProtocolHandlers = {
      serverInfo: this.serverInfo,
      tools: TOOL_DEFINITIONS,
      callTool: (name, args) => callTool(name, args, ctx),
      onClientInfo: (info) => {
        if (info.name !== undefined) caller.name = info.name;
        if (info.version !== undefined) caller.version = info.version;
      },
    };

    this.stderr.write(`[zelto-mcp] serving ${this.repoRoot}\n`);

    const rl = createInterface({ input: this.stdin, terminal: false });

    const exitCode = await new Promise<number>((resolve) => {
      let done = false;
      const finish = (code: number): void => {
        if (done) return;
        done = true;
        rl.close();
        resolve(code);
      };

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        void this.handleLine(trimmed, handlers).catch((err) => {
          this.stderr.write(
            `[zelto-mcp] handler error: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        });
      });

      // stdin 关闭（客户端退出 / EOF）→ 正常结束
      rl.on('close', () => finish(0));

      // stdout 写失败（客户端断开，EPIPE）→ 结束
      this.stdout.on('error', () => finish(0));
    });

    return exitCode;
  }

  private async handleLine(line: string, handlers: ProtocolHandlers): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.writeLine(JSON.stringify(parseErrorResponse('invalid JSON on transport line')));
      return;
    }

    let response: McpResponse | null;
    try {
      response = await handleProtocolMessage(message, handlers);
    } catch (err) {
      // 协议层不该抛 —— 抛了就是实现 bug，回 500 而不是让进程死
      const detail = err instanceof Error ? err.message : String(err);
      response = {
        jsonrpc: '2.0',
        id: requestIdOf(message),
        error: { code: -32603, message: `Internal error: ${detail}` },
      };
    }

    if (response) this.writeLine(JSON.stringify(response));
  }

  private writeLine(text: string): void {
    try {
      this.stdout.write(`${text}\n`);
    } catch {
      // 客户端已断开 —— 忽略（finish 会通过 stdout error 事件收口）
    }
  }
}

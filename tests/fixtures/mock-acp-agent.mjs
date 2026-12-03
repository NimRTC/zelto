#!/usr/bin/env node
// Mock ACP agent —— 端到端测试用的假 agent（ADR-133 / ADR-140）
//
// 它按 ACP v1 的协议说话：
//   1. 答 `initialize`（版本由 argv 决定，可故意报错版本）
//   2. 答 `session/new` / `session/load` / `session/resume`
//   3. 答 `session/prompt` —— 中途向 client 发 `session/request_permission`
//   4. 收下 client 的答复，把结果写进输出文件
//
// 它**不实现任何工具** —— 它的唯一目的是触发 permission 回调，
// 让测试能验证「zelto 的判定真的在 ACP 通道上生效」。
//
// 用法：
//   node mock-acp-agent.mjs <输出文件> [协议版本] [工具类别] [路径]
//
// 环境变量：
//   MOCK_ACP_SKIP_PERMISSION=1 —— 不发 permission 请求（测「不请求就不判定」）
//   MOCK_ACP_CAPABILITIES=resume|load|new —— 声明会话续跑能力（ADR-140）
//        resume —— 声明 `sessionCapabilities.resume: {}`（支持 session/resume）
//        load   —— 声明 `agentCapabilities.loadSession: true`（支持 session/load）
//        new    —— 什么都不声明（默认：只支持 session/new）
//   MOCK_ACP_LOG=<文件> —— 把收到的方法名逐行写进去（测「发了哪个请求」）
//   MOCK_ACP_HANG_INITIALIZE=1 —— 不回 `initialize` 的包（测请求级超时）
//   MOCK_ACP_HANG_PERMISSION=1 —— 发 permission 请求后**不等待答复**就退出
//        （测终止时的结算，ADR-141）
//   MOCK_ACP_SLOW_START=1 —— 握手后延迟 N 毫秒才发第一条 session/update
//        （测启动阶段豁免空转超时，ADR-143）

import { appendFileSync, writeFileSync } from 'node:fs';

const [outputFile, protocolVersionArg, kindArg, pathArg] = process.argv.slice(2);
const protocolVersion = protocolVersionArg ? Number.parseInt(protocolVersionArg, 10) : 1;
const toolKind = kindArg ?? 'edit';
const toolPath = pathArg ?? '/tmp/whatever.txt';

const skipPermission = process.env.MOCK_ACP_SKIP_PERMISSION === '1';
const capabilityMode = process.env.MOCK_ACP_CAPABILITIES ?? 'new';
const logFile = process.env.MOCK_ACP_LOG ?? null;
const hangInitialize = process.env.MOCK_ACP_HANG_INITIALIZE === '1';
const hangPermission = process.env.MOCK_ACP_HANG_PERMISSION ?? '';
const slowStartMs = Number.parseInt(process.env.MOCK_ACP_SLOW_START ?? '0', 10);

/** 往 stdout 发一条 JSON-RPC 消息（NDJSON）。 */
function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

/** 把收到的方法名记进日志文件（测「agent 到底收到了哪个请求」）。 */
function logMethod(method) {
  if (!logFile) return;
  try {
    appendFileSync(logFile, `${method}\n`, 'utf-8');
  } catch {
    /* 日志失败不影响协议 */
  }
}

let nextId = 1;

const pending = new Map();

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { method, resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

/** 按 `MOCK_ACP_CAPABILITIES` 拼出 `initialize` 回包里的能力声明。 */
function capabilities() {
  const agentCapabilities = { promptCapabilities: { image: false, audio: false } };
  const sessionCapabilities = {};

  if (capabilityMode === 'resume') {
    // `session/resume` 的能力位 —— 对象存在即支持（`{}` 也算）。
    sessionCapabilities.resume = {};
  } else if (capabilityMode === 'load') {
    // `session/load` 的能力位 —— 顶层布尔。
    agentCapabilities.loadSession = true;
  }

  return { agentCapabilities, sessionCapabilities };
}

async function handle(msg) {
  if (msg.id !== undefined && msg.method === undefined) {
    // 这是 client 答我们的请求（permission 的答复）
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    }
    return;
  }

  const { id, method } = msg;
  logMethod(method);

  switch (method) {
    case 'initialize':
      // 「不回 initialize 的包」—— 测请求级超时（ADR-143 决策五）。
      if (hangInitialize) return;
      {
        const { agentCapabilities, sessionCapabilities } = capabilities();
        reply(id, {
          protocolVersion,
          agentCapabilities,
          sessionCapabilities,
          agentInfo: { name: 'mock-acp-agent', version: '0.0.1' },
        });
      }
      return;

    case 'session/new':
      reply(id, { sessionId: 'mock-session-1' });
      return;

    // ADR-140：真续通道 —— agent 认这两个会话 id。
    case 'session/load':
      reply(id, {});
      return;

    case 'session/resume':
      reply(id, {});
      return;

    case 'session/prompt': {
      // 慢启动（ADR-143）：握手后延迟一段时间才发第一条通知 ——
      // 模拟 agent 在加载 MCP server / 读上下文文件。
      if (slowStartMs > 0) {
        await new Promise((r) => setTimeout(r, slowStartMs));
      }

      // 先报一段输出
      notify('session/update', {
        sessionId: 'mock-session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '我要写一个文件。' },
        },
      });

      // 报一次工具调用（进展信号）
      notify('session/update', {
        sessionId: 'mock-session-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: '写文件',
          kind: toolKind,
          status: 'pending',
          rawInput: { path: toolPath },
          locations: [{ path: toolPath }],
        },
      });

      let outcome = 'skipped';
      // **不管挂不挂起，都要发这个请求** ——
      // 「挂起」的含义是「发了请求但**不等到答复**」，不是「不发请求」。
      if (!skipPermission) {
        // 构造请求体（两条路径共用）。
        const permParams = {
          sessionId: 'mock-session-1',
          toolCall: {
            toolCallId: 'tc-1',
            kind: toolKind,
            name: 'mock_write',
            status: 'pending',
            // 路径**只放在 rawInput 里** —— 跟真的 agent 一样。
            //
            // 为什么不能两处都放：`extractAcpChangedPaths()` 会把
            // `rawInput.path` 与 `locations[].path` **都**收进来 ——
            // 两处都放 → 两个目标 → 「以后都允许」判定
            // （只认**单个**目标）永远不 eligible。
            rawInput: { path: toolPath },
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        };

        if (hangPermission) {
          // ADR-141：**不等答复** ——
          //
          // **为什么不能 `await`**：`await` 会让 mock **卡到 zelto 回答为止**。
          // 而 zelto 那边（judge 路径）正**阻塞在「问人」上** ——
          // 两边互相等待 → 终止路径永远走不到 → 测不到 ADR-141。
          //
          // 所以这里**发出去就不管了**（fire-and-forget）：
          // 模拟「agent 问了，然后就退出了」的真实形状。
          request('session/request_permission', permParams).catch((err) => {
            appendFileSync(
              outputFile,
              `permission-error: ${err instanceof Error ? err.message : String(err)}\n`,
              'utf-8',
            );
          });

          // 三种终止方式（`MOCK_ACP_HANG_PERMISSION`）：
          // - `exit` —— 等一小会儿（让 zelto 那边**登记**到这条请求）然后退出
          //   → 走 zelto 的「进程退出」路径；
          // - `wait` —— **永远不退出** → 逼 zelto 的空闲超时
          //   → 走 zelto 的「空转超时」路径；
          // - `stop` —— 登记之后**继续活着** → 由人喊停（`adapter.stop()`）
          //   → 走 zelto 的「人工停止」路径。
          //
          // **为什么要分 `exit` 与 `stop`**：两条路径的**终止原因**不同 ——
          // `exit` 记 `exit`，`stop` 记 `killed`。
          // 如果 `stop` 也让 agent 自己退出，那么「谁的锅」就分不清了：
          // 事件里会记成 `exit`，人工停止那条路径**根本没被测到**。
          //
          // **为什么要等一小会儿**：请求写出去不等于 zelto 已经收到并登记了。
          // 立刻退出的话，zelto 可能还没派发这个请求 → 没有「挂起的请求」
          // 可供结算 → 测不到那条规则。
          //
          // **标记文件为什么写在等待之后**（而不是发出去就写）：
          // 这个文件是测试的**同步信号** —— 测试等它出现，才去走终止路径。
          // 写在等待之前，测试会在「zelto 还没登记这条请求」时就动手
          // → 结算时登记册是空的 → 实到 0 条事件。
          // 写在等待之后，「文件出现」才真的意味着「zelto 有时间登记了」。
          if (hangPermission === 'wait') {
            // 永远不退出 —— 让 zelto 的空闲超时来收尾。
            // （这里也先写标记：超时要等 `timeoutMs`，测试要等得起。）
            appendFileSync(outputFile, `permission-outcome: pending\n`, 'utf-8');
            setInterval(() => {}, 1 << 30);
            return;
          }
          await new Promise((r) => setTimeout(r, 800));
          // 等过了才写标记 —— 此刻 zelto 必然已经收到并登记了这条请求。
          appendFileSync(outputFile, `permission-outcome: pending\n`, 'utf-8');
          if (hangPermission === 'stop') {
            // 继续活着 —— 等人来喊停。
            // （不主动退出：退出就变成 `exit` 路径了。）
            setInterval(() => {}, 1 << 30);
            return;
          }
          process.exit(0);
        }

        try {
          const res = await request('session/request_permission', permParams);
          outcome = JSON.stringify(res?.outcome ?? null);
        } catch (err) {
          outcome = `error: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      if (hangPermission) {
        // 到不了这里 —— 上面已经 return / process.exit 了。
        // 留着是为了让「不挂起」路径的流程保持完整。
      }

      appendFileSync(outputFile, `permission-outcome: ${outcome}\n`, 'utf-8');

      notify('session/update', {
        sessionId: 'mock-session-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `\n[mock] permission → ${outcome}` },
        },
      });

      reply(id, { stopReason: 'end_turn' });
      return;
    }

    default:
      if (id !== undefined) replyError(id, -32601, `method not found: ${method}`);
  }
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf-8');
  for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    try {
      void handle(JSON.parse(line));
    } catch {
      /* 坏行忽略 */
    }
  }
});

process.stdin.on('end', () => {
  // 会话结束：把结果落盘
  if (!outputFile) return;
  try {
    writeFileSync(`${outputFile}.meta`, `${JSON.stringify({ protocolVersion })}\n`, 'utf-8');
  } catch {
    /* 忽略 */
  }
  process.exit(0);
});

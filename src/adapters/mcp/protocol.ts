// MCP 协议层 —— JSON-RPC 2.0 over stdio（newline-delimited）
//
// 为什么手写协议而不是引 MCP SDK：
//   - `package.json` 不在本切片写集内，不能新增 npm 依赖；
//   - MCP 的 stdio transport 就是「每行一个 JSON-RPC 消息」，
//     用 Node 内置模块即可完整实现（C2 同款约束：只用 Node 内置）。
//
// 本层只做协议收发与分发，**不做任何 zelto 判定**（C3）：
// 工具逻辑在 tools.ts，判定一律调 core/ 的既有实现。

/** MCP 协议版本 —— 应答 initialize 时原样回给客户端。 */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

/** 一条工具的 schema + 处理器签名（工具本体在 tools.ts）。 */
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** MCP 工具调用的结果（content 数组是协议规定的呈现格式）。 */
export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** 协议分发需要的处理器集合。 */
export interface ProtocolHandlers {
  serverInfo: { name: string; version: string };
  tools: McpToolDefinition[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
  /**
   * initialize 里的客户端身份（`clientInfo`）回调（ADR-184）。
   *
   * 为什么由协议层回传：`clientInfo` 只在 initialize 消息里出现一次，
   * 之后的 tools/call 里没有它。要把它记进写工具的事件 payload，
   * 只能在收到 initialize 时保存下来。缺省不传 = 不记录。
   */
  onClientInfo?: (info: { name?: string; version?: string }) => void;
}

/** JSON-RPC 响应。 */
export interface McpResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function errorResponse(
  id: number | string | null,
  code: number,
  message: string,
  data?: unknown,
): McpResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

/** JSON 解析失败时的应答 —— id 只能给 null（消息根本没解析出来）。 */
export function parseErrorResponse(message: string): McpResponse {
  return errorResponse(null, -32700, `Parse error: ${message}`);
}

/** 从一条（已解析成对象的）消息里取 id；没有 id 说明是通知。 */
export function requestIdOf(message: unknown): number | string | null {
  return isObject(message) && message.id !== undefined
    ? (message.id as number | string | null)
    : null;
}

/**
 * 分发一条消息，返回应写回 stdout 的响应；通知（无 id）返回 null。
 *
 * 纯函数 + 一个异步回调：便于单测协议本身（不碰 IO）。
 */
export async function handleProtocolMessage(
  message: unknown,
  h: ProtocolHandlers,
): Promise<McpResponse | null> {
  if (!isObject(message)) {
    return errorResponse(null, -32600, 'Invalid Request: message must be a JSON object');
  }

  const id = message.id !== undefined ? (message.id as number | string | null) : null;
  const isNotification = message.id === undefined;

  if (typeof message.method !== 'string' || message.method === '') {
    return errorResponse(id, -32600, 'Invalid Request: missing method');
  }

  const method = message.method;
  const params = isObject(message.params) ? message.params : {};

  switch (method) {
    case 'initialize': {
      // initialize 是请求。按 MCP 规范，服务端回**自己支持的版本**，
      // 由客户端决定是否降级——回声客户端版本等于声称支持一个
      // 非本服务器基准的版本，会让客户端误判协商结果。
      //
      // clientInfo（ADR-184）：客户端名与版本只在 initialize 出现一次，
      // 交给上层保存，写工具的事件 payload 才能记录「哪个客户端做的」。
      const clientInfo = isObject(params.clientInfo) ? params.clientInfo : null;
      if (clientInfo && h.onClientInfo) {
        h.onClientInfo({
          ...(typeof clientInfo.name === 'string' ? { name: clientInfo.name } : {}),
          ...(typeof clientInfo.version === 'string' ? { version: clientInfo.version } : {}),
        });
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: h.serverInfo,
        },
      };
    }

    case 'notifications/initialized':
      // 通知 —— 协议层确认客户端已初始化，不需要应答。
      return null;

    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };

    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: h.tools } };

    case 'tools/call': {
      // 工具调用作为通知没有意义（拿不到结果）—— 静默忽略。
      if (isNotification) return null;

      const name = typeof params.name === 'string' ? params.name : '';
      if (!name) {
        return errorResponse(id, -32602, 'Invalid params: missing tool name');
      }
      const known = h.tools.some((t) => t.name === name);
      if (!known) {
        return errorResponse(id, -32602, `Unknown tool: ${name}`);
      }

      const args = isObject(params.arguments) ? params.arguments : {};
      try {
        const result = await h.callTool(name, args);
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return errorResponse(id, -32603, `Internal error: ${detail}`);
      }
    }

    default:
      return errorResponse(id, -32601, `Method not found: ${method}`);
  }
}

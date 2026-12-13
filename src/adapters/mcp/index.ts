// MCP 适配器出口 —— 外部 agent（Cursor / Claude Code / 其它 MCP 客户端）
// 通过 stdio 协议查询 zelto 状态、发起隔离会话、提交签字请求。

export { MCP_PROTOCOL_VERSION, McpToolDefinition, McpToolResult } from './protocol.js';
export { McpServer, type McpServerOptions } from './server.js';
export { callTool, TOOL_DEFINITIONS, type ToolContext } from './tools.js';

// MCP 适配器出口 —— 外部 agent（Cursor / Claude Code / 其它 MCP 客户端）
// 通过 stdio 协议查询 zelto 状态、发起隔离会话、提交签字请求。

// 注意：这里 re-export 的接口必须带 `type` —— spec-md / gate 的验收测试用
// `npx tsx src/cli/index.ts` 从源码跑 CLI，不带 `type` 的接口 re-export
// 在 tsx 的运行时里会因「模块没有那个导出」直接崩。

// MCP 能力的只读探测（doctor preflight 用）—— 不起 server、不写状态。
export { type McpProbe, type ProbeLevel, probeMcp } from './probe.js';
export { MCP_PROTOCOL_VERSION, type McpToolDefinition, type McpToolResult } from './protocol.js';
export { McpServer, type McpServerOptions } from './server.js';
export { callTool, TOOL_DEFINITIONS, type ToolContext } from './tools.js';

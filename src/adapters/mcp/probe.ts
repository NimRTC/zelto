// MCP 能力的只读探测（doctor preflight 用）。
//
// 问的是「MCP 这一层现在能不能用」，答案全部来自**读文件 + 纯计算**：
//   - 协议实现本身在不在（本模块被 import 到就说明在）；
//   - 工具表能不能列出来、有没有重复的工具名；
//   - 项目里有没有 MCP 相关的配置文件。
//
// 它**不**起 server、不连客户端、不写任何状态（C1）。
//
// C2：只用 Node 内置。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MCP_PROTOCOL_VERSION } from './protocol.js';
import { TOOL_DEFINITIONS } from './tools.js';

/** MCP 探针的结论级别（与 doctor 的 ok/warn/error 同口径）。 */
export type ProbeLevel = 'ok' | 'warn' | 'error';

/** MCP 只读探测的结果。 */
export interface McpProbe {
  level: ProbeLevel;
  /** 协议版本（实现声明的那一个） */
  protocolVersion: string;
  /** 工具数量 */
  toolCount: number;
  /** 工具名（去重后按出现顺序） */
  toolNames: string[];
  /** 重复的工具名（应为空） */
  duplicateTools: string[];
  /** 项目里发现了哪些 MCP 配置（相对路径） */
  configFiles: string[];
  /** 证据行 */
  details: string[];
}

/** MCP 配置文件可能的位置（相对项目根）—— 只查存在性，不解析内容。 */
const MCP_CONFIG_CANDIDATES = [
  '.mcp.json',
  '.cursor/mcp.json',
  '.zelto/mcp.json',
  join('.zelto', 'config.yaml'),
];

/**
 * 只读探测 MCP 层。
 *
 * @param root 项目根（查配置文件用）
 */
export function probeMcp(root: string): McpProbe {
  const details: string[] = [];
  let level: ProbeLevel = 'ok';

  const toolNames = TOOL_DEFINITIONS.map((t) => t.name);
  const seen = new Set<string>();
  const duplicateTools: string[] = [];
  for (const name of toolNames) {
    if (seen.has(name)) duplicateTools.push(name);
    else seen.add(name);
  }

  details.push(`MCP 工具：${toolNames.length} 个`);
  if (duplicateTools.length > 0) {
    level = 'error';
    details.push(`  ❌ 工具名重复：${duplicateTools.join('、')}（协议分发会命中不确定的那一个）`);
  }

  // 配置存在性 —— 「没有配置」不是错误：zelto 自己的 MCP server
  // 不需要项目里的 MCP 配置文件（它由 `zelto mcp serve` 直接提供）。
  const configFiles: string[] = [];
  for (const rel of MCP_CONFIG_CANDIDATES) {
    if (existsSync(join(root, rel))) configFiles.push(rel.split('\\').join('/'));
  }
  details.push(
    configFiles.length > 0
      ? `MCP 配置：${configFiles.join('、')}`
      : 'MCP 配置：项目里没有（zelto 的 MCP server 由 `zelto mcp serve` 直接提供，不需要它）',
  );

  // 协议版本是常量字符串 —— 读得到就是健康的事实（不是猜）。
  const protocolVersion = MCP_PROTOCOL_VERSION;
  details.push(`协议版本：${protocolVersion}`);

  return {
    level,
    protocolVersion,
    toolCount: toolNames.length,
    toolNames,
    duplicateTools,
    configFiles,
    details,
  };
}

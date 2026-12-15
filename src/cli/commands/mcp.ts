// `zelto mcp` —— 外部 MCP 服务器入口（spec: mcp-server-entry）
//
// 两个子命令：
//   - `zelto mcp serve` —— 在 stdio 上跑 MCP 服务器（前台进程，stdin 关闭即退出，
//     不留后台进程）。**stdout 是协议通道**，任何非协议输出都走 stderr。
//   - `zelto mcp tools` —— 打印工具清单（只读，方便人核对工具边界）。
//
// 命令在 index.ts 之外注册：index.ts 不在本切片写集内，改不动它；
// catalog.ts 在写集内，且 info-help / completion 都会加载它 ——
// 在这里用副作用 import 把 mcp 注册进 commands 表。

import { McpServer, TOOL_DEFINITIONS } from '../../adapters/mcp/index.js';
import { resolveRepoRoot } from '../../core/project/repo-root.js';
import { VERSION } from '../version.js';
import { register } from './shared.js';

function printUsage(): void {
  console.error('Usage: zelto mcp <serve|tools>');
  console.error('');
  console.error('  serve    Start an MCP server over stdio (foreground; stdin close = exit)');
  console.error('  tools    Print the MCP tool list as JSON (read-only)');
}

register('mcp', async (args) => {
  const [sub] = args;

  if (!sub || sub === '--help' || sub === '-h') {
    printUsage();
    return sub === '--help' || sub === '-h' ? 0 : 1;
  }

  if (sub === 'serve') {
    // 项目根按仓库根解析（找 .git；找不到回退 cwd）——
    // 与 core 侧 hashSpecFile 的 resolveRepoRoot() 同一份解析，保证两边一致。
    const repoRoot = resolveRepoRoot();
    const server = new McpServer({
      repoRoot,
      serverInfo: { name: 'zelto-mcp', version: VERSION },
    });
    return await server.start();
  }

  if (sub === 'tools') {
    // 纯 schema 输出，工具边界一目了然（R4：不该出现的工具不会在这里）
    console.log(JSON.stringify(TOOL_DEFINITIONS, null, 2));
    return 0;
  }

  console.error(`Unknown mcp subcommand: ${sub}`);
  printUsage();
  return 1;
});

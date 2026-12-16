// `zelto notify` —— 外部通知旁路（spec: notify-webhook）
//
// 配置格式（写入 .zelto/config.yaml，由人维护；本片只读不写。
// 正式 ADR 与 JSON Schema 由后续切片补齐，此注释等同契约说明）：
//
//   notify:
//     webhook:
//       url: "https://example.com/hook"     # 通用 webhook 端点；机密可写 ${ENV_NAME}
//       events:                             # 可选：只通知这些事件；缺省 = 全部触发类别
//         - sign.requested
//         - batch.halted
//     wecom:
//       webhookUrl: "${ZELTO_WECOM_WEBHOOK_URL}"  # 企业微信群机器人 webhook（含 key）
//       events: [...]                              # 可选，同上
//     slack:
//       webhookUrl: "${ZELTO_SLACK_WEBHOOK_URL}"   # Slack 入站 webhook URL
//       events: [...]                              # 可选，同上
//
// 语义（R1/R2）：
//   - 没有 notify 段 → 通知关闭，一个请求都不发（AC-01）。
//   - URL 字段可写 `${ENV_NAME}`（ADR-026 整值引用，parseEnvRef 口径）；
//     引用的环境变量未设置 → 该渠道视为未启用。
//   - events 列表按「触发类别」归并，缺省 = 全部五种：
//       sign.requested（待签字）/ stall.classified（停机）/ halt.*（拉闸，
//       当前落地事件 batch.halted）/ gate.* 失败（payload.passed === false）
//       / version.delivered（版本交付）
//   - 可选出站 Bearer：环境变量 ZELTO_NOTIFY_TOKEN（设置后每个请求带
//     Authorization: Bearer <token>）。
//
// 子命令：
//   - `zelto notify list` —— 列出配置里启用的渠道与触发（--json 输出 JSON）
//   - `zelto notify test` —— 给每个启用渠道发一条测试消息（不写任何 zelto 状态）
//
// 命令在 index.ts 之外注册（同 mcp.ts 先例）：index.ts 不在本片写集内，
// 改不动命令导入清单；catalog.ts 在本片写集内，且 info-help / completion
// 都会加载它 —— 这里用副作用 import 把 notify 登记进 commands 表。
// 同时在这里装事件旁路钩子（R2/R4）：此后每 append 一条触发事件就异步
// 分发通知，根取进程 cwd —— 通知读的是当前项目的 .zelto/config.yaml。

import {
  buildTestMessage,
  installNotifyHook,
  listChannels,
  loadNotifyConfig,
  sendTestMessage,
} from '../../adapters/notify/index.js';
import { events, register } from './shared.js';

installNotifyHook(events, process.cwd());

function printUsage(): void {
  console.error('Usage: zelto notify <list|test>');
  console.error('');
  console.error('  list    List configured notification channels and their triggers');
  console.error('  test    Send a test message to every enabled channel');
}

register('notify', async (args) => {
  const [sub] = args;

  if (!sub || sub === '--help' || sub === '-h') {
    printUsage();
    return sub === '--help' || sub === '-h' ? 0 : 1;
  }

  if (sub === 'list') {
    const cfg = loadNotifyConfig(process.cwd());
    const channels = listChannels(cfg);

    if (args.includes('--json')) {
      console.log(JSON.stringify({ enabled: cfg.enabled, channels }, null, 2));
      return 0;
    }

    if (!cfg.enabled) {
      console.log('notify 未启用：.zelto/config.yaml 没有 notify 段，或没有可用的渠道。');
      return 0;
    }
    for (const ch of channels) {
      const triggers = ch.triggers.join(', ') || '(none)';
      console.log(`${ch.name.padEnd(7)} ${ch.url}  events: ${triggers}`);
    }
    return 0;
  }

  if (sub === 'test') {
    const cfg = loadNotifyConfig(process.cwd());
    if (!cfg.enabled || cfg.channels.length === 0) {
      console.error('notify 未启用：.zelto/config.yaml 没有 notify 段，或没有可用的渠道。');
      return 1;
    }
    const results = await sendTestMessage(cfg, buildTestMessage());
    for (const r of results) {
      console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name}${r.ok ? '' : `  ${r.error}`}`);
    }
    return results.every((r) => r.ok) ? 0 : 1;
  }

  console.error(`Unknown notify subcommand: ${sub}`);
  printUsage();
  return 1;
});

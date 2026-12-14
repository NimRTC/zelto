// Config command — view and modify zelto configuration
// Usage: zelto config [get|set] [key] [value]

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WriteReceipt } from '../../core/io/atomic-write.js';
import { atomicWriteText } from '../../core/io/atomic-write.js';
import { loadConfig, register, ZELTO_DIR } from './shared.js';

register('config', async (args) => {
  const subcmd = args[0];

  // `zelto config --help` — usage only. `zelto config` with no subcommand
  // falls through to the "show configuration" branch at the bottom.
  if (subcmd === '--help' || subcmd === '-h') {
    console.log(`
Usage:
  zelto config              Show current configuration
  zelto config get <key>    Get a specific config value (dot-separated, e.g. "gate.timeoutSec")
  zelto config set <key> <value>  Set a config value

Examples:
  zelto config
  zelto config get gate.timeoutSec
  zelto config get llm.apiKey --raw
  zelto config set gate.timeoutSec 300
  zelto config set agent.command "npx claude-code"

Secrets are masked by default. "zelto config get llm.apiKey --raw" prints the
real value — use it only when a script needs the actual credential.
    `);
    return 0;
  }

  const configPath = join(ZELTO_DIR, 'config.yaml');

  if (subcmd === 'get') {
    const key = args[1];
    if (!key) {
      console.error('Usage: zelto config get <key>');
      return 1;
    }
    // Secrets are masked unless --raw is passed. Printing a live credential to
    // the terminal is a leak vector; scripts that genuinely need the value can
    // opt in explicitly.
    const raw = args.includes('--raw');
    const cfg = loadConfig();
    const parts = key.split('.');
    let val: unknown = cfg as unknown as Record<string, unknown>;
    for (const part of parts) {
      if (val && typeof val === 'object') {
        val = (val as Record<string, unknown>)[part];
      } else {
        val = undefined;
        break;
      }
    }
    if (val === undefined) {
      console.error(`Config key "${key}" not found.`);
      return 1;
    }
    if (!raw && isSecretKey(key) && typeof val === 'string' && val.length > 0) {
      console.log(maskSecret(val));
      return 0;
    }
    console.log(typeof val === 'string' ? val : JSON.stringify(val, null, 2));
    return 0;
  }

  if (subcmd === 'set') {
    const key = args[1];
    const value = args.slice(2).join(' ');
    if (!key || !value) {
      console.error('Usage: zelto config set <key> <value>');
      return 1;
    }

    if (!existsSync(configPath)) {
      console.error('Config file not found. Run "zelto init" first.');
      return 1;
    }

    const content = readFileSync(configPath, 'utf-8');
    const lines = content.split('\n');

    // Map dot-separated key to YAML path
    // e.g. "gate.timeoutSec" → find line with "timeoutSec:" under "gate:"
    const parts = key.split('.');
    const yamlKey = parts[parts.length - 1];

    // Format the value
    let formattedValue = value;
    // If value looks like a number, don't quote it
    if (!/^\d+(\.\d+)?$/.test(value) && value !== 'true' && value !== 'false' && value !== 'null') {
      // Check if it needs quoting
      if (value.includes('#') || value.includes(':') || value.includes('"')) {
        formattedValue = `"${value.replace(/"/g, '\\"')}"`;
      } else {
        formattedValue = `"${value}"`;
      }
    }

    let found = false;

    // 按缩进维护一条「当前在哪个 YAML 路径上」的栈，逐行判等。
    //
    // 病灶（实测 2026-12-13）：原来只记「顶层段名」，一旦离开目标段就退回
    // 「在全文任意位置找同名键」—— `zelto config set gate.acceptance.command`
    // 于是把 `agent.command` 也一起改了（两处都叫 `command`）。
    // 配置被静默改错，跑起来才发现 agent 变成了验收命令。
    //
    // 判据：一行键的完整路径（祖先段名 + 自身，点号相连）必须**精确等于**
    // 要设的 key，才替换。名字相同但路径不同的键一律不碰。
    const stack: Array<{ indent: number; name: string }> = [];
    const newLines = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;

      const indent = line.match(/^\s*/)?.[0].length ?? 0;
      // 只认「键行」：`name:` 或 `name: value`，且不是列表项（`- ...`）。
      const keyMatch = !trimmed.startsWith('-')
        ? trimmed.match(/^([A-Za-z_][\w.-]*):(?:\s|$)/)
        : null;
      if (!keyMatch) return line;

      // 同级或更浅的键出现 → 回退栈，恢复到正确的祖先路径。
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();

      const keyName = keyMatch[1];
      const fullPath = [...stack.map((s) => s.name), keyName].join('.');
      if (fullPath === key) {
        found = true;
        return `${line.match(/^\s*/)?.[0] ?? ''}${keyName}: ${formattedValue}`;
      }
      stack.push({ indent, name: keyName });
      return line;
    });

    if (!found) {
      // Key not found, append to appropriate section
      if (parts.length > 1) {
        const sectionLine = `${parts[0]}:`;
        const sectionIdx = newLines.findIndex((l) => l.trim() === sectionLine);
        if (sectionIdx >= 0) {
          newLines.splice(sectionIdx + 1, 0, `  ${yamlKey}: ${formattedValue}`);
          found = true;
        }
      }
      if (!found) {
        newLines.push(`${yamlKey}: ${formattedValue}`);
      }
    }

    const updatedContent = newLines.join('\n');

    // ADR-082：写完必须**读回验证**，而且「内容没变」就是失败 ——
    // 报告「✅ 已设置」但文件没变，就是 D-31 那类静默失败。
    let receipt: WriteReceipt;
    try {
      receipt = await atomicWriteText(configPath, updatedContent);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Config write failed: ${msg}`);
      return 1;
    }

    if (!receipt.changed) {
      console.error(
        `Config key "${key}" already has that value — nothing was changed. ` +
          `Nothing was written.`,
      );
      return 1;
    }

    console.log(isSecretKey(key) ? `✅ ${key} = ${maskSecret(value)}` : `✅ ${key} = ${value}`);
    console.log(`   Written: ${receipt.bytes} bytes, ${receipt.hash}`);
    return 0;
  }

  // Show config (default)
  const cfg = loadConfig();
  console.log('Configuration:');
  console.log(`  Gate commands: ${cfg.gate?.commands?.map((c) => c.name).join(', ') || '(none)'}`);
  console.log(`  Gate timeout:  ${cfg.gate?.timeoutSec ?? 120}s`);
  console.log(`  Gate retries:  ${cfg.gate?.retry?.max ?? 2}`);
  console.log(`  Agent command: ${cfg.agent?.command || '(not set)'}`);
  if (cfg.llm) {
    console.log(`  LLM provider:  ${cfg.llm.provider || '(not set)'}`);
    console.log(`  LLM API key:   ${cfg.llm.apiKey ? maskSecret(cfg.llm.apiKey) : '(not set)'}`);
    if (cfg.llm.model) console.log(`  LLM model:     ${cfg.llm.model}`);
    if (cfg.llm.baseUrl) console.log(`  LLM base URL:  ${cfg.llm.baseUrl}`);
  }
  console.log(`\nConfig file: ${configPath}`);
  return 0;
});

/**
 * Config keys whose values are credentials. Only the API key exists today;
 * the list exists so new secret fields are masked by default too.
 */
const SECRET_KEYS = new Set(['llm.apiKey']);

export function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key);
}

/**
 * Mask a secret for display: keep a short prefix so the user can tell
 * *which* credential is configured, never enough to use it.
 */
export function maskSecret(value: string): string {
  if (value.length <= 4) return '***';
  return `${value.slice(0, 4)}***(${value.length} chars)`;
}

// 尾部证据的截取（v1-halt-snapshot-core）
//
// 拉闸时要留下的是「最后发生了什么」：stdout / stderr 的尾部。
// 全量输出可能有几 MB，而人离线复现时看的是最后几十行。
//
// ── 为什么按行，而不是按字节 ────────────────────────────────────────────
// 按字节截会把最后一行切成半截 —— 半截的栈帧 / 半截的 JSON 比没有更误导。
// 按行截，每一行都是完整的。
//
// ── 两道上限都要 ────────────────────────────────────────────────────────
// 行数上限挡住「一万行短日志」，字符数上限挡住「十行超长 base64」。
// 只按行截，十行巨行照样爆；只按字符截，一行就可能占满全部配额。
//
// ── 截断必须说出来 ──────────────────────────────────────────────────────
// `truncated: true` 是给人看的：「你看到的不是全部」。
// 悄悄丢掉前面部分，会让人把「尾部」当成「全部输出」去判断。
//
// C2: 只用 Node 内置（纯字符串运算）
// C3: 纯计算，不调模型、不触网

import {
  DEFAULT_TAIL_MAX_CHARS,
  DEFAULT_TAIL_MAX_LINES,
  type OutputTail,
  type OutputTailLine,
} from './snapshot-types.js';

/** 把输出块数组拼成一段文本（块之间按原样拼接）。 */
export function joinOutputChunks(chunks: readonly string[] | null | undefined): string {
  if (!chunks || chunks.length === 0) return '';
  return chunks.join('');
}

/** 把文本切成行（兼容 CRLF / LF / 单独的 CR；末尾换行不产生空行）。 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  // 末尾换行 → 最后多一个空串，它不是一行
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * 从一段文本里截出尾部证据。
 *
 * 先按行数截（保留最后 N 行），再按字符数截（从尾部往前保留，
 * 保证留下的是**最新的**内容）。两个上限都从尾部算起。
 */
export function captureTail(
  text: string | null | undefined,
  maxLines: number = DEFAULT_TAIL_MAX_LINES,
  maxChars: number = DEFAULT_TAIL_MAX_CHARS,
): OutputTail {
  if (typeof text !== 'string' || text.length === 0) {
    return { lines: [], truncated: false, totalLines: 0, totalBytes: 0 };
  }

  const all = splitLines(text);
  const totalLines = all.length;
  const totalBytes = Buffer.byteLength(text, 'utf-8');

  // 行数上限：保留最后 maxLines 行
  const effectiveMaxLines = maxLines > 0 ? maxLines : 0;
  let start = Math.max(0, all.length - effectiveMaxLines);
  let truncated = start > 0;

  // 字符上限：从尾部往前累计，超了就再往后挪
  const effectiveMaxChars = maxChars > 0 ? maxChars : 0;
  if (effectiveMaxChars > 0) {
    let used = 0;
    let keptFrom = all.length;
    for (let i = all.length - 1; i >= start; i--) {
      const line = all[i] ?? '';
      const cost = line.length + (keptFrom < all.length ? 1 : 0); // 行间换行
      if (used + cost > effectiveMaxChars) break;
      used += cost;
      keptFrom = i;
    }
    if (keptFrom > start) {
      start = keptFrom;
      truncated = true;
    }
  }

  const lines: OutputTailLine[] = [];
  for (let i = start; i < all.length; i++) {
    lines.push({ seq: i + 1, text: all[i] ?? '' });
  }

  return { lines, truncated, totalLines, totalBytes };
}

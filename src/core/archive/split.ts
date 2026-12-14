// 事件归档的纯函数（ADR-174 §3.5 / 切片 adr-174-long-project-cost）
//
// 归档是**纯计算**（C3）：给定活动事件文件内容与阈值，输出
// 「活动段 + 归档段」。不落盘、不触网、不调模型。
//
// 为什么必须保持纯：归档策略要能被**独立测试**，且「切分规则」与
// 「何时触发」是两件事 —— 触发看字节数（IO），切分看内容（纯计算）。
//
// C4：归档不删事件。切分规则保证：旧段**原样**搬进归档段
// （不重排、不改写），活动段只收尾；崩溃在任意一步的最坏结果是
// 事件重复（归档段已追加但活动文件还没收尾），**绝不会是删除**。

export interface ArchiveSplitPlan {
  /** 归档后活动文件应保留的内容（链尾，保证下一次上链的 prevHash 判定正确） */
  active: string;
  /** 应追加到归档文件末尾的旧段内容（append-only） */
  archive: string;
  /** 归档的旧段行数 */
  archivedLines: number;
  /** 保留在活动文件的行数 */
  activeLines: number;
}

/**
 * 切分活动事件文件：内容超过阈值时，把「除链尾之外的所有旧行」挪到归档段。
 *
 * 规则（确定性，C3）：
 * - 字节数 ≤ 阈值 → 不切分（返回 null）；
 * - 少于 2 行 → 不切分（必须留一条链尾给下一次上链做 prevHash 判定）；
 * - 否则归档**头部所有行**，活动段只留**最后一行**（链尾）。
 *
 * 为什么必须留链尾：`appendChainedEvent` 只读活动文件算 prevHash / runSeq。
 * 归档把链尾也搬走的话，下一次追加会把归档里的事件当链头，
 * 与归档文件的链尾对不上 —— 链必断（C4 的追溯载体断链）。
 *
 * 为什么归档「只留最后一行」而不是留一个窗口：
 * 每次归档把活动文件打回一行，之后要再涨过阈值才会归档 ——
 * 归档频率天然按阈值摊销，不会每次追加都触发。
 */
export function planArchiveSplit(
  activeContent: string,
  thresholdBytes: number,
): ArchiveSplitPlan | null {
  const bytes = Buffer.byteLength(activeContent, 'utf-8');
  if (bytes <= thresholdBytes) return null;

  const lines = activeContent.split('\n');
  const hadTrailingNewline = lines.length > 0 && lines[lines.length - 1] === '';
  const body = hadTrailingNewline ? lines.slice(0, -1) : lines;
  if (body.length < 2) return null;

  const archived = body.slice(0, -1);
  const tail = body.slice(-1);

  return {
    active: hadTrailingNewline ? `${tail.join('\n')}\n` : tail.join('\n'),
    archive: `${archived.join('\n')}\n`,
    archivedLines: archived.length,
    activeLines: tail.length,
  };
}

/** 活动事件文件的归档阈值（字节）。超过即触发归档。 */
export const DEFAULT_EVENT_ARCHIVE_THRESHOLD_BYTES = 512 * 1024;

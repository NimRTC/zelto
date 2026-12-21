// ── 模块边界（ADR-182）：承接上一模块的尾随空行 ──
/**
 * 「这一版合入明细」折叠块（ADR-114 延伸 / 路线图 #1 剩余②）。
 *
 * 对照表每版只给**计数**（本版分支有产物 A 片 · 随祖先并入 B 片）。
 * 计数回答不了人的下一个问题：**是哪几片**？尤其「盘上完成了、
 * 分支上却查不到」的那几片 —— 它们才是要人处理的（归属错位或还没合）。
 *
 * 逐片按证据分三档，不重排、不判定 —— 证据全部来自服务端每行的
 * `artifact*` 字段（与切片页的「产物证据」列同一份事实）：
 *   - 已合入本版：本版分支上有它的 Refs-Slice 提交
 *   - 随祖先版本并入：栈式版本的常态，不是缺陷（ADR-126r2）
 *   - 盘上完成却查不到：给一条**可复制的合并命令**，人一键就能处理
 */
// biome-ignore lint/correctness/noUnusedVariables: 跨模块共享（拼接后同一全局作用域）
function versionMergeFold(v) {
  const rows = v.slices || [];
  if (rows.length === 0) return null;
  const merged = [];
  const ancestor = [];
  const missing = [];
  for (const r of rows) {
    if (r.artifactOnBranch === true) merged.push(r);
    else if (r.artifactOnAncestor === true) ancestor.push(r);
    else if (r.onDisk && r.actualState === 'completed') missing.push(r);
  }
  if (merged.length === 0 && ancestor.length === 0 && missing.length === 0) return null;

  const fold = collapsible(
    `${v.version} 合入明细：已合入 ${merged.length} · 随祖先 ${ancestor.length} · 待处理 ${missing.length}`,
    `${v.branch || ''} 逐片证据`,
  );

  /** 「查不到」的原因短标签 —— 与切片页产物证据列同口径（Fix 2）。 */
  function missLabel(r) {
    const reason = r.artifactMissReason;
    if (reason === 'branch-missing') return '⚠ 版本分支不存在';
    if (reason === 'misplaced') return '⚠ 归属错位（产物在别的分支）';
    if (reason === 'not-merged-yet') return '尚未合并';
    return '⚠ 查不到证据';
  }

  const tableRows = [];
  function pushRow(r, badge, action) {
    tableRows.push({
      onClick: () => showSliceDetail(r.id, false, { scope: r.scope, label: r.label }),
      cells: [r.id, r.title || '—', r.actualState || '未落盘', badge, action],
    });
  }
  for (const r of merged) {
    const b = el('span', 'badge live-active', '✔ 已合入本版');
    if (r.artifactCommit) {
      b.title = `${r.artifactSubject || ''}\n提交 ${r.artifactCommit}（分支 ${v.branch || '?'}）`;
    }
    pushRow(r, b, '—');
  }
  for (const r of ancestor) {
    const b = el('span', 'badge live-active', '✔ 随祖先版本并入');
    b.title = '本版分支上没有它自己的提交，但它在祖先版本分支上 —— 产物已随栈进入本版';
    if (r.artifactAncestorCommit) b.title += `（提交 ${r.artifactAncestorCommit}）`;
    pushRow(r, b, '—');
  }
  for (const r of missing) {
    // 一键处理：把合并命令复制到剪贴板（不替人执行合并 —— ADR-018 精神）
    const cmd = `zelto merge ${r.id}`;
    const btn = el('button', 'btn small', '复制合并命令');
    btn.type = 'button';
    btn.title = `${cmd}\n（合并不自动做：复制后自己在终端执行）`;
    btn.addEventListener('click', (ev) => {
      // 行本身可点（进详情）—— 按钮要自己吃掉这次点击
      ev.stopPropagation();
      copyText(cmd);
    });
    pushRow(r, el('span', 'badge live-stale', missLabel(r)), btn);
  }

  fold.foldBody.appendChild(table(['切片', '标题', '盘上状态', '产物证据', '处理'], tableRows));
  return fold;
}

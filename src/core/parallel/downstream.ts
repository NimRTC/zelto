// downstream —— 失败片的下游闭包（纯图计算）
//
// 阶段失败时「只跳过下游闭包，让无关分支继续」的判定基元（ADR-174 §2.4）。
//
// C3: 只做依赖图上的确定性计算，不调模型、不触网。
// C2: core/ 内，只用 Node 内置。

/**
 * 计算一组失败切片的下游闭包。
 *
 * @param deps 依赖图：sliceId → 它依赖的切片 id 列表。
 * @param failedIds 本阶段失败的切片。
 * @returns 直接或间接依赖任一失败片的切片集合（**不含失败片自身**）。
 *          没有依赖数据时返回空集 —— 调用方自行决定保守策略（回退整批跳过）。
 */
export function downstreamClosure(
  deps: ReadonlyMap<string, readonly string[]>,
  failedIds: readonly string[],
): Set<string> {
  const failed = new Set(failedIds);
  if (failed.size === 0) return new Set();

  // 反邻接：dep → [依赖它的切片]
  const dependents = new Map<string, string[]>();
  for (const [id, list] of deps) {
    for (const dep of list) {
      if (!dep) continue;
      const bucket = dependents.get(dep) ?? [];
      bucket.push(id);
      dependents.set(dep, bucket);
    }
  }

  const closure = new Set<string>();
  const queue = [...failed];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const dependent of dependents.get(current) ?? []) {
      if (failed.has(dependent) || closure.has(dependent)) continue;
      closure.add(dependent);
      queue.push(dependent);
    }
  }
  return closure;
}

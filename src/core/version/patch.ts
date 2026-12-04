// 版本计划的**确定性修正** —— 不经 LLM
//
// ADR-063 的设计（`core/design/patch.ts`）在版本计划这一层的对应物。
//
// 为什么需要它：
//
//   `zelto plan add-version` 走 LLM，而且只能**加整个版本**。
//   于是「计划已确认之后，改一个切片的写集 / 加一个切片 / 拆一个版本」
//   这三件事都走不通 —— 唯一的办法是手改 `.zelto/versions/<id>.json`。
//
//   手改状态文件是**追溯链上的谎言**：文件变了，事件流里没有记录；
//   谁改的、为什么改、原来是什么，全都查不到（C4 要求每个动作写事件）。
//   而且 `body`/`modules` 那类「真源 vs 缓存」的分叉，
//   在版本计划里同样存在（切片的 `writes` 与 `.zelto/slices/<id>.json` 里的
//   `writes` 必须一致，否则 `version start` 建出来的切片写集是错的）。
//
// 所以这里做**确定性**的修正：
//   - 只改人明确指定的字段（写集 / 标题 / 模块 / 规格路径 / 依赖）
//   - 只改人明确指定的那一处（版本 / 切片）
//   - 改完仍然要人确认（改的是已确认的计划）
//
// **不经 LLM 的理由**与设计补丁一样：LLM 会「顺手」改别的东西。
// 修正一个写集，结果它把三个切片的范围也重写了 —— 那不是修正，是创作，
// 而创作需要人重新从头确认。
//
// C1: 状态只在文件里；C3: 纯计算，不调模型、不触网；
// C4: 每次修正写 append-only 事件（由 CLI 层负责）。

import type { Version, VersionPlan, VersionSlice } from './types.js';

/** 一处要改的地方：某个版本里的某个切片 */
export interface SlicePatch {
  /** 切片 id（已存在的切片用） */
  sliceId?: string;
  /** 新的写集（不传 = 不改写集） */
  writes?: string[];
  /** 新标题 */
  title?: string;
  /** 新模块归属 */
  module?: string;
  /** 新规格路径 */
  specPath?: string;
  /**
   * 计划态的修正（ADR-127）。
   *
   * 为什么需要：`--add-slice` 固定写 `state: 'draft'`，于是「把一个**已经做完**的
   * 片按自己的规格归属搬进它真正属于的版本」之后，计划会把它写成待办 ——
   * 驾驶舱上「分支上有产物 ✓ / 计划 draft」自相矛盾（实测 nimrtc-v14 的 7 片）。
   * `zelto plan patch` 不经 LLM、改完要人确认、写 `draft.revised` 事件（C4），
   * 与「修正计划」的其它字段同一条确定性通道。
   */
  state?: VersionSlice['state'];
  /**
   * 备注（ADR-127）。
   *
   * 为什么需要：`--add-slice` 造出来的新切片**没有**备注，而备注里记着
   * 「ADR-0xx；version/v3 <commit>」—— 那正是「这片归哪一版、依据是哪个 ADR」
   * 的人写下的凭据。remove + add 的搬法会把它弄丢（实测 nimrtc-v14）。
   *
   * 不传 = 不改备注。
   */
  note?: string;
  /**
   * 合并提交（ADR-128 决策一）。
   *
   * 钉死「这一片是哪一次合并带进版本分支的」——
   * 于是写集可以与「合并提交实际改了什么」对账。
   *
   * 传 `null` = 清掉（这片还没有合并提交，或要重新指一个）。
   * 不传 = 不改。
   */
  mergeCommit?: string | null;
}

/** 一个版本层面的修正 */
export interface VersionPatch {
  /** 版本 label */
  version: string;
  /** 这个版本要加的切片 */
  addSlices?: VersionSlice[];
  /** 这个版本要移除的切片 id */
  removeSlices?: string[];
  /** 逐个切片的修正 */
  slices?: SlicePatch[];
  /**
   * 把切片**搬到另一个版本**（ADR-127）。
   *
   * 为什么要单独一条，而不是「从 A 移除 + 往 B 添加」：
   *   - remove + add 会**重建**切片对象，丢掉一切没被 CLI 显式建模的字段
   *     （实测 nimrtc-v14 的 `note`：「ADR-031；version/v3 8abb815a」
   *     —— 那正是「这片的归属依据」的人写下的凭据）；
   *   - remove + add 还得把写集、标题、模块、规格路径**全部重打一遍**，
   *     漏一项就静默改了片的边界（ADR-063 的原则：只改人明确指定的那一处）。
   *
   * 搬 = **原样搬**：字段一个不改，只换它所属的版本。
   * 搬完再想改字段，用 `--slice <id> --write …` 单独改。
   */
  moveSlices?: Array<{ id: string; from: string }>;
  /** 新描述 */
  description?: string;
  /** 新的依赖版本列表 */
  dependsOn?: string[];
  /** 新的版本状态 */
  status?: Version['status'];
  /**
   * 新的版本 tag 名（D-78）。
   *
   * 为什么需要这个字段：D-73 之前没有它，于是「修历史遗留的错误 tag 记录」
   * 只能手改状态文件 —— 手改是追溯链上的谎言（C4）。
   *
   * 传 `null` 表示「这一版没有 tag」（清掉记录）。
   */
  tag?: string | null;
  /**
   * 新的版本基点（钉死的 commit）。
   *
   * 为什么需要这个字段：版本分支从哪拉，决定了这一版包含什么。
   * 默认规则是「前置版本的分支 tip → main HEAD」，但有一类版本**必须**从
   * 非主干的地方拉 —— 比如在功能分支（`feat/v14-turn-tls`）上开发的版本，
   * 它的基点钉在那个分支的 tip 上，主干 HEAD 是错的。
   *
   * 之前要钉死基点只能手改 `.zelto/versions/<id>.json` —— 追溯链上的谎言（C4）。
   * 所以这里给它一条确定性通道（ADR-063 的精神）。
   */
  baseCommit?: string | null;
  /**
   * 把整个版本从计划里移除（ADR-077）。
   *
   * 为什么需要这个字段：计划与树对齐时，常常出现「整个版本已经并入了更早的
   * 版本、一片都不剩」的情形（nimrtc v1.4 的 v6：6 片全部已在 v3/v4 上落地，
   * 逐片移除后变成一个空版本）。空版本会一直挂在 `version status` 里显示
   * `planned []`，且 `version start` 会「无片可跑」—— 一个骗人的待办。
   *
   * 之前只能手改 `.zelto/versions/<id>.json` 删掉这条 —— 追溯链上的谎言（C4）。
   * 这里给它一条确定性通道：`removeVersion: true` 删掉整条版本记录，并写事件。
   *
   * 其它字段（description / dependsOn / …）与 `removeVersion` 同时给出时，
   * **移除优先** —— 删掉的版本没有字段可改。
   */
  removeVersion?: boolean;
}

/** 一次计划修正 */
export interface PlanPatch {
  /** 逐个版本的修正 */
  versions: VersionPatch[];
}

/** 修正结果 */
export interface PlanPatchResult {
  /** 修正后的计划（不改动入参） */
  plan: VersionPlan;
  /** 实际改了哪些字段（给人看） */
  changed: Array<{
    version: string;
    slice: string | null;
    field: string;
    before: string | string[] | null;
    after: string | string[] | null;
  }>;
  /** 找不到的版本 */
  missingVersions: string[];
  /** 找不到的切片 */
  missingSlices: string[];
}

/** 写集归一化：统一正斜杠、去重、去空白（ADR-051 配套）。 */
export function normalizeWriteSet(writes: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of writes) {
    const p = raw.trim().replace(/\\/g, '/');
    if (!p) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/**
 * 对版本计划应用一批修正。
 *
 * **不改入参** —— 返回一份新的计划对象。
 */
export function applyPlanPatch(plan: VersionPlan, patch: PlanPatch): PlanPatchResult {
  const next: VersionPlan = JSON.parse(JSON.stringify(plan)) as VersionPlan;
  const changed: PlanPatchResult['changed'] = [];
  const missingVersions: string[] = [];
  const missingSlices: string[] = [];

  for (const vPatch of patch.versions) {
    const version = next.versions.find((v) => v.version === vPatch.version);
    if (!version) {
      missingVersions.push(vPatch.version);
      continue;
    }

    // ── 移除整个版本（ADR-077）──
    //
    // 「移除优先」：删掉的版本没有字段可改，其它 patch 字段一并忽略。
    // 移除前先查一遍「别的版本是否依赖它」—— 删掉一个还被依赖的版本会让
    // `version start` 的前置检查永远失败（依赖指向一个不存在的版本）。
    // 这是计划层面的错，在这里拦下比在启动时炸掉好。
    if (vPatch.removeVersion) {
      const dependents = next.versions.filter(
        (v) => v.version !== version.version && (v.dependsOn ?? []).includes(version.version),
      );
      if (dependents.length > 0) {
        missingVersions.push(
          `${version.version}（被 ${dependents.map((d) => d.version).join(', ')} 依赖，不能移除）`,
        );
        continue;
      }
      const idx = next.versions.indexOf(version);
      if (idx !== -1) next.versions.splice(idx, 1);
      changed.push({
        version: vPatch.version,
        slice: null,
        field: 'removed',
        before: `${version.slices.length} 个切片，状态 ${version.status}`,
        after: '(整个版本已移除)',
      });
      continue;
    }

    // ── 搬切片到另一个版本（ADR-127）──
    //
    // 「原样搬」：字段一个不改，只换它所属的版本。
    //
    // 为什么必须**原样**：
    //   - 片的 `note` 里记着「ADR-031；version/v3 8abb815a」——
    //     那正是「这片归哪一版、依据是哪个 ADR」的人写下的凭据。
    //     remove + add 会把它弄丢（实测 nimrtc-v14）。
    //   - 写集 / 标题 / 模块 / 规格路径都是**片的边界**。搬的过程中重打一遍，
    //     漏一项就静默改了边界 —— ADR-063 的原则：只改人明确指定的那一处。
    //
    // 为什么**不**在这里顺手改字段：想改就用 `--slice <id> --write …` 单独改，
    // 那条路径会逐项记进 `draft.revised` 事件。混在一起就分不清
    // 「搬」和「改」了。
    for (const mv of vPatch.moveSlices ?? []) {
      const fromVersion = next.versions.find((v) => v.version === mv.from);
      if (!fromVersion) {
        missingVersions.push(mv.from);
        continue;
      }
      const idx = fromVersion.slices.findIndex((s) => s.id === mv.id);
      if (idx === -1) {
        missingSlices.push(`${mv.from}/${mv.id}`);
        continue;
      }
      // 目标版本里已经有同 id 的片 → 归属会歧义（`resolveSliceOwnership` 会抛）
      if (version.slices.some((s) => s.id === mv.id)) {
        missingSlices.push(`${version.version}/${mv.id}（目标版本已有同 id 的片）`);
        continue;
      }
      const [moved] = fromVersion.slices.splice(idx, 1);
      version.slices.push(moved);
      changed.push({
        version: vPatch.version,
        slice: moved.id,
        field: 'moved',
        before: `${mv.from} / ${moved.title}`,
        after: `${version.version} / ${moved.title}`,
      });
    }

    // ── 版本层面的字段 ──
    if (vPatch.description !== undefined && version.description !== vPatch.description) {
      changed.push({
        version: vPatch.version,
        slice: null,
        field: 'description',
        before: version.description,
        after: vPatch.description,
      });
      version.description = vPatch.description;
    }

    if (vPatch.dependsOn !== undefined) {
      const before = version.dependsOn.join(', ');
      const after = vPatch.dependsOn.join(', ');
      if (before !== after) {
        changed.push({
          version: vPatch.version,
          slice: null,
          field: 'dependsOn',
          before,
          after,
        });
        version.dependsOn = [...vPatch.dependsOn];
      }
    }

    if (vPatch.status !== undefined && version.status !== vPatch.status) {
      changed.push({
        version: vPatch.version,
        slice: null,
        field: 'status',
        before: version.status,
        after: vPatch.status,
      });
      version.status = vPatch.status;
    }

    // ── 基点（钉死的 commit）──
    //
    // 传 undefined = 不改；传 null = 清掉（回到默认解析规则）；
    // 传字符串 = 钉死。值不做校验 —— 校验归 `resolveVersionBaseCommit`，
    // 它在版本启动时解析，解析不出来会明确报「钉死的基点解析不出来」。
    if (vPatch.baseCommit !== undefined) {
      const before = version.baseCommit ?? null;
      if (before !== vPatch.baseCommit) {
        changed.push({
          version: vPatch.version,
          slice: null,
          field: 'baseCommit',
          before,
          after: vPatch.baseCommit ?? null,
        });
        version.baseCommit = vPatch.baseCommit;
      }
    }

    // ── 版本 tag（D-78）──
    //
    // 「这一版有没有 tag」是**追溯锚点**（ADR-056 D6-C）——
    // 它与 tag 打在哪个提交上一起构成「这一版交付了什么」的证据。
    //
    // D-73 之后 ship 会以 git 里的事实为准写这个字段，
    // 但**历史遗留**的错误记录（v1 / v2 的 undefined）不会自动改写 ——
    // 改写状态文件而不留事件同样是追溯链上的谎言。
    // 修历史走这里：确定性修正 + 写 `draft.revised` 事件。
    if (vPatch.tag !== undefined) {
      const before = version.tag ?? '(无)';
      const after = vPatch.tag ?? '(无)';
      if (before !== after) {
        changed.push({
          version: vPatch.version,
          slice: null,
          field: 'tag',
          before,
          after,
        });
        version.tag = vPatch.tag ?? undefined;
      }
    }

    // ── 加切片 ──
    for (const add of vPatch.addSlices ?? []) {
      if (version.slices.some((s) => s.id === add.id)) {
        // 已存在 → 不重复加（改用 slices 里的逐片修正）
        continue;
      }
      version.slices.push({
        ...add,
        writes: normalizeWriteSet(add.writes),
      });
      changed.push({
        version: vPatch.version,
        slice: add.id,
        field: 'added',
        before: '(不存在)',
        after: add.title,
      });
    }

    // ── 移除切片 ──
    for (const removeId of vPatch.removeSlices ?? []) {
      const idx = version.slices.findIndex((s) => s.id === removeId);
      if (idx === -1) {
        missingSlices.push(`${vPatch.version}/${removeId}`);
        continue;
      }
      const [removed] = version.slices.splice(idx, 1);
      changed.push({
        version: vPatch.version,
        slice: removeId,
        field: 'removed',
        before: removed.title,
        after: '(已移除)',
      });
    }

    // ── 逐片修正 ──
    for (const sPatch of vPatch.slices ?? []) {
      if (!sPatch.sliceId) continue;
      const target = version.slices.find((s) => s.id === sPatch.sliceId);
      if (!target) {
        missingSlices.push(`${vPatch.version}/${sPatch.sliceId}`);
        continue;
      }

      if (sPatch.writes !== undefined) {
        const before = target.writes.join(', ');
        const after = normalizeWriteSet(sPatch.writes);
        target.writes = after;
        changed.push({
          version: vPatch.version,
          slice: target.id,
          field: 'writes',
          before,
          after: after.join(', '),
        });
      }

      if (sPatch.title !== undefined && target.title !== sPatch.title) {
        changed.push({
          version: vPatch.version,
          slice: target.id,
          field: 'title',
          before: target.title,
          after: sPatch.title,
        });
        target.title = sPatch.title;
      }

      if (sPatch.module !== undefined && target.module !== sPatch.module) {
        changed.push({
          version: vPatch.version,
          slice: target.id,
          field: 'module',
          before: target.module,
          after: sPatch.module,
        });
        target.module = sPatch.module;
      }

      if (sPatch.specPath !== undefined && target.specPath !== sPatch.specPath) {
        changed.push({
          version: vPatch.version,
          slice: target.id,
          field: 'specPath',
          before: target.specPath,
          after: sPatch.specPath,
        });
        target.specPath = sPatch.specPath;
      }

      if (sPatch.state !== undefined && target.state !== sPatch.state) {
        changed.push({
          version: vPatch.version,
          slice: target.id,
          field: 'state',
          before: target.state ?? 'draft',
          after: sPatch.state,
        });
        target.state = sPatch.state;
      }

      if (sPatch.note !== undefined && target.note !== sPatch.note) {
        changed.push({
          version: vPatch.version,
          slice: target.id,
          field: 'note',
          before: target.note ?? '(无)',
          after: sPatch.note,
        });
        target.note = sPatch.note;
      }

      // ── 合并提交（ADR-128 决策一）──
      //
      // 钉死「这一片是哪一次合并带进版本分支的」。
      // 钉了它才参与写集对账（`zelto plan check-writesets`）。
      //
      // 传 `null` = 清掉（这片还没合并 / 要重新指一个）。
      // 不传 = 不改。
      if (sPatch.mergeCommit !== undefined) {
        const before = target.mergeCommit ?? '(无)';
        const after = sPatch.mergeCommit ?? '(无)';
        if (before !== after) {
          changed.push({
            version: vPatch.version,
            slice: target.id,
            field: 'mergeCommit',
            before,
            after,
          });
          if (sPatch.mergeCommit === null) {
            delete target.mergeCommit;
          } else {
            target.mergeCommit = sPatch.mergeCommit;
          }
        }
      }
    }
  }

  return { plan: next, changed, missingVersions, missingSlices };
}

/**
 * 计划里每个切片 id 的唯一性检查。
 *
 * 同一个切片 id 出现在两个版本里 → `resolveSliceOwnership` 会抛
 * `AmbiguousOwnershipError`，合并时人得先消歧。
 * 这是**计划层面的错**，在这里查出来比在合并时炸掉好。
 */
export function findDuplicateSliceIds(plan: VersionPlan): string[] {
  const seen = new Map<string, number>();
  for (const v of plan.versions) {
    for (const s of v.slices) {
      seen.set(s.id, (seen.get(s.id) ?? 0) + 1);
    }
  }
  return [...seen.entries()].filter(([, count]) => count > 1).map(([id]) => id);
}

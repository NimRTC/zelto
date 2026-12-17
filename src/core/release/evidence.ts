// 发布证据：把「门禁跑过」这件事绑到「哪个 commit、哪份输出」上
//
// C2：只用 Node 内置（crypto / fs / child_process 由适配层传入，不在此调 git）
// C3：纯计算 —— 本模块不调模型、不触网；输入全部由调用方读出后传进来
// C1：证据落在文件里（release-status.json），不留在内存
//
// ── 病灶 ──────────────────────────────────────────────────────────────
//
// `scripts/build.mjs --release` 已经把四段门禁串起来了（tag 命名空间、
// 版本一致性、ADR 追溯、验收测试），但**没有任何一处**把「这次的证据」
// 与「这个 commit 的代码」绑在一起：
//
// - `release-status.json` 里的 `published` / `publishedAt` / `npmVersion`
//   都是**人工写的**（`release-ops backfill` 直接赋值）；
// - 于是「门禁跑过了」只是一句话，事后无法回答：
//   它跑的是**哪个树**？跑出来的**那份结论**有没有被改过？
//
// ── 绑什么（分三层，按成本递增）────────────────────────────────────────
//
// 1. **commit sha**（`evidence.commit`）——
//    解决「跑的是哪个树」。工作树之后又变了，sha 对不上，一眼看出证据过期。
// 2. **输出摘要**（`evidence.digest`）——
//    把各段的成败与输出摘要算成 sha256，解决「这套结论对应这份输出」。
// 3. **产物哈希**（`evidence.artifact`）——
//    发布产物的清单哈希，解决「发出去的字节就是验过的字节」。
//    前提是构建确定性；不确定时**不该**假装它有意义。
//
// ⚠️ **这三层证明的是一致性，不是不可伪造**。它们都存在本机可写的
// `release-status.json` 里，能证明「证据与代码/输出对得上」，
// 不能证明「某个恶意的本机进程没同时改过两者」。
// 真正的不可伪造要靠 CI 在干净环境里重跑并签名。

import { createHash } from 'node:crypto';

/** 证据形状（写进 `release-status.json` 的 `evidence` 字段）。 */
export interface ReleaseEvidence {
  /** 门禁跑在哪个 commit 上（`git rev-parse HEAD`）。 */
  commit: string;
  /** 这个 commit 的提交树（`git rev-parse HEAD^{tree}`）—— 工作树脏时它与 commit 不同。 */
  tree: string;
  /** 工作树在门禁跑的那一刻是否干净。 */
  clean: boolean;
  /** 各段门禁的成败与输出摘要的 sha256（见 `digestStages`）。 */
  digest: string;
  /** 每段的摘要（人能直接读，且可逐段重算校验总 digest）。 */
  stages: StageEvidence[];
  /** 证据生成时刻。 */
  recordedAt: string;
}

export interface StageEvidence {
  /** 段标识（与 `scripts/build.mjs` 的 `RELEASE_STAGES[].key` 同口径）。 */
  key: string;
  /** 退出码。0 = 通过。 */
  status: number;
  /** 该段输出的 sha256（stdout + stderr 按固定顺序拼接）。 */
  outputHash: string;
  /** 输出长度（字节）—— 摘要碰撞时人能立刻看出「长度都不一样」。 */
  outputBytes: number;
}

export interface ArtifactEvidence {
  /** 产物条数。 */
  files: number;
  /** 清单哈希：`sha256(每行 "<sha256>  <path>" 排序后拼接)`。 */
  digest: string;
}

/** 一段门禁的原始结果（调用方跑完命令后给）。 */
export interface StageRun {
  key: string;
  status: number;
  stdout: string;
  stderr: string;
}

/** 某个文件的原始内容（产物哈希用）。 */
export interface ArtifactFile {
  /** 相对仓库根的路径（正斜杠）。 */
  path: string;
  /** 文件字节。 */
  content: Uint8Array;
}

/** 单个输入值的 sha256（十六进制）。 */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * 一段门禁的摘要。
 *
 * 为什么把 stdout 与 stderr **按固定顺序拼接**再哈希：
 * 两路分开算会让「同一段话出现在哪一路」影响 digest，
 * 而那种区别对人没有意义；固定顺序保证同一份输出总是同一摘要。
 */
export function digestStage(run: StageRun): StageEvidence {
  const combined = `${run.stdout}\n---stderr---\n${run.stderr}`;
  return {
    key: run.key,
    status: run.status,
    outputHash: sha256Hex(combined),
    outputBytes: Buffer.byteLength(combined, 'utf-8'),
  };
}

/**
 * 总摘要：由各段摘要按 `key` 排序后确定性地算出。
 *
 * 为什么排序：段是按固定顺序跑的，但调用方可能并行收集；
 * 排序让「同一组结果」永远得到同一 digest，与收集顺序无关。
 *
 * 为什么包含 `status`：只哈希输出的话，「命令失败了但输出一样」
 * 会得到同一 digest —— 而成败本身就是最要紧的那条信息。
 */
export function digestStages(stages: StageEvidence[]): string {
  const lines = [...stages]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((s) => `${s.key}\t${s.status}\t${s.outputBytes}\t${s.outputHash}`);
  return sha256Hex(lines.join('\n'));
}

/** 从原始运行结果直接算出整份证据的摘要。 */
export function digestRuns(runs: StageRun[]): { digest: string; stages: StageEvidence[] } {
  const stages = runs.map(digestStage);
  return { digest: digestStages(stages), stages };
}

/**
 * 产物清单哈希（`dist/` 这种目录）。
 *
 * 形状与 `sha256sum` 的清单一致（`<hash>  <path>`），这样人可以直接
 * 拿去和 `sha256sum -c` 对账，不需要 zelto 在场。
 *
 * 为什么先排序：目录遍历顺序依文件系统而定，不排序的话同一份产物
 * 在不同机器上得到不同 digest，那这个哈希就没有可比性。
 *
 * 路径统一用正斜杠：Windows 与 POSIX 上的清单必须能互相对照。
 */
export function digestArtifacts(files: ArtifactFile[]): ArtifactEvidence {
  const lines = [...files]
    .map((f) => ({ path: f.path.split('\\').join('/'), hash: sha256Hex(f.content) }))
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => `${f.hash}  ${f.path}`);
  return { files: files.length, digest: sha256Hex(lines.join('\n')) };
}

/**
 * 把证据并进发布清单（纯函数，不改入参）。
 *
 * `evidence` 覆盖旧的同名字段：发布清单是「当前状态」，
 * 不是历史账本 —— 历史在 git 里（清单是受版本控制的文件）。
 */
export function withEvidence<T extends Record<string, unknown>>(
  status: T,
  evidence: ReleaseEvidence,
): T & { evidence: ReleaseEvidence } {
  return { ...status, evidence };
}

// 验收测试骨架 —— 把规格里的「验收标准」变成能跑的测试骨架
//
// 背景（ADR-034）：门禁②（ADR-033）会去跑本片的验收目标，但此前**没有任何东西
// 生成验收测试** —— 于是 `slice.acceptance.dir` 只是一个路径提示，门禁只能报
// 「验收目标不存在」。规格里写了验收标准，却没落到任何能跑的断言上：
// 规格与门禁之间断了一截。
//
// 这里按规格正文的验收标准逐条生成 `test.todo(...)`：
//
//   - 骨架**存在**，门禁②找得到目标、能真的把命令跑起来；
//   - 骨架**不假装通过** —— todo 不算「跑过的用例」。门禁②会识别
//     「一个用例都没真正执行」的验收文件并判 failed（见 gate/acceptance.ts 的
//     verifyAcceptanceRanTests），所以 todo 必须被换成真正的断言。
//
// C3: 纯文本生成 + 写文件，不调模型、不触网。

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isPureTodoSkeleton } from '../project/managed-acceptance.js';
import { extractAcceptanceCriteria } from './trace-extract.js';

/** 骨架文件名 —— 必须能被门禁的测试文件识别规则（isTestFileName）认出来 */
export const SKELETON_FILE_NAME = 'acceptance.test.cjs';

/** 骨架生成的结果 */
export interface SkeletonResult {
  /** 骨架文件路径；没生成时为 null */
  path: string | null;
  /** 生成了几条用例 */
  caseCount: number;
  /** 没生成的原因（中文，给人看）；生成成功时为 null */
  reason: string | null;
  /** 目标已存在、没覆盖时为 true */
  skippedExisting?: boolean;
  /**
   * 目标已存在时，它是否还是「纯 todo 骨架」（ADR-092）。
   *
   * 只有 `skippedExisting === true` 时才有意义：
   *   - `true`  → 原文件全是 `test.todo`，覆盖它没有损失；
   *   - `false` → 原文件里已有真断言（人/agent 的工作），**不能**静默覆盖。
   */
  existingIsPureTodo?: boolean;
}

/**
 * 验收目标下的骨架文件路径（相对仓库根）。
 *
 * 目录形态 → `<dir>/acceptance.test.cjs`；文件形态 → 那个文件本身。
 *
 * 单独抽出来是因为**写集也要用它**（ADR-046）：骨架是 zelto 生成的
 * `test.todo` 列表，agent 必须把它改成真正的断言 —— 而这需要它落在
 * 写集里，否则 hook 会拦住 agent 改它。
 */
export function acceptanceSkeletonTarget(
  acceptanceDir: string,
  root: string = process.cwd(),
): string {
  const raw = acceptanceDir.trim();
  const normalized = raw.replace(/[\\/]+$/, '');
  const abs = join(root, normalized);
  const isDirShape =
    raw.endsWith('/') || raw.endsWith('\\') || (existsSync(abs) && statSync(abs).isDirectory());
  // 路径统一成**正斜杠**（ADR-051 配套）：写集里的路径最终要与策略引擎、
  // hook 的判定比大小，而那些地方都按正斜杠归一。这里用 join() 会得到
  // Windows 的反斜杠 —— 同一个文件在写集里出现两次（`a/b` 与 `a\b`），
  // 重复项、且与规格里写的路径对不上。
  const target = isDirShape ? `${normalized}/${SKELETON_FILE_NAME}` : normalized;
  return target.replace(/\\/g, '/');
}

/**
 * 写集边界断言的**正确写法**（ADR-075）。
 *
 * 病灶（实测于 nimrtc-zelto，2026-11-18）：
 *
 *   agent 常在验收测试里加一条「写集边界」断言，判据写成
 *   「`git diff --name-only` 的结果非空」「必须包含某个文件」。
 *   这种判据**只在切片尚未合并时成立** ——
 *   门禁在 agent 的 worktree 里跑时看到的是未提交改动，断言成立；
 *   切片合并进版本分支、worktree 被清理之后，在主干复跑同一份验收，
 *   `git diff` 为空，**断言红**。
 *
 *   而「这次切片改了哪些文件」是一个**历史事件**（合并前后不一样），
 *   「这次切片的产物在不在树上」是一个**状态**（合并前后一样）。
 *   追溯链（C4：事后可审计）要求结论可复现，所以断言必须判**状态**。
 *
 * 为什么放在骨架里：ADR-034 的骨架负责「每条验收标准一条用例」，
 * 但从来没人告诉 agent「这条断言该怎么写才不出错」——
 * 真空在这里被填上，而不是等每个 agent 各踩一次。
 *
 * 模板给出的是**可直接抄的形态**，不是散文描述：
 * agent 只要把路径换成自己写集里的具体路径即可。
 */
export const WRITE_SET_ASSERTION_GUIDE = `// ─── 写集边界断言（ADR-075）────────────────────────────────────────────────
//
// 写集边界在问**两个**问题。它们性质不同，**读法也必须不同**：
//
//   ① 本片改了哪些文件？有没有跑到写集外？  → **历史事件** → 读**改动清单**
//   ② 本片该有的产物在不在？                  → **状态**     → 读**状态**
//
// 旧写法把 ① 和 ② 都塞进「\`git diff --name-only\` 非空」这一条里 ——
// 于是 ② 也被绑上了历史：**合并策略一变，② 的判定就翻转**。
// 实测：切片被 squash 合并进主干后，工作区差异为空 → 干净已提交树上必红。
//
// ── ② 产物检查：用状态读 ────────────────────────────────────────────────
//
//   错（绑在历史上）：
//     const changed = gitDiff('--name-only');
//     assert.ok(changed.length >= 1, '写集内必须存在已追踪文件的改动');
//     assert.ok(changed.includes('xxx'), '本片必须改 xxx');
//   → 门禁在 worktree 里跑时绿；切片合并、worktree 清理后，主干复跑变红。
//
//   对（任何状态都成立）：
//     const tracked = new Set(gitLsFiles());
//     assert.ok(tracked.has('xxx'), 'xxx 必须在树上');
//
// squash 合并不影响它。rebase 不影响它。merge commit 不影响它。
// 顺带：产物检查**不依赖基点** —— 基点算错也就不会误报。
//
// ── ① 越界检查：用历史读 ────────────────────────────────────────────────
//
// 改动清单有三个来源，并起来判：
//
//   1. 工作区未提交差异：  git diff HEAD --name-only
//   2. 本片自己产出的提交： 逐个算 git diff --name-only <commit>^..<commit>
//   3. 未跟踪文件：        git ls-files --others --exclude-standard
//
// 「本片自己产出的提交」怎么找 —— **两个判据，任一命中即算**：
//   · \`Refs-Slice: <id>\` trailer（精确声明，但**会丢** —— Windows 上
//     cmd.exe 吞掉提交信息里的换行，trailer 被静默吞掉）
//   · \`feat(<id>): slice approved\` 标题（zelto 自己的提交约定，
//     标题就是第一行，**不会被 cmd 吃掉**）
//
// 只用一条 = 越界 fail open（trailer 一丢 → 认不出本片 → 越界被放行）。
//
// ── 不要用「基点之后的提交动了什么」 ────────────────────────────────────
//
//   const changed = gitOut(['diff', '--name-only', BASE, 'HEAD']);
//
// 这条**必然误报**：多片共享基点时，基点之后 HEAD 上有几百个文件的改动，
// 其中只有几个属于本片 —— 其余是别的切片与主干推进留下的。
// 根因：验收测试**判不出「哪些改动是本片的」**。
//
// 附：几个可直接用的辅助函数
//   function gitLsFiles() { return gitOut(['ls-files']); }        // 树上所有已追踪文件
//   function gitOut(args) {
//     const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
//     return (r.stdout || '').split(/\\r?\\n/).filter(Boolean);
//   }
`;

/**
 * 目录分级的默认授权表（ADR-171 决策一）。
 *
 * 这是**模板文字层**的声明，不是写集自动填充 —— 写集仍逐文件声明，
 * freeze 时代码校验一致性（`evaluateFixtureConsistency`）。
 *
 * 为什么分类：支持目录（driver / 夹具层）与产品目录同等严格时，
 * 每片都要事后人工谈判扩写集（NimRTC B1 实测）。支持目录默认可写、
 * 产品目录严格，授权就能精确到文件而不必每次谈判。
 *
 * 保护域那三行**不是「默认可写」的反面**，而是「永远不可授权」：
 * 即便规格误写，freeze / check 也必须拒绝（C5）。
 */
export interface DirGrading {
  /** 目录模式 */
  pattern: string;
  /** 等级 */
  level: 'writable' | 'readonly' | 'protected';
  /** 说明（模板里照抄） */
  note: string;
}

export const DIRECTORY_GRADING: readonly DirGrading[] = [
  { pattern: 'interop/**', level: 'writable', note: 'driver/夹具层' },
  { pattern: 'tests/**', level: 'writable', note: '测试与夹具' },
  { pattern: 'examples/**', level: 'writable', note: '示例与夹具' },
  { pattern: 'tools/**', level: 'writable', note: '工具脚本' },
  { pattern: 'docs/**', level: 'writable', note: '文档' },
  { pattern: 'src/modules/<本片模块>/**', level: 'writable', note: '只限本片所属模块' },
  { pattern: 'src/**（其他产品模块）', level: 'readonly', note: '产品代码严格' },
  { pattern: 'policy/**', level: 'protected', note: '硬保护域（C5）' },
  { pattern: '.zelto/**', level: 'protected', note: '硬保护域（C5）' },
  { pattern: '.github/workflows/**', level: 'protected', note: '硬保护域（C5）' },
];

/** 渲染目录分级表（Markdown）。 */
export function renderDirectoryGrading(): string[] {
  const lines = ['| 目录 | 默认 | 说明 |', '|---|---|---|'];
  for (const g of DIRECTORY_GRADING) {
    const level =
      g.level === 'writable' ? '可写' : g.level === 'readonly' ? '只读' : '硬保护域（不可授权）';
    lines.push(`| \`${g.pattern}\` | ${level} | ${g.note} |`);
  }
  return lines;
}

/**
 * 目录分级指南（ADR-171 决策一）—— 进规格模板。
 *
 * 为什么是模板而不是代码里自动填充：大口子写集会让并行切片的预约互相冲突，
 * 且等于 zelto 代码替人扩权（ADR-171 §3 决策四）。分级只给**默认语义**，
 * 写集仍逐文件声明。
 */
export const DIRECTORY_GRADING_GUIDE: string = [
  '## 目录分级（ADR-171）',
  '',
  '支持目录默认授权，产品目录严格；**写集仍逐文件声明**（不自动填充大口子）。',
  '',
  ...renderDirectoryGrading(),
  '',
  '保护域永远不可授权：即便写进写集，freeze / check 也会拒绝（C5）。',
].join('\n');

/**
 * 夹具依赖清单指南（ADR-171 决策二）—— 固定段，进规格模板。
 *
 * 每个外部进程/文件逐个声明，**地址到文件级**，并标注可写性。
 * freeze 会校验：可写夹具必须在写集内、只读夹具必须显式标只读、
 * 夹具落保护域直接拒绝冻结。
 */
export const FIXTURE_DEPENDENCY_GUIDE: string = [
  '## 夹具依赖清单',
  '',
  '逐个声明本片依赖的外部进程/文件，**文件级地址**，并标注可写性：',
  '',
  '- 夹具：demo-p2p 二进制 (examples/demo-p2p/**) —— 可写（本片视频发送路径依赖它）',
  '- 夹具：参考音频 (tests/fixtures/audio.wav) —— 只读',
  '',
  '标注规则：可写 = 本片会改它，必须同时在写集里；只读 = 本片只读它，必须显式写「只读」。',
].join('\n');

/**
 * 起跑前预检指南（ADR-171 决策三）—— 固定段，进规格模板。
 *
 * 规格声明最小烟雾命令，`zelto run` 起跑前由 zelto 确定性执行；
 * 失败则拒绝起跑并写事件。zelto 不理解烟雾语义 —— 那是夹具作者的事。
 */
export const PREFLIGHT_GUIDE: string = [
  '## 起跑前预检',
  '',
  '本片依赖外部夹具时，在这里声明最小烟雾命令（起跑前 zelto 会强制执行；失败拒绝起跑）：',
  '',
  '- `node examples/demo-p2p/smoke.mjs --assert-frames`',
  '',
  '没有外部夹具时写「无」—— 未声明预检时不强制。',
].join('\n');

/**
 * 生成验收测试骨架的正文。
 *
 * 每条验收标准一条 `todo` 用例，用例名就是验收标准原文 —— 人和 agent
 * 都能一眼看出「这条验收标准对应哪个用例、还没写」。
 *
 * 末尾附「写集边界断言的正确写法」（ADR-075）与 ADR-171 的三段指南
 * （目录分级 / 夹具依赖清单 / 起跑前预检）—— 骨架是 agent 抄的东西，
 * 缺的说明它就自己发明。
 */
export function buildAcceptanceSkeleton(sliceId: string, criteria: string[]): string {
  const lines: string[] = [
    '// 验收测试骨架 —— 由 `zelto spec draft` 生成（ADR-034）',
    '//',
    '// 这份文件是**骨架**：每条验收标准对应一条 `todo` 用例，等着被实现成真正的断言。',
    '// 门禁②会识别「没有一条用例真正跑起来」的验收文件并判 failed ——',
    '// 所以 todo 必须被替换成实际断言，不能留着当「已验证」。',
    `// 切片：${sliceId}`,
    '//',
    '// 改这块文件不会影响规格 —— 规格在 specs/slices/ 下，两者各自独立。',
    "const { test } = require('node:test');",
    '',
  ];

  for (const criterion of criteria) {
    lines.push(`test.todo(${JSON.stringify(criterion)});`);
  }

  lines.push('');
  lines.push('// ─── 验收编号（ZD-053 / ADR-166）──────────────────────────────────────────');
  lines.push('// 规格的验收标准条目若带编号（`AC-01 …`），保留它作为用例名的前缀：');
  lines.push("//   test('AC-01 …', () => { … })");
  lines.push('// 门禁会核对「规格里的每个编号都在断言名里出现」，缺一个就判失败。');
  lines.push('// 非测试可表达的条目在规格里写 `验证方：gate` / `checker` / `human`。');
  lines.push('');
  lines.push(WRITE_SET_ASSERTION_GUIDE);
  lines.push('');
  lines.push(DIRECTORY_GRADING_GUIDE);
  lines.push('');
  lines.push(FIXTURE_DEPENDENCY_GUIDE);
  lines.push('');
  lines.push(PREFLIGHT_GUIDE);
  return lines.join('\n');
}

/**
 * 把验收测试骨架写到本片的验收目标下。
 *
 * 验收目标有两种形态（既有代码里两种都真实存在）：
 *   - 目录：`tests/acceptance/<id>/` → 骨架写 `<目录>/acceptance.test.cjs`；
 *   - 文件：`tests/acceptance/<id>.test.ts` → 那是人自己的文件，**不覆盖**。
 *
 * @param acceptanceDir 切片登记的验收路径
 * @param specContent 规格正文（验收标准从里面取）
 * @param root 仓库根（相对路径按它解析）
 */
export function writeAcceptanceSkeleton(
  acceptanceDir: string | undefined | null,
  specContent: string,
  sliceId: string,
  root: string = process.cwd(),
  opts?: { force?: boolean },
): SkeletonResult {
  const raw = (acceptanceDir ?? '').trim();
  if (!raw) {
    return { path: null, caseCount: 0, reason: '本片没有登记验收目录，无法生成骨架' };
  }

  const criteria = extractAcceptanceCriteria(specContent).map((c) => c.text);
  if (criteria.length === 0) {
    return {
      path: null,
      caseCount: 0,
      reason: '规格里没有可用的验收标准条目（编号列表），无法生成骨架',
    };
  }

  const normalized = raw.replace(/[\\/]+$/, '');
  const abs = join(root, normalized);
  const isDirShape =
    raw.endsWith('/') || raw.endsWith('\\') || (existsSync(abs) && statSync(abs).isDirectory());

  let target: string;
  if (isDirShape) {
    // 正斜杠（ADR-051 配套）：写集路径要与策略引擎、hook 的判定对齐，
    // 那些地方都按正斜杠归一；join() 在 Windows 上给的是反斜杠。
    target = `${normalized}/${SKELETON_FILE_NAME}`;
  } else {
    // 文件形态：那是人自己登记的验收文件，不覆盖
    if (existsSync(join(root, normalized))) {
      return {
        path: null,
        caseCount: 0,
        reason: `验收文件已存在，未覆盖：${normalized}`,
        skippedExisting: true,
      };
    }
    target = normalized;
  }

  const targetAbs = join(root, target);
  if (existsSync(targetAbs) && !opts?.force) {
    // 告诉调用方「现有文件是不是纯 todo」（ADR-092）：confirm 据此决定
    // 「覆盖没损失」还是「覆盖会抹掉人/agent 的真断言」。
    let existingIsPureTodo = false;
    try {
      existingIsPureTodo = isPureTodoSkeleton(readFileSync(targetAbs, 'utf-8'));
    } catch {
      // 读不到 → 当作「不是纯 todo」（保守：宁可拒绝覆盖）
      existingIsPureTodo = false;
    }
    return {
      path: null,
      caseCount: 0,
      reason: `验收骨架已存在，未覆盖：${target}`,
      skippedExisting: true,
      existingIsPureTodo,
    };
  }

  mkdirSync(dirname(targetAbs), { recursive: true });
  writeFileSync(targetAbs, buildAcceptanceSkeleton(sliceId, criteria), 'utf-8');

  return { path: target, caseCount: criteria.length, reason: null };
}

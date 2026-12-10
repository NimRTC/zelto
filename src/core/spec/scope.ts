// Spec scope parsing — 从规格 Markdown 的「范围」章节解析写集路径
//
// C3: 纯字符串解析，确定性，不调模型、不触网

/**
 * 从规格 Markdown 中解析「范围 / Scope」章节下的路径。
 *
 * 识别的章节标题：包含「范围」「scope」「range」（大小写不敏感）。
 * 识别的条目格式：`- \`path/to/file.ts\`` 或 `- path/to/file.ts`
 *（反引号可有可无 —— 规格是人写的，两种写法都常见）。
 *
 * 只取章节内**第一个条目**所处的缩进层级——嵌套子条目（如 `- manager.ts`）
 * 是对上一条目的说明，不是独立的写集路径。
 *
 * **为什么反引号可有可无**：写规格的自然写法是不加反引号的
 * （`- src/core/audit/manager.ts`），而解析器只认反引号的话，
 * 写集就是空的 —— 切片拿不到写集，冻结准入直接卡住。
 * 「人怎么写规格」与「解析器认什么」必须对齐。
 *
 * @param content 规格文件全文
 * @returns 解析到的路径列表（保持出现顺序，可能为空）
 */
export function parseScopePaths(content: string): string[] {
  const { paths } = parseScopePathsWithDrops(content);
  return paths;
}

/**
 * ADR-122：同 `parseScopePaths`，但额外返回「看起来像路径却被丢弃」的行。
 *
 * `freeze` 在 refreeze 时用这个判据 fail closed —— 静默丢路径是 C9 授权边界
 * 被悄悄缩小的根因，宁可让人多看一眼，也不许在没人知道的情况下少一条写集。
 */
export function parseScopePathsWithDrops(content: string): {
  paths: string[];
  dropped: string[];
} {
  const paths: string[] = [];
  const dropped: string[] = [];
  const lines = content.split('\n');

  let inScope = false;
  let bulletIndent: number | null = null;

  for (const line of lines) {
    if (line.startsWith('## ')) {
      inScope = /范围|scope|range/i.test(line);
      bulletIndent = null;
      continue;
    }
    if (!inScope) continue;

    // 反引号可有可无：有就取反引号里的，没有就取整条（去掉尾部说明）
    // ADR-122：平路径分支先吃**整行**（贪婪），再从第一个空白/全角标点处截断。
    // 旧版用 `(.+?)` 懒惰量词 + `\s*$`，捕获组会停在「第一个可行匹配」——
    // 结果把尾部对齐空格一起吞进去，`looksLikePath` 看到末段 `b.hpp  （新增）`
    // 不是已知扩展名 → 整条路径被静默丢掉（实测 6 条只认出 1 条）。
    const match = line.match(/^(\s*)[-*]\s+(?:`([^`]+)`(.+)?|(.+))\s*$/);
    if (!match) continue;

    const indent = match[1].length;
    if (bulletIndent === null) {
      bulletIndent = indent;
    } else if (indent !== bulletIndent) {
      // 嵌套条目，跳过
      continue;
    }

    // ── 收集本条目里的**全部**候选路径 ────────────────────────────────
    //
    // ZD-066：一条 bullet 里可以有**多个**路径。
    //
    //   病灶（NimRTC R1，2026-12-02）：
    //   规格「范围」章节写「- `src/engine/CMakeLists.txt`、`tests/CMakeLists.txt`（构建接线）」，
    //   解析器**只收进第一个**，第二个被静默丢弃。
    //
    //   根因：正则 `` `([^`]+)`(.+)? `` 的第 2 组只能装**一个**反引号段，
    //   第二个反引号段落进第 3 组（被当成「尾部说明」）——
    //   从未参与路径收集。而 `dropped` 的兜底只看第一个候选，
    //   于是第二个路径**连 dropped 都进不去** → 静默。
    //
    //   为什么这很严重：`--refreeze` 时写集 **100% 来自本解析器的输出**
    //   （ADR-122 决策 1），所以这不是「解析得不完整」，
    //   而是**静默缩小 C9 的授权边界** —— 规格里写了、人以为授权了、
    //   实际上 agent 改那个文件会被写集守卫拦下。
    //   报错信息还把矛头指向**规格**（「规格提到 X，但它不在写集里」），
    //   而规格是**对的** —— 人会被引去改一份正确的规格（返工死循环）。
    //
    //   修法：一条 bullet 内的**全部**反引号段都算候选路径。
    //   （与 ZD-020 / ZD-024 同取向：改在**解析层** ——
    //     这里是唯一能拿到确切证据的地方。）
    const candidates: string[] = [];

    if (match[2] !== undefined) {
      // 反引号分支：收**本行全部**反引号段。
      // 注意不能只看 match[2] —— 第二个反引号段落在 match[3]（尾部说明）里，
      // 必须把 match[3] 里的段也一并收进来，所以直接扫整行。
      for (const seg of line.matchAll(/`([^`\n]+)`/g)) {
        const cand = seg[1].trim();
        // 含空白的反引号段是**命令 / 短语**（ZD-006），不是路径。
        // 「`node --test tests/acceptance/x/acceptance.test.cjs`」是一整条命令，
        // 当成路径会报「它不在写集里」。
        if (!cand || /\s/.test(cand)) continue;
        candidates.push(cand);
      }
    } else {
      // 平路径分支：整行截断（ADR-122 语义不变）。
      const p = (match[4] ?? '').trim();
      // ADR-122：从第一个「空白 / 全角空白 / 全角括号」处截断，
      // 只留路径 token。覆盖：对齐空格 + （中文括注）、` - 说明`、tab 对齐。
      let cleaned = p.split(/[\s\u3000（(]/)[0] ?? '';
      // 兼容尾部 ` - 说明`（上面已按空格截断，这里只是显式保留原有语义）
      if (!cleaned) cleaned = p.replace(/\s+[-—–]\s+.*$/, '').trim();
      candidates.push(cleaned);
    }

    // 逐个候选走「像路径吗 → 去重 → 入列 / 进 dropped」的逻辑。
    for (const cand of candidates) {
      if (!cand) continue;
      // 平路径必须**像路径**才收：`- Read the config file` 是散文说明，不是写集。
      // 判据：含路径分隔符，或带已知代码/文档扩展名。
      // 反引号分支**不需要**这道判据（人明确用反引号标了它）。
      if (!paths.includes(cand) && (match[2] !== undefined || looksLikePath(cand))) {
        paths.push(cand);
      } else if (/[/\\]/.test(cand)) {
        // 「像路径却没被收集」—— 原样记下行，让人当场决定是补还是改说明
        dropped.push(line.trim());
      }
    }
  }

  return { paths, dropped };
}

/**
 * 已知代码 / 文档 / 配置文件扩展名 —— **唯一真源**。
 *
 * 为什么要集中成一处：之前有**两份**扩展名清单
 * （`looksLikePath` 一份、`parseMentionedPaths` 的行内正则一份），
 * 两份会漂移 —— 一份加了 `cmake`，另一份没加，于是同一个文件
 * 「反引号里能认出来、行内裸写认不出来」。
 *
 * 覆盖：脚本 / 编译 / 文档 / 数据 / 声明 / 样式 / 标记。
 */
const KNOWN_EXTENSIONS = [
  // 脚本与模块
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'cts',
  // 数据与配置
  'json',
  'jsonc',
  'json5',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'properties',
  'xml',
  'plist',
  'lock',
  'sum',
  'mod',
  // 文档
  'md',
  'mdx',
  'txt',
  'rst',
  'adoc',
  'csv',
  'tsv',
  // C / C++ / 其它系统语言
  'c',
  'h',
  'cc',
  'cpp',
  'cxx',
  'hpp',
  'hh',
  'hxx',
  'ipp',
  'inl',
  'm',
  'mm',
  // 脚本语言
  'py',
  'pyi',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'php',
  'pl',
  'lua',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  // 样式与标记
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'vue',
  'svelte',
  'astro',
  // 构建与配置
  'cmake',
  'gradle',
  'gyp',
  'gypi',
  'mk',
  'bazel',
  'bzl',
  'ninja',
  // 图形与资源
  'svg',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'ico',
  'wasm',
];

/**
 * 无扩展名的常见文件 —— 靠**文件名**识别。
 *
 * 这些文件没有扩展名，靠扩展名白名单永远认不出来：
 * `Makefile`、`Dockerfile`、`CMakeLists.txt`（这个有扩展名但不在常见清单里）、
 * `LICENSE`、`README`。
 *
 * 为什么要单列：`Makefile` 与 `Dockerfile` 在 C++ / Go 项目里是
 * **最常被规格点名的文件**（改依赖、改构建都要动它们），
 * 而 D-4 的判据正是「规格点名了但写集没覆盖」——
 * 认不出这两个文件，这道闸门就在最该拦的地方漏了。
 */
/**
 * 无扩展名的常见文件 —— 靠**文件名**识别。
 *
 * 这些文件没有扩展名，靠扩展名白名单永远认不出来：
 * `Makefile`、`Dockerfile`、`CMakeLists.txt`（这个有扩展名但不在常见清单里）、
 * `LICENSE`、`README`。
 *
 * **为什么没有 `install`**（ZD-006）：`install` 既是文件名的常见写法，
 * 也是 shell 命令的常见动词 —— `apt-get install coturn` 里的 `install`
 * 会被当成「规格提到了文件 install」而报「它不在写集里」。
 * 规格里出现 `apt-get install`、`make install`、`npm install` 是家常便饭，
 * 而一个叫 `install` 的无扩展名文件极少（真要写也会带路径）。
 * 误报比漏报更糟（AGENTS.md：「闸门误报会把人引去改正确的规格」），
 * 所以这里不收 `install`。
 */
/**
 * 无扩展名的常见文件 —— 靠**文件名**识别。
 *
 * **导出**（ZD-035）：`reference.ts` 的只读通道要用同一份清单 ——
 * 两个模块对「什么算路径」的判断必须一致，否则 D-4 会误报：
 * `parseMentionedPaths` 认得出 `CHANGELOG`，而 `parseReferencedPaths`
 * 认不出 → 规格正文里提到 `CHANGELOG` 时**无法把它标成只读** →
 * 冻结被拦，而规格完全没问题。
 */
export const KNOWN_EXTENSIONLESS_FILENAMES = [
  'makefile',
  'gnumakefile',
  'dockerfile',
  'license',
  'licence',
  'readme',
  'changelog',
  'contributing',
  'codeowners',
  'notice',
  'authors',
  'copying',
  'news',
  // ADR-122：`CMakeLists.txt` 的末段是 `.txt`（在 KNOWN_EXTENSIONS 里），
  // 但对齐空格 + 中文括注会让裸路径条目的捕获组把它一起吞进去 → 被丢。
  // 显式登记让「零丢弃断言」也认得它（大小写不敏感，见下方 matchesKnownFilename）。
  'cmakelists.txt',
];

/**
 * 一条平路径条目**看起来像路径**吗？
 *
 * 「范围」章节里不只有路径，还有散文式的说明条目（`- 读配置文件`）。
 * 把散文也当写集，冻结准入会去校验一个根本不存在的文件。
 *
 * 判据（满足其一即算路径）：
 *  - 含路径分隔符 `/`（含开头的 `./`）；
 *  - 扩展名属于 `KNOWN_EXTENSIONS`；
 *  - 文件名（无扩展名部分）属于 `KNOWN_EXTENSIONLESS_FILENAMES`。
 *
 * **含 `/` 就认**这条有代价：规格里写指标名 `input_to_photon_p50/p95`
 * （p50 与 p95 的简写）时，它含 `/` 但不是文件 → 会被当成路径报出去，
 * 于是 D-4 报「规格提到 input_to_photon_p50/p95，但它不在写集里」——
 * 一条**根本不是文件**的东西。这个误报实测踩到过。
 *
 * 收紧办法：**最后一段必须带已知扩展名**，或者整串是已知无扩展名文件名。
 * `src/a.cpp` ✓（末段 .cpp 已知）；`input_to_photon_p50/p95` ✗（末段 p95 无扩展名）；
 * `build/Makefile` ✓（末段是已知无扩展名文件名）；`src/a/b` ✗（末段无扩展名且不认识）。
 *
 * 代价：真写了一个没有扩展名的文件（`src/foo/Bar`）会被漏掉。
 * 那个代价可接受 —— 漏报只是少拦一次，误报是每次都要人去分辨。
 */
function looksLikePath(text: string): boolean {
  if (!text) return false;

  // glob 模式就是**路径模式**（ZD-006）：
  // 规格「范围」章节里写 `- examples/turn-server/**` 是最常见的写法 ——
  // 而 `**` 不是已知扩展名、也不是已知文件名，于是整条被丢掉，
  // 「范围」解析结果为空，写集兜底到目录探测（错的）。
  // 判据：含通配符 → 是路径模式。
  if (text.includes('*') || text.includes('?')) return true;

  // 末段单独判定
  const segments = text.split('/').filter((s) => s.length > 0);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1];

  if (hasKnownExtension(last)) return true;
  if (hasKnownExtensionlessName(last)) return true;

  return false;
}

/**
 * 展开花括号简写：`src/x.{hpp,cpp}` → `src/x.hpp` + `src/x.cpp`。
 *
 * 为什么需要它（实测缺陷 D-26）：规格里很自然会写
 * 「新建 `src/engine/src/rtcp_processor.{hpp,cpp}`」——
 * 这是**一个确定的文件集合**的简写。但路径提取器不认识花括号，
 * 于是把 `src/engine/src/rtcp_processor.{hpp,cpp}` 当成**一个**
 * 具体文件名，报出「规格提到它但写集里没有」——
 * 而写集里明明有 `rtcp_processor.hpp` 和 `rtcp_processor.cpp` 两个文件。
 *
 * **闸门误报比闸门漏报更糟**：漏报让人绕过一次检查，
 * 误报让人以为「规格有问题」，于是去改规格 —— 而规格是对的。
 *
 * 展开而不是丢弃：规格确实提到了那两个文件，展开才能保持
 * 「规格点名了但写集没覆盖」这条判据的原意。
 *
 * 展开规则与 shell 的 brace expansion 一致（单层、单组）：
 * - `a{b,c}d` → `abd` + `acd`
 * - 不含逗号的 `{x}` → 原样返回（不是简写）
 * - 嵌套花括号不展开（保持简单；真实规格里不会出现）
 */
function expandBraces(raw: string): string[] {
  const open = raw.indexOf('{');
  if (open === -1) return [raw];
  const close = raw.indexOf('}', open + 1);
  if (close === -1) return [raw];

  const prefix = raw.slice(0, open);
  const suffix = raw.slice(close + 1);
  const body = raw.slice(open + 1, close);

  // 嵌套花括号 —— 不展开，避免歧义
  if (body.includes('{') || body.includes('}')) return [raw];

  const alternatives = body.split(',');
  // 没有逗号 → 不是简写（`{x}` 是文件名的一部分）
  if (alternatives.length < 2) return [raw];

  return alternatives.map((alt) => `${prefix}${alt}${suffix}`);
}

/**
 * 扩展名是否在已知清单里。
 *
 * 大小写不敏感：`CMakeLists.TXT` 与 `CMakeLists.txt` 都要认。
 */
function hasKnownExtension(text: string): boolean {
  const dot = text.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = text.slice(dot + 1).toLowerCase();
  return KNOWN_EXTENSIONS.includes(ext);
}

/**
 * 无扩展名的文件名是否在已知清单里。
 *
 * 只看 basename —— `build/Makefile` 的 basename 是 `Makefile`。
 */
function hasKnownExtensionlessName(text: string): boolean {
  const base = text
    .slice(text.lastIndexOf('/') + 1)
    .trim()
    .toLowerCase();
  if (!base) return false;
  // 带扩展名的不走这条判据（由 hasKnownExtension 管）
  if (base.includes('.')) {
    // `CMakeLists.txt` 这种「名字里带点但扩展名不是代码类」的另算
    return KNOWN_EXTENSIONLESS_FILENAMES.includes(base);
  }
  return KNOWN_EXTENSIONLESS_FILENAMES.includes(base);
}

/**
 * 从规格 Markdown 中提取**全文提到过的**文件路径。
 *
 * 与 `parseScopePaths` 的区别：
 * - `parseScopePaths` 只看「范围」章节，取的是**写集**
 * - 这个函数看**全文**，取的是「规格提到要动哪些文件」
 *
 * 为什么需要后者：实测缺陷 D-4 —— 规格的「需求」章节里写着
 * 「`src/engine/CMakeLists.txt` 如需登记新 `.cpp` 文件，只加一行」，
 * 但「范围」章节（= 写集）里没有这个文件。写集守卫（C9）**正确地**
 * 拦住了 agent 改它，于是 agent 建了新 `.cpp` 却无法登记，链接期才炸：
 *
 *     error LNK2019: 无法解析的外部符号 "nimrtc::engine::build_rtp_packet(...)"
 *
 * 规格说要改 + 写集不允许改 —— 这个矛盾本来在冻结时就能看出来，
 * 但没有任何一道闸门做这个比对。**该写的东西没被授权**，要靠人先看出来。
 *
 * 提取规则：
 * - 反引号包裹的、看起来像路径的（`src/engine/CMakeLists.txt`）
 * - 行内出现的、看起来像路径的（src/engine/CMakeLists.txt）
 * - 排除 URL、排除以 `-` / `*` 开头的 glob 片段、排除绝对路径
 *
 * 「看起来像路径」的判据与 `looksLikePath` 一致：含路径分隔符，
 * 或带已知代码/文档扩展名。
 *
 * @param content 规格文件全文
 * @returns 提到的路径列表（去重，保持出现顺序）
 */
export function parseMentionedPaths(content: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();

  // 反引号包裹的优先 —— 这是规格里写路径的规范形式
  //
  // ZD-024：反引号段之间要保留**行内上下文**。
  //
  //   病灶（nimrtc-v14 v2-ice，2026-11-21）：
  //   规格的表格里写「`src/modules/ice/src/tcp_socket.hpp` + `tcp_socket.cpp`」——
  //   第二段是**裸文件名**，而 `tcp_socket.cpp` 是这一片要**新建**的文件
  //   （此刻不存在）。裸文件名没有目录信息，D-4 覆盖判据查不到它
  //   → 报「不在写集里」→ 冻结被拦。规格完全没问题。
  //
  //   修法：裸文件名**带上它所在目录的上下文**再进覆盖判据。
  //   证据在**同一行**里：「`a/b/x.hpp` + `x.cpp`」中的 `x.cpp`
  //   与 `a/b/x.hpp` 同目录 —— 这是确定的信息，不是猜。
  //
  //   为什么只在「同名（仅扩展名不同）」时借目录：
  //     「`a/b/x.hpp` + `y.cpp`」里的 `y.cpp` 是**另一个文件**，
  //     它在哪个目录规格没说 → 不借（借了就是猜 → 漏报）。
  //     而 `x.cpp` 与 `x.hpp` 是**同名不同扩展名** —— 标准的
  //     「头文件 + 实现文件」对，目录必然相同。
  const backticked = /`([^`\n]+)`/g;
  const backtickSegments: { text: string; start: number; end: number }[] = [];
  for (;;) {
    const m = backticked.exec(content);
    if (m === null) break;
    const candidate = m[1].trim();
    // 反引号里是**命令行 / 短语**而不是路径（ZD-006）：
    // 「运行 `node --test tests/acceptance/x/acceptance.test.cjs`」
    // 是一整条命令，当成路径会报「它不在写集里」。
    // 判据：含空白 → 不是路径（路径不该有空格）。
    //
    // 这种段**不进入 backtickSegments**，但它里面的路径片段
    // 仍要被行内裸路径扫描抓到 —— 所以它的区间不列入跳过清单。
    if (/\s/.test(candidate)) continue;
    backtickSegments.push({ text: candidate, start: m.index, end: m.index + m[0].length });
  }

  // ZD-024：先把**裸文件名**的段补上同行的目录上下文，
  // 再统一收集路径。
  //
  // 补齐的判据（五条都要满足，缺一不可）：
  //   1. 该段是**裸文件名**（不含 `/`）且扩展名已知；
  //   2. 在它**之前**有一个反引号段，其路径**带目录**，
  //      且**basename 去掉扩展名后与本段相同**（`x.hpp` ↔ `x.cpp`）；
  //   3. 两个段的扩展名**不同**（同扩展名不是「头/实现」对）；
  //   4. 那个前序段与本段在**同一个表格行**里，或在**紧邻的上一行**里
  //      （见下面的「跨行补齐」）；
  //   5. 补齐后的完整路径做归一化（去尾部标点、排除 URL / 绝对路径）。
  //
  // 为什么**替换**而不是**追加**裸名：
  //   `evaluateWriteSetCoverage` 要求 mentioned 里的**每一条**都被覆盖。
  //   裸名那条路对**新建**文件必然不覆盖（文件还不存在），
  //   所以裸名必须被补齐后的路径**取代**，而不是与之并存 ——
  //   并存的话 uncovered 里仍会有那个裸名，覆盖判据照样报未覆盖。
  //
  //   替换的**安全性**：补齐的前提是「前面有一个带目录的同名兄弟」，
  //   那是有确切证据的目录，不是猜。猜不出来的（不同名 / 离得太远）
  //   保持裸名原样，走 ZD-020 的同名文件判定。
  // 补齐结果按**段的起始位置**索引（不是按文件名）。
  //
  // 为什么不用文件名当键：同一个裸文件名可以在规格里出现多次，
  // 每次在不同的行、对应不同的目录（`a/x.hpp` + `x.cpp` 与
  // `b/x.hpp` + `x.cpp`）—— 按文件名当键会让后一个覆盖前一个，
  // 于是第一条被错误地补到第二个的目录去。用位置索引就没有这个歧义。
  const completedByPos = new Map<number, string>();
  for (const seg of backtickSegments) {
    if (seg.text.includes('/')) continue;
    if (!hasKnownExtension(seg.text)) continue;

    const segDot = seg.text.lastIndexOf('.');
    if (segDot <= 0) continue;
    const stem = seg.text.slice(0, segDot);
    const ext = seg.text.slice(segDot + 1).toLowerCase();
    if (!KNOWN_EXTENSIONS.includes(ext)) continue;

    // 前序段：同一行内，或**紧邻的上一行**（ZD-024 跨行补齐）。
    const lineStart = content.lastIndexOf('\n', seg.start) + 1;
    // 上一行的**起点** —— 跨行补齐的「近邻」判据用。
    //
    // 注意别踩 off-by-one：`content[lineStart - 1]` **就是**上一行末尾的
    // 换行符本身，所以 `lastIndexOf('\n', lineStart - 1)` 会立刻命中它，
    // 算出来的「上一行起点」会等于 lineStart —— 跨行判据形同虚设。
    // 必须从 `lineStart - 2` 往前找。
    const prevLineEnd = lineStart - 1; // 上一行末尾的 '\n' 位置
    const prevLineStart = prevLineEnd > 0 ? content.lastIndexOf('\n', prevLineEnd - 1) + 1 : 0;

    // 收集**最近的**合格候选（不是第一个）。
    //
    // 为什么取最近而不是第一个：文档顺序里的「第一个」是**最早**的那个。
    // 跨行时，同名兄弟可能出现在好几行之前 —— 最近的那个才是
    // 「这一段紧跟着的那个头文件」。
    let best: { dir: string; end: number } | null = null;

    for (const prev of backtickSegments) {
      if (prev.end > seg.start) continue; // 必须在它之前
      // 同一行内 → 直接算候选
      const sameLine = prev.start >= lineStart;
      // 跨行 → 只认**紧邻的上一行**（中间不能隔别的行）
      const adjacentPrevLine = prev.start >= prevLineStart && prev.start < lineStart;
      if (!sameLine && !adjacentPrevLine) continue;
      if (!prev.text.includes('/')) continue; // 前序段要带目录
      if (!hasKnownExtension(prev.text)) continue;

      const prevBase = prev.text.slice(prev.text.lastIndexOf('/') + 1);
      const prevBaseDot = prevBase.lastIndexOf('.');
      if (prevBaseDot <= 0) continue;
      // 比**basename 的 stem**，不是整条路径的 stem：
      //   prev.text = `src/modules/ice/src/tcp_socket.hpp`
      //   直接比整条路径的 stem 永远不等于裸名的 stem（`tcp_socket`）→ 补齐永不生效。
      if (prevBase.slice(0, prevBaseDot) !== stem) continue; // 同名不同扩展名
      if (prevBase.slice(prevBaseDot + 1).toLowerCase() === ext) continue; // 同扩展名 → 不是「头/实现」对

      const dir = prev.text.slice(0, prev.text.lastIndexOf('/'));
      if (!best || prev.end > best.end) best = { dir, end: prev.end };
    }

    if (best) {
      const full = `${best.dir}/${seg.text}`;
      const normalized = normalizeMentionedPath(full);
      if (normalized) completedByPos.set(seg.start, normalized);
    }
  }

  // 已处理过的**字符区间**（反引号段）—— 行内裸路径扫描要跳过它们。
  //
  // ZD-024：行内裸路径正则会把反引号里的裸文件名也再抓一遍
  // （`tcp_socket.cpp` 的前置字符是反引号，不在排除集里 → 命中），
  // 于是「已补齐目录的名字」又以**裸名**形式回到列表里
  // → 覆盖判据仍报「tcp_socket.cpp 不在写集里」。
  //
  // 修法：行内扫描**跳过反引号区间**。反引号里的内容已由上面的
  // 反引号分支处理过（含 ZD-024 的补齐），再扫一遍只会把它退回去。
  const backtickRanges: Array<[number, number]> = backtickSegments.map((s) => [s.start, s.end]);
  const inBacktick = (pos: number): boolean => backtickRanges.some(([a, b]) => pos >= a && pos < b);

  for (const seg of backtickSegments) {
    // ZD-024：裸文件名被补齐后，用补齐后的路径取代它。
    const candidate = completedByPos.get(seg.start) ?? seg.text;
    for (const expanded of expandBraces(candidate)) {
      if (!looksLikePath(expanded)) continue;
      const normalized = normalizeMentionedPath(expanded);
      if (!normalized) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      paths.push(normalized);
    }
  }

  // 行内裸路径：只认带已知扩展名的（`src/foo.cpp`），避免把散文当成路径。
  //
  // 扩展名清单与 `looksLikePath` **同源**（`KNOWN_EXTENSIONS`）——
  // 之前这里是另一份手抄的清单，两份会漂移。
  //
  // **前置断言**解决两类误抓：
  // - URL 的 host 段：`example.com/docs/guide.md` → 前面是 `://`，
  //   用 `(?<![/:\\w])` 排除（`:` 与 `/` 都在排除集里）
  // - 绝对路径：`/usr/include/x.hpp` → 前面是 `/`；`C:\foo\bar.cpp` → 前面是 `:`
  const extPattern = KNOWN_EXTENSIONS.map((e) => e.replace('.', '\\.')).join('|');
  const inline = new RegExp(
    `(?<![/:\\\\\\w.])([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*\\.(?:${extPattern}))(?![A-Za-z0-9_.-])`,
    'gi',
  );
  for (;;) {
    const m = inline.exec(content);
    if (m === null) break;
    if (inBacktick(m.index)) continue; // 反引号区间已由上面处理过
    const candidate = m[1];
    const normalized = normalizeMentionedPath(candidate);
    if (!normalized) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    paths.push(normalized);
  }

  // 行内裸的**无扩展名文件**（`Makefile`、`Dockerfile`）——
  // 这些在 C++ / Go 项目里最常被规格点名，却完全没有扩展名可认。
  //
  // 前置断言同样排除 URL host 与绝对路径。
  const namePattern = KNOWN_EXTENSIONLESS_FILENAMES.join('|');
  const extensionless = new RegExp(
    `(?<![/:\\\\\\w.])([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*/(?:${namePattern})|(?<![/:\\\\\\w.])(?:${namePattern}))(?![A-Za-z0-9_.-])`,
    'gi',
  );
  for (;;) {
    const m = extensionless.exec(content);
    if (m === null) break;
    if (inBacktick(m.index)) continue; // 反引号区间已由上面处理过
    const candidate = m[1];
    const normalized = normalizeMentionedPath(candidate);
    if (!normalized) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    paths.push(normalized);
  }

  return paths;
}

/**
 * 归一化规格里提到的路径。
 *
 * 排除：
 * - 空路径
 * - URL（`https://example.com/x.ts` 的 host 部分会漏进裸路径匹配）
 * - 绝对路径（`/usr/include/x.hpp`、`C:\foo\bar.cpp`）
 * - 带 glob 通配的片段（`**` 之类，不是具体文件）
 * - 残留的花括号（`a.{x,y}` 展开失败时不是具体文件）
 */
function normalizeMentionedPath(raw: string): string | null {
  let p = raw.trim();
  if (!p) return null;
  // 去掉尾部标点
  p = p.replace(/[.,;:)]+$/, '');
  if (!p) return null;
  // URL
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(p)) return null;
  // 绝对路径
  if (p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p)) return null;
  // 含 glob 通配
  if (p.includes('*') || p.includes('?')) return null;
  // 残留花括号 —— 展开失败的花括号简写不是具体文件（D-26）。
  // 报一个不存在的文件名比不报更糟：闸门误报会把人引去改正确的规格。
  if (p.includes('{') || p.includes('}')) return null;
  // 相对前缀 `./` 归一
  if (p.startsWith('./')) p = p.slice(2);
  if (!p) return null;
  return p;
}

// ═══ ADR-171：夹具依赖清单与起跑前预检 ══════════════════════════════════
//
// 规格用**固定段**声明两件起跑前必须知道的事：
//
//   ## 夹具依赖清单
//   夹具：demo-p2p 二进制 (examples/demo-p2p/**) —— 可写（本片视频发送路径依赖它）
//
//   ## 起跑前预检
//   - `node examples/demo-p2p/smoke.mjs --assert-frames`
//
// 两段都是**结构性声明**（不是散文）：freeze 要逐条校验夹具与写集一致，
// `zelto run` 要逐条执行预检命令。解析必须是确定性的（C3）。

/** 一条夹具依赖声明（ADR-171 决策二）。 */
export interface FixtureDependency {
  /** 夹具名字（人读） */
  name: string;
  /** 夹具路径（文件级 / glob，相对仓库根） */
  path: string;
  /** 是否明确标注「可写」 */
  writable: boolean;
  /**
   * 是否**显式**标注了只读（「只读」/ readonly / read-only）。
   *
   * 与 `writable === false` 不是一回事：没标注 ≠ 只读。
   * freeze 要求每个夹具**显式**表态（可写或只读），不表态就拒绝冻结。
   */
  readonlyExplicit: boolean;
  /** 原始行（报错时原样引用） */
  line: string;
  /** 行号（1-based） */
  lineNumber: number;
}

/** 夹具清单章节的标题识别。 */
const FIXTURE_SECTION = /夹具|fixture|依赖/i;

/** 预检章节的标题识别。 */
const PREFLIGHT_SECTION = /预检|preflight|烟雾|smoke/i;

/**
 * 夹具路径的判定 —— 比 `looksLikePath` 宽。
 *
 * 夹具常常是**二进制 / 无常见扩展名**的东西（`.wav`、`.bin`、`.so`、
 * 编译出来的 `demo-p2p` 二进制）—— 用代码扩展名白名单会把它们丢掉，
 * 而夹具清单丢一条 = 一致性校验少查一条（漏检）。
 *
 * 判据：已知路径形态，或「含目录分隔符且末段带点」（`tests/fixtures/a.wav`），
 * 或含通配符且带目录（`examples/demo-p2p/**`）。
 */
function looksLikeFixturePath(text: string): boolean {
  const t = text.replace(/\\/g, '/');
  if (!t) return false;
  if (looksLikePath(t)) return true;
  if ((t.includes('*') || t.includes('?')) && t.includes('/')) return true;
  const last =
    t
      .split('/')
      .filter((s) => s.length > 0)
      .pop() ?? '';
  return t.includes('/') && last.includes('.');
}

/**
 * 从一行里取夹具路径。
 *
 * 优先级：反引号里的 > 圆括号里的 > 第一个像路径的 token。
 * 括号里的可能带说明（「demo-p2p 二进制 (examples/demo-p2p/**)」），
 * 所以先尝试括号内再按空白截断。
 */
function extractFixturePath(line: string): string | null {
  const backticked = line.match(/`([^`\n]+)`/);
  if (backticked) {
    const cand = backticked[1].trim();
    if (cand && !/\s/.test(cand)) return cand.replace(/\\/g, '/');
  }
  const parenthesized = line.match(/[（(]([^）)]+)[）)]/);
  if (parenthesized) {
    const cand = parenthesized[1].trim().split(/[\s,，]/)[0] ?? '';
    if (cand && looksLikeFixturePath(cand)) return cand.replace(/\\/g, '/');
  }
  for (const token of line.split(/[\s,，、]+/)) {
    const cleaned = token.replace(/[`（）()【】[\]]/g, '').trim();
    if (cleaned && looksLikeFixturePath(cleaned)) return cleaned.replace(/\\/g, '/');
  }
  return null;
}

/**
 * 解析规格的「夹具依赖清单」章节（ADR-171 决策二）。
 *
 * 识别的行形态（人写的规格，宽容）：
 *   - `夹具：demo-p2p 二进制 (examples/demo-p2p/**) —— 可写`
 *   - `- 夹具：src/test/fixture.bin (tests/fixtures/f.bin) —— 只读`
 *   - 章节内普通 bullet：`- examples/demo-p2p/**  可写`
 *
 * 可写性判据：行内出现「可写 / writable / write」→ 可写；
 * 出现「只读 / readonly / read-only」→ 显式只读；两者都没有 → 未表态。
 */
export function parseFixtureDependencies(content: string): FixtureDependency[] {
  const fixtures: FixtureDependency[] = [];
  const lines = content.split('\n');
  let inSection = false;
  let bulletIndent: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('## ')) {
      inSection = FIXTURE_SECTION.test(line);
      bulletIndent = null;
      continue;
    }
    if (!inSection) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    // 支持表格行的第一列？这里只认 bullet / 夹具：开头的行。
    const bullet = line.match(/^(\s*)[-*]\s+(.+)$/);
    if (bullet) {
      const indent = bullet[1].length;
      if (bulletIndent === null) bulletIndent = indent;
      else if (indent !== bulletIndent) continue;
    } else if (!/^\s*(夹具|fixture)\s*[:：]/i.test(line)) {
      continue;
    }

    const body = bullet ? bullet[2] : trimmed;
    const path = extractFixturePath(body);
    if (!path) continue;

    const nameMatch = body.match(/(?:夹具|fixture)\s*[:：]\s*([^（(—-]+)/i);
    // 名字缺省时用路径；说明里的破折号（`—— 可写`）不是名字的一部分。
    const name = (nameMatch?.[1] ?? path).trim();
    const lower = body.toLowerCase();
    const readonlyExplicit = /只读|read-?only/.test(lower) && !/可写|writable/.test(lower);
    const writable = /可写|writable/.test(lower) && !readonlyExplicit;

    fixtures.push({
      name,
      path,
      writable,
      readonlyExplicit,
      line: trimmed,
      lineNumber: i + 1,
    });
  }

  return fixtures;
}

/**
 * 解析规格的「起跑前预检」章节（ADR-171 决策三）。
 *
 * 每条 bullet 是一条** shell 命令**，按出现顺序返回（顺序是语义：
 * 前一条失败就停下）。反引号包裹时取反引号里的内容（命令常含空格，
 * 不能像路径那样按空白截断）；否则取 bullet 正文，截到中文括注/破折号。
 *
 * 命令由 zelto 在起跑前**确定性执行**，zelto 不理解它的语义。
 */
export function parsePreflightCommands(content: string): string[] {
  const commands: string[] = [];
  const lines = content.split('\n');
  let inSection = false;

  for (const line of lines) {
    if (line.startsWith('## ')) {
      inSection = PREFLIGHT_SECTION.test(line);
      continue;
    }
    if (!inSection) continue;
    const bullet = line.match(/^\s*[-*]\s+(.+)$/);
    if (!bullet) continue;
    const body = bullet[1].trim();
    if (!body) continue;
    // 占位说明不是命令（模板里的「无」/「TBD」）。
    if (/^(无|none|tbd|待定|n\/a)/i.test(body)) continue;

    const backticked = body.match(/`([^`\n]+)`/);
    let command: string;
    if (backticked) {
      command = backticked[1].trim();
    } else {
      command = (body.split(/\s+[（(]|\s+[—–]\s+/)[0] ?? '').trim();
    }
    // 纯说明文字（没有可执行形态）不入列：模板里可能写「（无外部夹具时不强制）」。
    if (!command) continue;
    commands.push(command);
  }

  return commands;
}

/**
 * 从规格 Markdown 中解析「前置切片 / Prerequisites」章节下的切片 id 列表。
 *
 * 识别的章节标题：包含「前置」「prerequisite」「depends」（大小写不敏感）。
 * 识别的条目格式：`- slice-id` 或 `- \`slice-id\``。
 *
 * 这是依赖图（`core/sched/depgraph.ts`）的主要数据来源——
 * 切片之间的先后关系写在规格里，而不是散落在命令行参数里。
 *
 * @param content 规格文件全文
 * @returns 前置切片 id 列表（保持出现顺序，可能为空）
 */
export function parsePrerequisites(content: string): string[] {
  const prereqs: string[] = [];
  const lines = content.split('\n');

  let inPrereq = false;
  let bulletIndent: number | null = null;

  for (const line of lines) {
    if (line.startsWith('## ')) {
      inPrereq = /前置|prerequisite|depends/i.test(line);
      bulletIndent = null;
      continue;
    }
    if (!inPrereq) continue;

    const match = line.match(/^(\s*)[-*]\s+(.+)$/);
    if (!match) continue;

    const indent = match[1].length;
    if (bulletIndent === null) {
      bulletIndent = indent;
    } else if (indent !== bulletIndent) {
      continue;
    }

    // 条目内容可能是 `slice-id` 或 `slice-id（说明文字）`
    const raw = match[2].trim().replace(/^`|`$/g, '').split(/[（(]/)[0].trim();
    if (raw && !prereqs.includes(raw)) prereqs.push(raw);
  }

  return prereqs;
}

/**
 * 从规格 Markdown 中解析「验收标准 / Acceptance Criteria」章节下的编号条目。
 *
 * **条目可以跨行**（ADR-050）：编号行后面的缩进续行是同一条目的一部分。
 * 只取编号行本行的话，「验证方式：……」整段丢掉，剩下的用例名只有半句。
 *
 * @param content 规格文件全文
 * @returns 验收标准文本列表（保持出现顺序）
 */
export function parseAcceptanceCriteria(content: string): string[] {
  const criteria: string[] = [];
  const lines = content.split('\n');

  let inAcceptance = false;
  let current: string | null = null;

  const flush = (): void => {
    if (current !== null) {
      const text = current.trim();
      if (text) criteria.push(text);
      current = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith('## ')) {
      flush();
      inAcceptance = /验收标准|acceptance|criter/i.test(line);
      continue;
    }
    if (!inAcceptance) continue;

    const match = line.match(/^\s*\d+\.\s+(.+)/);
    if (match) {
      flush();
      current = match[1].trim();
      continue;
    }
    // 续行：缩进、非空、且不是新的列表项 → 接上一条
    if (
      current !== null &&
      line.trim() &&
      /^\s{2,}/.test(line) &&
      !/^\s*([-*+]|\d+\.)\s/.test(line)
    ) {
      current = `${current} ${line.trim()}`;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    flush();
  }
  flush();

  return criteria;
}

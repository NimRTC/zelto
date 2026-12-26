// 命令目录 —— 所有 CLI 命令的「有哪些、怎么用、分在哪组」的唯一真源。
//
// 为什么要它：`zelto help` 的输出、`zelto help <cmd>` 的用法说明、
// shell 补全脚本的命令列表，三者以前各写一份，改一个漏一个——
// 13 个已注册的命令没进 help，`help run` 直接崩，补全列表也少一半。
//
// 现在三者都从这里出。新增命令只要在 COMMAND_CATALOG 里加一行，
// help 与补全自动跟上；`tests/cli-catalog.test.ts` 守着「注册了的命令
// 必须在目录里、目录里不能有没实现的命令」这条不变式。

// mcp / notify / policy-pack 命令在此注册：index.ts 不在写集内（改不动命令
// 导入清单），而 catalog.ts 被 info-help / completion 加载 —— 副作用 import
// 就能把 `zelto mcp` / `zelto notify` / `zelto policy-pack` 登记进 commands 表，
// 目录测试照常守得住。
import './mcp.js';
import './notify.js';
import './policy-pack.js';

/** 一个命令的元信息 */
export interface CommandInfo {
  /** 命令名（不含 `zelto ` 前缀） */
  name: string;
  /** 参数部分，用于列表里的对齐列——保持短，旗标放 detail 里 */
  args: string;
  /** 一句话说明 */
  summary: string;
  /** 补充的旗标/子命令说明（可选） */
  detail?: string;
  /** 分组名——help 输出按它分节 */
  group: string;
}

/** 分组顺序（help 输出按这个顺序排） */
export const COMMAND_GROUPS: string[] = [
  '核心切片',
  '项目管理',
  '治理与运行时',
  'AI 流水线',
  '项目接管',
  '全景与依赖',
  '其他',
];

/** 全部命令的目录 */
export const COMMAND_CATALOG: CommandInfo[] = [
  // ─── 核心切片 ──────────────────────────────────────────────────────────
  {
    name: 'create',
    group: '核心切片',
    args: '<id>',
    summary: '创建一个新切片（不带参数时进入交互式）',
    detail: '--title, --writes, --json',
  },
  {
    name: 'slices',
    group: '核心切片',
    args: '',
    summary: '列出所有切片',
    detail: '--active, --json, --prune',
  },
  { name: 'slice', group: '核心切片', args: '<id>', summary: '查看切片详情', detail: '--json' },
  {
    name: 'check',
    group: '核心切片',
    args: '<id>',
    summary: '门禁① 冻结前的确定性检查',
    detail: '--json',
  },
  {
    name: 'clarify',
    group: '核心切片',
    args: '<id>',
    summary: '澄清切片规格',
    detail: '--auto, --dry-run',
  },
  { name: 'freeze', group: '核心切片', args: '<id>', summary: '冻结切片基线', detail: '--json' },
  {
    name: 'run',
    group: '核心切片',
    args: '<id>',
    summary: '执行切片',
    detail: '--dry-run, --agent, --adapter, --hotfix --yes, --json, --no-web, --detach',
  },
  {
    name: 'start',
    group: '核心切片',
    args: '<id>',
    summary: '一条命令走完 create → check → freeze → run',
    detail: '--yes, --agent, --adapter',
  },
  { name: 'admit', group: '核心切片', args: '<id>', summary: '检查切片准入', detail: '--json' },
  {
    name: 'gate',
    group: '核心切片',
    args: '<id>',
    summary: '门禁② 跑验收测试',
    detail: '--dry-run, --retry, --spec-md, --json, --rerun-failed, --full',
  },
  {
    name: 'sign',
    group: '核心切片',
    args: '<id>',
    summary: '批准、拒绝、撤销或退回重跑已完成的切片',
    detail: '--approve | --reject | --revoke | --revise, --comment, --force, --review, --archive',
  },
  {
    name: 'reanchor',
    group: '核心切片',
    args: '<id>',
    // ADR-159：重锚**验收摘要**。与 `sign` 并列 —— 它同样是「人确认一次」的动作，
    // 但重锚的是验收标准，签字签的是交付物。
    summary: '验收套件落地后，人确认一次并重锚验收摘要',
    detail: '--comment, --json',
  },
  { name: 'inbox', group: '核心切片', args: '', summary: '查看待签字队列' },
  { name: 'abandon', group: '核心切片', args: '<id>', summary: '废弃一个切片' },
  { name: 'next', group: '核心切片', args: '', summary: '推荐该切片的下一步动作' },
  { name: 'suggest', group: '核心切片', args: '', summary: '项目全貌与建议动作' },
  {
    name: 'stall',
    group: '核心切片',
    args: '[id]',
    summary: '列出停机切片或查看其中一个',
    detail: '--auto-resolved, --reap, --dry-run, --json',
  },
  {
    name: 'resume',
    group: '核心切片',
    args: '<id>',
    summary: '恢复停机切片',
    detail:
      '--skip, --abandon, --reset-retry, --batch <batch-id>（续跑批次，ADR-174）；从拉闸快照续用 zelto resume-snapshot',
  },
  {
    name: 'resume-snapshot',
    group: '核心切片',
    args: '<id>',
    summary: '从拉闸快照续跑（不安全时只给理由）',
  },
  {
    name: 'retro',
    group: '核心切片',
    args: '<id>',
    summary: '追认一片「产物已落地但记录没跟上」的切片（ADR-148）',
    detail: '--reason, --target, --json',
  },
  {
    // ADR-175：复盘（**不是**追认 —— 见 ADR-175 D1）。
    name: 'debrief',
    group: '核心切片',
    args: '[<slice-id> | --version <label> | --plan <plan-id>]',
    summary: '复盘：从事件流确定性地算出返工卡点，产出草稿；人显式采纳/拒绝（ADR-175）',
    detail:
      'list, show <id>, accept <id> <insight-id>..., reject <id> <insight-id>... --reason, --describe, --json',
  },
  {
    name: 'ask',
    group: '核心切片',
    args: '',
    summary: '列出待回答的 agent 提问',
    detail: '--slice, --json',
  },
  {
    name: 'answer',
    group: '核心切片',
    args: '<qid> "<text>"',
    summary: '回答 agent 提问并恢复切片',
    detail: '--list',
  },
  {
    name: 'status',
    group: '核心切片',
    args: '',
    summary: '查看活跃 agent 会话',
    detail: '--watch, --json',
  },
  {
    name: 'events',
    group: '核心切片',
    args: '<id>',
    summary: '查看切片事件流',
    detail: '--json, --tail',
  },
  {
    name: 'diff',
    group: '核心切片',
    args: '<id>',
    summary: '查看切片产生的改动',
    detail: '--stat, --json',
  },
  {
    name: 'diff-highlight',
    group: '核心切片',
    args: '< diff.patch',
    summary: '读 stdin 的 unified diff，输出带 ANSI 高亮的版本',
  },

  // ─── 项目管理 ──────────────────────────────────────────────────────────
  {
    name: 'init',
    group: '项目管理',
    args: '',
    summary: '初始化 .zelto/ 目录',
    detail: '--with-examples, --force',
  },
  { name: 'summary', group: '项目管理', args: '', summary: '项目概况' },
  {
    name: 'report',
    group: '项目管理',
    args: '',
    summary: '生成状态报告',
    detail: '--format markdown|json',
  },
  { name: 'config', group: '项目管理', args: '[get|set] [key] [value]', summary: '查看或修改配置' },
  {
    name: 'set',
    group: '项目管理',
    args: '<id>',
    summary: '设置切片的可写字段',
    detail: '--field, --value',
  },
  {
    name: 'slice-status',
    group: '项目管理',
    args: '[id]',
    summary: '查看切片运行状态详情',
    detail: '--json',
  },
  { name: 'ss', group: '项目管理', args: '[id]', summary: 'slice-status 的别名', detail: '--json' },
  { name: 'tasks', group: '项目管理', args: '', summary: '列出后台任务' },
  { name: 'task-status', group: '项目管理', args: '[task-id]', summary: '查看后台任务状态' },
  { name: 'wait', group: '项目管理', args: '<task-id>', summary: '等待后台任务结束' },

  // ─── 治理与运行时 ──────────────────────────────────────────────────────
  {
    name: 'why',
    group: '治理与运行时',
    args: '<path|[slice-id]>',
    summary: '解释策略判定：结论/规则依据/归属切片/修复建议',
    detail: '--operation read|write|execute, --as-human, --json',
  },
  {
    name: 'policy',
    group: '治理与运行时',
    args: '<subcommand>',
    summary: '策略规则的增删查改与校验',
    detail: 'list, show, check, validate, add, remove, edit, lock（查看/更新策略哈希锚点）',
  },
  {
    name: 'reservation',
    group: '治理与运行时',
    args: '<subcommand> [slice-id]',
    summary: '写集预约的查看与释放',
    detail: 'list, active, show, release, reap',
  },
  {
    name: 'drift',
    group: '治理与运行时',
    args: '<slice-id>',
    summary: '检查切片与冻结基线之间的漂移',
    detail: '--json',
  },
  {
    name: 'merge',
    group: '治理与运行时',
    args: '[id ...]',
    summary: '合并已签字的切片（不带 id 则合并全部待合切片；子命令 plan 只出计划）',
    detail: '--strategy, --target, --plan, --dry-run, --push, --json',
  },
  {
    name: 'audit',
    group: '治理与运行时',
    args: '<slice-id> | verify <slice-id> | export',
    summary: '查看切片的审计追踪 / 校验事件哈希链 / 导出审计事件',
    detail:
      '--json, export: --slice <id>|--version <label>|--all, --format json|jsonl, ' +
      '--since <ISO>, --until <ISO>, --type <event-type>, --verify',
  },
  {
    name: 'hook',
    group: '治理与运行时',
    args: '',
    summary: '安装 / 卸载 git hooks 与 agent 钩子',
    detail: '--install, --uninstall, --status, --claude, --cursor, --codex, --all',
  },
  {
    name: 'halt',
    group: '治理与运行时',
    args: '',
    summary: '拉闸：暂停正在跑的批次，交回控制权',
    detail: '--scope, --reason, --rollback, --clear, --list, --json',
  },
  {
    name: 'arch',
    group: '治理与运行时',
    args: 'check',
    summary: '架构偏离检查：设计模块图 vs 实际 import 图（只读报告）',
    detail: '--design, --root, --strict, --json',
  },
  {
    name: 'contract',
    group: '治理与运行时',
    args: '[check|baseline|status]',
    summary: '契约演进检查：当前契约 vs 人工确认的基线，算出破坏性变化',
    detail: '--json',
  },
  {
    name: 'policy-pack',
    group: '治理与运行时',
    args: '<list|show|apply>',
    summary: '流程包：列出、预览并应用可复用的策略模板（TDD / 安全 / 发版）',
    detail: 'list, show <name>, apply <name> [--output <path>]',
  },
  {
    name: 'spec-check',
    group: '治理与运行时',
    args: '<slice-id>',
    summary: '规格符合性检查：改动是否忠实于规格（确定性判定）',
    detail: '--json',
  },
  {
    name: 'glossary',
    group: '治理与运行时',
    args: '<subcommand>',
    summary: '领域词汇表：维护共享语言并检查规格用词',
    detail: 'show, add <term>, remove <term>, check [slice-id]',
  },
  {
    name: 'forge',
    group: '治理与运行时',
    args: 'pr <slice-id>',
    summary: '开 PR 并把追溯链内嵌进 PR 正文（批准权仍在 zelto）',
    detail: '--open, --base <branch>, --print-body, --json',
  },
  {
    name: 'doctor',
    group: '治理与运行时',
    args: '',
    summary:
      '一条命令诊断仓库健康与安装预检（只读）：构建锁/依赖/工作树/事件链 + Node/git/executor/hook/LLM key/.zelto/驾驶舱暴露面',
    detail: '--json（单个 JSON 文档：level + checks[]）',
  },
  {
    name: 'lease',
    group: '治理与运行时',
    args: '[list|acquire|release|heartbeat|reclaim] [key]',
    summary:
      '共享资源（设备/构建目录/模拟器）的租约：看谁占着、拿不到为什么、把崩溃遗留的确死租约收回',
    detail:
      'acquire: --kind <k> --ttl <sec> --label <text> --note <text> --force；reclaim: --dry-run --force --build-readers --by <actor>；--json',
  },
  {
    name: 'rebind',
    group: '治理与运行时',
    args: '<slice-id> --to <adapter> | list | clear <slice-id>',
    summary: '配额墙或认知卡壳后，把这一片换到另一个后端接着跑（一次性、留痕，不是重试同一后端）',
    detail: '--reason usage_limit|cognitive_stuck|manual --from <adapter> --why "..." --by <actor>',
  },
  {
    name: 'handoff',
    group: '治理与运行时',
    args: '<slice-id>',
    summary: '生成跨窗口/跨模型交接单：要做什么、卡在哪、只能改哪些路径、已经发生过什么、怎么算过',
    detail: '--to <adapter> --events <n> --out <file> --print --json',
  },
  {
    name: 'evolve',
    group: '治理与运行时',
    args: '<scan|approve|status|daily>',
    summary: '每日自进化闭环：扫描候选、人批准、一次性推进至待签字（ADR-187）',
    detail:
      'scan [--checklist <path>], approve <id> --spec-hash <sha>, status, daily [--dry-run] [--stop-after <step>]',
  },
  {
    name: 'state',
    group: '治理与运行时',
    args: '<backup|verify|restore>',
    summary: '.zelto 状态的备份 / 校验 / 恢复（带清单校验，路径无关）',
    detail: 'backup --out <dir>, verify --from <dir>, restore --from <dir> [--force]',
  },

  // ─── AI 流水线 ─────────────────────────────────────────────────────────
  {
    name: 'require',
    group: 'AI 流水线',
    args: '<text>',
    summary: '用自然语言创建与细化需求文档',
    detail: 'list, show <id>, confirm <id>, refine <id> <text>',
  },
  {
    name: 'design',
    group: 'AI 流水线',
    args: '<req-id>',
    summary: '从需求生成与细化设计',
    detail:
      'list, show <id>, confirm <id>, refine <id> <text>, patch <id> --module <name> --path <glob>',
  },
  {
    name: 'plan',
    group: 'AI 流水线',
    args: '<design-id>',
    summary: '从设计生成版本计划并创建切片规格',
    detail:
      'list, show <id>, confirm <id>, add-version <id> <d>, patch <id> --version <v> [--add-slice <id> | --slice <id> --write <p>...], check-writesets <id>',
  },
  {
    name: 'plan-patch',
    group: 'AI 流水线',
    args: '<plan-id>',
    summary: '确定性修正已确认版本计划的切片清单（不经 LLM）',
    detail:
      '--version, --add-slice, --remove-slice, --move-slice <id> --from <v>, --slice, --write, --slice-state, --slice-note, --merge-commit <sha|none>, --info, --yes',
  },
  {
    name: 'version',
    group: 'AI 流水线',
    args: '<subcommand>',
    summary: '查看与推进版本计划',
    detail:
      'status, start <ver>, deliver <ver>, adopt <ver>（老版本补建分支）, ship <ver>, cleanup <ver>',
  },
  {
    name: 'spec',
    group: 'AI 流水线',
    args: '<subcommand> <slice-id>',
    summary: '切片规格的草稿与确认：生成草稿 → 人确认后写进正式规格',
    detail: 'draft, show, confirm, revise（退回上游改规格）',
  },
  {
    name: 'release-evidence',
    group: 'AI 流水线',
    args: '',
    summary: '发布证据绑定：把门禁输出摘要与提交锚定进 release-status.json',
    detail: '--apply（默认只预演）, --json, --artifacts, --no-stages',
  },
  {
    name: 'pipeline',
    group: 'AI 流水线',
    args: 'status',
    summary: '需求→设计→计划→版本→切片 全链一览',
  },

  // ─── 项目接管 ──────────────────────────────────────────────────────────
  {
    name: 'project',
    group: '项目接管',
    args: '<subcommand>',
    summary: '接管既有项目：扫描、初始化治理、生成设计与基线切片',
    detail: 'scan, init, design, slice, status',
  },

  // ─── 全景与依赖 ────────────────────────────────────────────────────────
  {
    name: 'trace',
    group: '全景与依赖',
    args: '<req-id>',
    summary: '追溯需求到下游全链路',
    detail: '--json, --graph, --timeline',
  },
  { name: 'impact', group: '全景与依赖', args: '<req-id>', summary: '变更影响分析' },
  {
    name: 'snapshot',
    group: '全景与依赖',
    args: '[list|show <id>]',
    summary: '捕获 / 列出 / 查看项目状态快照',
    detail: '--json',
  },
  {
    name: 'depgraph',
    group: '全景与依赖',
    args: '<id> [id ...]',
    summary: '查看切片之间的依赖图',
    detail: '--depends-on, --json',
  },
  {
    name: 'artifact',
    group: '全景与依赖',
    args: 'check <id> <id> ...',
    summary: '检测切片之间的工件级冲突',
    detail: '--json',
  },
  {
    name: 'batch',
    group: '全景与依赖',
    args: '<id> [id ...]',
    summary: '审核这批切片能否一起开工，并排出执行阶段',
    detail: '--depends-on, --json',
  },
  {
    // ADR-174 §3.1 / §3.2：并行批次的记录查询（与 `batch` 审核不同 —— 它看的是**跑过的**批次）
    name: 'batches',
    group: '全景与依赖',
    args: '[batch-id]',
    summary: '列出批次运行记录，或查看一个批次的阶段与切片状态（ADR-174）',
    detail: '',
  },
  {
    name: 'dashboard',
    group: '全景与依赖',
    args: '',
    summary: '生成项目看板 HTML',
    detail: '--watch, --open, --output, --tty, --json',
  },
  {
    name: 'web',
    group: '全景与依赖',
    args: '',
    summary: '启动浏览器驾驶舱（总览 + 接管 + 油门）',
    detail:
      '--port, --open（--port 0 = 系统分配空闲端口）；签字/拒签/退回/答问/拉闸/冻结/门禁/开跑/续跑/合并/交付',
  },
  {
    name: 'mcp',
    group: '全景与依赖',
    args: '<serve|tools>',
    summary: '在 stdio 上启动 MCP 服务器（只读查询 + 显式操作，前台进程）',
    detail: 'serve（Ctrl+C 停止）, tools（打印工具清单）',
  },

  // ─── 其他 ──────────────────────────────────────────────────────────────
  {
    name: 'spec-md',
    group: '其他',
    args: '<validate|run> <slice-id>',
    summary: '校验切片规格文件结构 / 执行规格 checklist',
  },
  { name: 'patch-content', group: '其他', args: '', summary: '交互式按切片拆分补丁内容' },
  {
    name: 'completion',
    group: '其他',
    args: '[--shell <bash|zsh|fish|powershell>]',
    summary: '生成 shell 补全脚本（--install 装进 shell 配置）',
    detail: '--shell, --install',
  },
  { name: 'help', group: '其他', args: '[<cmd>]', summary: '显示帮助 / 查看某个命令的用法' },
  {
    name: 'notify',
    group: '其他',
    args: '<list|test>',
    summary: '查看 / 测试外部通知渠道（webhook / 企业微信 / Slack）',
    detail: 'list --json, test',
  },
];

/** 按名字查命令 */
export function findCommand(name: string): CommandInfo | undefined {
  return COMMAND_CATALOG.find((c) => c.name === name);
}

/** 命令的完整用法行 */
export function usageOf(command: CommandInfo): string {
  return `zelto ${command.name}${command.args ? ` ${command.args}` : ''}`;
}

/** 按分组归拢，保持 COMMAND_GROUPS 的顺序 */
export function commandsByGroup(): Array<{ group: string; commands: CommandInfo[] }> {
  return COMMAND_GROUPS.map((group) => ({
    group,
    commands: COMMAND_CATALOG.filter((c) => c.group === group),
  })).filter((g) => g.commands.length > 0);
}

/** L1 顶层概览默认只显示的分组（v3-help-system 验收标准 2） */
export const ESSENTIAL_GROUPS: string[] = ['核心切片', '项目管理'];

/** 可被帮助系统按组查询的索引结构（v3-help-system 验收标准 6） */
export interface GroupCommandIndex {
  /** 分组名（按 COMMAND_GROUPS 顺序） */
  groups: string[];
  /** 组名 → 该组命令（与 COMMAND_CATALOG 同一对象引用，不拷贝） */
  byGroup: Record<string, CommandInfo[]>;
  /** 命令名 → 命令元信息 */
  byCommand: Record<string, CommandInfo>;
}

/**
 * 按组查询的索引：help 的 L1 概览、`--all` 展开、层级定位都从这里取。
 *
 * @param catalog 数据源（默认 COMMAND_CATALOG；单测可传入构造数据）
 */
export function groupCommandIndex(catalog: CommandInfo[] = COMMAND_CATALOG): GroupCommandIndex {
  const order = COMMAND_GROUPS.filter((g) => catalog.some((c) => c.group === g));
  const extra = [...new Set(catalog.map((c) => c.group))].filter((g) => !order.includes(g));
  const groups = [...order, ...extra];
  const byGroup: Record<string, CommandInfo[]> = {};
  for (const g of groups) {
    byGroup[g] = catalog.filter((c) => c.group === g);
  }
  const byCommand: Record<string, CommandInfo> = {};
  for (const c of catalog) {
    byCommand[c.name] = c;
  }
  return { groups, byGroup, byCommand };
}

/** 按组取命令（组索引的薄查询口） */
export function commandsInGroup(
  group: string,
  catalog: CommandInfo[] = COMMAND_CATALOG,
): CommandInfo[] {
  return catalog.filter((c) => c.group === group);
}

/** L3 参数条目：参数名 + 描述 + 约束/默认值（v3-help-system 验收标准 1） */
export interface ParamInfo {
  /** 参数名（如 `--json`、`-h`、`<id>`） */
  name: string;
  /** 一句话描述 */
  description: string;
  /** 约束/默认值（无则为 null） */
  constraint: string | null;
}

/**
 * 从命令的 `args` + `detail` 里抽出 L3 参数清单。
 *
 * 口径：
 * - `detail` 按 `,` 切 token，每个 token 的首个 `--flag` / `-x` 为参数名，
 *   token 剩余部分为约束（如 `--operation read|write|execute` → 约束 `read|write|execute`）；
 * - `args` 里的 `<...>` / `[...]` 占位也计入（如 `<id>`）；
 * - 两者都抽不出时回退到 `--help` / `-h`（每个命令都有 L3 可看，`--all` 不漏项）。
 */
export function paramListOf(command: CommandInfo): ParamInfo[] {
  const out: ParamInfo[] = [];
  const seen = new Set<string>();
  const push = (name: string, description: string, constraint: string | null) => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push({ name, description, constraint });
  };

  if (command.detail) {
    for (const token of command.detail.split(',')) {
      const t = token.trim();
      if (!t) continue;
      const flagMatch = t.match(/--?[a-zA-Z][\w-]*/);
      if (flagMatch) {
        const name = flagMatch[0];
        const rest = t.slice(t.indexOf(name) + name.length).trim();
        push(name, `命令 ${command.name} 的 ${name} 选项`, rest || null);
      } else {
        // detail 里没有旗标形态（如 `list, show, check` 子命令表）→ 整段记一条
        push(t, `命令 ${command.name} 的子命令/用法：${t}`, null);
      }
    }
  }

  if (command.args) {
    for (const m of command.args.match(/[<[].+?[>\]]/g) ?? []) {
      push(m, `命令 ${command.name} 的 ${m} 参数`, null);
    }
  }

  if (out.length === 0) {
    push('--help', `命令 ${command.name} 的 --help 选项`, null);
    push('-h', `命令 ${command.name} 的 -h 选项（等价于 --help）`, null);
  }
  return out;
}

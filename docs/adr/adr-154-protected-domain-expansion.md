# ADR-154：保护域扩容 —— 把"判定怎么被执行"纳入保护（提案）

**状态**：**提案**（2026-12-02）—— 本文只提方案，不改代码、策略或契约
**日期**：2026-12-02
**相关**：ADR-134（路径包含判定）、ADR-136（Windows 盘符）、
`src/core/policy/engine.ts:18`（`PROTECTED_PATTERNS` 唯一真源）、
`src/core/arch/scan.ts`（架构扫描的工具目录白名单）、C5（保护域硬编码、不可被策略覆盖）

---

## 1. 问题

保护域当前（`src/core/policy/engine.ts:18`）：

```typescript
export const PROTECTED_PATTERNS = [
  'policy/**', '.zelto/**', 'AGENTS.md', '.cursor/rules/**', 'zelto-hook', 'zelto-hook.exe',
];
```

漏了三类文件 —— 它们决定"判定怎么被执行"：

| 路径 | 为什么必须保护 |
|---|---|
| `.github/workflows/**` | CI 是判定的执行现场。改 workflow 等于改门禁跑什么、在哪个环境跑；agent 可以绕过全部门禁而不改任何源码 |
| `scripts/**` | `scripts/test.mjs`、`scripts/build.mjs` 决定门禁命令真跑什么（ADR-080 构建锁）。改 `test.mjs` 里一行 `exit 0` 就是假绿 |
| `package.json` / `pnpm-lock.yaml` | 决定依赖与可执行入口。刚修复的 `biome@0.3.3` 假绿（P1-1）正是通过 `package.json` 实现的 —— 改一行依赖就能让所有 lint 变成假绿 |

`scripts/` 还被架构扫描当作工具目录跳过（`src/core/arch/scan.ts`），
于是 agent 改 `scripts/**` 既不被保护域拦，也不产生架构偏离报告 —— 完全隐身。

## 2. 为什么这是 C5 而不是策略规则

C5 明确：保护域硬编码，不可被任何策略规则覆盖。
这三类文件**必须**进硬编码保护域，而不是写进 `policy.yaml`：
否则一个 `policy.yaml` 的 edit 就能把自己执行的判定关掉（自指悖论）。

`engine.ts:16` 已经写着"变更保护域等于变更不变量，必须走 ADR" —— 本文即该 ADR。

## 3. 方案

### 3.1 扩容 `PROTECTED_PATTERNS`

追加：
```
'.github/workflows/**',
'scripts/**',
'package.json',
'pnpm-lock.yaml',
'package-lock.json',
'yarn.lock',
```

### 3.2 Windows 大小写问题（P3 关联）

`matchPath()`（`engine.ts:29`）用 `new RegExp(...)` 默认**大小写敏感**，
在 Windows 上 `PACKAGE.JSON`、`SCRIPTS/Test.mjs` 能绕过保护域。

修法：`matchPath` 在 Windows（`process.platform === 'win32'`）上用 `i` flag。
但 C2 要求 `core/` 零第三方依赖 —— `process.platform` 是 Node 内置，合规。
C3 要求判定确定性 —— 平台相关判定是确定性的（同一平台同一结果），合规。

**替代**：不引入平台判断，直接对所有平台用 `i` flag（路径 glob 语义上更宽松，
POSIX 上会把 `Scripts/` 也保护起来 —— 无害，略偏保守/fail closed）。
推荐这个：跨平台一致性更好，且 fail closed 符合 C5 精神。

### 3.3 架构扫描白名单

`src/core/arch/scan.ts` 把 `scripts/` 当工具目录跳过 —— 扩容保护域后，
`scripts/**` 的修改会被保护域拦，但**架构报告仍看不到**这些修改。
建议：架构扫描不再跳过 `scripts/`（或至少标记为"工具目录但受保护"），
让报告能显示"谁改了门禁脚本"。

## 4. 兼容性与影响

- 已签字的切片若写集包含 `scripts/**` 或 `package.json`，扩容后会被保护域拒绝 ——
  这类切片在 dev 流程里已存在（本次 P1 修复就改了 `package.json`）。
  这些改动是"开发 zelto 自身"的例外（AGENTS.md），不走切片流程，不受影响。
- 用户项目里若把 `package.json` 列进写集（例如版本升级切片），扩容后 agent 会被拒 ——
  这是**期望行为**（版本升级本来就该人做 / 显式授权）。
- `policy/lock.json` 的策略哈希锚点：保护域扩容**不改** `policy.yaml`，
  所以 lock 的 hash 不用动；但 `PROTECTED_PATTERNS` 是硬编码，不在 hash 覆盖内。

## 5. 建议

**采纳 3.1 + 3.2（全平台 `i` flag）+ 3.3（架构扫描不再跳过 scripts）**。
这是一次性把"判定执行链"纳入硬编码保护的最小完整方案。

请人拍板：
1. `package-lock.json` / `yarn.lock` 是否也纳入（推荐：纳入，覆盖所有包管理器）？
2. 保护域匹配是否全平台大小写不敏感（推荐：是，fail closed）？
3. 架构扫描对 `scripts/` 的处理：完全不跳过，还是保留跳过但在报告里单列（推荐：不跳过）？

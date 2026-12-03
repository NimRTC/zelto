# ADR-155：路径匹配的大小写语义收敛 —— 把 `i` flag 收回到保护域边界内

**状态**：**已实施**（2026-12-03）—— 决策 1 `matchPath` 恢复大小写敏感、决策 2 保护域单独用 `i`、决策 3 迁移脚本按旧算法校验旧哈希、决策 4 陈旧锁接管前做身份校验
**日期**：2026-12-03
**相关**：ADR-154（保护域扩容 + 全平台 `i` flag）、ADR-153（冻结边界纳入验收摘要）、
ADR-149（统一事件追加 / 单写者锁）、C5（保护域硬编码、不可被策略覆盖）、
C9（写集预约运行时强制）、ADR-014 §4（写集匹配语义单一）

---

## 1. 问题

ADR-154 §3.2 的意图是**保护域跨平台一致**（Windows 上 `PACKAGE.JSON` 能绕过保护域），
§5 决策 2 的原文也是「**保护域匹配**：全平台大小写不敏感」—— 主语是「保护域匹配」。

但实施时改的是**共享匹配器本身**：

```typescript
// src/core/policy/engine.ts:33-44
export function matchPath(pattern: string, path: string): boolean {
  // ...
  return new RegExp(`^${regexStr}$`, 'i').test(path);   // ← i flag 加在了共享原语上
}
```

`src/hook/protected.ts:40-54` 同步了同一份实现（hook 是可独立编译的判定进程，不能 import core）。

### 1.1 后果：写集校验被放宽（C9 被破坏）

`matchPath` 不只服务保护路径，还被这些位置复用：

| 位置 | 用途 |
|---|---|
| `src/core/pathspec/index.ts` | `pathInWriteSet` —— 写集匹配 |
| `src/hook/pretool.ts` | hook 侧写集匹配（运行时逐写判定） |
| `src/core/policy/engine.ts` | policy 规则匹配 |
| `src/hook/pretool.ts` | hook 侧 policy 规则匹配 |

于是写集 `src/**` 现在放行 `SRC/x.ts`，`docs/**` 放行 `DOCS/`，
policy 里按路径写的放行/拦截规则同样可被大小写变体绕过。

**实测（本次核对，`14478cf`）**：

```
core/pathspec  SRC/x.ts vs src/**  = true    ← 越界放行
hook/pretool   SRC/x.ts vs src/**  = true    ← 越界放行
```

C9 说「写集预约运行时强制——以 PreToolUse 钩子逐写判定为主……预约缺失时 fail closed」。
判定被放宽意味着这条不变量**实际已经失效**：agent 写 `SRC/evil.ts` 不在写集内，
但 hook 判定它「在写集内」，放行。

### 1.2 后果：三份 glob 实现互相漂移

核对时还发现**第三份** glob 实现 —— `src/core/spec/write-set.ts:136-144`：

```typescript
function globToRegExp(pattern: string): RegExp {
  // ...
  return new RegExp(`^${regexStr}$`);   // ← 没有 'i'，大小写敏感
}
```

它被 `write-set.ts:488` 用于写集覆盖判定。于是**同一个写集在不同层给出不同结论**：

| 实现 | 语义 | `SRC/x.ts` vs `src/**` |
|---|---|---|
| `core/pathspec/index.ts` → `matchPath` | 不敏感 | `true` |
| `hook/pretool.ts` → `matchPath` | 不敏感 | `true` |
| `core/spec/write-set.ts` → 自己的 `globToRegExp` | **敏感** | `false` |

这正是 ADR-014 §4 反复强调要避免的状态：
「写集匹配若另立一套，`src/**/*.ts` 在准入层与运行时层会得出不同结论」。

### 1.3 为什么现有测试没抓住

`tests/protected-domain-parity.test.ts` 只锁「core 与 hook 两份一致」，
从不与**大小写敏感**的期望比对。它测的是「两份实现有没有互相漂移」，
不是「语义对不对」。ADR-154 §7 记录的「单测 3961/3961 pass」因此没暴露这个问题。

## 2. 方案

### 2.1 把 `i` flag 收回到保护域边界内

`matchPath` 恢复**大小写敏感**；新增一个**只在保护域内使用**的不敏感匹配：

```typescript
// core/policy/engine.ts
export function matchPath(pattern: string, path: string): boolean {
  return new RegExp(`^${globToRegExpSource(pattern)}$`).test(path);   // 敏感
}

/** 保护域专用：全平台大小写不敏感（ADR-154 §5 决策 2，fail closed）。 */
export function isProtectedPath(path: string): boolean {
  return PROTECTED_PATTERNS.some((p) => matchPathCaseInsensitive(p, path));
}
```

`src/hook/protected.ts` 同步同样的一份（两份实现仍由 parity 测试守住）。

**为什么这样切**：
- 保护域是**收紧**方向 —— 大小写不敏感让「本该拦住的文件」被拦住，
  误伤代价是「多报一次 deny」，不违反 C5 的本意（fail closed）。
- 写集与 policy 规则是**放行**方向 —— 大小写不敏感让「不该放行的被放行」，
  直接破坏 C9。

同一个 flag 在这两个方向上的后果**不对称**，所以不能共用一个原语。

### 2.2 policy 规则匹配怎么办

`policy.yaml` 里按路径写的规则（`match.path`）也走 `matchPath`。
恢复敏感后，`deny` 规则会变得更严（`SRC/x.ts` 不再命中 `deny: src/**`）——
这同样是收紧方向，符合 C5「策略规则可收紧不可放宽」的直觉。

但要注意：policy 规则是**人写的**，人写 `src/**` 时预期就是 `src/` 那个目录。
不敏感与否都不改变人的意图被满足的程度，**只改变绕过的难易度**。
恢复敏感 = 恢复 POSIX 原生语义 = 人写什么就是什么。

### 2.3 迁移脚本按旧算法校验旧哈希（ADR-153 收口）

`scripts/migrate-adr153-boundary.mjs` 目前对每个已冻结切片**无条件**重算并写回
`boundaryHash`，且不区分「算法升级」与「验收内容被人改过」。

**实测（本次核对）**：

```
1. 篡改 acceptance 内容后重算 : sha256:50e8f4a1cfdc5
   drift detected?             : true   → gate 会拦（frozen_baseline_drift）
2. 再跑一次迁移脚本后重算     : sha256:50e8f4a1cfdc5
   drift now?                  : false  → 漂移被洗掉，gate 放行
```

**修法**：迁移前先用**旧算法**（只覆盖 `writes` + `gateCommands`，不含 `acceptance.dir`）
重算，与切片里存的 `boundaryHash` 比对：

- **一致** → 确实是算法升级（内容没被动过）→ 允许重算；
- **不一致** → 内容**已经**被改过 → **拒绝**迁移，把该切片列入「需重新 freeze」清单。

这样迁移脚本不再是一个「重置冻结基线」的开关，而是「只做算法升级」的窄操作。
旧算法必须在 `src/core/lifecycle/freeze.ts` 里保留为一个具名函数
（`computeBoundaryHashV1`），而不是在脚本里现写一遍 —— 否则又是一处漂移点。

### 2.4 陈旧锁接管前做身份校验（ADR-149 收口）

`src/core/events/lock.ts:190-198`：

```typescript
if (isStaleLock(lockPath, staleMs)) {
  try {
    unlinkSync(lockPath);      // ← 删前不比对身份
  } catch { /* 忽略 */ }
  continue;
}
```

`release()`（同文件 203-214）**已经**做了身份校验（`sameLockIdentity`），
但接管路径没补。两个进程可以同时认为自己持有锁，
事件流可能被并发写坏（`runSeq` 唯一性 + `prevHash` 链断裂）。

**修法**：接管前重读锁文件，比对**自己刚才读到的身份**与**现在的身份**，
不一致就放弃接管（下一轮重试）。`LockIdentity`（`pid`/`acquiredAt`/`host`）与
`sameLockIdentity()` 都已存在，只是接管路径没调用。

## 3. 影响

| 项 | 影响 |
|---|---|
| C9 | 恢复。写集不再被大小写变体绕过。 |
| C5 | 不变。保护域仍全平台大小写不敏感（ADR-154 §5 决策 2 保留）。 |
| 已有切片 | 无需重冻 —— `boundaryHash` 算法不变（§2.3 只是**迁移脚本**的收口，不是算法变更）。 |
| policy.yaml | 无需改动 —— 规则语义回到 POSIX 原生。 |
| Windows 用户 | 保护域仍拦得住 `PACKAGE.JSON`（保护域走 §2.1 的不敏感通道）。 |

### 3.1 需要同步消除的第三份实现

`src/core/spec/write-set.ts` 的 `globToRegExp` 是**第三份** glob 实现。
本次把它改为**复用** `core/policy/engine.ts` 的 `matchPath`（同层内向下依赖，
不违反 C2），从而消除漂移源。

**实施时发现的事实（修正了原先的假设）**：这份实现与 `matchPath` 的差异
**只有 `i` flag 一处** —— `?` 在**两份里都是被转义的字面量**，
不是单字符通配。所以「把 `?` 支持并入 `matchPath`」这一步是**不必要的**：
没有第三种语义需要保留，收敛是**行为等价**的。

实施前逐项核对（`src/**`、`src/**/*.ts`、`**`、`*.ts`、`src/*/a.ts`、
`src/**/a.ts`、`src/?.ts`、`a.b+c` × 多个路径变体）：
两份实现结论**完全一致**，收敛不产生任何行为变化。

> 补充说明：`write-set.ts` 里的 `pattern.includes('?')` 判断仍然保留 ——
> 它把带 `?` 的写法当作 glob 处理（走文件系统核实），而不是把它当通配符。
> 这与 `matchPath` 的语义不冲突。

## 4. 代价与风险

- **Windows 上保护域仍不敏感** —— 与 ADR-154 §5 决策 2 一致，不回退。
- **写集恢复敏感后，Windows 上原本靠 `i` 放行的越界写法会被拦下** ——
  这是修复目的，不是回归。
- **policy 规则恢复敏感** —— 人写的 `deny` 规则不再被大小写变体绕过
  （收紧方向）；人写的 `allow` 规则也不再放行大小写变体（收紧方向）。
  语义回到 POSIX 原生，「模式写什么就是什么」。

## 5. 决策（已实施）

1. **`matchPath` 恢复大小写敏感**；`i` flag 只保留在保护域专用的
   `matchPathCaseInsensitive` 里，由 `isProtectedPath` 调用。
2. **policy 规则匹配随之恢复敏感** —— 与写集同向，不单独保留不敏感通道。
3. **`src/core/spec/write-set.ts` 的第三份 glob 实现消除**，
   改为复用 `core/policy/engine.ts` 的 `matchPath`。
   （实施时修正了原假设：`?` 在两份里都是字面量，收敛是行为等价的，
   无需给 `matchPath` 加 `?` 支持。）
4. **迁移脚本按旧算法校验旧哈希** —— 只有「旧算法重算 == 存的哈希」时才允许重算；
   否则拒绝并列入「需重新 freeze」清单。旧算法在 `freeze.ts` 里具名保留
   （`computeBoundaryHashV1`）。
5. **陈旧锁接管前做身份校验** —— 重读锁文件比对身份，不一致就放弃接管。

## 6. 实施验证

### 6.1 反例测试（修复前必须失败）

| 测试 | 修复前 | 修复后 |
|---|---|---|
| `protected-domain-parity` · 共享 matchPath 恢复敏感 | ❌ fail | ✅ pass |
| `protected-domain-parity` · 保护域仍不敏感 | ✅ pass | ✅ pass |
| `write-set-parity` · 准入层不放行大小写变体 | ❌ fail | ✅ pass |
| `write-set-parity` · 运行时不放行大小写变体 | ❌ fail | ✅ pass |

**验证方式**：把 `i` flag 临时加回 `matchPath`（core + hook）后重跑 ——
3 条测试转红（`pass 14 / fail 3`）；撤掉后 `pass 17 / fail 0`。
这证明测试确实在测「大小写边界」，不是因为别的原因才通过。

### 6.2 行为核对

- **写集越界放行已堵死**：`SRC/x.ts`、`Src/Core/x.ts` 对写集 `src/**`
  在准入层与 hook 运行时**都判为越界**（修复前两边都放行）。
- **保护域意图未回退**：`PACKAGE.JSON`、`SCRIPTS/Test.mjs`、`POLICY/POLICY.YAML`
  仍在保护域内（ADR-154 §5 决策 2 保留）。
- **三份 glob 实现已收敛为两份**（core + hook），
  `core/spec/write-set.ts` 复用 `core/policy/engine.ts` 的 `matchPath`；
  收敛前后逐项核对结论一致（行为等价）。
- **迁移脚本**：篡改验收内容后运行 → **非零退出**、哈希**不变**、
  明确列出「需重新 freeze」的切片；合法迁移（内容未动）仍可执行。
- **锁**：身份已变 → 放弃接管（不删别人的锁）；陈旧锁仍能正常接管自愈
  （修复没有做成「永不接管」）。

### 6.3 全量验证

- `npm run build` ✅
- `npm test` ✅ —— 单测 4139/4139、验收 199/199 全绿
- `npx biome check src/` ✅ —— 370 文件零错误
- `node scripts/adr-trace-check.mjs` ✅
- `node scripts/check-encoding.mjs` ✅

> 已知环境相关项：`tests/start-command.test.js` 在全量并行负载下偶发失败
> （CLI 真启动了 agent，耗时超过预期）。单独跑 4/4 通过，与本 ADR 无关。

# ADR-188：资源租约（zelto lease）—— 把「崩溃后没释放的共享资源」变成可回收的凭据

- **状态**：已接受（Accepted，2026-12-27 实施并随 PR 提交）
- **日期**：2026-12-27
- **相关**：ADR-080（build lock）、ADR-014 / ADR-042（写集预约与判定层）、ADR-011（worktree 隔离）、
  ADR-024（亲和调度）、ADR-020（人工拉闸）
- **关联约束**：C1、C2、C3、C6

---

## 1. 摘要

多窗口并行开发时，最贵的故障不是「代码写错」，而是**上一轮崩溃后没释放的共享资源**：
一台 Apple TV / 一个 iPhone 模拟器、一个构建目录、一台远端编译机。
它们不会出现在任何一行代码里，却能让**其它所有窗口**停住。

ADR-042 的写集预约解决的是「谁能写哪个路径」；这里解决的是「谁正占着那台设备」。
两者判据不同（路径 vs 进程），因此是**两套东西**，不是一套东西的两个字段。

`zelto lease` 提供四件事：取得、续期、释放、回收。回收的判据只有一条：
**持有者进程确死**（同机 + pid 探活）。跨机判不了，就一律不动。

## 2. 动机与实证

### 2.1 实测到的形状

2026-12-26 的修复轮里，`pnpm build` 连续两次被卡死：

| 文件 | 持有者 | 结果 |
|---|---|---|
| `.build-lock-readers/reader-1492.json` | 上一 session 的 `npm test`，pid 已死 | 构建卡 60s 后失败 |
| `.build-lock-readers/reader-3171.json` | 本轮被终止的全量测试 | 同上 |

两次的解法都是「人确认 pid 死了 → 手动 `rm` 租约文件」。也就是说：
**判据已经有了（pid），缺的是把它变成一个可执行的动作。**

### 2.2 现有零件的边界

| 零件 | 管什么 | 不做的事 |
|---|---|---|
| `core/sched/reservation.ts` | 写集（路径授权），有僵尸预约回收（`reap`） | 不认识设备/构建目录 |
| build lock（`scripts/build-lock.mjs`） | 构建互斥 + 读者租约 | 只按「有没有读者文件」判，死读者也要人删 |
| `core/health/doctor.ts` | 只读诊断 | 明确写着「只提示，不替 build-lock 判该不该接管」 |

doctor 的只读是**对的**（诊断不该有副作用），但于是「看见脏租约」与「清掉脏租约」
之间就断了一环。本 ADR 补的就是这一环。

## 3. 决策

### 决策一：租约是文件，不是服务

`.zelto/leases/<safe>-<sha256(key)[0:12]>.json`，写入用 tmp + rename 原子替换（C1）。
文件名不是键本身：键是人写的（`device:apple-tv-1`），可能带 `/`、`..`、空格、大小写，
直接当文件名会路径穿越或撞名。**安全字符前缀 + 键哈希**同时解决两件事：
`ls` 看得懂，且不同键不可能撞到同一个文件。键原值存在 JSON 里，是判定唯一依据。

### 决策二：判定只看三样证据

| 证据 | 判据 | 结果 |
|---|---|---|
| 已 `releasedAt` / 已 `reclaimed` | — | 不占用（历史凭据） |
| `owner.hostname !== 本机` | 跨机 | `unprobeable`，**永不自动回收** |
| 同机 + `pid` 与 `agentPid` 都死 | 确死 | `stale` → 可回收 |
| 同机 + 至少一个 pid 活着 | 活着 | `active`；心跳过期也只标出来，不自动收 |

`agentPid` 与写集预约同一个理由：Windows 上 `pid` 是外层包装进程，
包装进程先退而 agent 还活着时，只看 `pid` 会把**活着的租约判死**。

跨机不判活是一条硬边界：本机 pid 表里的同一个数字，与另一台机器上那个进程活着
毫无关系。误收别人正在用的设备，比多留一条脏记录坏得多。

### 决策三：回收不删文件，只写凭据

回收写 `reclaimed: {at, by, reason}` 而不删文件 —— 设备被谁在什么时候收走过，
是事后唯一能查的证据。唯一的例外是 **build 读者租约**：那个格式由 `build-lock.mjs` 读，
它读不懂我们加的字段，留着文件构建就继续卡。所以那里只能删文件，
证据改由事件流承担（`lease.reclaimed`）。

### 决策四：回收是唯一有副作用的动作，必须显式

- `zelto lease reclaim` 默认只收 `stale`；
- `--force` 才收「pid 还活但心跳过期」的（进程活着 ≠ 它还在用这份租约）；
- `--dry-run` 先出清单；
- 每次真收都写 `lease.reclaimed` 事件（C4），带 key / kind / reason / by。

### 决策五：doctor 仍只读，但要把「该收什么」说清楚

`checkLeases` 报出：持有中的、可回收的（附 `zelto lease reclaim` 命令）、
跨机判不了的、读坏的文件，以及**已死的构建读者**（附 `--build-readers`）。
不替人做决定，也不再让人自己去找文件。

## 4. 影响面

| 文件 | 改动 |
|---|---|
| `src/core/lease/types.ts` | 新增：租约与判定类型 |
| `src/core/lease/store.ts` | 新增：落盘、键→安全文件名、原子写 |
| `src/core/lease/judge.ts` | 新增：pid / 主机 / 心跳三证据判定 |
| `src/core/lease/reclaim.ts` | 新增：取得、续期、释放、回收 |
| `src/core/lease/build-readers.ts` | 新增：build 读者租约的只读扫描 + 删死文件 |
| `src/cli/commands/lease.ts` | 新增：`zelto lease list/acquire/release/heartbeat/reclaim` |
| `src/core/health/doctor.ts` | 新增 `leases` 检查（只读） |
| `tests/adr-188-resource-lease.test.ts` | 新增：22 例，重点钉住「不该回收的一律不动」 |

## 5. 明确不做的事

- 不做「设备池调度」（按亲和性自动分配模拟器）——那是 ADR-024 的地盘，本 ADR 只给凭据；
- 不做租约服务 / 数据库（C1）；
- 不自动回收到期但活着的租约（进程活着不等于它退得掉）；
- 不动 build lock 自身的判据（那是 `scripts/build-lock.mjs` 的事，这里只清死读者）。

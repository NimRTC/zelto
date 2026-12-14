# Slice: adr-174-worktree-dep-junction

## 目的

按 ADR-174 §3.5 第三件：worktree 里的依赖不再每次重装，Windows 上用
junction 指向主仓 `node_modules`；创建失败时退回重装并说明原因。

## 范围

- `src/core/worktree/`（`prepareVersionDependencies` 与依赖准备实现）
- `tests/adr-174-dep-junction.test.ts`
- `docs/adr/adr-174-parallel-and-long-run-throughput.md`（落地记录）

## 验收标准

1. Windows 上，依赖准备优先用 junction（`fs.symlinkSync(target, path, 'junction')`）
   把 worktree 的 `node_modules` 指向主仓的 `node_modules`；
   方向正确（worktree → 主仓），且 junction 可以被普通删除。
2. junction 创建失败（权限不足、跨卷、主仓没有 `node_modules`、非 Windows）时，
   退回原来的重装路径，并打印一行说明原因（说事实，不猜）。
3. 共享失败不得让切片跑不起来：退回路径仍然能完成依赖准备。
4. 以上都是纯文件操作（C1），不引入常驻进程；判定可确定（C3）。
5. `zelto check` 通过；快测全绿（除 main 上既有的环境性失败）。

## 设计

- 先探测：主仓 `node_modules` 存在且平台为 win32 → 尝试 junction；
  否则直接走重装。
- junction 是目录链接，不需要管理员权限（与软链不同）。
- 失败原因原样带回调用方输出，便于人判断（权限 / 跨卷 / 平台）。

## 风险

- junction 指向主仓意味着并行切片共享同一份依赖：只读依赖没问题，
  但若某切片要 `pnpm install` 新依赖，会写进主仓。准备阶段对
  「依赖是否只读」的判断要写清楚：有安装需求时退回独立目录。
- 跨卷 junction 不被支持：必须捕获并退回。

# Slice: orbit-p0-sign-honesty

## 目的

按 Orbit 对照清单的 P0 条目，修正 Zelto 对「签字 = 人类动作」的过度宣称，
并让签字请求与批准事件锚定切片的三元组冻结哈希，拒绝携带 acting session 的批准。
对应已确认需求 `req-1798084371505` 的 N1 / N2 / N3（N4 / N5 留在后续切片）。

## 范围

要改的：

- `docs/adr/adr-186-sign-honest-boundary-and-anchor.md`（**新增**，定稿 ADR）
- `docs/adr-trace-index.md`（加一行 ADR-186）
- `README.md`、`README.zh-CN.md`、`docs/zelto-项目目标.md`、`docs/zelto-场景功能地图.md`
- `src/core/gate/sign.ts`
- `src/cli/commands/gate-sign.ts`
- `contracts/schemas/sign-request.json`（若不存在则新增；或更新现有签字契约）
- `tests/orbit-p0-sign-honesty.test.ts`（新增）

只读参考（**不得修改**）：

- 只读 `zelto-review/orbit-对照-该抄清单.md` —— §二、§结论总览
- 只读 `src/core/lifecycle/freeze.ts` —— `checkFrozenBaseline`、`REANCHOR` 口径，`frozenHash` / `boundaryHash` / `acceptanceDigest` 的求法
- 只读 `docs/adr/adr-184-mcp-caller-attribution.md` —— actor 与 via 分离
- 只读 `docs/adr-018-no-auto-merge-on-sign.md` —— 签字不自动合并，绝不放松
- 只读 `AGENTS.md` —— 禁区清单
- 只读 `contracts/schemas/slice.json`

## 需求

- `N1`：签字诚实边界修正 — 修订 Zelto 文档中超出「经 owner 通道 + 动作级留痕」的过度承诺；显式写明不提供人类在场证明、非人类不可执行、密码学不可抵赖。
- `N2`：签字锚点三元组 — `SignRequest` 与 `sign.approved` 事件写入 `frozenHash` / `boundaryHash` / `acceptanceDigest` 三元组哈希；任一哈希位移时投影派生签字 STALE，不抹除历史事件（C4 append-only）。
- `N3`：拒绝 acting session 批准 — 携带 acting session 的签字批准请求一律拒绝，不靠 token 猜人；拒绝写 append-only 事件。

## 验收标准

1. **文档诚实边界（N1）** ——
   验证方式：断言 `README.md`、`README.zh-CN.md`、`docs/zelto-项目目标.md`、
   `docs/zelto-场景功能地图.md` 中**不再**出现「签字必须由人行使」「签字是人类动作」
   「非人类不可执行」这类宣称；且 `docs/zelto-项目目标.md` 与此前宣称「必须由人行使」的段落
   改为「经 owner 通道 + 动作级事件留痕」，并显式列出**不提供**：
   人类在场证明、非人类不可执行、密码学不可抵赖。
   `README.md` / `README.zh-CN.md` 的流程图与角色说明同口径。

2. **ADR-186 定稿并登记（N1）** ——
   验证方式：`docs/adr/adr-186-sign-honest-boundary-and-anchor.md` 存在，状态为「已定稿」，
   含「诚实边界」「不提供」「三元组锚点」「acting session 拒绝」四节；
   `docs/adr-trace-index.md` 含 `ADR-186` 一行。

3. **签字哈希三元组落盘（N2）** ——
   验证方式：单测在临时 `.zelto/` 下构造一个已冻结切片（三条哈希齐全），
   调 `SignManager.request()` 与 `SignManager.approve()`，
   断言签字的 JSON 文件与 `sign.approved` 事件 payload 同时含
   `frozenHash`、`boundaryHash`、`acceptanceDigest`，且三值与该切片冻结基线逐字相等。

4. **三元组位移 → 投影派生 STALE，不抹历史事件（N2）** ——
   验证方式：单测在签字完成后修改 `acceptanceDigest`（或 `frozenHash` / `boundaryHash`），
   调本片新增的确定性投影函数，断言返回 `signStale = true` 且旧 `sign.approved` 事件
   仍在 append-only 事件流中（原事件条数不变，C4）；不写新的 approval 事件。

5. **拒绝 acting session 批准（N3）** ——
   验证方式：单测调 `SignManager.approve()` 传入含 acting session 的 `decidedBy`
   （如 `session:<id>` / `acting-session:*`，规范化由本片实现自定但须确定性），
   断言抛出拒绝错误、签字文件仍是 `pending`、事件流新增 1 条拒绝事件
   （或保持 0 条新增但明确拒绝理由，二选一须在 ADR-186 写清），
   且**不写** `sign.approved`。

6. **通道标记替代无来源 `'human'` 字面量（N1）** ——
   验证方式：`src/cli/commands/gate-sign.ts` 与 `src/core/gate/sign.ts`
   不再把 `decidedBy` 默认成无来源的 `'human'`；
   批准须显式传可审计的通道标记（如 `owner-cli` / `owner-web`），
   且断言签名事件里 `actor` 与该通道标记一致。
   > 不得因此引入「一键批准」或自动合并（ADR-018 / AGENTS.md 禁区）。

7. **不破硬约束（C1–C9）** ——
   验证方式：
   - `src/core/gate/sign.ts` 只 import Node 内置与 `core/`，不引 `adapters/`、`llm/`（C2/C3）；
   - 判定函数不调模型、不触网（C3）；
   - 状态仍只在 `.zelto/` 文件里，事件仍 append-only（C1/C4）；
   - `zelto merge` 与签字仍是两个显式动作（ADR-018）。

8. **`npm test` 全绿、`npm run lint` 通过。**

9. **不越界** ——
   验证方式：改动路径全部落在写集内；
   只读 `docs/adr/adr-018-no-auto-merge-on-sign.md`、
   只读 `docs/adr/adr-184-mcp-caller-attribution.md` 的规则正文不得改动。

## 关键实现要点

### 三元组哈希怎么取

直接读 `slice.spec.frozenHash` / `slice.spec.boundaryHash` / `slice.spec.acceptanceDigest`
（后者可能为 `null` —— 未重锚的旧切片；此时投影按「三元组任一哈希不同」判 STALE，
`null` 与具体值不同即 STALE，不把它当「永远有效」）。
签字请求创建时读一次、写入 `SignRequest`；批准时再读一次并与请求里的三元组比对，
不一致则拒绝批准（不静默顺延）。

### 投影收回，不是历史抹除（C4）

`sign.approved` 事件追加后永不改写。STALE 由读时投影按
`sign.anchors !== slice current anchors` 派生，供 `zelto status` / 合并前置检查使用。
合并前置检查「签字未 STALE」属于契约语义变更，需 ADR-186 明确写出并配套测试；
若本片不扩展 merge，则至少提供可调用的投影函数并在 ADR 中记明后续接线点。

### 通道标记

`decidedBy` 从「`'human'` 字符串」改为显式通道标记（CLI / Web 各自传入），
默认参数不再给 `'human'`（fail closed：未传通道 → 抛错）。
这与 ADR-084「actor 说谁做的，via 说在哪儿做的」一致：
通道标记是 actor 的可审计取值，不是「人类在场证明」。

## 风险

- **既有已签切片的三元组为空** —— 投影会把它们判成 STALE。按 Orbit 口径这是「收回投影」，
  不是作废历史事件；ADR-186 要写明老签字的处理口径（显示 STALE、要求重签或不影响已合并版本）。
- **CLI 签字入口有多处**（approve / reject / revoke / revise / request）——
  要逐一改，不能只改 approve 那一处，否则别的入口仍写 `'human'`。
- **契约 schema 变更影响面** —— `contracts/schemas/` 下若新增字段，需确认 parity 测试与
   `README.md` 的事件计数断言不受影响；只新增可选字段，不改已有字段语义。

# ADR-186：签字诚实边界与锚点三元组 —— 不宣称「人必须在场」，把签字锚到冻结哈希上

- 状态：已定稿
- 日期：2026-12-24
- 相关：ADR-018（签字不自动合并，绝不放松）、ADR-159（冻结边界与验收摘要分开物化）、
  ADR-184（actor 与 via 分离）、ADR-100（事件链哈希）、ADR-084（actor 说谁做的，via 说在哪儿做的）
- 切片：orbit-p0-sign-honesty（需求 `req-1798084371505` 的 N1 / N2 / N3）

## 诚实边界

zelto 之前把签字描述成「必须由人行使」的**人类动作**。这句话把 zelto 根本给不了
的东西说成了承诺：它无法证明「点下批准的是一个物理意义上的人」，也拦不住一个
足够有权限的 agent 会话去调批准接口。

本 ADR 把承诺收回到 zelto 真能保证的两件事上：

- **owner 通道**：签字决定必须来自显式通道（CLI 传 `owner-cli`、Web 传 `owner-web`），
  而不是无来源的 `'human'` 字面量；核心层不再给 `decidedBy` 默认值（fail closed：
  未传通道 → 抛错）。
- **动作级留痕**：每次签字动作（request / approve / reject / revoke / revise / return）
  都写 append-only 事件（C4），事件 `actor` 与通道标记一致，事后可审计。

通道标记是 actor 的可审计取值，不是「人类在场证明」。

## 不提供

显式不提供以下三样，不宣称它们：

1. **人类在场证明** —— 无法证明「批准时刻有一个物理人类在操作」。
2. **非人类不可执行** —— 不提供「只有人类才能签字」的强制机制；
   通道标记是可审计的 actor 取值，不是身份认证。
3. **密码学不可抵赖** —— 事件链哈希（ADR-100）保证的是**一致性**与**可审计**，
   不是签名者的不可抵赖性；本地可写的环境里，能改事件的人同样能改证据。

不提供 ≠ 签字可以被任意程序自动行使。工具本身不做「一键批准 / 自动合并」
（AGENTS.md 禁区、ADR-018）；签字仍只改状态，合入主干仍必须显式 `zelto merge`。

## 三元组锚点

`SignRequest` 与 `sign.approved` 事件写入三元组哈希：

- `frozenHash`（规格冻结哈希）
- `boundaryHash`（冻结时写集 + 门禁命令的规范化摘要，ADR-092 / ADR-159）
- `acceptanceDigest`（冻结时验收目录摘要，ADR-159；未重锚的旧切片为 `null`）

**请求创建时读一次**，写入 `SignRequest.anchors`；**批准时再读一次**并与请求里的
三元组比对，不一致则**拒绝批准**（不静默顺延）。这是「批准锚定到切片当时的冻结
基线」的落点：如果冻结后哈希位移，批准必须停下来让人看，而不是悄悄按新基线签。

新增确定性投影函数 `deriveSignStale(signAnchors, sliceAnchors)`：

- 任一哈希不同（含 `null` ↔ 具体值）→ `true`（STALE）；
- `null` ↔ `null` → 相同（未重锚的旧切片不被误判）。

STALE 是**读时投影**，不是历史抹除：`sign.approved` 事件追加后永不改写（C4）。
`zelto status` / 合并前置检查可调用该投影，把 STALE 的签字显示出来、要求重签或
不影响已合并版本。**本片不扩展 merge** —— 投影函数已提供，接线点留给后续切片
（把「签字未 STALE」接进合并前置检查属于契约语义变更，另起切片 + ADR）。

## acting session 拒绝

携带 acting-session 标记的批准请求（如 `session:<id>` / `acting-session:*`）一律拒绝，
不靠 token 猜人。判定是纯函数 `isActingSessionActor`（前缀匹配，确定性，C3）。

**拒绝不写新事件**（验收标准 5 的选项 B）：调用方得到一条明确拒绝理由（抛错信息），
签字请求文件保持 `pending`，事件流**零新增**，且**不写** `sign.approved`。

选 B 而不是新增一条「拒绝」事件的原因：新增事件类型要改 `EVENT_TYPES`、
`event-envelope.json` 的 enum 与 `trail.ts` 的摘要表三处（事件契约 parity），
而「拒绝发生了、理由明确」已经完整落在抛错里 —— 0 新增事件 + 明确理由，
比多一条事件更贴近「不抹历史、不留噪音」。

## 风险与老切片

- **既有已签切片的三元组为空** —— 投影会把它们判成 STALE。这是**收回投影**，
  不是作废历史事件：老 `sign.approved` 事件仍在 append-only 事件流里（C4）。
  老切片按「显示 STALE、要求重签或不影响已合并版本」处理；已合并版本不受影响。
- **CLI 签字入口有多处**（approve / reject / revoke / revise / request）——
  本片写集只覆盖 `gate-sign.ts`；核心层对所有入口生效（拒绝 acting-session +
  锚点比对），其余入口（inbox / sign-review / slice-spec / web api）的通道标记
  改造留待后续切片。
- **契约 schema 变更影响面** —— 新增 `sign-request.json`（可选字段 `anchors`），
  不改既有字段语义；`event-envelope.json` 的 payload 仍是自由对象，不受影响。

## 后果

- `SignManager` 的 `decidedBy` 全部改为**必填**（删除 `='human'` 默认）；
- `approve()` 增加锚点比对，哈希位移时抛错拒绝；
- `gate-sign.ts` 的六个签字入口改传 `owner-cli`；
- 文档不再出现「签字必须由人行使 / 签字是人类动作 / 非人类不可执行」这类宣称。

# ZD-054 移交说明（给 nimrtc 侧裁决）

> 来源：zelto 缺陷记录 `docs/实战缺陷记录-nimrtc-v14.md` 的 ZD-054。
> 该条目的裁决权在 nimrtc 项目 owner，zelto 侧不再跟进实现，只保留记录。

## 一句话

`engine_media.cpp` 的架构收口有**两份判据**（规格验收点 2 与 checker 规则），
两份清单不一致，于是「checker 绿」不等于「规格点满足」。

## 事实

- 规格验收点 2 字面要求：`engine_media.cpp` **中皆无**
  `rtp::RrBuilder` / `rtp::demux_rtcp` / `rtp::RtcpBlock` / `rtp::ReportBlock`。
- 实现：这四个确实都没有 ✅。但 `engine_media.cpp` 里仍有
  `feed_timeline_sr(rtp::SenderReportTracker&, …)`，它会重建 `rtp::SenderReport`
  （`rtp::` 共 8 处：4 处注释、4 处在 `feed_timeline_sr` 里）。
- checker（`tools/check_engine_layering.py`）是绿的：它的符号清单与规格点 2
  不是同一份，`SenderReport` 不在任何一方的禁止清单里。

## 根因

同一个架构约束被写了两份清单（规格验收点、checker 规则），靠人同步，
没有自动对齐。结果是一个**未被任何一方登记的例外**混进「类型收口」的证明里，
下一次同类切片会继承这个「隐蔽的绿」。

## 需要 owner 三选一（不替 owner 选）

1. 把 `feed_timeline_sr` 搬进 `rtcp_processor.cpp`（`engine_media.cpp` 彻底清零 `rtp::`）；
2. 规格点 2 增加与 `engine_scratch.hpp × rtp::RtcpBlock` 同形的窄豁免
   （`engine_media.cpp × rtp::SenderReport`）；
3. 修改 checker 规则，把 `SenderReport` 纳入 / 显式排除，并让规格引用 checker 的清单。

## 机制层面的建议（与裁决无关）

架构约束的判据**只写一处**，规格的验收点**引用它**；由工具核对
「checker 的例外表」与「规格的窄豁免」完全一致，不一致就红。
回归测试：给 checker 加例外而规格没加 → 门禁 failed（反向亦然）。

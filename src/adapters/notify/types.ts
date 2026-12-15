// 通知旁路（spec: notify-webhook）的共享类型。
//
// 通知是**单向只读**的旁路：只读事件流、只发消息，绝不修改 zelto 状态、
// 绝不参与判定（R4）。

/** 通知触发类别（spec R2：每类可单独开关）。 */
export type NotifyTrigger =
  | 'sign.requested'
  | 'stall.classified'
  | 'halt.*'
  | 'gate.*'
  | 'version.delivered';

/** 全部触发类别 —— 缺省 events 列表 = 全部。 */
export const NOTIFY_TRIGGERS: readonly NotifyTrigger[] = [
  'sign.requested',
  'stall.classified',
  'halt.*',
  'gate.*',
  'version.delivered',
];

/** 一个通知渠道的解析结果。 */
export interface NotifyChannel {
  /** 渠道名（webhook / wecom / slack） */
  name: string;
  /** 已解析的发送 URL；未启用为 null */
  url: string | null;
  /** 该渠道启用的触发类别（缺省 = 全部；空 = 不发送） */
  triggers: readonly NotifyTrigger[];
}

/** 解析后的 notify 配置。 */
export interface NotifyConfig {
  /** notify 段是否存在且至少启用了一个渠道 */
  enabled: boolean;
  /** 全部渠道列表（含未启用的，notify list 要显示） */
  channels: NotifyChannel[];
  /** 可选出站 Bearer token（ZELTO_NOTIFY_TOKEN） */
  bearerToken: string | null;
  /** 配置文件的绝对路径（没有 notify 段时为 null） */
  sourcePath: string | null;
}

/** 一条要发给渠道的消息（AC-03：内容来自 core/pending，不另写一份）。 */
export interface NotifyMessage {
  eventType: string;
  slice: string;
  ts: string;
  /** 类别标签（待签字 / 停机待处理 / 拉闸 / …） */
  label: string;
  title: string;
  prepare: string;
  action: string;
  reason: string;
}

// 驾驶舱 token 暴露风险的纯判定（ADR-109 决策二 / req-1797337970621）
//
// 形态：`src/adapters/web/` —— 适配器层（C2/C6：不 import `core/` 以外的层，
// 不 import `cli/`）。
//
// ── 这个模块回答什么 ──────────────────────────────────────────────────
//
// `zelto web` 默认只绑 `127.0.0.1`。显式 `--host 0.0.0.0`（或任何非回环地址）
// 之后，同一网络内的任何设备都能 `GET /` 读到会话 token，进而替人
// 签字 / 拉闸 / 开跑。本模块把「这次绑定是否暴露 token」变成一个
// **确定性的纯事实**，供启动守卫与 `doctor` 共用同一份结论。
//
// ── 为什么是纯函数 ────────────────────────────────────────────────────
//
// 同一输入必须得到同一结论（C3 的精神：判定只读输入、纯计算）。
// 无 I/O、无网络、无时间、无随机 —— 调用它不会改变任何状态，
// 才能在启动前、诊断时、测试里三处得到一致答案。
//
// ── 回环判定不在这里重写 ──────────────────────────────────────────────
//
// 复用 `server.ts` 的 `isLoopbackHost`（唯一真源）：
// 两处各写一份正则必然分叉，而分叉的两端一个说「安全」一个说「暴露」——
// 正是最危险的那种不一致。

import { isLoopbackHost } from './server.js';

/** 风险等级：`none` = 无 token 暴露风险；`risk` = 有暴露风险。 */
export type TokenExposureLevel = 'none' | 'risk';

/** token 暴露风险的判定结论（启动守卫与 doctor 共用的事实结构）。 */
export interface TokenExposureAssessment {
  /** 风险等级（`none` / `risk`） */
  level: TokenExposureLevel;
  /** 是否暴露 —— `level === 'risk'` 的布尔形态，方便调用方直接分支 */
  exposed: boolean;
  /** 原始输入（原样带回，便于日志与诊断） */
  host: string;
  /** 判定依据（人可读；无风险时说明为什么安全） */
  reason: string;
  /** 缓解提示（有风险时非空；无风险时为空串） */
  mitigation: string;
}

/**
 * 有风险时的统一缓解提示。
 *
 * 两个办法都指向**同一件事**：让 token 回到「只有本机能拿到」。
 * 文案里必须同时出现「回环」与 `--host` 这两个关键词，
 * 因为守卫横幅和 doctor 报告的读者是两种人：
 * - 知道自己在配绑定面的人 → 看到 `--host` 知道「去掉它就行」；
 * - 不知道 token 在哪的人 → 看到「回环」知道「只绑本机」。
 */
const MITIGATION =
  '请确认你信任当前网络（VPN / 内网隔离）；不需要外部访问时去掉 --host，只绑回环地址（127.0.0.1）。';

/**
 * 判定一个绑定地址是否会暴露会话 token。
 *
 * 规则：
 * - **回环**（`isLoopbackHost` 为真）→ 无风险；
 * - **非回环** → 有风险；
 * - **空串 / 空白** → 有风险（fail closed）。
 *
 * 为什么空串按风险处理：空地址**证明不了**是回环。
 * 「证明不了」不等于「安全」—— 判成无风险就是在没有证据时给了一个
 * 肯定的安全结论。调用方拿到 `risk` 最多多打印一条提示；
 * 拿到 `none` 则可能把 token 暴露出去而无人知晓。
 *
 * @param host 绑定地址（`zelto web --host` 的值，或配置里的等价字段）
 */
export function assessTokenExposure(host: string): TokenExposureAssessment {
  const trimmed = host.trim();

  // ── 空串 / 空白：fail closed ──────────────────────────────────────
  if (trimmed === '') {
    return {
      level: 'risk',
      exposed: true,
      host,
      reason: '绑定地址为空或空白：无法证明是本机回环，按暴露风险处理（fail closed）。',
      mitigation: MITIGATION,
    };
  }

  // ── 回环：无风险（判定复用 server.ts 的唯一真源）──────────────────
  if (isLoopbackHost(trimmed)) {
    return {
      level: 'none',
      exposed: false,
      host,
      reason: `绑定在回环地址（${trimmed}）：只有本机可连，token 不暴露给同网设备。`,
      mitigation: '',
    };
  }

  // ── 非回环：有风险 ────────────────────────────────────────────────
  return {
    level: 'risk',
    exposed: true,
    host,
    reason: `绑定在非回环地址（${trimmed}）：同一网络内的任何设备都能 GET / 读到会话 token。`,
    mitigation: MITIGATION,
  };
}

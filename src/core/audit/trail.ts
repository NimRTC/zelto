// Audit trail — generates human-readable audit from event streams
// C4: every action writes append-only events — audit reads them

import type { EventEnvelope, EventStream, EventType } from '../events/stream.js';

export interface AuditEntry {
  seq: number;
  timestamp: string;
  sliceId: string;
  eventType: string;
  actor: string;
  summary: string;
  details: Record<string, unknown>;
}

export interface AuditReport {
  generatedAt: string;
  sliceId: string;
  entries: AuditEntry[];
  totalEvents: number;
}

/**
 * 每种事件类型的专属摘要。
 *
 * 键类型是 `Record<EventType, ...>` 而不是 `Record<string, ...>` ——
 * 这让「每种事件都要有人话摘要」成为**编译期**约束：
 * `EVENT_TYPES` 里加一个事件而这里没写摘要，`tsc` 直接报错。
 * 以前这里是 `Record<string, ...>`，摘要表与事件集合之间没有任何强制关系，
 * 于是新事件会静默退化成 `Event: <type>` —— 审计报告读起来像日志而不像审计。
 */
const EVENT_SUMMARIES: Record<EventType, (e: EventEnvelope) => string> = {
  'slice.state.changed': (e) =>
    `State changed: ${String(e.payload?.from ?? '?')} → ${String(e.payload?.to ?? '?')}`,
  'slice.baseline_registered': (e) =>
    `Baseline registered: ${String(e.payload?.module ?? '?')} (${String(
      e.payload?.fileCount ?? 0,
    )} file(s)) — ${String(e.payload?.reason ?? '现状登记')}`,
  'slice.drift_detected': (e) => `Drift detected: ${String(e.payload?.reason ?? 'unknown reason')}`,
  'slice.hotfix': (e) =>
    `Hotfix applied (gate skipped, auto-approved) in ${String(e.payload?.elapsed ?? '?')}s: ${String(e.payload?.note ?? '')}`,
  'slice.ownership_declared': (e) =>
    `Ownership declared: ${String(e.payload?.category ?? '?')} -> ${String(e.payload?.branch ?? '?')} (${String(e.payload?.reason ?? '')})`,
  'project.policy_migrated': (e) => {
    const migrations = Array.isArray(e.payload?.migrations)
      ? (e.payload.migrations as Array<Record<string, unknown>>)
      : [];
    const files = migrations.map((m) => String(m.file ?? '?')).join(', ');
    return `Policy migrated (${migrations.length} file(s)): ${files || '?'}`;
  },
  'spec.drafted': () => 'Spec drafted',
  'spec.checked': () => 'Spec checked',
  'spec.writeset.changed': (e) => {
    // payload.from / payload.to 是**字符串数组** —— 但 payload 是
    // `Record<string, unknown>`，运行时可能拿到任何东西。
    // 直接 `.join()` 会在拿到非数组时抛异常，
    // 而**审计摘要不该让审计本身崩掉**（崩了就看不到其它事件的摘要）。
    const toList = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)) : []);
    const from = toList(e.payload?.from);
    const to = toList(e.payload?.to);
    const reason = String(e.payload?.reason ?? 'refreeze');
    return `Write-set changed (${reason}): ${from.join(', ') || '(empty)'} -> ${to.join(', ') || '(empty)'}`;
  },
  'spec.frozen': () => 'Spec frozen',
  'boundary.rehashed': (e) =>
    `Boundary rehashed (ADR-153 migration): ${String(e.payload?.reason ?? '')}`,
  // ADR-159：重锚 = 人确认「今天的验收内容就是批准过的验收标准」。
  // 摘要里要把**旧值**与**理由**都打出来 —— 只说「重锚了」的话，
  // 事后无法回答「重锚前是什么样」与「凭什么重锚」。
  'acceptance.reanchored': (e) =>
    `Acceptance digest re-anchored: ${String(e.payload?.previous ?? '(none)')} -> ` +
    `${String(e.payload?.current ?? '(none)')}` +
    (e.payload?.reason ? ` (reason: ${String(e.payload.reason)})` : ''),
  'clarify.question': (e) => `Question asked: ${String(e.payload?.text ?? '')}`,
  'clarify.answer': (e) => `Question answered: ${String(e.payload?.answer ?? '')}`,
  'run.started': () => 'Run started',
  'run.resumed': () => 'Run resumed',
  'run.stalled': (e) =>
    `Run stalled: ${String(e.payload?.class ?? '')} - ${String(e.payload?.summary ?? '')}`,
  'run.finished': () => 'Run finished',
  'run.aborted': () => 'Run aborted',
  'policy.decision': (e) =>
    `Policy decision: ${String(e.payload?.decision ?? '')} for ${String(e.payload?.path ?? '')}`,
  'policy.anchor_mismatch': () => 'Policy anchor mismatch detected',
  'policy.violation': (e) =>
    `Policy violation (${String(e.payload?.kind ?? 'unknown')}): ${
      e.payload?.error
        ? String(e.payload.error)
        : `${String(Array.isArray(e.payload?.violations) ? (e.payload.violations as string[]).length : 0)} write(s) outside the write-set`
    }${
      Array.isArray(e.payload?.tampered) && (e.payload.tampered as unknown[]).length > 0
        ? `, ${String((e.payload.tampered as unknown[]).length)} managed file(s) tampered`
        : ''
    }`,
  'reservation.acquired': (e) =>
    `Write reservation acquired for ${String(e.payload?.writes ? (e.payload.writes as string[]).join(', ') : '')}`,
  'reservation.released': (e) =>
    `Write reservation released for ${String(e.payload?.writes ? (e.payload.writes as string[]).join(', ') : '')}`,
  'gate.executed': (e) => `Gate executed: ${String(e.payload?.commandCount ?? '?')} commands`,
  'gate.result': (e) =>
    `Gate result: ${String(e.payload?.passed ? 'PASSED' : 'FAILED')} (${String(e.payload?.totalDurationMs ?? '?')}ms)`,
  'gate.retry': (e) =>
    `Gate retry #${String(e.payload?.attempt ?? '?')} for ${String(e.payload?.command ?? '')}`,
  'stall.classified': (e) => `Stall classified: ${String(e.payload?.class ?? '')}`,
  'question.raised': (e) =>
    `Question raised (${String(e.payload?.type ?? '?')}): ${String(e.payload?.question ?? '')}`,
  'question.answered': (e) => `Question answered: ${String(e.payload?.answer ?? '')}`,
  'budget.spent': (e) => `Budget spent: $${String(e.payload?.amount ?? '0')}`,
  'llm.called': (e) =>
    `LLM called: ${String(e.payload?.model ?? '')} (${String(e.payload?.tokens ?? '?')} tokens)`,
  'queue.enqueued': () => 'Slice enqueued',
  'queue.dequeued': () => 'Slice dequeued',
  'sign.requested': (e) => `Sign requested by ${String(e.payload?.requestedBy ?? '')}`,
  'sign.approved': () => 'Sign approved',
  'sign.rejected': () => 'Sign rejected',
  'sign.revoked': (e) =>
    `Sign revoked by ${String(e.payload?.revokedBy ?? '?')}: ${String(e.payload?.reason ?? '')}`,
  'batch.halted': (e) =>
    `Batch halted (${String(e.payload?.stage ?? 'running')}): ${String(e.payload?.reason ?? '')}`,
  'batch.resumed': (e) =>
    `Batch resumed${e.payload?.resumedFrom ? ` from ${String(e.payload.resumedFrom)}` : ''}: ${String(
      Array.isArray(e.payload?.slices) ? (e.payload.slices as string[]).join(', ') : '',
    )}`,
  'merge.completed': () => 'Merge completed',
  'merge.planned': (e) =>
    `Merge planned: ${String(e.payload?.strategy ?? '?')} for ${String(Array.isArray(e.payload?.slices) ? (e.payload.slices as string[]).join(', ') : '?')} slices`,
  'merge.phase_complete': (e) =>
    `Merge phase ${String(e.payload?.phase ?? '?')} complete: ${String(Array.isArray(e.payload?.slices) ? (e.payload.slices as string[]).join(', ') : '?')}`,
  'merge.conflict': (e) =>
    `Merge conflict${
      e.payload?.detectedBy === 'merge-tree' ? ' (detected by merge-tree preview)' : ''
    }: ${String(Array.isArray(e.payload?.files) ? (e.payload.files as string[]).join(', ') : '?')}`,
  // ADR-158：拒绝的摘要 —— 要看得出**码**与**谁该动手**，
  // 否则事后翻事件流只知道「没合上」，不知道卡在哪。
  'merge.refused': (e) =>
    `Merge refused (${String(e.payload?.code ?? '?')}, actor=${String(e.payload?.actor ?? '?')}): ${String(e.payload?.message ?? '')}`,
  'sched.admitted': () => 'Scheduled: admitted',
  'sched.blocked': (e) =>
    `Scheduled: blocked by ${String(Array.isArray(e.payload?.blockedBy) ? (e.payload.blockedBy as string[]).join(', ') : '?')}`,
  'merge.stale_base': (e) =>
    `Merge: base drifted${e.payload?.target ? ` (target ${String(e.payload.target)})` : ''} — falling back to a merge commit`,
  'worktree.created': (e) =>
    `Worktree created: ${String(e.payload?.path ?? '')} (branch ${String(e.payload?.branch ?? '')})`,
  'worktree.removed': (e) => `Worktree removed: ${String(e.payload?.path ?? '')}`,
  'worktree.base_resolved': (e) =>
    `Worktree base resolved: ${String(e.payload?.source ?? '?')}${
      e.payload?.version ? ` (version ${String(e.payload.version)})` : ''
    }${e.payload?.note ? ` — ${String(e.payload.note)}` : ''}`,
  'coord.dep_added': (e) =>
    `Dependency added: ${String(e.payload?.sliceId ?? '')} → ${String(Array.isArray(e.payload?.dependsOn) ? (e.payload.dependsOn as string[]).join(', ') : '')} (phase ${String(e.payload?.phase ?? '?')})`,
  'coord.phase_ready': (e) =>
    `Phase ${String(e.payload?.phase ?? '?')} ready: ${String(
      Array.isArray(e.payload?.slices)
        ? (e.payload.slices as string[]).join(', ')
        : Array.isArray(e.payload?.sliceIds)
          ? (e.payload.sliceIds as string[]).join(', ')
          : '',
    )}`,
  'coord.phase_complete': (e) => `Phase ${String(e.payload?.phase ?? '?')} complete`,
  'coord.cycle_detected': (e) =>
    `Cycle detected: ${String(Array.isArray(e.payload?.cycle) ? (e.payload.cycle as string[]).join(' → ') : '')}`,
  'artifact.conflict_detected': (e) =>
    `Artifact conflict: ${String(e.payload?.count ?? '?')} conflict(s) found`,
  'version.accepted': (e) =>
    `Version ${String(e.payload?.version ?? '?')} accepted — version-level acceptance passed`,
  'version.delivered': (e) =>
    `Version ${String(e.payload?.version ?? '?')} delivered — slices: ${String(
      Array.isArray(e.payload?.slices) ? (e.payload.slices as string[]).join(', ') : '',
    )}`,
  'version.adopted': (e) =>
    `Version ${String(e.payload?.version ?? '?')} adopted — version branch "${String(
      e.payload?.branch ?? '?',
    )}" created at base ${String(e.payload?.baseCommit ?? '?').slice(0, 8)} (ADR-056 migration)`,
  'version.integrated': (e) =>
    `Version ${String(e.payload?.version ?? '?')} integrated — all slices merged into ${String(
      e.payload?.target ?? '?',
    )} (ADR-073)`,
  'draft.created': (e) =>
    `Draft created: ${String(e.payload?.kind ?? '?')} "${String(e.payload?.title ?? '')}" (${String(e.payload?.id ?? '?')})`,
  'draft.revised': (e) =>
    `Draft revised: ${String(e.payload?.kind ?? '?')} "${String(e.payload?.title ?? '')}"${
      e.payload?.addedVersion ? ` — added version ${String(e.payload.addedVersion)}` : ''
    }${e.payload?.feedback ? ` — feedback: ${String(e.payload.feedback)}` : ''}`,
  'draft.confirmed': (e) =>
    `Draft confirmed by human: ${String(e.payload?.kind ?? '?')} "${String(e.payload?.title ?? '')}"${
      Array.isArray(e.payload?.versions) && (e.payload.versions as string[]).length > 0
        ? ` — versions: ${(e.payload.versions as string[]).join(', ')}`
        : ''
    }`,
  // ADR-146 决策五：作废是人做的决定 —— 审计里要能看出**为什么**。
  'draft.discarded': (e) =>
    `Draft discarded by human: ${String(e.payload?.kind ?? '?')} "${String(e.payload?.title ?? '')}"${
      e.payload?.reason ? ` — reason: ${String(e.payload.reason)}` : ''
    }`,
  'contract.evolution_checked': (e) =>
    `Contract evolution checked — ${String(e.payload?.contracts ?? 0)} contract(s), ${String(e.payload?.breaking ?? 0)} breaking`,
  'contract.baseline_updated': (e) =>
    `Contract baseline updated by human — ${String(
      Array.isArray(e.payload?.contracts) ? (e.payload.contracts as string[]).join(', ') : '',
    )}`,
  // v2-contract-evolution：破坏性契约变化的留痕 —— 摘要里要点名「几处破坏、
  // 涉及哪些路径」，否则事后翻审计只看到「有破坏」，看不到破坏在哪。
  'contract.breaking': (e) => {
    const changes = Array.isArray(e.payload?.changes) ? (e.payload.changes as unknown[]) : [];
    const paths = changes
      .map((c) =>
        c && typeof c === 'object' ? String((c as { path?: unknown }).path ?? '?') : '?',
      )
      .slice(0, 5)
      .join(', ');
    return (
      `Contract breaking changes detected — ${String(e.payload?.count ?? changes.length)} breaking` +
      (paths ? ` (${paths}${changes.length > 5 ? ', …' : ''})` : '')
    );
  },
  'version.regression_recorded': (e) =>
    `Regression baseline recorded for version ${String(e.payload?.version ?? '?')} — ${String(e.payload?.tests ?? 0)} test(s)`,
  'version.regression_detected': (e) =>
    `Regression detected in version ${String(e.payload?.version ?? '?')} — ${String(e.payload?.regressed ?? 0)} broken, ${String(
      e.payload?.degraded ?? 0,
    )} degraded, ${String(e.payload?.missing ?? 0)} missing`,
  'spec.conformance_checked': (e) =>
    `Spec conformance checked — ${String(e.payload?.requirements ?? 0)} requirement(s): ${String(
      e.payload?.implemented ?? 0,
    )} implemented, ${String(e.payload?.missing ?? 0)} missing, ${String(e.payload?.unknown ?? 0)} undetermined`,
  'glossary.updated': (e) =>
    `Glossary updated by human — ${String(e.payload?.action ?? '?')} "${String(e.payload?.term ?? '')}" (${String(
      e.payload?.totalTerms ?? 0,
    )} term(s))`,
  'glossary.usage_checked': (e) =>
    `Glossary usage checked — ${String(e.payload?.specs ?? 0)} spec(s), ${String(
      e.payload?.unknownTerms ?? 0,
    )} candidate term(s) outside the glossary`,
  // ADR-094：人类门的退回两档 —— 意见原文要出现在摘要里，
  // 否则「人说了什么」在审计报告里查不到（审计是给人看的）。
  'sign.revised': (e) =>
    `Sign sent back for rework by ${String(e.payload?.decidedBy ?? e.actor ?? 'human')}: ${String(
      e.payload?.comment ?? '',
    )}`,
  'sign.returned': (e) =>
    `Sign returned upstream by ${String(e.payload?.decidedBy ?? e.actor ?? 'human')}: ${String(
      e.payload?.comment ?? '',
    )}`,
  // ADR-094 D-19：签字与切片状态对不上 —— 这是**不一致**，必须可见。
  'sign.state_mismatch': (e) =>
    `⚠️ Sign state mismatch — slice is ${String(e.payload?.sliceState ?? '?')} ` +
    `(expected ${String(e.payload?.expected ?? '?')}); the approval did not change the slice state`,
  'forge.pr_opened': (e) =>
    `PR opened: ${String(e.payload?.url ?? e.payload?.number ?? '?')} (base ${String(
      e.payload?.base ?? '?',
    )}, head ${String(e.payload?.head ?? '?')})`,
  // ADR-148：追认 —— 摘要里必须说清「这是补记，不是验收」。
  //
  // 摘要措辞刻意**不含**「验收通过 / gate passed」——
  // 审计读这份摘要时若看到「验收通过」，会以为这片验过（而它没有）。
  'slice.retrospected': (e) =>
    `Slice retrospectively closed (${String(e.payload?.previousState ?? '?')} → completed) — ` +
    `artifacts verified on "${String(e.payload?.target ?? '?')}" (${String(
      Array.isArray(e.payload?.satisfied) ? (e.payload.satisfied as string[]).length : 0,
    )} path(s)); reason: ${String(e.payload?.reason ?? '')}`,
  // ADR-175：复盘 —— 摘要里要能看出「几条建议、基于哪份事实摘要」。
  // 只说「生成了一份复盘」的话，事后无法回答「当时算出了什么」。
  'debrief.generated': (e) => {
    const scope = e.payload?.scope as { kind?: unknown; id?: unknown; label?: unknown } | undefined;
    const scopeText =
      scope?.kind === 'slice'
        ? `slice ${String(scope.id ?? '?')}`
        : scope?.kind === 'version'
          ? `version ${String(scope.label ?? '?')}`
          : scope?.kind === 'plan'
            ? `plan ${String(scope.id ?? '?')}`
            : 'unknown scope';
    return (
      `Debrief generated (${scopeText}) — ${String(e.payload?.insightCount ?? 0)} insight(s), ` +
      `${String(e.payload?.sliceCount ?? 0)} slice(s), digest ${String(e.payload?.factsDigest ?? '?')}`
    );
  },
  // 采纳摘要里必须点名**写到哪**（writtenTo）—— 只说「采纳了 N 条」，
  // 事后查不到「那条建议到底改了什么」（D4 的证据四要素在落点这一侧的对偶）。
  'debrief.accepted': (e) => {
    const ids = Array.isArray(e.payload?.insightIds) ? (e.payload.insightIds as string[]) : [];
    const targets = Array.isArray(e.payload?.targets) ? (e.payload.targets as string[]) : [];
    const writtenTo = Array.isArray(e.payload?.writtenTo) ? (e.payload.writtenTo as string[]) : [];
    return (
      `Debrief accepted by human — ${ids.length} insight(s)` +
      (targets.length > 0 ? ` [${targets.join(', ')}]` : '') +
      (writtenTo.length > 0 ? ` → ${writtenTo.join(', ')}` : '')
    );
  },
  // 拒绝摘要里必须带**理由**（D6）—— 不带理由的话，下次看到同一个形状
  // 只知道「拒过」，不知道「凭什么拒」。
  'debrief.rejected': (e) => {
    const ids = Array.isArray(e.payload?.insightIds) ? (e.payload.insightIds as string[]) : [];
    return `Debrief rejected by human — ${ids.length} insight(s); reason: ${String(e.payload?.reason ?? '')}`;
  },
  // ADR-187：自进化闭环的五种摘要（事实复述，不替事件下结论）
  'evolve.scanned': (e) =>
    `Evolve scanned — ${String(e.payload?.candidateCount ?? 0)} candidate(s), ` +
    `sources ${String(e.payload?.sources ?? '?')}, backlog ${String(e.payload?.backlogDigest ?? '?')}`,
  'evolve.candidate_approved': (e) =>
    `Evolve approved candidate ${String(e.payload?.id ?? '?')} ` +
    `by ${String(e.payload?.approvedBy ?? '?')}, specHash ${String(e.payload?.specHash ?? '?')}`,
  'evolve.spec_drift': (e) =>
    `Evolve spec drift for ${String(e.payload?.id ?? '?')} — ` +
    `expected ${String(e.payload?.expectedHash ?? '?')}, actual ${String(e.payload?.actualHash ?? '?')}`,
  'evolve.run_planned': (e) =>
    `Evolve run planned ${String(e.payload?.date ?? '?')} — ` +
    `${String(e.payload?.sliceIds ?? '?')} in ${String(e.payload?.worktree ?? '?')}`,
  'evolve.run_finished': (e) =>
    `Evolve run finished ${String(e.payload?.date ?? '?')} — ` +
    `signRequested ${String(e.payload?.signRequested ?? 0)}, ` +
    `gateFailed ${String(e.payload?.gateFailed ?? 0)}, skipped ${String(e.payload?.skipped ?? 0)}`,
  'lease.reclaimed': (e) =>
    `Lease reclaimed ${String(e.payload?.key ?? '?')} (${String(e.payload?.kind ?? '?')}) ` +
    `by ${String(e.payload?.by ?? '?')} — ${String(e.payload?.reason ?? '?')}`,
  'rebind.created': (e) =>
    `Rebind created for ${String(e.payload?.sliceId ?? '?')} → ${String(e.payload?.to ?? '?')} ` +
    `(${String(e.payload?.reason ?? '?')})`,
  'rebind.consumed': (e) =>
    `Rebind consumed for ${String(e.payload?.sliceId ?? '?')} → ${String(e.payload?.to ?? '?')} ` +
    `by run ${String(e.payload?.runId ?? '?')}`,
  'handoff.generated': (e) =>
    `Handoff generated for ${String(e.payload?.sliceId ?? '?')} ` +
    `(${String(e.payload?.lines ?? '?')} lines, to ${String(e.payload?.to ?? '—')})`,
};

/**
 * 把一个事件压成一句人话摘要。
 *
 * **为什么单独导出**（而不是留在 `AuditTrail.forSlice` 里）：
 * 状态投影（`core/projection/`）也要给人看最近 N 条事件。
 * 两份摘要实现迟早漂移 —— 而漂移的表现是「审计里说 A、投影里说 B」，
 * 同一件事两种说法，人不知道该信哪个。
 *
 * 认不出的事件类型**照实说「认不出」**，不崩、也不假装无事发生：
 * 事件文件可能由别的版本的 zelto 写过。
 */
export function summarizeEvent(e: EventEnvelope): string {
  const summarizer = (EVENT_SUMMARIES as Partial<Record<EventType, (e: EventEnvelope) => string>>)[
    e.type
  ];
  return summarizer ? summarizer(e) : `Event: ${e.type}`;
}

export class AuditTrail {
  private readonly events: EventStream;

  constructor(events: EventStream) {
    this.events = events;
  }

  /**
   * Generate audit trail for a single slice.
   */
  async forSlice(sliceId: string): Promise<AuditReport> {
    const raw = await this.events.read(sliceId);
    const entries: AuditEntry[] = [];

    for (const evt of raw) {
      // 兜底仍要留：事件文件是落盘的历史，可能由**别的版本**的 zelto 写的
      // （本仓降级、或者文件被外部工具追加过）。类型上 evt.type 一定是
      // EventType，但运行时不能假设 —— 读不懂就照实说「读不懂」，
      // 而不是崩掉或假装无事发生。
      const summary = summarizeEvent(evt);

      entries.push({
        seq: evt.runSeq,
        timestamp: evt.ts,
        sliceId: evt.slice,
        eventType: evt.type,
        actor: evt.actor,
        summary,
        details: evt.payload,
      });
    }

    return {
      generatedAt: new Date().toISOString(),
      sliceId,
      entries,
      totalEvents: raw.length,
    };
  }

  /**
   * Generate a human-readable text report.
   */
  async toText(sliceId: string): Promise<string> {
    const report = await this.forSlice(sliceId);
    const lines: string[] = [];

    lines.push(`Audit Trail: ${report.sliceId}`);
    lines.push(`Generated: ${report.generatedAt}`);
    lines.push(`Total events: ${report.totalEvents}`);
    lines.push('');

    for (const entry of report.entries) {
      const time = entry.timestamp.slice(11, 19); // HH:MM:SS
      lines.push(`  ${time}  [${entry.eventType.padEnd(22)}] ${entry.summary}`);
    }

    return lines.join('\n');
  }

  /**
   * Get the latest event of a given type for a slice.
   */
  async latestEvent(sliceId: string, eventType: string): Promise<EventEnvelope | null> {
    const raw = await this.events.read(sliceId);
    const matched = raw.filter((e) => e.type === eventType);
    return matched.length > 0 ? matched[matched.length - 1] : null;
  }
}

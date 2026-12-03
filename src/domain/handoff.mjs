import { buildCorrelation } from "./correlation.mjs";

/**
 * 生成交接简报。接手医生看到的每一项都带来源属性：
 * - 自己确认过的 vs 前序人员的二手摘要（永远不能当成亲自观察）；
 * - 可依赖的观测组合 vs 只能作背景的材料；
 * - 复测请求与患者动作的当前去向；
 * - 交接中到达的高风险读数，及其对既有处置的影响。
 */
export function buildHandoverBrief(session, options = {}) {
  const view = session.getView();
  const correlation = buildCorrelation(view, options);
  const currentOwner = view.owner;
  const latestHandoff = [...view.handoffs].reverse().find((h) => h.status === "accepted") ?? null;

  const tenureRanges = buildTenureRanges(view);
  const materials = annotateProvenance(view, tenureRanges);

  const pendingActions = view.requests
    .filter((r) => r.status === "requested" || r.status === "in_progress")
    .map((r) => {
      const candidates = r.candidateMaterialIds
        .map((id) => view.materials.find((m) => m.materialId === id))
        .filter(Boolean)
        .map((m) => ({
          materialId: m.materialId,
          metric: m.payload?.metric ?? null,
          value: m.payload?.value ?? null,
          grade: m.grade,
          observedAtMs: m.observedAtMs,
          receivedAtMs: m.receivedAtMs,
          buffered: Boolean(m.buffered),
        }));
      const usableCandidate = candidates.find((c) => c.grade !== "unusable");
      return {
        requestId: r.requestId,
        metric: r.metric,
        modality: r.modality,
        reason: r.reason,
        priority: r.priority,
        requestedBy: r.requestedBy,
        ownerActorId: r.ownerActorId,
        status: r.status,
        sourceAlertId: r.sourceAlertId,
        candidates,
        recommendation: usableCandidate
          ? "网络恢复后已有合格复测材料，医生确认即可，无需患者无条件重做"
          : "尚无合格材料，需要患者继续完成该检查",
      };
    });

  const priorConclusions = view.notes.map((n) => ({
    noteId: n.noteId,
    by: n.actorId,
    atLog: n.atLog,
    text: n.text,
    disposition: n.disposition,
    superseded: n.superseded,
    supersededByAlert: n.supersededByAlert,
    basis: n.basisMaterialIds.map((id) => {
      const material = materials.find((m) => m.materialId === id);
      return {
        materialId: id,
        provenance: material?.provenance ?? "unknown",
        grade: material?.grade ?? null,
      };
    }),
    provenance: n.actorId === currentOwner ? "self_recorded" : "secondhand_summary",
    provenanceLabel:
      n.actorId === currentOwner
        ? "本接诊方记录"
        : `前序接诊方 ${n.actorId} 的二手摘要，接手方未亲自观察`,
  }));

  const confirmable = [];
  const mustRecheck = [];
  for (const material of materials) {
    const entry = {
      materialId: material.materialId,
      kind: material.kind,
      deviceId: material.deviceId,
      scopeId: material.scopeId,
      grade: material.grade,
      provenance: material.provenance,
      observedAtMs: material.observedAtMs,
      buffered: Boolean(material.buffered),
    };
    if (material.grade === "unusable" || material.clinicianMark?.mark === "exclude") {
      mustRecheck.push({ ...entry, reason: "材料不可用或已被排除" });
    } else if (material.grade === "degraded") {
      mustRecheck.push({ ...entry, reason: "质量降级，模态可信度不足" });
    } else if (material.provenance === "secondhand") {
      confirmable.push({
        ...entry,
        reason: "前序观察，接手医生可复核后确认；确认前不得视为亲自观察",
      });
    } else {
      confirmable.push({ ...entry, reason: "可直接复核确认" });
    }
  }

  const openAlerts = view.alerts
    .filter((a) => a.status === "open")
    .map((a) => ({
      ...a,
      arrivedDuringHandoff: a.duringHandoff,
      material: view.materials.find((m) => m.materialId === a.materialId)
        ? serializeAlertMaterial(view.materials.find((m) => m.materialId === a.materialId))
        : null,
    }));

  return {
    sessionId: view.sessionId,
    generatedFor: currentOwner,
    generatedAtLog: session.clock.now(),
    handoff: latestHandoff
      ? {
          handoffId: latestHandoff.handoffId,
          fromActorId: latestHandoff.fromActorId,
          toActorId: latestHandoff.toActorId,
          reason: latestHandoff.reason,
          summary: latestHandoff.summary,
          acceptedAtLog: latestHandoff.acceptedAtLog,
        }
      : null,
    currentStatus: view.status,
    dependableObservationBundles: correlation.dependableBundles.map((b) => ({
      bundleId: b.bundleId,
      scopeId: b.scopeId,
      sync: b.sync,
      syncLabel: b.syncLabel,
      captureWindow: b.captureWindow,
      modalities: b.modalities.map((m) => ({ kind: m.kind, trusted: m.trusted, reasons: m.reasons })),
      materialIds: b.materials.map((m) => m.materialId),
    })),
    bundles: correlation.bundles,
    singletons: correlation.singletons,
    backgroundOnly: correlation.background,
    excludedMaterials: correlation.excluded,
    warnings: correlation.warnings,
    pendingActions,
    priorConclusions,
    confirmable,
    mustRecheck,
    openHighRiskAlerts: openAlerts,
    transportGaps: view.gaps,
    scopeHistory: view.scopes.map((s) => ({
      scopeId: s.scopeId,
      reason: s.reason,
      openedAtRef: s.openedAtRef,
      closedAtRef: s.closedAtRef,
    })),
    auditEventCount: view.eventCount,
  };
}

/**
 * 接诊责任区间：ownershipGranted 事件划出每位接诊方在岗的参考时间窗。
 * 材料采集时刻落在谁的区间内，就是谁的亲历观察；其余都是二手材料。
 */
function buildTenureRanges(view) {
  const ranges = [];
  const accepted = view.handoffs.filter((h) => h.status === "accepted");
  let cursor = view.owner;
  const boundaries = [...accepted].sort((a, b) => a.acceptedAtLog - b.acceptedAtLog);
  if (boundaries.length === 0) {
    ranges.push({ actorId: cursor, from: -Infinity, to: Infinity });
    return ranges;
  }
  ranges.push({ actorId: boundaries[0].fromActorId, from: -Infinity, to: boundaries[0].acceptedAtLog });
  for (let i = 0; i < boundaries.length; i += 1) {
    const next = boundaries[i + 1];
    ranges.push({
      actorId: boundaries[i].toActorId,
      from: boundaries[i].acceptedAtLog,
      to: next ? next.acceptedAtLog : Infinity,
    });
  }
  return ranges;
}

function annotateProvenance(view, tenureRanges) {
  return view.materials.map((m) => {
    const owner = tenureRanges.find((r) => m.ingestLogTime >= r.from && m.ingestLogTime < r.to);
    const provenance = owner && owner.actorId === view.owner ? "self_observed" : "secondhand";
    return { ...m, provenance, observedByOwner: owner?.actorId ?? null };
  });
}

function serializeAlertMaterial(m) {
  return {
    materialId: m.materialId,
    metric: m.payload?.metric ?? null,
    value: m.payload?.value ?? null,
    grade: m.grade,
    observedAtMs: m.observedAtMs,
    receivedAtMs: m.receivedAtMs,
    buffered: Boolean(m.buffered),
    scopeId: m.scopeId,
  };
}

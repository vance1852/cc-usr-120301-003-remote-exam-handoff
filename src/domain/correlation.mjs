import { ClockRegistry } from "./clock.mjs";

/**
 * 关联引擎：把会话中的材料组织成医生可核对的观测组合。
 *
 * 规则：
 * 1. 只在同一观测范围（scope）内关联；换机/重配/重新展示天然切断跨范围关联。
 * 2. 关联依据是对齐后的采集窗口重叠（含时钟不确定度与可配置容差），
 *    到达时间 receivedAt 完全不参与——缓冲后补传的片段仍按真实采集时刻归位。
 * 3. unusable 材料与医生标记 exclude 的材料不进任何组合；
 *    医生标记 background 的材料降级为背景；
 *    degraded 材料可以进组合，但所在模态在组合内标记为不可信。
 * 4. 组合内所有两两关联都落在严格容差内才标 tight（可同时解释），
 *    否则标 loose（时间接近但需谨慎）；无法与任何材料关联的为 singleton，
 *    singleton 不得支撑跨模态结论（例如清晰画面不能让同时性未知的血氧变可信）。
 */
export function buildCorrelation(view, options = {}) {
  const alignToleranceMs = options.alignToleranceMs ?? 500;
  const looseToleranceMs = options.looseToleranceMs ?? 2_000;

  const scopeById = new Map(view.scopes.map((s) => [s.scopeId, s]));
  const all = view.materials.map((m) => ({ ...m }));

  const excluded = [];
  const background = [];
  const usable = [];
  for (const material of all) {
    const mark = material.clinicianMark?.mark;
    if (material.grade === "unusable" || mark === "exclude") {
      excluded.push(explainExcluded(material));
      continue;
    }
    if (mark === "background") {
      background.push(explainBackground(material, "医生标记为背景材料"));
      continue;
    }
    usable.push(material);
  }

  const bundles = [];
  const singletons = [];
  const warnings = [];

  for (const scope of view.scopes) {
    const inScope = usable.filter((m) => m.scopeId === scope.scopeId);
    if (inScope.length === 0) continue;

    // 并查集：采集窗口重叠（含容差）即并入同一组合
    const parent = new Map(inScope.map((m) => [m.materialId, m.materialId]));
    const find = (id) => {
      let root = id;
      while (parent.get(root) !== root) root = parent.get(root);
      let cur = id;
      while (parent.get(cur) !== root) {
        const next = parent.get(cur);
        parent.set(cur, root);
        cur = next;
      }
      return root;
    };
    const union = (a, b) => parent.set(find(a), find(b));

    for (let i = 0; i < inScope.length; i += 1) {
      for (let j = i + 1; j < inScope.length; j += 1) {
        const a = inScope[i];
        const b = inScope[j];
        if (ClockRegistry.overlaps(a.window, b.window, looseToleranceMs)) {
          union(a.materialId, b.materialId);
        }
      }
    }

    const groups = new Map();
    for (const material of inScope) {
      const root = find(material.materialId);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(material);
    }

    for (const members of groups.values()) {
      const ordered = members.sort((a, b) => a.window[0] - b.window[0]);
      if (ordered.length === 1) {
        singletons.push(buildSingleton(ordered[0], scope));
        continue;
      }
      const tight = everyPairTight(ordered, alignToleranceMs);
      const bundle = buildBundle(ordered, scope, tight ? "tight" : "loose");
      applyQualityWarnings(bundle, warnings);
      applyBufferedWarnings(bundle, warnings, view.gaps);
      bundles.push(bundle);
    }
  }

  // 没有落入任何 scope 的材料（例如 scope 建立前的孤儿消息）只能作背景
  for (const material of usable.filter((m) => !m.scopeId || !scopeById.has(m.scopeId))) {
    background.push(explainBackground(material, "材料不属于任何观测范围"));
  }

  // 非最新 scope 中未被医生标记、但属于历史范围的材料，默认提示为背景
  const latestOpen = [...view.scopes].reverse().find((s) => s.closedAtRef === null);
  const latestScopeId = latestOpen ? latestOpen.scopeId : view.scopes[view.scopes.length - 1]?.scopeId;
  for (const material of usable) {
    if (latestScopeId && material.scopeId && material.scopeId !== latestScopeId) {
      const alreadyBackground = background.some((b) => b.materialId === material.materialId);
      const inBundle = bundles.some((b) => b.materials.some((x) => x.materialId === material.materialId));
      if (!alreadyBackground && !inBundle) {
        background.push(explainBackground(material, "来自已关闭的历史观测范围"));
      }
    }
  }

  return {
    generatedForSession: view.sessionId,
    thresholds: { alignToleranceMs, looseToleranceMs },
    dependableBundles: bundles.filter((b) => b.trust.allModalitiesTrusted && b.sync === "tight"),
    bundles: bundles.sort((a, b) => a.captureWindow[0] - b.captureWindow[0]),
    singletons: singletons.sort((a, b) => a.captureWindow[0] - b.captureWindow[0]),
    background,
    excluded,
    warnings,
  };
}

function everyPairTight(members, alignToleranceMs) {
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      if (!ClockRegistry.overlaps(members[i].window, members[j].window, alignToleranceMs)) return false;
    }
  }
  return true;
}

function buildBundle(members, scope, sync) {
  const captureWindow = [
    Math.min(...members.map((m) => m.window[0])),
    Math.max(...members.map((m) => m.window[1])),
  ];
  const modalities = {};
  for (const m of members) {
    if (!modalities[m.kind]) {
      modalities[m.kind] = {
        kind: m.kind,
        deviceId: m.deviceId,
        deviceKind: m.deviceKind,
        trusted: true,
        reasons: [],
        materialIds: [],
      };
    }
    const slot = modalities[m.kind];
    slot.materialIds.push(m.materialId);
    if (m.grade === "degraded") {
      slot.trusted = false;
      slot.reasons.push(`材料 ${m.materialId} 质量降级（${m.qualityIssues.join("、") || "未注明"}）`);
    }
    if (m.buffered) {
      slot.reasons.push(`材料 ${m.materialId} 为弱网补传，采集时间保留但传输有延迟`);
    }
  }
  const modalityList = Object.values(modalities);
  const allModalitiesTrusted = modalityList.every((x) => x.trusted);
  return {
    bundleId: `bundle_${scope.scopeId}_${members.map((m) => m.materialId).join("_")}`,
    scopeId: scope.scopeId,
    scopeReason: scope.reason,
    sync,
    syncLabel: sync === "tight" ? "可同时解释" : "时间接近，需谨慎（loose）",
    captureWindow,
    modalities: modalityList,
    trust: {
      allModalitiesTrusted,
      trustLabel: allModalitiesTrusted ? "组合内各模态均可采信" : "部分模态不可信，禁止跨模态下结论",
    },
    materials: members.map(serializeMember),
    buffered: members.some((m) => m.buffered),
  };
}

function buildSingleton(material, scope) {
  return {
    materialId: material.materialId,
    scopeId: scope.scopeId,
    kind: material.kind,
    deviceId: material.deviceId,
    captureWindow: material.window,
    grade: material.grade,
    note: "孤立材料：没有可证明同时采集的其他模态，不能支撑跨模态结论",
    material: serializeMember(material),
  };
}

function applyQualityWarnings(bundle, warnings) {
  for (const modality of bundle.modalities) {
    if (!modality.trusted) {
      warnings.push({
        bundleId: bundle.bundleId,
        level: "warn",
        text: `组合 ${bundle.bundleId} 的 ${modality.kind} 模态不可信：${modality.reasons.join("；")}`,
      });
    }
  }
}

function applyBufferedWarnings(bundle, warnings, gaps) {
  for (const material of bundle.materials) {
    if (!material.buffered) continue;
    const gap = material.gapId ? gaps.find((g) => g.gapId === material.gapId) : null;
    warnings.push({
      bundleId: bundle.bundleId,
      level: "info",
      text:
        `材料 ${material.materialId} 采集于 ${new Date(material.window[0]).toISOString()}，` +
        `${material.buffered.delayMs}ms 后才到达（${gap ? `断网 ${gap.gapId}` : "弱网缓冲"}）；` +
        "关联按采集时间而非到达时间计算",
    });
  }
}

function explainExcluded(material) {
  return {
    materialId: material.materialId,
    deviceId: material.deviceId,
    kind: material.kind,
    reason: material.grade === "unusable" ? "质量不可用" : "医生排除",
    detail: material.qualityNote ?? material.clinicianMark?.reason ?? null,
  };
}

function explainBackground(material, reason) {
  return {
    materialId: material.materialId,
    deviceId: material.deviceId,
    kind: material.kind,
    scopeId: material.scopeId,
    reason,
  };
}

function serializeMember(m) {
  return {
    materialId: m.materialId,
    messageId: m.messageId,
    kind: m.kind,
    deviceId: m.deviceId,
    deviceKind: m.deviceKind,
    epoch: m.epoch,
    grade: m.grade,
    qualityIssues: m.qualityIssues,
    window: m.window,
    observedAtMs: m.observedAtMs,
    receivedAtMs: m.receivedAtMs,
    buffered: m.buffered,
    payload: m.payload,
    clinicianMark: m.clinicianMark,
    confirmedBy: m.confirmedBy,
  };
}

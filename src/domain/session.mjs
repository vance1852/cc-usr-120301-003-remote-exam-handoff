import { ClockRegistry } from "./clock.mjs";
import { EventLog } from "./event-log.mjs";
import { EpochMismatchError, StateError, ValidationError } from "./errors.mjs";
import { newId } from "./ids.mjs";
import { DEFAULT_RISK_RULES, evaluateReading } from "./risk-rules.mjs";

/**
 * 会话聚合根：患者端采集、实时观测、医生处置与交接的命令侧。
 *
 * 设计约束：
 * 1. 所有命令产生不可变事件，追加进审计日志；更正只能用新事件表达。
 * 2. 采集时间（observedAt，设备时钟）与到达时间（receivedAt，入口时钟）全程分开保存，
 *    关联判断只允许使用对齐后的采集时间；没有 observedAt 的消息直接拒绝，
 *    系统永远不会把 receivedAt 当作采集时间。
 * 3. 设备换机/重新配对/患者重新展示都会形成新的观测范围（scope），
 *    材料与 bundle 不允许跨 scope 关联。
 */
export class Session {
  static STATUS = Object.freeze({
    ACTIVE: "active",
    HANDOFF_PENDING: "handoff_pending",
    ENDED: "ended",
  });

  constructor(sessionId, clock, options = {}) {
    this.sessionId = sessionId;
    this.clock = clock;
    this.config = {
      looseToleranceMs: options.looseToleranceMs ?? 2_000,
      alignToleranceMs: options.alignToleranceMs ?? 500,
      riskRules: options.riskRules ?? DEFAULT_RISK_RULES,
    };
    this.log = new EventLog(clock);
    this.clocks = new ClockRegistry();
    this.state = {
      status: Session.STATUS.ACTIVE,
      owner: null,
      participants: new Map(),
      devices: new Map(),
      scopes: [],
      materials: new Map(),
      gaps: [],
      requests: new Map(),
      notes: [],
      alerts: [],
      handoffs: [],
      activeHandoff: null,
      endRecord: null,
    };
    this.log.append("sessionCreated", {
      sessionId,
      looseToleranceMs: this.config.looseToleranceMs,
      alignToleranceMs: this.config.alignToleranceMs,
    });
  }

  // ---------------------------------------------------------------- 内部工具

  _requireActive() {
    if (this.state.status === Session.STATUS.ENDED) {
      throw new StateError("会话已结束，不允许再变更", { sessionId: this.sessionId });
    }
  }

  _requireParticipant(actorId) {
    const actor = this.state.participants.get(actorId);
    if (!actor) throw new ValidationError("角色尚未加入会话", { actorId });
    return actor;
  }

  _requireDevice(deviceId) {
    const device = this.state.devices.get(deviceId);
    if (!device) throw new ValidationError("设备未配对到本会话", { deviceId });
    return device;
  }

  _isClinician(actorId) {
    const actor = this.state.participants.get(actorId);
    return Boolean(actor && actor.role !== "patient");
  }

  _activeScope() {
    return this.state.scopes.find((s) => s.closedAtRef === null) ?? null;
  }

  /** 按对齐后的采集参考时间定位材料所属观测范围。 */
  _scopeAtCapture(refMs) {
    const active = this._activeScope();
    if (active && active.openedAtRef <= refMs) return active;
    let latest = null;
    for (const scope of this.state.scopes) {
      const inside =
        scope.openedAtRef <= refMs && (scope.closedAtRef === null || refMs <= scope.closedAtRef);
      if (inside) return scope;
      if (scope.closedAtRef !== null && scope.openedAtRef <= refMs) latest = scope;
    }
    return latest;
  }

  // ---------------------------------------------------------------- 角色与会话

  join(actorId, role, label = actorId) {
    this._requireActive();
    if (!["patient", "ai_assistant", "clinician"].includes(role)) {
      throw new ValidationError("未知角色", { role });
    }
    if (this.state.participants.has(actorId)) {
      throw new ValidationError("角色已在会话中", { actorId });
    }
    const participant = { actorId, role, label, joinedAtLog: this.clock.now() };
    this.state.participants.set(actorId, participant);
    this.log.append("participantJoined", { actorId, role, label });
    if (role !== "patient" && this.state.owner === null) {
      this.state.owner = actorId;
      this.log.append("ownershipGranted", { actorId, reason: "首位接诊方" });
    }
    return participant;
  }

  end(actorId, reason) {
    this._requireActive();
    this._requireParticipant(actorId);
    if (!this._isClinician(actorId)) {
      throw new ValidationError("只有接诊方可以结束会话", { actorId });
    }
    const openScopes = this.state.scopes.filter((s) => s.closedAtRef === null).map((s) => s.scopeId);
    this.state.status = Session.STATUS.ENDED;
    this.state.endRecord = { endedBy: actorId, reason: reason ?? null, endedAtLog: this.clock.now() };
    this.log.append("sessionEnded", { actorId, reason: reason ?? null, openScopes });
    return this.state.endRecord;
  }

  // ---------------------------------------------------------------- 设备与时钟

  /**
   * 配对设备。replaceDeviceId 表示用新设备替换同类型旧设备（换机）。
   * 重新配对（同设备再次 pair）同样递增配对代次，并开启新观测范围。
   */
  pairDevice(input) {
    this._requireActive();
    const {
      deviceId,
      kind,
      actorId,
      clock: clockEntry = {},
      replaceDeviceId = null,
      label = deviceId,
    } = input;
    this._requireParticipant(actorId);
    if (!deviceId || !kind) throw new ValidationError("配对需要 deviceId 与 kind", input);

    const existing = this.state.devices.get(deviceId);
    const replaced = replaceDeviceId ? this._requireDevice(replaceDeviceId) : null;
    const pairing = existing?.pairing ? existing.pairing + 1 : 1;
    const epoch = input.epoch ?? `ep-${pairing}`;
    const registeredAtLog = this.clock.now();

    this.clocks.register(deviceId, clockEntry);
    const device = {
      deviceId,
      kind,
      label,
      epoch,
      pairing,
      pairedBy: actorId,
      pairedAtLog: registeredAtLog,
      clock: { ...clockEntry },
      replacedDeviceId: replaceDeviceId,
      status: "paired",
      lastSequence: null,
    };
    this.state.devices.set(deviceId, device);
    if (replaced) {
      replaced.status = "replaced";
      replaced.replacedBy = deviceId;
    }
    this.log.append("devicePaired", {
      deviceId,
      kind,
      epoch,
      pairing,
      actorId,
      replaceDeviceId,
      clock: { ...clockEntry },
    });

    // 外设换机/重新配对自动形成新的观测范围
    this._openScope(actorId, replaced ? "device_replaced" : "device_repaired", {
      deviceId,
      replacedDeviceId: replaceDeviceId,
      epoch,
    });
    return device;
  }

  /** 患者发起/重新开始展示：开启新观测范围。 */
  startObservation(actorId, reason = "patient_presenting", detail = {}) {
    this._requireActive();
    const actor = this._requireParticipant(actorId);
    if (actor.role !== "patient") throw new ValidationError("只有患者可以发起展示", { actorId });
    return this._openScope(actorId, reason, detail);
  }

  _openScope(actorId, reason, detail) {
    const current = this._activeScope();
    if (current) {
      current.closedAtRef = this.clock.now();
      current.closedBy = actorId;
      this.log.append("scopeClosed", {
        scopeId: current.scopeId,
        actorId,
        closedAtRef: current.closedAtRef,
      });
    }
    const scope = {
      scopeId: newId("scope"),
      reason,
      detail: { ...detail },
      openedAtRef: this.clock.now(),
      openedBy: actorId,
      closedAtRef: null,
      closedBy: null,
    };
    this.state.scopes.push(scope);
    this.log.append("scopeOpened", {
      scopeId: scope.scopeId,
      reason,
      detail: scope.detail,
      actorId,
      openedAtRef: scope.openedAtRef,
    });
    return scope;
  }

  // ---------------------------------------------------------------- 采集入口

  /**
   * 接收一条设备消息（视频/音频片段或外设读数）。
   *
   * 关键不变量：
   * - 必须显式提供 observedAt（设备采集时间）；系统从不以 receivedAt 顶替。
   * - 相同 messageId 重复到达只登记一次重传，不产生第二份事实。
   * - 设备代次不符直接拒绝（旧配对消息不能混入新范围）。
   * - buffered 片段保留原始采集时间，仅增加传输标记与断网区间。
   */
  ingest(envelope) {
    this._requireActive();
    const {
      envelopeId,
      messageId,
      deviceId,
      operation,
      reportedBy,
      observedAt,
      receivedAt = this.clock.now(),
      sequence = null,
      deviceEpoch = null,
      payload = {},
      quality = {},
      buffered = null,
      gapId = null,
    } = envelope;

    if (!envelopeId || !messageId || !deviceId || !operation || !reportedBy) {
      throw new ValidationError("消息标识字段不完整", { envelopeId, messageId, deviceId, operation });
    }
    if (observedAt === undefined || observedAt === null) {
      throw new ValidationError(
        "缺少设备采集时间 observedAt；系统不允许用到达时间伪装同步",
        { envelopeId },
      );
    }
    const observedAtMs = typeof observedAt === "number" ? observedAt : Date.parse(observedAt);
    if (!Number.isFinite(observedAtMs)) {
      throw new ValidationError("observedAt 无法解析", { envelopeId, observedAt });
    }
    const receivedAtMs = typeof receivedAt === "number" ? receivedAt : Date.parse(receivedAt);
    if (!Number.isFinite(receivedAtMs)) {
      throw new ValidationError("receivedAt 无法解析", { envelopeId, receivedAt });
    }
    this._requireParticipant(reportedBy);
    const device = this._requireDevice(deviceId);
    if (deviceEpoch && deviceEpoch !== device.epoch) {
      throw new EpochMismatchError("消息来自旧配对代次，需重新配对", {
        deviceId,
        messageEpoch: deviceEpoch,
        currentEpoch: device.epoch,
      });
    }

    // 重复传输：登记重传，不产生第二份事实
    const duplicate = this._findByMessageId(messageId, deviceId);
    if (duplicate) {
      duplicate.deliveries.push({ envelopeId, receivedAtMs });
      this.log.append("messageRedelivered", {
        envelopeId,
        messageId,
        deviceId,
        receivedAtMs,
        materialId: duplicate.materialId,
      });
      return { material: duplicate, redelivery: true };
    }

    // 序列号只在同一设备当前代际内作为缺号线索
    let sequenceGap = null;
    if (sequence !== null) {
      if (device.lastSequence !== null && sequence !== device.lastSequence + 1) {
        sequenceGap = { expected: device.lastSequence + 1, got: sequence };
      }
      device.lastSequence = sequence;
    }

    const kind = operationToMaterialKind(operation);
    const aligned =
      kind === "reading"
        ? this.clocks.align(deviceId, observedAtMs)
        : this.clocks.alignRange(deviceId, observedAtMs, envelope.observedEndAt ?? observedAtMs);
    const scope = this._scopeAtCapture(aligned.refMs ?? aligned.startRefMs);

    const grade = quality.grade ?? "good";
    if (!["good", "degraded", "unusable"].includes(grade)) {
      throw new ValidationError("质量等级非法", { grade });
    }

    const material = {
      materialId: newId("mat"),
      envelopeId,
      messageId,
      deviceId,
      deviceKind: device.kind,
      epoch: device.epoch,
      kind,
      operation,
      reportedBy,
      sequence,
      observedAtMs,
      observedEndAtMs: envelope.observedEndAt ?? observedAtMs,
      receivedAtMs,
      captureRef: kind === "reading" ? aligned : pickPoint(aligned),
      window: aligned.intervalMs,
      scopeId: scope ? scope.scopeId : null,
      grade,
      qualityIssues: quality.issues ?? [],
      qualityNote: quality.note ?? null,
      payload: { ...payload },
      buffered: buffered
        ? {
            bufferedAtMs: buffered.bufferedAtMs ?? receivedAtMs,
            flushedAtMs: buffered.flushedAtMs ?? receivedAtMs,
            outageId: buffered.outageId ?? null,
            delayMs: receivedAtMs - observedAtMs,
          }
        : null,
      gapId,
      sequenceGap,
      clinicianMark: null,
      confirmedBy: [],
      deliveries: [{ envelopeId, receivedAtMs }],
      ingestLogTime: this.clock.now(),
    };
    this.state.materials.set(material.materialId, material);

    if (sequenceGap) {
      this.log.append("sequenceGapDetected", {
        deviceId,
        materialId: material.materialId,
        ...sequenceGap,
      });
    }
    this.log.append("materialIngested", summarizeMaterial(material));
    if (material.buffered) {
      this.log.append("bufferedMaterialFlushed", {
        materialId: material.materialId,
        deviceId,
        observedAtMs,
        receivedAtMs,
        outageId: material.buffered.outageId,
        delayMs: material.buffered.delayMs,
      });
    }

    // 读数做高风险评估（只标记，不诊断）
    const risk = kind === "reading" ? evaluateReading(payload.metric, payload.value, this.config.riskRules) : null;
    if (risk) this._raiseAlert(material, risk);

    // 自动匹配未完成的复测请求（仅建议完成，不自动关闭人工判断）
    this._matchRetestRequests(material);
    return { material, redelivery: false };
  }

  _findByMessageId(messageId, deviceId) {
    for (const material of this.state.materials.values()) {
      if (material.messageId === messageId && material.deviceId === deviceId) return material;
    }
    return null;
  }

  _raiseAlert(material, risk) {
    const alert = {
      alertId: newId("alert"),
      materialId: material.materialId,
      scopeId: material.scopeId,
      metric: risk.metric,
      value: risk.value,
      severity: risk.severity,
      reason: risk.reason,
      ruleId: risk.ruleId,
      raisedAtLog: this.clock.now(),
      status: "open",
      duringHandoff: this.state.status === Session.STATUS.HANDOFF_PENDING,
    };
    this.state.alerts.push(alert);
    this.log.append("highRiskAlertRaised", { ...alert });

    // 交接中到达的高风险读数：打断尚未完成的处置，并自动建立高优先复测
    if (alert.duringHandoff && this.state.activeHandoff) {
      this._createRetest({
        actorId: "system",
        metric: risk.metric,
        reason: `交接中到达高风险读数（${risk.reason}），需立即复测`,
        priority: "high",
        sourceAlertId: alert.alertId,
      });
      for (const note of this.state.notes) {
        if (!note.superseded && note.disposition) {
          note.superseded = true;
          note.supersededByAlert = alert.alertId;
          this.log.append("dispositionFlaggedForReview", {
            noteId: note.noteId,
            alertId: alert.alertId,
            reason: "高风险读数与既有处置说明冲突，原说明保留但标记待复核",
          });
        }
      }
    }
  }

  /** 断网区间登记：用于解释缓冲片段为何延迟到达。 */
  recordTransportGap(input) {
    this._requireActive();
    const { gapId, deviceId = null, startedAtMs, endedAtMs, recoveredAtMs = this.clock.now(), note = null } = input;
    if (!gapId || !Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) {
      throw new ValidationError("断网记录需要 gapId/startedAtMs/endedAtMs", input);
    }
    const gap = { gapId, deviceId, startedAtMs, endedAtMs, recoveredAtMs, note };
    this.state.gaps.push(gap);
    this.log.append("transportGapRecorded", { ...gap });
    return gap;
  }

  // ---------------------------------------------------------------- 复测请求

  requestRetest(input) {
    this._requireActive();
    const { actorId, metric, modality = null, reason, priority = "normal", scopeId = null } = input;
    this._requireParticipant(actorId);
    const isSystem = actorId === "system";
    if (!isSystem && !this._isClinician(actorId)) {
      throw new ValidationError("只有接诊方（或系统规则）可以发起复测", { actorId });
    }
    return this._createRetest({ actorId, metric, modality, reason, priority, scopeId });
  }

  _createRetest(input) {
    const { actorId, metric, modality = null, reason, priority = "normal", scopeId = null, sourceAlertId = null } = input;
    const request = {
      requestId: newId("req"),
      metric,
      modality,
      reason: reason ?? null,
      priority,
      scopeId,
      sourceAlertId,
      requestedBy: actorId,
      requestedAtLog: this.clock.now(),
      status: "requested",
      ownerActorId: this.state.owner,
      candidateMaterialIds: [],
      fulfilledBy: null,
      fulfilledAtLog: null,
      canceledAtLog: null,
      history: [{ at: this.clock.now(), status: "requested", by: actorId }],
    };
    this.state.requests.set(request.requestId, request);
    this.log.append("retestRequested", {
      requestId: request.requestId,
      metric,
      modality,
      reason: request.reason,
      priority,
      requestedBy: actorId,
      sourceAlertId,
    });
    return request;
  }

  /** 患者确认开始执行复测动作。 */
  startRetest(actorId, requestId) {
    this._requireActive();
    this._requireParticipant(actorId);
    const request = this._requireRequest(requestId);
    if (request.status !== "requested") throw new StateError("复测请求不在待执行状态", { requestId, status: request.status });
    request.status = "in_progress";
    request.history.push({ at: this.clock.now(), status: "in_progress", by: actorId });
    this.log.append("retestStarted", { requestId, actorId });
    return request;
  }

  /** 医生确认复测已由某份材料满足（人工闭环，不自动判定成功）。 */
  fulfillRetest(actorId, requestId, materialId, note = null) {
    this._requireActive();
    this._requireParticipant(actorId);
    if (!this._isClinician(actorId)) throw new ValidationError("只有接诊方可以确认复测完成", { actorId });
    const request = this._requireRequest(requestId);
    const material = this.state.materials.get(materialId);
    if (!material) throw new ValidationError("复测引用的材料不存在", { materialId });
    if (!request.candidateMaterialIds.includes(materialId)) request.candidateMaterialIds.push(materialId);
    request.status = "fulfilled";
    request.fulfilledBy = materialId;
    request.fulfilledAtLog = this.clock.now();
    request.history.push({ at: this.clock.now(), status: "fulfilled", by: actorId, materialId, note });
    this.log.append("retestFulfilled", { requestId, actorId, materialId, note });
    return request;
  }

  cancelRetest(actorId, requestId, reason) {
    this._requireActive();
    this._requireParticipant(actorId);
    const request = this._requireRequest(requestId);
    request.status = "canceled";
    request.canceledAtLog = this.clock.now();
    request.history.push({ at: this.clock.now(), status: "canceled", by: actorId, reason });
    this.log.append("retestCanceled", { requestId, actorId, reason });
    return request;
  }

  _requireRequest(requestId) {
    const request = this.state.requests.get(requestId);
    if (!request) throw new ValidationError("复测请求不存在", { requestId });
    return request;
  }

  /**
   * 新采集材料与未完成复测的自动匹配：
   * 只挂接候选并记录事件，是否满足仍由医生 fulfillRetest 确认。
   */
  _matchRetestRequests(material) {
    if (material.kind !== "reading" || material.grade === "unusable") return;
    for (const request of this.state.requests.values()) {
      if (request.status === "fulfilled" || request.status === "canceled") continue;
      if (request.metric !== material.payload.metric) continue;
      if (material.ingestLogTime < request.requestedAtLog) continue; // 不能拿请求之前的旧读数充数
      if (request.sourceAlertId) {
        const alert = this.state.alerts.find((a) => a.alertId === request.sourceAlertId);
        if (alert && alert.materialId === material.materialId) continue; // 触发告警的读数不能充当自己的复测
      }
      if (!request.candidateMaterialIds.includes(material.materialId)) {
        request.candidateMaterialIds.push(material.materialId);
        this.log.append("retestCandidateMatched", {
          requestId: request.requestId,
          materialId: material.materialId,
          metric: material.payload.metric,
        });
      }
    }
  }

  // ---------------------------------------------------------------- 医生标记与说明

  /** 标记材料可用性（覆盖默认质量分级，标记理由入审计）。 */
  markMaterial(actorId, materialId, mark, reason = null) {
    this._requireActive();
    this._requireParticipant(actorId);
    if (!this._isClinician(actorId)) throw new ValidationError("只有接诊方可以标记材料", { actorId });
    if (!["usable", "background", "exclude"].includes(mark)) {
      throw new ValidationError("标记取值非法", { mark });
    }
    const material = this.state.materials.get(materialId);
    if (!material) throw new ValidationError("材料不存在", { materialId });
    material.clinicianMark = { mark, reason, by: actorId, at: this.clock.now() };
    this.log.append("materialMarked", { materialId, mark, reason, actorId });
    return material;
  }

  /** 接手医生确认一份材料（确认动作单独留痕，不改变材料的采集来源）。 */
  confirmObservation(actorId, materialId, note = null) {
    this._requireActive();
    this._requireParticipant(actorId);
    if (!this._isClinician(actorId)) throw new ValidationError("只有接诊方可以确认观察", { actorId });
    const material = this.state.materials.get(materialId);
    if (!material) throw new ValidationError("材料不存在", { materialId });
    if (material.confirmedBy.some((c) => c.actorId === actorId)) {
      throw new StateError("该医生已确认过这份材料", { materialId });
    }
    material.confirmedBy.push({ actorId, at: this.clock.now(), note });
    this.log.append("observationConfirmed", { materialId, actorId, note });
    return material;
  }

  /**
   * 记录说明/处置。disposition=true 表示含处置结论；
   * 被后续高风险读数打断时只标记 superseded，原文保留，责任边界不消失。
   */
  recordNote(input) {
    const { actorId, text, disposition = false, basisMaterialIds = [] } = input;
    this._requireActive();
    this._requireParticipant(actorId);
    if (!this._isClinician(actorId)) throw new ValidationError("只有接诊方可以记录说明", { actorId });
    for (const id of basisMaterialIds) {
      if (!this.state.materials.has(id)) throw new ValidationError("说明引用了不存在的材料", { id });
    }
    const note = {
      noteId: newId("note"),
      actorId,
      text,
      disposition,
      basisMaterialIds: [...basisMaterialIds],
      atLog: this.clock.now(),
      superseded: false,
      supersededByAlert: null,
    };
    this.state.notes.push(note);
    this.log.append("noteRecorded", { ...note });
    return note;
  }

  // ---------------------------------------------------------------- 交接

  /** 当前接诊方发起交接（AI→医生、医生→医生同一机制）。 */
  initiateHandoff(input) {
    const { fromActorId, toActorId, toRole = "clinician", reason = null, summary = null } = input;
    this._requireActive();
    this._requireParticipant(fromActorId);
    if (this.state.status === Session.STATUS.HANDOFF_PENDING) {
      throw new StateError("已有进行中的交接", { handoffId: this.state.activeHandoff?.handoffId });
    }
    const handoff = {
      handoffId: newId("ho"),
      fromActorId,
      toActorId,
      toRole,
      reason,
      summary,
      initiatedAtLog: this.clock.now(),
      acceptedAtLog: null,
      status: "pending",
      openAlertsAtInitiation: this.state.alerts.filter((a) => a.status === "open").map((a) => a.alertId),
    };
    this.state.activeHandoff = handoff;
    this.state.handoffs.push(handoff);
    this.state.status = Session.STATUS.HANDOFF_PENDING;
    this.log.append("handoffInitiated", { ...handoff });
    return handoff;
  }

  /** 接手方接受交接：材料不复制、不重写，只转移责任并附快照简报。 */
  acceptHandoff(actorId) {
    this._requireActive();
    const handoff = this.state.activeHandoff;
    if (!handoff || handoff.status !== "pending") throw new StateError("没有待接受的交接");
    if (actorId !== handoff.toActorId) throw new ValidationError("只有指定接手方可以接受交接", { actorId });

    if (!this.state.participants.has(actorId)) {
      this.state.participants.set(actorId, {
        actorId,
        role: handoff.toRole,
        label: actorId,
        joinedAtLog: this.clock.now(),
      });
      this.log.append("participantJoined", { actorId, role: handoff.toRole, label: actorId });
    }
    const previousOwner = this.state.owner;
    handoff.status = "accepted";
    handoff.acceptedAtLog = this.clock.now();
    this.state.activeHandoff = null;
    this.state.status = Session.STATUS.ACTIVE;
    this.state.owner = actorId;

    // 未完成复测请求的责任随交接转移，去向可查
    for (const request of this.state.requests.values()) {
      if (request.status === "requested" || request.status === "in_progress") {
        const previous = request.ownerActorId;
        request.ownerActorId = actorId;
        request.history.push({ at: this.clock.now(), status: request.status, by: actorId, ownershipFrom: previous });
      }
    }
    this.log.append("handoffAccepted", {
      handoffId: handoff.handoffId,
      fromActorId: handoff.fromActorId,
      actorId,
      previousOwner,
      transferredRequests: [...this.state.requests.values()]
        .filter((r) => r.status === "requested" || r.status === "in_progress")
        .map((r) => r.requestId),
    });
    this.log.append("ownershipGranted", { actorId, reason: `交接自 ${previousOwner ?? handoff.fromActorId}` });
    return handoff;
  }

  // ---------------------------------------------------------------- 读取视图

  getView() {
    return {
      sessionId: this.sessionId,
      status: this.state.status,
      owner: this.state.owner,
      participants: [...this.state.participants.values()],
      devices: [...this.state.devices.values()],
      scopes: this.state.scopes.map((s) => ({ ...s })),
      materials: [...this.state.materials.values()].map(serializeMaterial),
      gaps: this.state.gaps.map((g) => ({ ...g })),
      requests: [...this.state.requests.values()].map((r) => ({ ...r })),
      notes: this.state.notes.map((n) => ({ ...n })),
      alerts: this.state.alerts.map((a) => ({ ...a })),
      handoffs: this.state.handoffs.map((h) => ({ ...h })),
      endRecord: this.state.endRecord,
      eventCount: this.log.length,
    };
  }

  auditTrail() {
    return this.log.list().map((e) => ({ ...e }));
  }
}

export function operationToMaterialKind(operation) {
  if (operation === "device_reading") return "reading";
  if (operation === "video_segment") return "video";
  if (operation === "audio_segment") return "audio";
  throw new ValidationError("未知消息类型", { operation });
}

function pickPoint(alignedRange) {
  return {
    refMs: (alignedRange.startRefMs + alignedRange.endRefMs) / 2,
    intervalMs: alignedRange.intervalMs,
    uncertaintyMs: alignedRange.uncertaintyMs,
  };
}

function summarizeMaterial(m) {
  return {
    materialId: m.materialId,
    envelopeId: m.envelopeId,
    messageId: m.messageId,
    deviceId: m.deviceId,
    kind: m.kind,
    epoch: m.epoch,
    scopeId: m.scopeId,
    grade: m.grade,
    observedAtMs: m.observedAtMs,
    receivedAtMs: m.receivedAtMs,
    buffered: Boolean(m.buffered),
  };
}

function serializeMaterial(m) {
  return { ...m };
}

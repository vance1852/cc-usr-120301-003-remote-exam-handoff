import { VirtualClock } from "../domain/clock.mjs";
import { buildCorrelation } from "../domain/correlation.mjs";
import { buildHandoverBrief } from "../domain/handoff.mjs";
import { Session } from "../domain/session.mjs";
import { LocalStreamSimulator } from "../simulator/local-stream-simulator.mjs";
import { replayScenario } from "../adapters/fixture-replay.mjs";
import { loadScenario } from "../scenario-validator.mjs";

const T0 = Date.parse("2026-12-03T01:00:00.000Z");
const line = (title) => console.log(`\n${"─".repeat(72)}\n${title}\n${"─".repeat(72)}`);
const show = (value) => console.log(JSON.stringify(value, null, 2));

function main() {
  line("场景：远程视频问诊的设备接入、弱网补传与医生交接（本地合成数据）");
  const clock = new VirtualClock(T0);
  const session = new Session("sess-demo-001", clock, { looseToleranceMs: 6_000, alignToleranceMs: 2_500 });
  const sim = new LocalStreamSimulator({ clock, startMs: T0 });

  // 1. 角色入会
  session.join("patient-1", "patient", "患者");
  session.join("ai-1", "ai_assistant", "AI 健康助手");
  line("1) 患者与 AI 助手入会，AI 为首位接诊方");
  console.log(`接诊方: ${session.state.owner}`);

  // 2. 三台设备配对，各自携带独立时钟（偏移/漂移/不确定度）
  const camera = sim.registerDevice({
    deviceId: "phone_camera",
    kind: "phone_camera",
    actorId: "patient-1",
    offsetMs: 120,
    driftPpm: 5,
    uncertaintyMs: 150,
  });
  const stetho = sim.registerDevice({
    deviceId: "stethoscope-a",
    kind: "electronic_stethoscope",
    actorId: "patient-1",
    offsetMs: -250,
    uncertaintyMs: 200,
  });
  const oximeter = sim.registerDevice({
    deviceId: "oximeter-a",
    kind: "pulse_oximeter",
    actorId: "patient-1",
    offsetMs: 350,
    driftPpm: 8,
    uncertaintyMs: 300,
  });
  session.pairDevice(camera);
  session.pairDevice(stetho);
  session.pairDevice(oximeter);

  // 3. 患者开始展示症状 -> 新观测范围 scope-1
  session.startObservation("patient-1", "patient_presenting", { symptom: "咳嗽伴气短" });
  const scope1 = session.state.scopes.at(-1).scopeId;
  line("2) 患者开始展示，三台设备在同一观测范围内采集");
  console.log(`观测范围: ${scope1}`);

  // 4. 同一时刻的多模态采集（设备时钟各自有偏移，由对齐层处理）
  // 读数在视频片段窗口内采集，模拟"同一次检查"；点时刻由时钟不确定度扩张为区间
  sim.advance(5_000);
  // 视频与听诊在同一检查动作中同时开始（两次 emit 间不推进时钟，设备偏移由对齐层消除）
  const video1 = sim.emitVideo("phone_camera", { view: "咽喉与呼吸动作" });
  const audio1 = sim.emitAudio("stethoscope-a", { site: "前胸" });
  sim.advance(600);
  const spo2Good = sim.emitReading("oximeter-a", "spo2", 96, { unit: "%" });
  for (const env of [video1, audio1, spo2Good]) session.ingest(env);
  line("3) 同一时段：视频 + 听诊音频 + 血氧 96%，引擎按采集时钟对齐");
  show(buildCorrelation(session.getView()).bundles.map(stripBundle));

  // 5. 弱网：离线期间设备本地暂存
  line("4) 网络波动：设备进入离线暂存，恢复后按采集时间补传");
  const gapId = sim.goOffline("患者侧 Wi-Fi 抖动");
  sim.advance(8_000);
  const queuedVideo = sim.emitVideo("phone_camera", { view: "患者深呼吸" });
  const queuedSpo2 = sim.emitReading("oximeter-a", "spo2", 95, { unit: "%" });
  console.log(`离线期间 emit 返回: video=${queuedVideo}, spo2=${queuedSpo2}（仅本地排队）`);
  sim.advance(4_000);
  const { gap, envelopes } = sim.goOnline();
  session.recordTransportGap({
    gapId: gap.gapId,
    deviceId: null,
    startedAtMs: gap.startedAtMs,
    endedAtMs: gap.endedAtMs,
    note: gap.note,
  });
  for (const env of envelopes) session.ingest(env);
  const buffered = session.getView().materials.filter((m) => m.buffered);
  console.log(
    `补传 ${envelopes.length} 条；采集时间保持原值，到达延迟 ${buffered.map((m) => m.buffered.delayMs).join(", ")}ms`,
  );
  const corrAfterFlush = buildCorrelation(session.getView());
  console.log(
    `补传片段与在线片段形成的组合数: ${corrAfterFlush.bundles.length}（关联依据是采集窗口，不是到达顺序）`,
  );

  // 5b. 患者手指抖动导致血氧读数降级；同刻画面清晰，但组合内血氧模态仍不可信
  sim.advance(2_000);
  const clearVideo = sim.emitVideo("phone_camera", { view: "面部特写，画面清晰" });
  const noisySpo2 = sim.emitReading(
    "oximeter-a",
    "spo2",
    94,
    { unit: "%", note: "信号弱" },
    { grade: "degraded", issues: ["perfusion_low", "signal_dropped_frames"], note: "末梢灌注不足" },
  );
  session.ingest(clearVideo);
  session.ingest(noisySpo2);
  const corrQuality = buildCorrelation(session.getView());
  const mixed = corrQuality.bundles.find((b) => b.modalities.some((m) => !m.trusted));
  line("4b) 清晰画面 + 降级血氧同刻到达：组合存在，但血氧模态显式不可信，禁止跨模态采信");
  show({
    sync: mixed.syncLabel,
    模态: mixed.modalities.map((m) => ({ kind: m.kind, trusted: m.trusted, reasons: m.reasons })),
    可依赖组合数: corrQuality.dependableBundles.length,
    引擎警告: corrQuality.warnings.filter((w) => w.level === "warn").map((w) => w.text),
  });

  // 6. AI 发起复测请求，患者开始执行
  line("5) AI 助手要求复测血氧，患者开始执行（动作有去向，不依赖聊天记忆）");
  const req1 = session.requestRetest({
    actorId: "ai-1",
    metric: "spo2",
    reason: "网络波动期间读数需要复核",
  });
  session.startRetest("patient-1", req1.requestId);
  sim.advance(6_000);
  const spo2Retry = sim.emitReading("oximeter-a", "spo2", 95, { unit: "%" });
  session.ingest(spo2Retry);
  console.log(`复测请求 ${req1.requestId} 自动挂接候选，待医生人工确认`);

  // 7. AI 给出说明与处置（带依据材料），然后发起交接给真人医生
  line("6) AI 记录处置说明后，交接给真人医生 dr-zhang");
  const basisIds = session.getView().materials.filter((m) => m.payload?.metric === "spo2").map((m) => m.materialId);
  session.recordNote({
    actorId: "ai-1",
    text: "初步印象：血氧维持在 95-96%，建议真人医生听诊复核后决定是否面诊。",
    disposition: true,
    basisMaterialIds: basisIds.slice(0, 2),
  });
  session.initiateHandoff({
    fromActorId: "ai-1",
    toActorId: "dr-zhang",
    toRole: "clinician",
    reason: "AI 分诊完成，需真人复核",
    summary: "咳嗽气短，血氧 95-96%，已请求一次复测",
  });

  // 8. 交接进行中：高风险读数到达（血氧 88%）
  line("7) 交接尚未完成时，新读数 SpO2 88% 到达，打断未完成处置");
  sim.advance(3_000);
  const riskyEnv = sim.emitReading("oximeter-a", "spo2", 88, { unit: "%" });
  const { material: risky } = session.ingest(riskyEnv);
  const openAlert = session.state.alerts.find((a) => a.status === "open");
  console.log(
    `高风险告警: ${openAlert.reason}；duringHandoff=${openAlert.duringHandoff}；` +
      `原处置说明被标记复核: ${session.state.notes[0].superseded}（原文保留）`,
  );
  console.log(`系统自动建立高优先复测: ${[...session.state.requests.values()].some((r) => r.priority === "high" && r.sourceAlertId)}`);

  session.acceptHandoff("dr-zhang");
  console.log(`交接完成，接诊方: ${session.state.owner}`);

  // 9. 医生视角的交接简报
  const brief = buildHandoverBrief(session);
  line("8) dr-zhang 打开交接简报：可依赖组合 / 待办 / 前序结论边界 / 可确认与必须重查");
  console.log("可一起解释的 tight 组合:");
  show(brief.dependableObservationBundles.map((b) => ({
    bundleId: b.bundleId,
    sync: b.syncLabel,
    modalities: b.modalities.map((m) => `${m.kind}(${m.trusted ? "可信" : "不可信"})`),
  })));
  console.log("待患者完成/待确认的动作:");
  show(brief.pendingActions.map((a) => ({
    requestId: a.requestId,
    metric: a.metric,
    priority: a.priority,
    status: a.status,
    owner: a.ownerActorId,
    建议: a.recommendation,
  })));
  console.log("前序结论的来源属性:");
  show(brief.priorConclusions.map((n) => ({ text: n.text.slice(0, 24) + "…", provenance: n.provenanceLabel, 被标记复核: n.superseded })));
  console.log("可确认 vs 必须重查（计数）:", {
    可确认: brief.confirmable.length,
    必须重查: brief.mustRecheck.length,
    高风险未处理: brief.openHighRiskAlerts.length,
  });

  // 10. 医生确认复测、补记说明
  line("9) dr-zhang 确认已有复测材料（不要求患者无条件重做）");
  const candidate = req1.candidateMaterialIds[0];
  session.fulfillRetest("dr-zhang", req1.requestId, candidate, "网络恢复后读数 95%，与离线补传一致");
  session.recordNote({
    actorId: "dr-zhang",
    text: "复核：SpO2 88% 为单次低值，已复测回到 95%，安排 30 分钟后再测一次并保持观察。",
    disposition: true,
    basisMaterialIds: [risky.materialId, candidate],
  });

  // 11. 重新配对设备 -> 新观测范围，旧材料不能与新材料关联
  line("10) 血氧仪换机重新配对，自动形成新观测范围，跨范围不得关联");
  const oxi2 = sim.replacementDevice({
    deviceId: "oximeter-b",
    kind: "pulse_oximeter",
    actorId: "patient-1",
    replaceDeviceId: "oximeter-a",
    offsetMs: 400,
    uncertaintyMs: 250,
  });
  session2HandoffDemo(session, sim, oxi2);

  session.end("dr-zhang", "线上处置完成，预约复查");

  // 12. 审计链
  line("11) 不可变审计链（节选关键事件类型）");
  const types = countBy(session.auditTrail().map((e) => e.type));
  show(types);

  line("12) 兼容既有资料：回放 fixtures/scenario.json（重复 messageId 不产生第二份事实）");
  const fixture = loadScenario(new URL("../../fixtures/scenario.json", import.meta.url));
  const { session: replayed, results, redeliveries } = replayScenario(fixture);
  console.log(
    `回放消息 ${fixture.messages.length} 条，生成材料 ${replayed.state.materials.size} 份，按契约识别同设备重传 ${redeliveries} 次，事件数 ${replayed.log.length}`,
  );
}

function session2HandoffDemo(session, sim, oxi2) {
  // 在同一会话演示换机：旧设备先存在，替换后自动形成新观测范围，跨范围材料不得关联
  const beforeScopes = session.state.scopes.length;
  session.pairDevice({
    ...oxi2,
    clock: { ...oxi2.clock, pairedAtRef: sim.clock.now(), pairedAtDevice: sim.clock.now() - oxi2.clock.offsetMs },
  });
  const afterScopes = session.state.scopes.length;
  session.startObservation("patient-1", "patient_presenting", { symptom: "复查血氧" });
  const env = sim.emitReading("oximeter-b", "spo2", 97, { unit: "%" });
  const { material } = session.ingest(env);
  const corr = buildCorrelation(session.getView());
  const crossesScope = corr.bundles.some((b) => new Set(b.materials.map((m) => m.scopeId)).size > 1);
  console.log(
    `换机配对新增观测范围（${beforeScopes} -> ${afterScopes}）；新材料 scope=${material.scopeId}；` +
      `所有组合均未跨 scope: ${!crossesScope}`,
  );
  console.log(
    `旧设备 oximeter-a 状态: ${session.state.devices.get("oximeter-a").status}，代次停留在 ${session.state.devices.get("oximeter-a").epoch}`,
  );
}

function stripBundle(b) {
  return {
    bundleId: b.bundleId,
    sync: b.syncLabel,
    模态: b.modalities.map((m) => ({ kind: m.kind, trusted: m.trusted })),
    采集窗口: b.captureWindow.map((t) => new Date(t).toISOString().slice(11, 23)),
    含补传: b.buffered,
  };
}

function countBy(items) {
  const map = new Map();
  for (const item of items) map.set(item, (map.get(item) ?? 0) + 1);
  return Object.fromEntries(map);
}

main();

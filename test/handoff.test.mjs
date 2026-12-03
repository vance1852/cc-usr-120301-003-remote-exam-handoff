import test from "node:test";
import assert from "node:assert/strict";
import { VirtualClock } from "../src/domain/clock.mjs";
import { buildHandoverBrief } from "../src/domain/handoff.mjs";
import { Session } from "../src/domain/session.mjs";
import { LocalStreamSimulator } from "../src/simulator/local-stream-simulator.mjs";

function setup() {
  const clock = new VirtualClock(5_000);
  const session = new Session("s1", clock, { alignToleranceMs: 500, looseToleranceMs: 2_000 });
  const sim = new LocalStreamSimulator({ clock });
  session.join("p", "patient");
  session.join("ai", "ai_assistant");
  const ox = sim.registerDevice({ deviceId: "ox", kind: "pulse_oximeter", actorId: "p", uncertaintyMs: 100 });
  session.pairDevice(ox);
  session.startObservation("p");
  return { clock, session, sim };
}

test("复测请求在交接后转移责任，接手医生能看到去向", () => {
  const { session, sim } = setup();
  const request = session.requestRetest({ actorId: "ai", metric: "spo2", reason: "复核" });
  session.startRetest("p", request.requestId);
  session.initiateHandoff({ fromActorId: "ai", toActorId: "doc", reason: "转真人" });
  session.acceptHandoff("doc");
  const brief = buildHandoverBrief(session);
  const action = brief.pendingActions.find((a) => a.requestId === request.requestId);
  assert.equal(action.ownerActorId, "doc");
  assert.equal(action.status, "in_progress");
});

test("前序说明在简报中标记为二手摘要，不被当成接手方亲自观察", () => {
  const { session, sim } = setup();
  const { material } = session.ingest(sim.emitReading("ox", "spo2", 96));
  session.recordNote({ actorId: "ai", text: "AI 初步印象", disposition: true, basisMaterialIds: [material.materialId] });
  session.initiateHandoff({ fromActorId: "ai", toActorId: "doc", reason: "转真人" });
  session.acceptHandoff("doc");
  const brief = buildHandoverBrief(session);
  const conclusion = brief.priorConclusions[0];
  assert.equal(conclusion.provenance, "secondhand_summary");
  assert.match(conclusion.provenanceLabel, /二手摘要/);
  // 材料本身也标记为二手，接手医生需要自行 confirm
  assert.ok(brief.confirmable.some((c) => c.materialId === material.materialId));
});

test("交接中到达的高风险读数打断未完成处置：原文保留并标记复核，自动建高优先复测", () => {
  const { session, sim } = setup();
  const { material } = session.ingest(sim.emitReading("ox", "spo2", 96));
  session.recordNote({ actorId: "ai", text: "情况稳定，可居家观察", disposition: true, basisMaterialIds: [material.materialId] });
  session.initiateHandoff({ fromActorId: "ai", toActorId: "doc", reason: "转真人" });
  const risky = session.ingest(sim.emitReading("ox", "spo2", 88, { unit: "%" })).material;

  const alert = session.state.alerts.find((a) => a.status === "open");
  assert.equal(alert.duringHandoff, true);
  assert.equal(session.state.notes[0].superseded, true);
  const highRequest = [...session.state.requests.values()].find((r) => r.sourceAlertId === alert.alertId);
  assert.equal(highRequest.priority, "high");
  // 触发告警的读数不能充当自己的复测候选
  assert.equal(highRequest.candidateMaterialIds.includes(risky.materialId), false);

  session.acceptHandoff("doc");
  const brief = buildHandoverBrief(session);
  assert.equal(brief.openHighRiskAlerts.length, 1);
  assert.equal(brief.openHighRiskAlerts[0].arrivedDuringHandoff, true);
  const flagged = brief.priorConclusions.find((n) => n.superseded);
  assert.ok(flagged);
  assert.equal(flagged.text, "情况稳定，可居家观察"); // 原文保留，责任边界不消失
});

test("网络短暂中断不要求无条件重做：补传的合格材料成为复测候选", () => {
  const { clock, session, sim } = setup();
  const request = session.requestRetest({ actorId: "ai", metric: "spo2", reason: "弱网后复核" });
  const gapId = sim.goOffline();
  clock.advance(3_000);
  sim.emitReading("ox", "spo2", 95); // 离线期间采集，设备本地暂存
  const { gap, envelopes } = sim.goOnline();
  session.recordTransportGap({ gapId, startedAtMs: gap.startedAtMs, endedAtMs: gap.endedAtMs });
  for (const env of envelopes) session.ingest(env);
  const brief = buildHandoverBrief(session);
  const action = brief.pendingActions.find((a) => a.requestId === request.requestId);
  assert.equal(action.candidates.length, 1);
  assert.match(action.recommendation, /无需患者无条件重做/);
  assert.equal(action.status, "requested"); // 仍需医生人工确认，系统不自动闭环
});

test("降级材料进入必须重查清单，医生确认动作单独留痕", () => {
  const { session, sim } = setup();
  const good = session.ingest(sim.emitReading("ox", "spo2", 96)).material;
  const bad = session.ingest(sim.emitReading("ox", "spo2", 90, {}, { grade: "degraded", issues: ["noise"] })).material;
  session.initiateHandoff({ fromActorId: "ai", toActorId: "doc", reason: "转真人" });
  session.acceptHandoff("doc");
  const brief = buildHandoverBrief(session);
  assert.ok(brief.mustRecheck.some((m) => m.materialId === bad.materialId));
  assert.ok(brief.confirmable.some((m) => m.materialId === good.materialId));
  session.confirmObservation("doc", good.materialId, "复核无误");
  assert.equal(good.confirmedBy[0].actorId, "doc");
  assert.throws(() => session.confirmObservation("doc", good.materialId), /已确认过/);
});

test("接手医生可结束会话，审计链保留全部事件且不可变", () => {
  const { session } = setup();
  session.initiateHandoff({ fromActorId: "ai", toActorId: "doc", reason: "转真人" });
  session.acceptHandoff("doc");
  session.end("doc", "结束");
  const trail = session.auditTrail();
  assert.ok(trail.some((e) => e.type === "sessionEnded"));
  assert.throws(() => {
    trail[0].payload.mutated = true;
  }, TypeError);
  assert.equal(Object.isFrozen(trail[0].payload), true);
});

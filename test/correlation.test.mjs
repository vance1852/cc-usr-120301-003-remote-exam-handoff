import test from "node:test";
import assert from "node:assert/strict";
import { VirtualClock } from "../src/domain/clock.mjs";
import { buildCorrelation } from "../src/domain/correlation.mjs";
import { Session } from "../src/domain/session.mjs";
import { LocalStreamSimulator } from "../src/simulator/local-stream-simulator.mjs";

function setup() {
  const clock = new VirtualClock(1_000);
  const session = new Session("s1", clock, { alignToleranceMs: 500, looseToleranceMs: 2_000 });
  const sim = new LocalStreamSimulator({ clock });
  session.join("p", "patient");
  session.join("doc", "clinician");
  const cam = sim.registerDevice({ deviceId: "cam", kind: "phone_camera", actorId: "p", uncertaintyMs: 100 });
  const ox = sim.registerDevice({ deviceId: "ox", kind: "pulse_oximeter", actorId: "p", uncertaintyMs: 100 });
  session.pairDevice(cam);
  session.pairDevice(ox);
  session.startObservation("p");
  return { clock, session, sim };
}

test("同时采集的视频与读数形成 tight 组合，可一起解释", () => {
  const { session, sim } = setup();
  session.ingest(sim.emitVideo("cam", {}));
  session.ingest(sim.emitReading("ox", "spo2", 96));
  const result = buildCorrelation(session.getView());
  assert.equal(result.bundles.length, 1);
  assert.equal(result.bundles[0].sync, "tight");
  assert.equal(result.dependableBundles.length, 1);
});

test("画面清晰但读数降级：组合存在且读数模态不可信，不进可依赖组合", () => {
  const { session, sim } = setup();
  session.ingest(sim.emitVideo("cam", {}));
  session.ingest(sim.emitReading("ox", "spo2", 94, {}, { grade: "degraded", issues: ["perfusion_low"] }));
  const result = buildCorrelation(session.getView());
  assert.equal(result.bundles.length, 1);
  const reading = result.bundles[0].modalities.find((m) => m.kind === "reading");
  assert.equal(reading.trusted, false);
  assert.equal(result.dependableBundles.length, 0);
  assert.ok(result.warnings.some((w) => w.level === "warn"));
});

test("无法与其他材料关联的读数成为 singleton，不能支撑跨模态结论", () => {
  const { clock, session, sim } = setup();
  session.ingest(sim.emitVideo("cam", {}));
  clock.advance(30_000);
  session.ingest(sim.emitReading("ox", "spo2", 96));
  const result = buildCorrelation(session.getView());
  assert.equal(result.bundles.length, 0);
  assert.equal(result.singletons.length, 2);
  assert.match(result.singletons.find((s) => s.kind === "reading").note, /孤立材料/);
});

test("弱网补传按采集时间归位，不按到达时间错配", () => {
  const { clock, session, sim } = setup();
  // 在线材料 A（t=1000 附近）
  session.ingest(sim.emitVideo("cam", {}));
  sim.goOffline();
  clock.advance(2_000);
  const buffered = sim.emitReading("ox", "spo2", 95); // 采集于离线早期
  clock.advance(20_000); // 长时间断网
  const { envelopes } = sim.goOnline();
  for (const env of envelopes) session.ingest(env);
  assert.equal(buffered, null);
  const result = buildCorrelation(session.getView());
  // 补传读数采集时间接近视频，应同组合；若按到达时间则会相隔 20 秒成为 singleton
  const joined = result.bundles.some((b) => b.materials.length === 2 && b.buffered);
  assert.equal(joined, true);
});

test("换机产生新观测范围，跨范围材料永不关联", () => {
  const { session, sim } = setup();
  session.ingest(sim.emitReading("ox", "spo2", 96));
  const ox2 = sim.replacementDevice({
    deviceId: "ox2",
    kind: "pulse_oximeter",
    actorId: "p",
    replaceDeviceId: "ox",
    uncertaintyMs: 100,
  });
  session.pairDevice(ox2);
  session.ingest(sim.emitReading("ox2", "spo2", 97));
  const result = buildCorrelation(session.getView());
  // 任何组合都不允许跨越观测范围
  assert.equal(result.bundles.every((b) => new Set(b.materials.map((m) => m.scopeId)).size === 1), true);
  // 两份材料分属不同 scope（各自成为 singleton），换机边界切断关联
  const scopes = new Set(result.singletons.map((s) => s.scopeId));
  assert.equal(scopes.size, 2);
  assert.equal(session.state.devices.get("ox").status, "replaced");
});

test("医生标记 background/exclude 后材料退出可依赖组合", () => {
  const { session, sim } = setup();
  const video = session.ingest(sim.emitVideo("cam", {})).material;
  const reading = session.ingest(sim.emitReading("ox", "spo2", 96)).material;
  session.markMaterial("doc", reading.materialId, "background", "只作背景参考");
  let result = buildCorrelation(session.getView());
  assert.equal(result.bundles.length, 0);
  assert.ok(result.background.some((b) => b.materialId === reading.materialId));
  session.markMaterial("doc", video.materialId, "exclude", "隐私部位误拍");
  result = buildCorrelation(session.getView());
  assert.ok(result.excluded.some((e) => e.materialId === video.materialId));
});

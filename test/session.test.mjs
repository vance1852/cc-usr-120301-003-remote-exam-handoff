import test from "node:test";
import assert from "node:assert/strict";
import { VirtualClock } from "../src/domain/clock.mjs";
import { EpochMismatchError, ValidationError } from "../src/domain/errors.mjs";
import { Session } from "../src/domain/session.mjs";
import { LocalStreamSimulator } from "../src/simulator/local-stream-simulator.mjs";

function setup(options = {}) {
  const clock = new VirtualClock(0);
  const session = new Session("s1", clock, options);
  const sim = new LocalStreamSimulator({ clock });
  session.join("p", "patient");
  session.join("ai", "ai_assistant");
  const cam = sim.registerDevice({ deviceId: "cam", kind: "phone_camera", actorId: "p", uncertaintyMs: 100 });
  const ox = sim.registerDevice({ deviceId: "ox", kind: "pulse_oximeter", actorId: "p", uncertaintyMs: 100 });
  session.pairDevice(cam);
  session.pairDevice(ox);
  session.startObservation("p");
  return { clock, session, sim };
}

test("缺少 observedAt 的消息被拒绝：到达时间不能伪装采集时间", () => {
  const { session } = setup();
  assert.throws(
    () =>
      session.ingest({
        envelopeId: "e1",
        messageId: "m1",
        deviceId: "ox",
        operation: "device_reading",
        reportedBy: "p",
        receivedAt: 500,
        payload: { metric: "spo2", value: 95 },
      }),
    (error) => error instanceof ValidationError && error.message.includes("observedAt"),
  );
});

test("相同 messageId 重复到达不产生第二份事实", () => {
  const { session, sim } = setup();
  const first = sim.emitReading("ox", "spo2", 96);
  session.ingest(first);
  const again = { ...first, envelopeId: "env-redeliver", receivedAt: sim.clock.now() + 900 };
  const result = session.ingest(again);
  assert.equal(result.redelivery, true);
  assert.equal(session.state.materials.size, 1);
  assert.equal(session.state.materials.values().next().value.deliveries.length, 2);
});

test("旧配对代次的消息被拒绝", () => {
  const { session, sim } = setup();
  const env = sim.emitReading("ox", "spo2", 96);
  assert.throws(() => session.ingest({ ...env, deviceEpoch: "ep-0" }), EpochMismatchError);
});

test("序列号缺口产生 sequenceGap 事件", () => {
  const { session, sim } = setup();
  session.ingest(sim.emitReading("ox", "spo2", 96));
  sim.scheduleDrop("ox");
  assert.equal(sim.emitReading("ox", "spo2", 95), null);
  session.ingest(sim.emitReading("ox", "spo2", 94));
  const gapEvent = session.auditTrail().find((e) => e.type === "sequenceGapDetected");
  assert.ok(gapEvent);
  assert.deepEqual({ expected: gapEvent.payload.expected, got: gapEvent.payload.got }, { expected: 2, got: 3 });
});

test("缓冲补传保留原始采集时间并带传输标记", () => {
  const { clock, session, sim } = setup();
  const gapId = sim.goOffline();
  sim.advance(5_000);
  sim.emitReading("ox", "spo2", 95);
  sim.advance(2_000);
  const { gap, envelopes } = sim.goOnline();
  assert.equal(envelopes.length, 1);
  session.recordTransportGap({ gapId, startedAtMs: gap.startedAtMs, endedAtMs: gap.endedAtMs });
  const { material } = session.ingest(envelopes[0]);
  assert.ok(material.buffered);
  assert.equal(material.observedAtMs, envelopes[0].observedAt);
  assert.ok(material.receivedAtMs > material.observedAtMs);
  assert.equal(material.gapId, gapId);
  assert.ok(session.auditTrail().some((e) => e.type === "bufferedMaterialFlushed"));
});

test("结束后的会话拒绝新命令", () => {
  const { session, sim } = setup();
  session.end("ai", "完成");
  assert.throws(() => session.ingest(sim.emitReading("ox", "spo2", 95)), /会话已结束/);
});

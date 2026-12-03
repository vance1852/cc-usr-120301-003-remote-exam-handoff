import test from "node:test";
import assert from "node:assert/strict";
import { VirtualClock } from "../src/domain/clock.mjs";
import { LocalStreamSimulator } from "../src/simulator/local-stream-simulator.mjs";

test("离线消息按采集顺序补传，observedAt 不被到达时间覆盖", () => {
  const clock = new VirtualClock(0);
  const sim = new LocalStreamSimulator({ clock });
  sim.registerDevice({ deviceId: "d", kind: "pulse_oximeter", actorId: "p", offsetMs: 100 });
  sim.goOffline();
  sim.advance(1_000);
  sim.emitReading("d", "spo2", 95);
  sim.advance(1_000);
  sim.emitReading("d", "spo2", 94);
  sim.advance(5_000);
  const { gap, envelopes } = sim.goOnline();
  assert.equal(envelopes.length, 2);
  assert.ok(envelopes[0].observedAt < envelopes[1].observedAt); // 采集顺序
  assert.ok(envelopes.every((e) => e.receivedAt > e.observedAt)); // 到达明显更晚
  assert.ok(envelopes.every((e) => e.buffered.outageId === gap.gapId));
});

test("丢包产生序列号缺口但后续消息仍可恢复", () => {
  const sim = new LocalStreamSimulator({ clock: new VirtualClock(0) });
  sim.registerDevice({ deviceId: "d", kind: "phone_camera", actorId: "p" });
  assert.ok(sim.emitVideo("d"));
  sim.scheduleDrop("d");
  assert.equal(sim.emitVideo("d"), null);
  const recovered = sim.emitVideo("d");
  assert.equal(recovered.sequence, 3);
});

test("换机注册携带 replaceDeviceId，新设备独立时钟", () => {
  const sim = new LocalStreamSimulator({ clock: new VirtualClock(0) });
  sim.registerDevice({ deviceId: "old", kind: "pulse_oximeter", actorId: "p", offsetMs: 10 });
  const next = sim.replacementDevice({
    deviceId: "new",
    kind: "pulse_oximeter",
    actorId: "p",
    replaceDeviceId: "old",
    offsetMs: 99,
  });
  assert.equal(next.replaceDeviceId, "old");
  assert.equal(next.clock.offsetMs, 99);
});

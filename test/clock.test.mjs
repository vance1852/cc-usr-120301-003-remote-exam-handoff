import test from "node:test";
import assert from "node:assert/strict";
import { ClockRegistry, VirtualClock } from "../src/domain/clock.mjs";

test("设备时钟按偏移和漂移对齐，不确定度扩张为区间", () => {
  const registry = new ClockRegistry();
  registry.register("dev", { offsetMs: 1_000, driftPpm: 100, uncertaintyMs: 50, pairedAtRef: 0, pairedAtDevice: -1_000 });
  // 设备走过 10,000ms，漂移 1ms
  const aligned = registry.align("dev", 9_000);
  assert.equal(aligned.refMs, 10_001);
  assert.deepEqual(aligned.intervalMs, [9_951, 10_051]);
});

test("未登记时钟的设备无法对齐", () => {
  const registry = new ClockRegistry();
  assert.throws(() => registry.align("unknown", 0), /设备时钟未登记/);
});

test("区间重叠判断支持容差扩张", () => {
  assert.equal(ClockRegistry.overlaps([0, 10], [10, 20]), true);
  assert.equal(ClockRegistry.overlaps([0, 10], [15, 20]), false);
  assert.equal(ClockRegistry.overlaps([0, 10], [15, 20], 5), true);
});

test("虚拟时钟只能向前推进", () => {
  const clock = new VirtualClock(100);
  clock.advance(5);
  assert.equal(clock.now(), 105);
  assert.throws(() => clock.set(10), /时钟不能回拨/);
});

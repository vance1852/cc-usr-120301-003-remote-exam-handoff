import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadScenario } from "../src/scenario-validator.mjs";
import { replayScenario, countRedeliveries } from "../src/adapters/fixture-replay.mjs";
import { buildCorrelation } from "../src/domain/correlation.mjs";

const url = new URL("../fixtures/scenario.json", import.meta.url);

test("既有合成资料可回放进会话引擎并产出关联视图", () => {
  const scenario = loadScenario(fileURLToPath(url));
  const { session } = replayScenario(scenario);
  assert.ok(session.state.materials.size >= 5);
  const view = session.getView();
  const correlation = buildCorrelation(view);
  assert.ok(Array.isArray(correlation.bundles));
  // review 提示的材料被映射为降级，不应出现在可依赖组合里
  const degraded = view.materials.filter((m) => m.grade === "degraded");
  assert.ok(degraded.length >= 1);
});

test("回放保留 observedAt 与 receivedAt 的差异，并识别缓冲材料", () => {
  const scenario = loadScenario(fileURLToPath(url));
  const { session } = replayScenario(scenario);
  const materials = [...session.state.materials.values()];
  assert.ok(materials.some((m) => m.receivedAtMs - m.observedAtMs > 60_000));
  assert.ok(materials.some((m) => m.buffered !== null));
});

test("重复 messageId 统计遵循同设备判定", () => {
  const scenario = loadScenario(fileURLToPath(url));
  // 资料中 msg-003 出现在两台不同设备上：按契约属于不同事实，不算重传
  assert.equal(countRedeliveries(scenario), 0);
  const withDup = {
    ...scenario,
    messages: [
      ...scenario.messages,
      { ...scenario.messages[0], envelopeId: "env-extra" },
    ],
  };
  assert.equal(countRedeliveries(withDup), 1);
});

import { VirtualClock } from "../domain/clock.mjs";
import { Session } from "../domain/session.mjs";

/**
 * 把既有合成资料（docs/message-contract.md 定义的消息封装）回放进会话引擎。
 *
 * 映射规则：
 * - observedAt/receivedAt、messageId 去重、deviceEpoch 代际全部沿用原契约；
 * - qualityHint: reported -> good, review -> degraded；
 * - repeat_requested / handoff_noted 是控制类消息，映射为复测请求与交接事件；
 * - 资料中 receivedAt 晚于 observedAt 的消息自动带 buffered 传输标记。
 *
 * 回放时钟以资料最早 observedAt 为零点，保证演示可复现。
 */
export function replayScenario(scenario, options = {}) {
  const clock = new VirtualClock(options.startMs ?? Date.parse(scenario.recordedAt));
  const session = new Session(options.sessionId ?? scenario.scenarioId, clock, options.sessionOptions ?? {});

  const patient = scenario.actors.find((a) => a.role === "patient");
  const assistant = scenario.actors.find((a) => a.role === "triage_assistant");
  const receiver = scenario.actors.find((a) => a.role === "receiving_clinician");
  session.join(patient.actorId, "patient", patient.label);
  session.join(assistant.actorId, "ai_assistant", assistant.label);
  session.join(receiver.actorId, "clinician", receiver.label);

  const baseMs = Math.min(...scenario.messages.map((m) => Date.parse(m.observedAt)));
  const refOf = (iso) => Date.parse(iso) - baseMs;

  for (const device of scenario.devices) {
    const regMs = Date.parse(device.registeredAt);
    clock.set(Math.max(clock.now(), refOf(scenario.messages[0].observedAt) - 1_000));
    session.pairDevice({
      deviceId: device.deviceId,
      kind: device.kind,
      actorId: patient.actorId,
      epoch: device.epoch,
      clock: {
        pairedAtRef: clock.now(),
        pairedAtDevice: regMs - baseMs,
        offsetMs: regMs - baseMs - clock.now(),
        uncertaintyMs: 250,
      },
      label: device.deviceId,
    });
  }

  // 资料没有显式 scope 事件，回放时统一开一个患者展示范围
  session.startObservation(patient.actorId, "fixture_replay", { source: scenario.scenarioId });

  const seenMessageIds = new Set();
  const results = [];
  for (const message of scenario.messages) {
    clock.set(Math.max(clock.now(), refOf(message.receivedAt)));
    const common = {
      envelopeId: message.envelopeId,
      messageId: message.messageId,
      deviceId: message.deviceId,
      deviceEpoch: message.deviceEpoch,
      reportedBy: message.reportedBy,
      observedAt: Date.parse(message.observedAt) - baseMs,
      receivedAt: refOf(message.receivedAt),
      sequence: message.sequence,
    };
    const grade = message.payload?.qualityHint === "review" ? "degraded" : "good";
    const buffered = refOf(message.receivedAt) - refOf(message.observedAt) > 60_000;

    if (message.operation === "repeat_requested") {
      if (!seenMessageIds.has(message.messageId)) {
        session.requestRetest({
          actorId: assistant.actorId,
          metric: message.payload?.metric ?? "unspecified",
          reason: `资料消息 ${message.messageId} 触发的复测请求`,
        });
      }
      seenMessageIds.add(message.messageId);
      continue;
    }
    if (message.operation === "handoff_noted") {
      if (!seenMessageIds.has(message.messageId)) {
        session.initiateHandoff({
          fromActorId: assistant.actorId,
          toActorId: receiver.actorId,
          reason: "资料中的交接备注",
          summary: `契约版本 ${message.payload?.contractVersion ?? "未知"}`,
        });
        session.acceptHandoff(receiver.actorId);
      }
      seenMessageIds.add(message.messageId);
      continue;
    }

    const result = session.ingest({
      ...common,
      operation: message.operation,
      payload: message.payload,
      quality: { grade, issues: grade === "degraded" ? ["fixture:qualityHint=review"] : [] },
      buffered: buffered ? { bufferedAtMs: refOf(message.observedAt), flushedAtMs: refOf(message.receivedAt) } : null,
    });
    seenMessageIds.add(message.messageId);
    results.push(result);
  }

  return { session, results, baseMs, redeliveries: countRedeliveries(scenario) };
}

/** 契约定义：相同 messageId 重复到达不产生第二份事实（按同设备判定，跨设备同名是不同事实）。 */
export function countRedeliveries(scenario) {
  const seen = new Set();
  let count = 0;
  for (const message of scenario.messages) {
    const key = `${message.deviceId}:${message.messageId}`;
    if (seen.has(key)) count += 1;
    seen.add(key);
  }
  return count;
}

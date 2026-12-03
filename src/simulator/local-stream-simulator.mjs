import { VirtualClock } from "../domain/clock.mjs";
import { newId } from "../domain/ids.mjs";

/**
 * 可复用的本地流模拟器：
 * - 每台设备有独立时钟（偏移/漂移/不确定度），模拟手机摄像头、听诊器、血氧仪等；
 * - 支持弱网离线：离线期间消息进入设备本地队列，恢复后按原始采集顺序补传，
 *   补传消息携带 buffered 标记与断网 id，observedAt 保持设备采集时刻；
 * - 支持丢包（序列号缺口）、质量降级、换机、重新配对；
 * - 虚拟时钟步进驱动，测试与演示完全可复现；另提供 realtime 模式。
 */
export class LocalStreamSimulator {
  constructor(options = {}) {
    this.clock = options.clock ?? new VirtualClock(options.startMs ?? 0);
    this._devices = new Map();
    this._online = true;
    this._currentGap = null;
    this._gaps = [];
    this._dropNext = new Set();
  }

  get online() {
    return this._online;
  }

  /**
   * 注册一台模拟设备并返回可直接用于 session.pairDevice 的时钟参数。
   */
  registerDevice(input) {
    const { deviceId, kind, offsetMs = 0, driftPpm = 0, uncertaintyMs = 0, actorId, label = deviceId } = input;
    if (this._devices.has(deviceId)) throw new Error(`设备已注册：${deviceId}`);
    const pairedAtRef = this.clock.now();
    const device = {
      deviceId,
      kind,
      label,
      actorId,
      clock: { offsetMs, driftPpm, uncertaintyMs, pairedAtRef, pairedAtDevice: pairedAtRef - offsetMs },
      sequence: 0,
      queue: [],
      history: [],
    };
    this._devices.set(deviceId, device);
    return {
      deviceId,
      kind,
      actorId,
      label,
      clock: { ...device.clock },
    };
  }

  _device(deviceId) {
    const device = this._devices.get(deviceId);
    if (!device) throw new Error(`模拟设备未注册：${deviceId}`);
    return device;
  }

  /** 设备本地时钟读数（参考时钟 + 偏移），observedAt 永远来自这里。 */
  deviceTime(deviceId) {
    const device = this._device(deviceId);
    return this.clock.now() + device.clock.offsetMs;
  }

  advance(ms) {
    this.clock.advance(ms);
    return this.clock.now();
  }

  /** 进入弱网离线：后续消息只在设备本地暂存。 */
  goOffline(note = "模拟弱网中断") {
    if (!this._online) throw new Error("当前已离线");
    this._online = false;
    this._currentGap = {
      gapId: newId("gap"),
      startedAtMs: this.clock.now(),
      note,
      queued: [],
    };
    this._gaps.push(this._currentGap);
    return this._currentGap.gapId;
  }

  /** 恢复网络：按采集顺序补传全部暂存消息。 */
  goOnline() {
    if (this._online) throw new Error("当前已在线");
    this._online = true;
    const gap = this._currentGap;
    gap.endedAtMs = this.clock.now();
    gap.recoveredAtMs = this.clock.now();
    const flushed = [];
    for (const deviceId of this._devices.keys()) {
      const device = this._device(deviceId);
      while (device.queue.length) {
        const envelope = device.queue.shift();
        envelope.receivedAt = this.clock.now();
        envelope.buffered = {
          bufferedAtMs: envelope._bufferedAt,
          flushedAtMs: this.clock.now(),
          outageId: gap.gapId,
        };
        delete envelope._bufferedAt;
        flushed.push(envelope);
      }
    }
    flushed.sort((a, b) => a.observedAt - b.observedAt || a.sequence - b.sequence);
    this._currentGap = null;
    return { gap, envelopes: flushed };
  }

  /** 安排下一条该设备消息在传输中丢失（序列号缺口，之后恢复）。 */
  scheduleDrop(deviceId) {
    this._dropNext.add(deviceId);
  }

  /**
   * 产生一条设备消息。
   * @returns 在线时返回 envelope；离线时返回 null（消息进本地队列）。
   */
  emit(input) {
    const { deviceId, operation, payload = {}, quality = { grade: "good" }, reportedBy = null, observedAt = null } = input;
    const device = this._device(deviceId);
    device.sequence += 1;
    const sequence = device.sequence;

    if (this._dropNext.has(deviceId)) {
      this._dropNext.delete(deviceId);
      device.history.push({ sequence, status: "dropped", at: this.clock.now() });
      return null;
    }

    const observedAtMs = observedAt ?? this.deviceTime(deviceId);
    const envelope = {
      envelopeId: newId("env"),
      messageId: newId("msg"),
      deviceId,
      operation,
      reportedBy: reportedBy ?? device.actorId,
      sequence,
      observedAt: observedAtMs,
      receivedAt: this.clock.now(),
      payload: { ...payload },
      quality: { ...quality },
      gapId: this._currentGap?.gapId ?? null,
    };
    device.history.push({ sequence, status: this._online ? "sent" : "queued", at: this.clock.now() });

    if (!this._online) {
      envelope._bufferedAt = this.clock.now();
      device.queue.push(envelope);
      this._currentGap.queued.push(envelope.envelopeId);
      return null;
    }
    return envelope;
  }

  /** 便捷方法：视频片段（带采集时长）。 */
  emitVideo(deviceId, payload = {}, quality = { grade: "good" }) {
    const start = this.deviceTime(deviceId);
    const envelope = this.emit({
      deviceId,
      operation: "video_segment",
      payload: { durationMs: 1_500, ...payload },
      quality,
      observedAt: start,
    });
    if (envelope) envelope.observedEndAt = start + (payload.durationMs ?? 1_500);
    return envelope;
  }

  emitAudio(deviceId, payload = {}, quality = { grade: "good" }) {
    const start = this.deviceTime(deviceId);
    const envelope = this.emit({
      deviceId,
      operation: "audio_segment",
      payload: { durationMs: 1_500, ...payload },
      quality,
      observedAt: start,
    });
    if (envelope) envelope.observedEndAt = start + (payload.durationMs ?? 1_500);
    return envelope;
  }

  emitReading(deviceId, metric, value, extra = {}, quality = { grade: "good" }) {
    return this.emit({
      deviceId,
      operation: "device_reading",
      payload: { metric, value, ...extra },
      quality,
    });
  }

  /** 换机：注册新设备并返回 pairDevice 所需参数（携带 replaceDeviceId）。 */
  replacementDevice(input) {
    const reg = this.registerDevice(input);
    return { ...reg, replaceDeviceId: input.replaceDeviceId };
  }

  get gaps() {
    return this._gaps.map((g) => ({ ...g }));
  }

  deviceState(deviceId) {
    const device = this._device(deviceId);
    return {
      deviceId,
      sequence: device.sequence,
      queued: device.queue.length,
      history: device.history.map((h) => ({ ...h })),
    };
  }
}

/**
 * 实时模式封装：在真实时间里按 intervalMs 周期产生读数。
 * 返回控制器，stop() 取消定时器。
 */
export function startRealtimeStream(simulator, input) {
  const { deviceId, metric, intervalMs = 1_000, valueFn, quality = { grade: "good" } } = input;
  const timer = setInterval(() => {
    const value = typeof valueFn === "function" ? valueFn() : valueFn;
    simulator.emitReading(deviceId, metric, value, {}, quality);
  }, intervalMs);
  return { stop: () => clearInterval(timer) };
}

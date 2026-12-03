import { ValidationError } from "./errors.mjs";

/**
 * 可注入的会话虚拟时钟。
 * 领域逻辑只通过 now() 记录日志时间；测试和演示可以固定步进，保证可复现。
 */
export class VirtualClock {
  constructor(initialMs = 0) {
    this.ms = initialMs;
  }

  now() {
    return this.ms;
  }

  advance(ms) {
    if (!Number.isFinite(ms) || ms < 0) throw new ValidationError("时钟只能向前推进", { ms });
    this.ms += ms;
    return this.ms;
  }

  set(ms) {
    if (ms < this.ms) throw new ValidationError("时钟不能回拨", { ms, current: this.ms });
    this.ms = ms;
  }
}

/**
 * 设备时钟注册：每台设备保留独立采集时钟的校准参数。
 *
 * - offsetMs：设备时钟相对会话参考时钟的固定偏差（deviceClock = reference + offsetMs + drift*elapsed）
 * - driftPpm：漂移（百万分之一），随配对后经过的时间累积
 * - uncertaintyMs：对齐不确定度，决定参考区间的宽度
 *
 * 对齐永远基于 observedAt（设备采集时刻），receivedAt 不参与任何时间关联计算。
 */
export class ClockRegistry {
  constructor() {
    this._clocks = new Map();
  }

  /**
   * 登记/校准设备时钟。
   * @param {string} deviceId
   * @param {object} entry { offsetMs, driftPpm, uncertaintyMs, pairedAtRef, pairedAtDevice }
   */
  register(deviceId, entry = {}) {
    const {
      offsetMs = 0,
      driftPpm = 0,
      uncertaintyMs = 0,
      pairedAtRef = 0,
      pairedAtDevice = pairedAtRef - offsetMs,
    } = entry;
    this._clocks.set(deviceId, {
      offsetMs,
      driftPpm,
      uncertaintyMs,
      pairedAtRef,
      pairedAtDevice: Number.isFinite(pairedAtDevice) ? pairedAtDevice : pairedAtRef - offsetMs,
    });
  }

  has(deviceId) {
    return this._clocks.has(deviceId);
  }

  get(deviceId) {
    const entry = this._clocks.get(deviceId);
    if (!entry) throw new ValidationError("设备时钟未登记，无法对齐采集时间", { deviceId });
    return { ...entry };
  }

  /**
   * 把设备采集时刻对齐到会话参考时刻。
   * @returns {{ refMs:number, intervalMs:[number,number], uncertaintyMs:number }}
   */
  align(deviceId, observedAtMs) {
    const c = this.get(deviceId);
    const elapsedDevice = observedAtMs - c.pairedAtDevice;
    const driftMs = (elapsedDevice * c.driftPpm) / 1_000_000;
    const refMs = c.pairedAtRef + elapsedDevice + driftMs;
    return {
      refMs,
      intervalMs: [refMs - c.uncertaintyMs, refMs + c.uncertaintyMs],
      uncertaintyMs: c.uncertaintyMs,
    };
  }

  /** 片段同时有起止采集时间时，对齐成参考区间（不确定度向外扩张）。 */
  alignRange(deviceId, observedStartMs, observedEndMs) {
    if (observedEndMs < observedStartMs) {
      throw new ValidationError("采集结束时间早于开始时间", { observedStartMs, observedEndMs });
    }
    const start = this.align(deviceId, observedStartMs);
    const end = this.align(deviceId, observedEndMs);
    return {
      startRefMs: start.refMs,
      endRefMs: end.refMs,
      intervalMs: [start.intervalMs[0], end.intervalMs[1]],
      uncertaintyMs: Math.max(start.uncertaintyMs, end.uncertaintyMs),
    };
  }

  /** 两个参考区间是否重叠（可外扩一个公共容差，吸收未被校准覆盖的微小误差）。 */
  static overlaps(a, b, toleranceMs = 0) {
    return a[0] - toleranceMs <= b[1] && b[0] - toleranceMs <= a[1];
  }
}

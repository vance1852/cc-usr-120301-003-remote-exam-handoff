import { newId } from "./ids.mjs";

/**
 * 不可变事件日志：会话内所有事实以追加事件保存。
 * - 事件一经写入即冻结（Object.freeze 深冻结），审计链不允许就地修改；
 * - 更正通过新事件表达（如 qualityMarked / dispositionFlaggedForReview）；
 * - logTime 来自注入时钟（记录入日志的时刻），与事件载荷中的采集时间严格分开。
 */
export class EventLog {
  constructor(clock) {
    if (!clock || typeof clock.now !== "function") throw new TypeError("EventLog 需要时钟");
    this._clock = clock;
    this._events = [];
  }

  append(type, payload = {}) {
    const event = deepFreeze({
      eventId: newId("evt"),
      type,
      logTime: this._clock.now(),
      payload: deepFreeze({ ...payload }),
    });
    this._events.push(event);
    return event;
  }

  list() {
    return this._events.slice();
  }

  *[Symbol.iterator]() {
    yield* this._events;
  }

  get length() {
    return this._events.length;
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

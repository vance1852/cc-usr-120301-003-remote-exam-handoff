/** 领域错误：携带稳定 code，便于 HTTP 层和测试区分。 */
export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends DomainError {
  constructor(message, details = {}) {
    super("VALIDATION_ERROR", message, details);
    this.name = "ValidationError";
  }
}

export class StateError extends DomainError {
  constructor(message, details = {}) {
    super("STATE_ERROR", message, details);
    this.name = "StateError";
  }
}

/** 设备代际不匹配：消息来自旧配对，必须重新配对后才能进入会话。 */
export class EpochMismatchError extends DomainError {
  constructor(message, details = {}) {
    super("EPOCH_MISMATCH", message, details);
    this.name = "EpochMismatchError";
  }
}

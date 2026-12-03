let counter = 0;

/** 生成带前缀的本地唯一标识；仅用于单机进程，不依赖外部服务。 */
export function newId(prefix) {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}_${counter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

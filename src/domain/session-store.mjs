/**
 * 本地会话仓库：支持一场问诊结束后，另一场问诊按 id 查回
 * 当前可依赖组合、待办与前序结论。纯内存、进程内可用。
 */
export class SessionStore {
  constructor() {
    this._sessions = new Map();
  }

  save(session) {
    this._sessions.set(session.sessionId, session);
    return session;
  }

  get(sessionId) {
    const session = this._sessions.get(sessionId);
    if (!session) throw new Error(`会话不存在：${sessionId}`);
    return session;
  }

  has(sessionId) {
    return this._sessions.has(sessionId);
  }

  list() {
    return [...this._sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      status: s.state.status,
      owner: s.state.owner,
      materialCount: s.state.materials.size,
      eventCount: s.log.length,
    }));
  }
}

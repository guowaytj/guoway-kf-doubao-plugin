/**
 * 会话上下文：内存保存每个会话最近若干轮对话，重启后首条消息会从服务端补拉历史。
 * 容量与 TTL 做上限保护，避免长时间运行内存膨胀。
 */
export class SessionStore {
  constructor({ maxSessions = 500, ttlMs = 2 * 60 * 60 * 1000, maxTurns = 12 } = {}) {
    this.maxSessions = maxSessions;
    this.ttlMs = ttlMs;
    this.maxTurns = maxTurns;
    this.map = new Map(); // sessionId -> { turns: [{role, content}], updatedAt }
  }

  has(sessionId) {
    const entry = this.map.get(sessionId);
    if (!entry) return false;
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.map.delete(sessionId);
      return false;
    }
    return true;
  }

  get(sessionId) {
    if (!this.has(sessionId)) return [];
    return this.map.get(sessionId).turns;
  }

  hydrate(sessionId, turns) {
    if (this.has(sessionId) || !Array.isArray(turns) || turns.length === 0) return;
    this.map.set(sessionId, {
      turns: turns.slice(-this.maxTurns),
      updatedAt: Date.now()
    });
    this.prune();
  }

  append(sessionId, role, content) {
    if (!content) return;
    const entry = this.map.get(sessionId) || { turns: [], updatedAt: Date.now() };
    entry.turns.push({ role, content: String(content).slice(0, 2000) });
    if (entry.turns.length > this.maxTurns) {
      entry.turns = entry.turns.slice(-this.maxTurns);
    }
    entry.updatedAt = Date.now();
    this.map.set(sessionId, entry);
    this.prune();
  }

  prune() {
    if (this.map.size <= this.maxSessions) return;
    const entries = [...this.map.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    for (let i = 0; i < entries.length - this.maxSessions; i++) {
      this.map.delete(entries[i][0]);
    }
  }

  get size() {
    return this.map.size;
  }
}

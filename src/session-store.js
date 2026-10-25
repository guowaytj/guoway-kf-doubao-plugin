/**
 * 会话上下文：内存保存每个会话最近若干条对话，重启后首条消息会从服务端补拉历史。
 * 条数、总字符数、单条长度、会话数、TTL 都做上限，避免长会话让提示词无限膨胀。
 */
export class SessionStore {
  constructor({
    maxSessions = 500,
    ttlMs = 2 * 60 * 60 * 1000,
    maxTurns = 12,
    maxChars = 8000,
    maxCharsPerMessage = 2000
  } = {}) {
    this.maxSessions = maxSessions;
    this.ttlMs = ttlMs;
    this.maxTurns = maxTurns;
    this.maxChars = maxChars;
    this.maxCharsPerMessage = maxCharsPerMessage;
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
    return this.trim(this.map.get(sessionId).turns);
  }

  hydrate(sessionId, turns) {
    if (this.has(sessionId) || !Array.isArray(turns) || turns.length === 0) return;
    const clipped = turns.map((turn) => ({
      role: turn?.role === 'assistant' ? 'assistant' : 'user',
      content: String(turn?.content ?? '').slice(0, this.maxCharsPerMessage)
    }));
    this.map.set(sessionId, {
      turns: this.trim(clipped),
      updatedAt: Date.now()
    });
    this.prune();
  }

  // 从最近一条往前累加，先到条数上限或字符预算就停，保证留下的是最近的上下文
  trim(turns) {
    const kept = [];
    let chars = 0;
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (!turn?.content) continue;
      if (kept.length >= this.maxTurns) break;
      const content = String(turn.content);
      // 最近一条始终保留，避免超长消息把历史清空
      if (kept.length > 0 && chars + content.length > this.maxChars) break;
      kept.push({ role: turn.role === 'user' ? 'user' : 'assistant', content });
      chars += content.length;
    }
    return kept.reverse();
  }

  append(sessionId, role, content) {
    if (!content) return;
    const entry = this.map.get(sessionId) || { turns: [], updatedAt: Date.now() };
    const turn = { role: role === 'user' ? 'user' : 'assistant', content: String(content).slice(0, this.maxCharsPerMessage) };
    entry.turns = this.trim([...entry.turns, turn]);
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

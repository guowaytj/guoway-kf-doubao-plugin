/**
 * 会话静默表：坐席接入（session_transfer）/ 会话关闭（session_closed）后 Bot 不再回复该会话。
 *
 * 为什么需要 TTL：WS 事件只是加速通道，丢失时靠消息体 serve_status 兜底；
 * 静默若永久生效，事件误报或会话重新进入机器人阶段会让该访客被永久忽略。
 * 30 分钟后自动解除，与会话实际生命周期大致对齐。
 */
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 1000;

export function createMuteStore({ ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  const entries = new Map(); // sessionId -> { reason, expireAt }

  function isMuted(sessionId) {
    const key = String(sessionId ?? '');
    if (!key) return false;
    const entry = entries.get(key);
    if (!entry) return false;
    if (entry.expireAt <= Date.now()) {
      entries.delete(key);
      return false;
    }
    return true;
  }

  function mute(sessionId, reason) {
    const key = String(sessionId ?? '');
    if (!key) return false;
    // 重新插入到队尾，保证上限淘汰时优先丢弃最久未更新的会话
    entries.delete(key);
    entries.set(key, { reason: String(reason || 'muted'), expireAt: Date.now() + ttlMs });
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
    }
    return true;
  }

  function clear() {
    entries.clear();
  }

  return {
    isMuted,
    mute,
    clear,
    get size() {
      return entries.size;
    }
  };
}

/**
 * 取会话最近 limit 条消息（时间正序）。
 *
 * 新服务端支持 latest=true，一次请求即可；旧服务端的 /messages 是 ASC 分页，
 * page=1 返回最早的消息，所以要改取最后一页，不足时再拼上一页。
 */
export async function loadRecentMessages(imClient, sessionId, limit) {
  const first = await imClient.getMessagesPage(sessionId, { latest: true, pageSize: limit });
  // 新服务端已标记 latest，或消息总量不足一页：first.list 就是全部/最近的消息
  if (first.latest || first.total <= limit) return first.list;

  const lastPageNo = Math.ceil(first.total / limit);
  const last = await imClient.getMessagesPage(sessionId, { page: lastPageNo, pageSize: limit });
  if (last.list.length >= limit || lastPageNo <= 1) return last.list;

  const prev = await imClient.getMessagesPage(sessionId, { page: lastPageNo - 1, pageSize: limit });
  return [...prev.list, ...last.list].slice(-limit);
}

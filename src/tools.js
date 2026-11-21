/**
 * 工具实现：供 REST（/tools/*）与 MCP（/mcp）共用。
 * 参数统一使用下划线风格，与 openapi.json / MCP inputSchema 保持一致。
 */
import { uuidv7 } from './uuid.js';
import { httpError } from './http-util.js';

export function createTools({ imClient, isMuted, onSent, onTransferred }) {
  async function send_message(args = {}) {
    const sessionId = String(args.session_id || '').trim();
    const content = String(args.content || '').trim();
    if (!sessionId || !content) throw httpError(400, 'session_id 与 content 必填');
    // 转人工 / 会话关闭后 Bot 主动发消息会打扰人工接待，直接拒绝
    if (isMuted?.(sessionId)) throw httpError(409, '会话已转人工或已关闭，Bot 已停止发送消息');
    const msgType = Number(args.msg_type || 1);
    const clientMsgId = String(args.client_msg_id || `tool-${uuidv7()}`).slice(0, 64);
    const data = await imClient.sendMessage({ sessionId, content, msgType, clientMsgId });
    onSent?.();
    return data;
  }

  async function transfer_to_human(args = {}) {
    const sessionId = String(args.session_id || '').trim();
    if (!sessionId) throw httpError(400, 'session_id 必填');
    const data = await imClient.transferToHuman(sessionId);
    onTransferred?.(sessionId, data);
    return data;
  }

  async function get_messages(args = {}) {
    const sessionId = String(args.session_id || '').trim();
    if (!sessionId) throw httpError(400, 'session_id 必填');
    const page = Number(args.page || 1);
    const pageSize = Number(args.page_size || 20);
    const list = await imClient.getMessages(sessionId, {
      page: Number.isFinite(page) && page > 0 ? page : 1,
      pageSize: Number.isFinite(pageSize) && pageSize > 0 ? Math.min(pageSize, 100) : 20
    });
    return { list, total: list.length };
  }

  return { send_message, transfer_to_human, get_messages };
}

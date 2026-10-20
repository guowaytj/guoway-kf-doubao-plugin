/**
 * 插件对外 HTTP 服务：
 *   GET  /healthz                              健康检查与运行指标（无鉴权，便于探活）
 *   GET  /                                     插件简介
 *   POST /tools/send_message                   豆包智能体主动给访客发消息
 *   POST /tools/transfer_to_human              转人工
 *   GET  /tools/sessions/:id/messages          拉取会话历史
 *
 * 鉴权：配置 TOOL_TOKEN 时校验 Authorization: Bearer <token>；
 *       未配置时仅允许本机访问，避免工具接口被公网滥用。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { uuidv7 } from './uuid.js';
import { logger, maskId } from './logger.js';

const MAX_BODY_BYTES = 256 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function sendJSON(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('请求体超过 256KB'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function authorize(req, config) {
  const token = config.http.toolToken;
  if (token) {
    const header = String(req.headers.authorization || '');
    const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    return safeEqual(provided, token);
  }
  // 未配置令牌时仅允许本机回调
  return LOOPBACK.has(req.socket.remoteAddress || '');
}

export function createPluginServer({ config, imClient, getStats, onSent, onTransferred }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (req.method === 'GET' && path === '/healthz') {
        return sendJSON(res, 200, { ok: imClient.connected, ...getStats() });
      }

      if (req.method === 'GET' && path === '/') {
        return sendJSON(res, 200, {
          name: 'doubao-office-im-plugin',
          version: '1.0.0',
          agent_mode: config.agent.mode,
          endpoints: ['/healthz', '/tools/send_message', '/tools/transfer_to_human', '/tools/sessions/:id/messages']
        });
      }

      if (!path.startsWith('/tools/')) {
        return sendJSON(res, 404, { code: 404, message: 'not found' });
      }
      if (!authorize(req, config)) {
        return sendJSON(res, 401, { code: 401, message: '未授权：请配置 TOOL_TOKEN 并携带 Bearer 令牌' });
      }

      if (req.method === 'POST' && path === '/tools/send_message') {
        const body = await readBody(req);
        const sessionId = String(body.session_id || '').trim();
        const content = String(body.content || '').trim();
        if (!sessionId || !content) {
          return sendJSON(res, 400, { code: 400, message: 'session_id 与 content 必填' });
        }
        const msgType = Number(body.msg_type || 1);
        const clientMsgId = String(body.client_msg_id || `tool-${uuidv7()}`).slice(0, 64);
        const data = await imClient.sendMessage({ sessionId, content, msgType, clientMsgId });
        onSent?.();
        logger.info('工具接口发送消息成功', {
          session_id: maskId(sessionId),
          msg_id: data?.msg_id || ''
        });
        return sendJSON(res, 200, { code: 0, message: 'success', data });
      }

      if (req.method === 'POST' && path === '/tools/transfer_to_human') {
        const body = await readBody(req);
        const sessionId = String(body.session_id || '').trim();
        if (!sessionId) return sendJSON(res, 400, { code: 400, message: 'session_id 必填' });
        const data = await imClient.transferToHuman(sessionId);
        onTransferred?.();
        logger.info('工具接口转人工成功', { session_id: maskId(sessionId) });
        return sendJSON(res, 200, { code: 0, message: 'success', data });
      }

      const historyMatch = path.match(/^\/tools\/sessions\/([^/]+)\/messages$/);
      if (req.method === 'GET' && historyMatch) {
        const sessionId = decodeURIComponent(historyMatch[1]);
        const page = Number(url.searchParams.get('page') || 1);
        const pageSize = Number(url.searchParams.get('page_size') || 20);
        const list = await imClient.getMessages(sessionId, {
          page: Number.isFinite(page) && page > 0 ? page : 1,
          pageSize: Number.isFinite(pageSize) && pageSize > 0 ? Math.min(pageSize, 100) : 20
        });
        return sendJSON(res, 200, { code: 0, message: 'success', data: { list, total: list.length } });
      }

      return sendJSON(res, 404, { code: 404, message: 'not found' });
    } catch (err) {
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
      logger.warn('工具接口处理失败', { path, status, err });
      return sendJSON(res, status, { code: status, message: err.message || '内部错误' });
    }
  });

  return server;
}

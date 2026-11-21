/**
 * 插件对外 HTTP 服务：
 *   GET  /healthz                              健康检查与运行指标（无鉴权，便于探活）
 *   GET  /                                     插件简介
 *   POST /tools/send_message                   豆包智能体主动给访客发消息
 *   POST /tools/transfer_to_human              转人工
 *   GET  /tools/sessions/:id/messages          拉取会话历史
 *   POST /mcp                                  MCP 工具接口（供豆包工作等客户端连接）
 *
 * 鉴权：配置 TOOL_TOKEN 时校验 Authorization: Bearer <token>；
 *       未配置时仅允许本机访问，避免工具接口被公网滥用。
 */
import http from 'node:http';
import { isAuthorized, readBody, sendJSON } from './http-util.js';
import { createTools } from './tools.js';
import { createMcpHandler } from './mcp-server.js';
import { logger, maskId } from './logger.js';

export function createPluginServer({ config, imClient, getStats, isMuted, onSent, onTransferred }) {
  const tools = createTools({ imClient, isMuted, onSent, onTransferred });
  const handleMcp = config.mcp.enabled ? createMcpHandler({ config, tools }) : null;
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
          endpoints: [
            '/healthz',
            '/tools/send_message',
            '/tools/transfer_to_human',
            '/tools/sessions/:id/messages',
            ...(config.mcp.enabled ? [config.mcp.path] : [])
          ]
        });
      }

      if (handleMcp && path === config.mcp.path) {
        return handleMcp(req, res);
      }

      if (!path.startsWith('/tools/')) {
        return sendJSON(res, 404, { code: 404, message: 'not found' });
      }
      if (!isAuthorized(req, config)) {
        return sendJSON(res, 401, { code: 401, message: '未授权：请配置 TOOL_TOKEN 并携带 Bearer 令牌' });
      }

      if (req.method === 'POST' && path === '/tools/send_message') {
        const body = await readBody(req);
        const data = await tools.send_message(body);
        logger.info('工具接口发送消息成功', {
          session_id: maskId(String(body.session_id || '')),
          msg_id: data?.msg_id || ''
        });
        return sendJSON(res, 200, { code: 0, message: 'success', data });
      }

      if (req.method === 'POST' && path === '/tools/transfer_to_human') {
        const body = await readBody(req);
        const data = await tools.transfer_to_human(body);
        logger.info('工具接口转人工成功', { session_id: maskId(String(body.session_id || '')) });
        return sendJSON(res, 200, { code: 0, message: 'success', data });
      }

      const historyMatch = path.match(/^\/tools\/sessions\/([^/]+)\/messages$/);
      if (req.method === 'GET' && historyMatch) {
        const data = await tools.get_messages({
          session_id: decodeURIComponent(historyMatch[1]),
          page: url.searchParams.get('page'),
          page_size: url.searchParams.get('page_size')
        });
        return sendJSON(res, 200, { code: 0, message: 'success', data });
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

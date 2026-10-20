/**
 * MCP（Model Context Protocol）适配层：Streamable HTTP + JSON-RPC 2.0。
 *
 * 用途：让豆包工作桌面版等支持 MCP 的客户端直接调用插件工具
 *       （发消息 / 转人工 / 拉取会话历史）。
 *
 * 说明：
 *   - 只实现 POST 请求-响应模式，不提供服务端主动推送的 SSE 流（GET 返回 405）
 *   - 工具实现与 REST 工具接口共用 src/tools.js，鉴权、计数、幂等行为一致
 */
import { isAuthorized, readBody, sendEmpty, sendJSON } from './http-util.js';
import { logger, maskId } from './logger.js';
import { uuidv7 } from './uuid.js';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const SERVER_INFO = {
  name: 'doubao-office-im-plugin',
  title: '豆包办公 · 果唯云客服桥接插件',
  version: '1.0.0'
};

const TOOLS = [
  {
    name: 'send_message',
    title: '给访客发送消息',
    description:
      '向指定会话的访客发送一条文本或 Markdown 消息。session_id 来自 bot_message_receive 事件或会话历史。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '会话 ID' },
        content: { type: 'string', description: '消息内容（纯文本，最多 4000 字）' },
        msg_type: { type: 'integer', enum: [1, 6], default: 1, description: '1 文本 / 6 Markdown' },
        client_msg_id: { type: 'string', description: '可选幂等键；相同值重复提交不会重复发消息' }
      },
      required: ['session_id', 'content']
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'transfer_to_human',
    title: '转接人工客服',
    description: '把指定会话转接给人工客服。无坐席在线时会自动排队并提示访客。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '会话 ID' }
      },
      required: ['session_id']
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'get_messages',
    title: '读取会话历史',
    description:
      '拉取指定会话的最近消息，content 已解密。用于补充上下文或确认访客是否收到回复。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '会话 ID' },
        page: { type: 'integer', default: 1, minimum: 1, description: '页码' },
        page_size: {
          type: 'integer',
          default: 20,
          minimum: 1,
          maximum: 100,
          description: '每页条数'
        }
      },
      required: ['session_id']
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  }
];

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function rpcFailure(code, message, data) {
  return Object.assign(new Error(message), { rpcCode: code, rpcData: data });
}

function formatResult(name, data) {
  if (name === 'transfer_to_human') {
    return data ? JSON.stringify(data, null, 2) : '已转人工';
  }
  return JSON.stringify(data ?? {}, null, 2);
}

async function callTool(params, tools) {
  const name = String(params?.name || '');
  const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
  if (!Object.prototype.hasOwnProperty.call(tools, name)) {
    throw rpcFailure(-32602, `未知工具：${name || '(空)'}`);
  }

  try {
    const data = await tools[name](args);
    logger.info('MCP 工具调用成功', {
      tool: name,
      session_id: maskId(String(args.session_id || ''))
    });
    return {
      content: [{ type: 'text', text: formatResult(name, data) }],
      structuredContent: data ?? {}
    };
  } catch (err) {
    logger.warn('MCP 工具调用失败', {
      tool: name,
      session_id: maskId(String(args.session_id || '')),
      err
    });
    return {
      content: [{ type: 'text', text: err.message || '工具执行失败' }],
      isError: true
    };
  }
}

async function dispatch(method, params, tools) {
  switch (method) {
    case 'initialize': {
      const requested = String(params?.protocolVersion || '');
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested)
        ? requested
        : SUPPORTED_PROTOCOLS[0];
      logger.info('MCP 客户端初始化', {
        client: params?.clientInfo?.name || '',
        client_version: params?.clientInfo?.version || '',
        protocol: protocolVersion
      });
      return {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          '本服务用于操作果唯云客服会话：给访客发消息、转人工、读取历史。session_id 可从 bot_message_receive 事件或会话列表获得。'
      };
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return {};
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call':
      return callTool(params, tools);
    default:
      throw rpcFailure(-32601, `Method not found: ${method}`);
  }
}

export function createMcpHandler({ config, tools }) {
  return async function handleMcp(req, res) {
    if (req.method === 'GET') {
      return sendJSON(
        res,
        405,
        rpcError(null, -32000, '本服务不提供服务端推送流，请使用 POST 发送 JSON-RPC 请求'),
        { Allow: 'POST' }
      );
    }
    if (req.method !== 'POST') {
      return sendJSON(res, 405, rpcError(null, -32000, '仅支持 POST'), { Allow: 'POST' });
    }
    if (!isAuthorized(req, config)) {
      return sendJSON(
        res,
        401,
        rpcError(null, -32001, '未授权：请携带 Authorization: Bearer <TOOL_TOKEN>')
      );
    }

    let payload;
    try {
      payload = await readBody(req);
    } catch (err) {
      return sendJSON(res, err.status || 400, rpcError(null, -32700, err.message));
    }

    if (Array.isArray(payload)) {
      return sendJSON(res, 400, rpcError(null, -32600, '不支持 JSON-RPC 批量请求'));
    }
    if (
      !payload ||
      typeof payload !== 'object' ||
      payload.jsonrpc !== '2.0' ||
      typeof payload.method !== 'string'
    ) {
      return sendJSON(res, 400, rpcError(payload?.id ?? null, -32600, 'Invalid Request'));
    }

    const id = payload.id ?? null;
    const isNotification = !Object.prototype.hasOwnProperty.call(payload, 'id');
    try {
      const result = await dispatch(payload.method, payload.params, tools);
      if (isNotification) return sendEmpty(res, 202);
      const headers = {};
      if (payload.method === 'initialize') headers['Mcp-Session-Id'] = uuidv7();
      return sendJSON(res, 200, { jsonrpc: '2.0', id, result }, headers);
    } catch (err) {
      if (err.rpcCode) {
        if (isNotification) return sendEmpty(res, 202);
        return sendJSON(res, 200, rpcError(id, err.rpcCode, err.message, err.rpcData));
      }
      logger.error('MCP 请求处理失败', { method: payload.method, err });
      if (isNotification) return sendEmpty(res, 202);
      return sendJSON(res, 200, rpcError(id, -32603, err.message || '内部错误'));
    }
  };
}

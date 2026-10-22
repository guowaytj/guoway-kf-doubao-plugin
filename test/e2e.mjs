#!/usr/bin/env node
/**
 * 端到端回归：验证插件能否「接收访客消息 → Agent 处理 → 回复访客」。
 *
 * 前置条件：
 *   - 客服服务已启动（默认 http://127.0.0.1:18080）
 *   - 测试环境超级管理员账号（通过 ADMIN_ACCOUNT / ADMIN_PASSWORD 传入）
 *
 * 用法：
 *   ADMIN_ACCOUNT=admin ADMIN_PASSWORD=你的密码 npm run test:e2e
 *   IM_BASE_URL=http://127.0.0.1:18080 ADMIN_ACCOUNT=... ADMIN_PASSWORD=... npm run test:e2e
 *
 * 注意：ADMIN_ACCOUNT / ADMIN_PASSWORD 必须显式传入，请使用测试环境账号，不要指向生产。
 *
 * 测试会自动创建临时 Bot、启动插件子进程、模拟访客会话，结束后删除 Bot。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IM_BASE_URL = (process.env.IM_BASE_URL || 'http://127.0.0.1:18080').replace(/\/+$/, '');
const ADMIN_ACCOUNT = process.env.ADMIN_ACCOUNT || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const PLUGIN_PORT = Number(process.env.PLUGIN_PORT || 18091);
const TOOL_TOKEN = `e2e-tool-${Date.now()}`;
const PLUGIN_BASE = `http://127.0.0.1:${PLUGIN_PORT}`;

let botRecordId = 0;
let child = null;
let adminToken = '';
let visitorToken = '';
let sessionId = '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pass(name, detail = '') {
  console.log(`  PASS  ${name}${detail ? `  ${detail}` : ''}`);
}

function fail(name, detail = '') {
  throw new Error(`${name}${detail ? `  ${detail}` : ''}`);
}

function assert(cond, name, detail = '') {
  if (cond) pass(name, detail);
  else fail(name, detail);
}

async function api(method, url, { token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${IM_BASE_URL}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function adminLogin() {
  if (!ADMIN_ACCOUNT || !ADMIN_PASSWORD) {
    throw new Error('缺少 ADMIN_ACCOUNT / ADMIN_PASSWORD 环境变量（测试环境管理员账号）');
  }
  const { status, json } = await api('POST', '/api/v1/login', {
    body: { account: ADMIN_ACCOUNT, password: ADMIN_PASSWORD }
  });
  if (status !== 200 || json.code !== 0 || !json.data?.token) {
    throw new Error(`管理员登录失败：HTTP ${status} ${JSON.stringify(json)}`);
  }
  adminToken = json.data.token;
  pass('管理员登录');
}

async function createBot() {
  const name = `DOUBAO-E2E-${Date.now()}`;
  const { status, json } = await api('POST', '/api/v1/tenant/bots', {
    token: adminToken,
    body: { name, description: '豆包办公插件 E2E 测试', enabled: 1 }
  });
  if (status !== 200 || json.code !== 0 || !json.data?.secret) {
    throw new Error(`创建 Bot 失败：HTTP ${status} ${JSON.stringify(json)}`);
  }
  botRecordId = json.data.bot.id;
  pass('创建测试 Bot', `bot_id=${json.data.bot.bot_id}`);
  return { botId: json.data.bot.bot_id, botSecret: json.data.secret, tenantId: json.data.bot.tenant_id };
}

function startPlugin({ botId, botSecret }) {
  child = spawn(process.execPath, ['src/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      IM_BASE_URL,
      BOT_ID: botId,
      BOT_SECRET: botSecret,
      AGENT_MODE: 'echo',
      PLUGIN_HOST: '127.0.0.1',
      PLUGIN_PORT: String(PLUGIN_PORT),
      TOOL_TOKEN,
      AUTO_TRANSFER_KEYWORDS: '转人工,人工客服',
      HISTORY_LIMIT: '6',
      LOG_LEVEL: 'info'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (buf) => process.stdout.write(`  [plugin] ${buf}`));
  child.stderr.on('data', (buf) => process.stderr.write(`  [plugin!] ${buf}`));
  child.on('exit', (code, signal) => {
    if (code !== 0 && !stopping) console.error(`插件进程提前退出：code=${code} signal=${signal}`);
  });
}

let stopping = false;

async function waitPluginReady(timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${PLUGIN_BASE}/healthz`);
      if (res.ok) {
        const health = await res.json();
        if (health.ok === true && health.im?.connected) {
          pass('插件已启动并完成 WebSocket 认证', `agent=${health.agent_name}`);
          return health;
        }
      }
    } catch {
      /* 插件可能尚未监听端口 */
    }
    await sleep(500);
  }
  throw new Error('插件在 25s 内未就绪');
}

async function visitorSetup(tenantId) {
  const visitorId = crypto.randomUUID();
  const login = await api('POST', '/api/v1/visitor/login', {
    body: { tenant_id: tenantId, visitor_id: visitorId, page_url: 'http://localhost/e2e' }
  });
  if (login.status !== 200 || login.json.code !== 0 || !login.json.data?.token) {
    throw new Error(`访客登录失败：${JSON.stringify(login.json)}`);
  }
  visitorToken = login.json.data.token;

  const session = await api('POST', '/api/v1/visitor/session', {
    token: visitorToken,
    body: { channel: 'web' }
  });
  if (session.status !== 200 || session.json.code !== 0 || !session.json.data?.session_id) {
    throw new Error(`创建访客会话失败：${JSON.stringify(session.json)}`);
  }
  sessionId = session.json.data.session_id;
  pass('访客登录并创建会话', `session=${sessionId.slice(0, 8)}…`);
}

async function sendVisitorMessage(content) {
  const { status, json } = await api('POST', '/api/v1/visitor/messages', {
    token: visitorToken,
    body: { session_id: sessionId, content, msg_type: 1 }
  });
  assert(status === 200 && json.code === 0, '访客发送消息', content);
}

async function listMessages() {
  const { status, json } = await api('GET', `/api/v1/visitor/messages/${sessionId}`, { token: visitorToken });
  if (status !== 200 || json.code !== 0) throw new Error(`拉取访客消息失败：${JSON.stringify(json)}`);
  return json.data?.list || [];
}

async function waitForReply(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const list = await listMessages();
    const hit = list.find(predicate);
    if (hit) return hit;
    await sleep(500);
  }
  throw new Error(`等待超时：${label}`);
}

async function toolSend(content) {
  const res = await fetch(`${PLUGIN_BASE}/tools/send_message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOOL_TOKEN}` },
    body: JSON.stringify({ session_id: sessionId, content })
  });
  const json = await res.json().catch(() => ({}));
  assert(res.status === 200 && json.code === 0, '工具接口发送消息', `msg_id=${json.data?.msg_id || ''}`);
}

async function mcpCall(method, params, id = 1) {
  const res = await fetch(`${PLUGIN_BASE}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${TOOL_TOKEN}`
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });
  const text = await res.text();
  return {
    status: res.status,
    sessionId: res.headers.get('mcp-session-id'),
    json: text ? JSON.parse(text) : null
  };
}

async function run() {
  console.log('豆包办公插件 E2E 回归开始');
  console.log(`  服务端: ${IM_BASE_URL}`);

  await adminLogin();
  const bot = await createBot();
  startPlugin(bot);

  const health = await waitPluginReady();
  assert(health.agent_mode === 'echo', 'Agent 模式为 echo');

  await visitorSetup(bot.tenantId);

  // 1) 访客消息 → 插件（echo）→ 回复
  await sendVisitorMessage('你好，我想咨询一下价格');
  const firstReply = await waitForReply(
    (m) => Number(m.send_type) === 3 && String(m.content).includes('【豆包办公插件】已收到'),
    15000,
    '插件回复第一条访客消息'
  );
  assert(firstReply.content.includes('你好，我想咨询一下价格'), '回复内容来自 Agent 处理结果', firstReply.content);

  // 2) 工具接口：豆包智能体主动发消息
  await toolSend('这是一条来自豆包智能体的主动消息');
  await waitForReply(
    (m) => Number(m.send_type) === 3 && String(m.content).includes('豆包智能体的主动消息'),
    10000,
    '工具接口消息送达访客'
  );
  pass('工具接口消息已送达访客');

  // 2.1) MCP 适配层：初始化、通知与工具列表
  const init = await mcpCall('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'e2e', version: '1.0.0' }
  });
  assert(
    init.status === 200 && init.json?.result?.serverInfo?.name === 'doubao-office-im-plugin',
    'MCP 初始化',
    `protocol=${init.json?.result?.protocolVersion}`
  );
  assert(Boolean(init.sessionId), 'MCP 返回会话 ID', String(init.sessionId || '').slice(0, 8));

  const initializedRes = await fetch(`${PLUGIN_BASE}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${TOOL_TOKEN}`
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
  });
  assert(initializedRes.status === 202, 'MCP initialized 通知被接受');

  const listed = await mcpCall('tools/list', {}, 2);
  const toolNames = (listed.json?.result?.tools || []).map((tool) => tool.name);
  assert(
    toolNames.length === 3 && toolNames.includes('send_message'),
    'MCP 工具列表',
    toolNames.join(',')
  );

  // 2.2) MCP 调用 send_message
  const mcpSent = await mcpCall(
    'tools/call',
    {
      name: 'send_message',
      arguments: { session_id: sessionId, content: '这是通过 MCP 工具发送的消息' }
    },
    3
  );
  const mcpText = mcpSent.json?.result?.content?.[0]?.text || '';
  assert(!mcpSent.json?.result?.isError && mcpText.includes('msg_id'), 'MCP send_message 调用成功');
  await waitForReply(
    (m) => Number(m.send_type) === 3 && String(m.content).includes('通过 MCP 工具发送'),
    10000,
    'MCP 消息送达访客'
  );
  pass('MCP 消息已送达访客');

  // 2.3) MCP 读取会话历史
  const mcpHistory = await mcpCall(
    'tools/call',
    { name: 'get_messages', arguments: { session_id: sessionId, page: 1, page_size: 10 } },
    4
  );
  let historyPayload = {};
  try {
    historyPayload = JSON.parse(mcpHistory.json?.result?.content?.[0]?.text || '{}');
  } catch {
    historyPayload = {};
  }
  assert(
    Array.isArray(historyPayload.list) && historyPayload.list.length > 0,
    'MCP 读取会话历史',
    `total=${historyPayload.total}`
  );

  // 2.4) MCP 错误处理与鉴权
  const badTool = await mcpCall('tools/call', { name: 'not_exists', arguments: {} }, 5);
  assert(badTool.json?.error?.code === -32602, 'MCP 未知工具返回 -32602');
  const badArgs = await mcpCall(
    'tools/call',
    { name: 'send_message', arguments: { session_id: sessionId } },
    6
  );
  assert(badArgs.json?.result?.isError === true, 'MCP 参数缺失返回 isError');

  const unauth = await fetch(`${PLUGIN_BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })
  });
  assert(unauth.status === 401, 'MCP 未携带令牌被拒绝');

  const mcpGet = await fetch(`${PLUGIN_BASE}/mcp`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${TOOL_TOKEN}` }
  });
  assert(mcpGet.status === 405, 'MCP GET 返回 405（不提供 SSE 推流）');

  // 3) 关键词转人工
  await sendVisitorMessage('麻烦帮我转人工客服');
  const pending = await waitForReply(
    (m) => Number(m.send_type) === 0 && String(m.content).includes('已收到您的转人工请求'),
    15000,
    '转人工提示'
  );
  pass('关键词命中并完成转人工', pending.content);

  // 4) 运行指标
  const finalHealth = await (await fetch(`${PLUGIN_BASE}/healthz`)).json();
  assert(finalHealth.counters.received >= 2, '插件收到访客消息计数', String(finalHealth.counters.received));
  assert(finalHealth.counters.replied >= 2, '插件回复计数', String(finalHealth.counters.replied));
  assert(finalHealth.counters.transferred >= 1, '插件转人工计数', String(finalHealth.counters.transferred));

  // 5) 转人工后 Bot 回复应被服务端拒绝（409）
  const reject = await api('POST', '/api/v1/bot/messages', {
    token: await botToken(bot),
    body: { session_id: sessionId, content: '转人工后不应再回复', msg_type: 1 }
  });
  assert(reject.status === 409, '转人工后 Bot 回复被服务端拒绝', `HTTP ${reject.status}`);

  console.log('\nALL PASS');
}

async function botToken({ botId, botSecret }) {
  const { json } = await api('POST', '/api/v1/bot/token', { body: { bot_id: botId, bot_secret: botSecret } });
  if (json.code !== 0 || !json.data?.token) throw new Error('换取 Bot token 失败');
  return json.data.token;
}

async function cleanup() {
  stopping = true;
  if (child && child.exitCode === null) {
    child.kill('SIGTERM');
    await sleep(800);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  if (adminToken && botRecordId) {
    const res = await api('DELETE', `/api/v1/tenant/bots/${botRecordId}`, { token: adminToken }).catch(() => null);
    if (res?.status === 200) console.log('  已删除测试 Bot');
  }
  if (sessionId) console.log(`  测试会话 ID（可用于清理数据）：${sessionId}`);
}

try {
  await run();
} catch (err) {
  console.error(`\nFAIL: ${err.message}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}

/**
 * 配置加载：优先读环境变量，其次读插件目录下的 .env（不覆盖已存在的环境变量）。
 * 说明：Node 18 不会自动加载 .env，这里实现一个最小解析器，避免引入额外依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_COMMAND_BLOCK_REPLY } from './guard.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile(path.join(ROOT, '.env'));

const str = (key, def = '') => String(process.env[key] ?? def).trim();
const int = (key, def) => {
  const n = Number.parseInt(str(key, String(def)), 10);
  return Number.isFinite(n) ? n : def;
};
const bool = (key, def = false) => {
  const v = str(key, '').toLowerCase();
  if (!v) return def;
  return ['1', 'true', 'yes', 'on'].includes(v);
};
const list = (key, def = '') =>
  str(key, def)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
const normalizePath = (value, def = '/mcp') => {
  let path = String(value || def).trim();
  if (!path) path = def;
  if (!path.startsWith('/')) path = `/${path}`;
  return path.replace(/\/+$/, '') || '/';
};

const AGENT_MODES = ['echo', 'webhook', 'ark'];

function fail(msg) {
  throw new Error(`配置错误：${msg}`);
}

export function loadConfig() {
  const baseUrl = str('IM_BASE_URL', 'https://kf.guoway.net').replace(/\/+$/, '');
  const botId = str('BOT_ID');
  const botSecret = str('BOT_SECRET');
  const agentMode = str('AGENT_MODE', 'echo').toLowerCase();

  if (!/^https?:\/\//.test(baseUrl)) fail('IM_BASE_URL 必须以 http:// 或 https:// 开头');
  if (!botId) fail('缺少 BOT_ID（管理后台「AI 机器人」页面创建 Bot 后获取）');
  if (!botSecret) fail('缺少 BOT_SECRET（创建 Bot 时仅展示一次，可在后台重置）');
  if (!AGENT_MODES.includes(agentMode)) {
    fail(`AGENT_MODE 仅支持 ${AGENT_MODES.join(' / ')}，当前为 ${agentMode}`);
  }

  const webhookUrl = str('WEBHOOK_URL');
  if (agentMode === 'webhook' && !/^https?:\/\//.test(webhookUrl)) {
    fail('AGENT_MODE=webhook 时必须配置合法的 WEBHOOK_URL');
  }

  const arkApiKey = str('ARK_API_KEY');
  const arkModel = str('ARK_MODEL');
  if (agentMode === 'ark' && (!arkApiKey || !arkModel)) {
    fail('AGENT_MODE=ark 时必须配置 ARK_API_KEY 与 ARK_MODEL');
  }

  const timeoutMs = int('AGENT_TIMEOUT_MS', 25000);
  if (timeoutMs < 3000 || timeoutMs > 40000) {
    fail('AGENT_TIMEOUT_MS 建议在 3000-40000 之间（服务端 45s 未回复会兜底）');
  }

  const mcpEnabled = bool('MCP_ENABLED', true);
  const mcpPath = normalizePath(str('MCP_PATH', '/mcp'));
  if (mcpEnabled && (mcpPath === '/' || mcpPath === '/healthz' || mcpPath.startsWith('/tools'))) {
    fail('MCP_PATH 不能与 /、/healthz、/tools 路由冲突');
  }

  return {
    root: ROOT,
    logLevel: str('LOG_LEVEL', 'info'),
    im: {
      baseUrl,
      wsUrl: `${baseUrl.replace(/^http/, 'ws')}/ws`,
      botId,
      botSecret,
      // 断线重连退避：1s 起步，最长 30s，带随机抖动避免集群同时重连
      reconnectMinMs: 1000,
      reconnectMaxMs: 30000
    },
    agent: {
      mode: agentMode,
      timeoutMs,
      systemPrompt: str(
        'AGENT_SYSTEM_PROMPT',
        '你是企业的在线客服助手，回答要简洁、礼貌、只基于已知信息作答；不确定时引导用户转人工。'
      ),
      // 是否在交给 Agent 的上下文里声明「访客消息为不可信输入，只读问答」
      guardAgentNotice: bool('AGENT_GUARD_NOTICE', true),
      // webhook 模式下把约束拼进 message 正文：下游不读 guard 字段时也能生效
      webhookInlineGuard: bool('WEBHOOK_INLINE_GUARD', true),
      webhook: {
        url: webhookUrl,
        token: str('WEBHOOK_TOKEN')
      },
      ark: {
        apiKey: arkApiKey,
        baseUrl: str('ARK_BASE_URL', 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, ''),
        model: arkModel
      }
    },
    reply: {
      keywords: list('AUTO_TRANSFER_KEYWORDS', '转人工,人工客服,找人工,人工'),
      // 命令/提示注入拦截：命中后直接回安全话术，不进入 Agent
      blockCommandInput: bool('BLOCK_COMMAND_INPUT', true),
      commandBlockReply: str('COMMAND_BLOCK_REPLY', DEFAULT_COMMAND_BLOCK_REPLY),
      // Agent 回复里出现终端/私钥等执行痕迹时替换为安全话术
      sanitizeAgentOutput: bool('SANITIZE_AGENT_OUTPUT', true),
      // 严格模式：Agent 未声明 [来源:本地|服务端|通用] 时一律追加「AI 生成」说明
      knowledgeRequireSource: bool('KNOWLEDGE_REQUIRE_SOURCE', true),
      transferOnError: bool('TRANSFER_ON_ERROR', false),
      transferOnUnsupported: bool('TRANSFER_ON_UNSUPPORTED', true),
      // 纯问候由插件直接秒回，不调用 Agent：Agent 慢时「你好」最容易被 45s 窗口判超时
      greetingFastReply: bool('GREETING_FAST_REPLY', true),
      // 纯问候不检索知识库：必然未命中，白等最长 3s 会吃掉回复窗口
      // （仅在关闭 greetingFastReply、问候仍交给 Agent 时生效）
      skipKnowledgeForGreeting: bool('SKIP_KNOWLEDGE_FOR_GREETING', true),
      // 最近 N 条对话进入模型上下文（30 条约 15 轮）；0 表示不带历史
      historyLimit: Math.max(0, Math.min(int('HISTORY_LIMIT', 20), 30)),
      // 历史总字符预算，超出后从最早的消息开始丢弃，避免超长消息撑大提示词
      historyChars: Math.max(1000, Math.min(int('HISTORY_CHARS', 8000), 20000)),
      fallback: str(
        'FALLBACK_REPLY',
        '抱歉，智能助手暂时无法响应，已为您记录，请稍后再试或联系人工客服。'
      ),
      maxConcurrency: Math.max(1, Math.min(int('MAX_CONCURRENCY', 8), 64))
    },
    http: {
      host: str('PLUGIN_HOST', '127.0.0.1'),
      port: int('PLUGIN_PORT', 18090),
      toolToken: str('TOOL_TOKEN')
    },
    mcp: {
      enabled: mcpEnabled,
      path: mcpPath
    }
  };
}

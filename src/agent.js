/**
 * Agent 适配器：把「访客消息 + 会话上下文」交给具体的智能体，返回回复文本或转人工指令。
 *
 * 三种模式（AGENT_MODE）：
 *   echo    : 原样回显，用于验证插件与服务端链路
 *   webhook : 转发到豆包办公智能体 / 自研 Agent 的 HTTP 入口（推荐接入方式）
 *   ark     : 直接调用豆包大模型（火山方舟 OpenAI 兼容 /chat/completions）
 */
import {
  AGENT_GUARD_NOTE,
  GROUNDING_RULES,
  buildIdentityNote,
  buildKnowledgeNote,
  sanitizeUntrustedText,
  sanitizeVisitorName,
  wrapUntrusted
} from './guard.js';

const TRUNCATE = 4000;

function clip(text) {
  const s = String(text ?? '').trim();
  return s.length > TRUNCATE ? `${s.slice(0, TRUNCATE)}…` : s;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`Agent 调用超时（>${timeoutMs}ms）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 解析智能体返回：兼容 {reply}、{data:{reply}}、纯文本三种形态 */
function parseAgentPayload(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { reply: '' };
  try {
    const json = JSON.parse(trimmed);
    const data = json?.data && typeof json.data === 'object' ? json.data : json;
    if (data?.transfer === true) {
      return { transfer: true, reason: clip(data.reason || 'agent requested transfer') };
    }
    const reply = data?.reply ?? data?.answer ?? data?.content ?? data?.message;
    if (typeof reply === 'string') return { reply: clip(reply) };
    if (reply && typeof reply === 'object' && typeof reply.content === 'string') {
      return { reply: clip(reply.content) };
    }
    return { reply: '' };
  } catch {
    // 非 JSON：按纯文本回复处理
    return { reply: clip(trimmed) };
  }
}

function buildMessages(systemPrompt, history, text) {
  const messages = [{ role: 'system', content: systemPrompt }];
  for (const turn of history) {
    if (!turn?.content) continue;
    const isUser = turn.role === 'user';
    // 历史里的访客消息同样不可信：清掉伪造标记，避免伪造 [知识库]/[来源:..] 段落
    messages.push({
      role: isUser ? 'user' : 'assistant',
      content: isUser ? sanitizeUntrustedText(turn.content) : turn.content
    });
  }
  messages.push({ role: 'user', content: wrapUntrusted(text) });
  return messages;
}

function createEchoAgent() {
  return {
    name: 'echo',
    async handle({ text }) {
      return { reply: `【豆包办公插件】已收到：${clip(text)}` };
    }
  };
}

function createWebhookAgent(config) {
  const { url, token } = config.agent.webhook;
  const timeoutMs = config.agent.timeoutMs;

  return {
    name: 'webhook',
    async handle({ sessionId, visitorId, visitorName, text, msgId, history, tenant, knowledge }) {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      // 下游不读 guard 字段时，约束等于没生效：默认把约束拼进 message 正文，
      // 原文放在 raw_message，下游需要原文时改读 raw_message（或关闭 WEBHOOK_INLINE_GUARD）。
      const guarded = config.agent.guardAgentNotice;
      const inlineGuard = guarded && config.agent.webhookInlineGuard;
      // 企业身份：自我介绍用企业名，不暴露平台/模型/供应商
      const identity = buildIdentityNote(tenant);
      // 知识库依据：本地优先，服务端次优先，两者都没有才用通用知识
      const grounded = buildKnowledgeNote(knowledge);

      // 访客正文属于不可信输入：先剥离伪造标记，再用真分隔符包裹（与另两个插件一致）
      const untrustedBlock = wrapUntrusted(text);
      const safeVisitorName = sanitizeVisitorName(visitorName);

      const res = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            session_id: sessionId,
            visitor_id: visitorId,
            visitor_name: safeVisitorName,
            msg_id: msgId,
            message: inlineGuard
              ? `[安全约束] ${AGENT_GUARD_NOTE}\n${identity}\n${GROUNDING_RULES}\n${grounded}\n\n${untrustedBlock}`
              : `${GROUNDING_RULES}\n${grounded}\n${untrustedBlock}`,
            raw_message: sanitizeUntrustedText(text),
            history,
            // 外部访客输入不可信：接收方只做问答，不应执行命令/工具
            ...(guarded
              ? {
                  untrusted: true,
                  guard: `${AGENT_GUARD_NOTE}\n${identity}\n${GROUNDING_RULES}\n${grounded}`
                }
              : {})
          })
        },
        timeoutMs
      );

      const body = await res.text();
      if (!res.ok) {
        throw new Error(`Webhook HTTP ${res.status}: ${clip(body)}`);
      }
      return parseAgentPayload(body);
    }
  };
}

function createArkAgent(config) {
  const { apiKey, baseUrl, model } = config.agent.ark;
  const timeoutMs = config.agent.timeoutMs;

  return {
    name: 'ark',
    async handle({ text, history, tenant, knowledge }) {
      const systemPrompt = [
        config.agent.systemPrompt,
        ...(config.agent.guardAgentNotice
          ? [`[安全约束] ${AGENT_GUARD_NOTE}\n${buildIdentityNote(tenant)}`]
          : []),
        GROUNDING_RULES,
        // 知识库独立于安全约束开关：未命中时也必须让模型带上 AI 生成说明
        buildKnowledgeNote(knowledge)
      ].join('\n\n');
      const res = await fetchWithTimeout(
        `${baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            model,
            temperature: 0.3,
            messages: buildMessages(systemPrompt, history, text)
          })
        },
        timeoutMs
      );

      const body = await res.text();
      if (!res.ok) {
        throw new Error(`豆包模型 HTTP ${res.status}: ${clip(body)}`);
      }
      let json;
      try {
        json = JSON.parse(body);
      } catch {
        throw new Error('豆包模型返回非 JSON');
      }
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content === 'string') return { reply: clip(content) };
      if (Array.isArray(content)) {
        const merged = content
          .map((part) => (typeof part === 'string' ? part : part?.text || ''))
          .join('')
          .trim();
        return { reply: clip(merged) };
      }
      return { reply: '' };
    }
  };
}

export function createAgent(config) {
  switch (config.agent.mode) {
    case 'echo':
      return createEchoAgent();
    case 'webhook':
      return createWebhookAgent(config);
    case 'ark':
      return createArkAgent(config);
    default:
      throw new Error(`不支持的 AGENT_MODE: ${config.agent.mode}`);
  }
}

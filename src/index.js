#!/usr/bin/env node
/**
 * 豆包办公插件入口。
 *
 * 链路：访客消息 → 服务端 Bot WebSocket 推送 → 本插件 → Agent（豆包模型 / 智能体 Webhook）
 *       → 调用 /api/v1/bot/messages 回复访客（或转人工）。
 *
 * 设计要点：
 *   - 同一会话串行处理，回复不乱序；全局并发受控
 *   - client_msg_id 使用访客消息的 msg_id，网络重试不会重复发消息
 *   - 本地按 msg_id 去重，断线重连后的重复推送不会触发二次回复
 *   - Agent 50s 内超时兜底，保证早于服务端 60s 的投递确认窗口
 */
import { loadConfig } from './config.js';
import { logger, maskId } from './logger.js';
import { ImClient } from './im-client.js';
import { createAgent } from './agent.js';
import { SessionStore } from './session-store.js';
import { loadRecentMessages } from './history.js';
import { KeyedQueue } from './queue.js';
import { createPluginServer } from './http-server.js';
import {
  DEFAULT_OUTPUT_BLOCK_REPLY,
  buildGreetingReply,
  extractReplySource,
  finalizeReply,
  inspectAgentReply,
  inspectVisitorText,
  isGreetingText
} from './guard.js';
import { createMuteStore } from './session-mute.js';

const config = loadConfig();
logger.setLevel(config.logLevel);

const startedAt = Date.now();
const stats = {
  received: 0,
  ignored: 0,
  replied: 0,
  failed: 0,
  transferred: 0,
  duplicates: 0,
  blocked: 0,
  filtered: 0,
  greeting: 0,
  sessionEvents: 0,
  muted: 0
};

const sessionStore = new SessionStore({
  // 内存里保留的条数不能比 HISTORY_LIMIT 小，否则配置 30 也只生效 12 条
  maxTurns: Math.max(12, config.reply.historyLimit),
  maxChars: config.reply.historyChars
});
const queue = new KeyedQueue({ concurrency: config.reply.maxConcurrency });
const agent = createAgent(config);
// 转人工 / 会话关闭后的静默表，TTL 到期自动解除，避免事件丢失时永久失联
const muted = createMuteStore();

// ---------------------------------------------------------------- 去重

const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX = 2000;
const seenMessages = new Map();

function isDuplicate(msgId) {
  const now = Date.now();
  if (seenMessages.size > DEDUP_MAX) {
    for (const [id, ts] of seenMessages) {
      if (now - ts > DEDUP_TTL_MS) seenMessages.delete(id);
    }
  }
  const prev = seenMessages.get(msgId);
  if (prev && now - prev < DEDUP_TTL_MS) return true;
  seenMessages.set(msgId, now);
  return false;
}

// ---------------------------------------------------------------- 知识库状态

// 会话 -> { serverMatched, unavailable, expireAt }：入站时记录，出站时消费一次。
// 主动消息（cron/工具）没有入站记录，不按知识库标注。
const KNOWLEDGE_STATE_TTL_MS = 10 * 60 * 1000;
const KNOWLEDGE_STATE_MAX = 1000;
const knowledgeState = new Map();

function recordKnowledgeState(sessionId, serverMatched, unavailable) {
  const key = String(sessionId ?? '');
  if (!key) return;
  knowledgeState.set(key, {
    serverMatched: serverMatched === true,
    unavailable: unavailable === true,
    expireAt: Date.now() + KNOWLEDGE_STATE_TTL_MS
  });
  if (knowledgeState.size <= KNOWLEDGE_STATE_MAX) return;
  const now = Date.now();
  for (const [id, entry] of knowledgeState) {
    if (entry.expireAt <= now) knowledgeState.delete(id);
  }
  while (knowledgeState.size > KNOWLEDGE_STATE_MAX) {
    knowledgeState.delete(knowledgeState.keys().next().value);
  }
}

function consumeKnowledgeState(sessionId) {
  const key = String(sessionId ?? '');
  const entry = knowledgeState.get(key);
  if (!entry) return null;
  knowledgeState.delete(key);
  return entry.expireAt > Date.now() ? entry : null;
}

// ---------------------------------------------------------------- 消息处理

const im = new ImClient(config, { onMessage: handleIncoming, onSessionEvent: handleSessionEvent });

function matchTransferKeyword(text) {
  const lower = String(text || '').toLowerCase();
  return config.reply.keywords.find((kw) => kw && lower.includes(kw.toLowerCase()));
}

async function transfer(sessionId, reason) {
  const data = await im.transferToHuman(sessionId);
  stats.transferred += 1;
  // 转人工成功后立即静默本会话：WS 事件可能延迟，等待期间的在飞回复不应再发出
  muted.mute(sessionId, `bot_transfer:${reason}`);
  logger.info('已转人工', { session_id: maskId(sessionId), reason, queue: data?.queue ?? null });
}

/**
 * 会话静默拦截：转人工 / 会话关闭后不再发送 Bot 消息。
 * 返回 false 表示已丢弃，避免调用方把拦截当成功。
 */
async function sendReply(sessionId, content, clientMsgId) {
  if (muted.isMuted(sessionId)) {
    stats.muted += 1;
    logger.info('会话已转人工或已关闭，丢弃待发送回复', { session_id: maskId(sessionId) });
    return false;
  }
  await im.sendMessage({ sessionId, content, clientMsgId });
  return true;
}

/**
 * 服务端会话事件（WS notify）：
 *   session_transfer 坐席已接入；session_closed 会话已结束。
 * 事件只是加速通道，缺失时由消息体的 serve_status 兜底。
 */
function handleSessionEvent(event, data) {
  if (event !== 'session_transfer' && event !== 'session_closed') return false;
  const sessionId = String(data?.session_id || '');
  if (!sessionId) return false;
  stats.sessionEvents += 1;
  const reason = String(data?.reason || '') || (event === 'session_transfer' ? 'agent_accepted' : 'closed');
  muted.mute(sessionId, `${event}:${reason}`);
  logger.info('会话已转人工或已关闭，Bot 停止回复', {
    event,
    reason,
    session_id: maskId(sessionId)
  });
  return true;
}

async function loadHistory(sessionId, currentMsgId) {
  if (config.reply.historyLimit <= 0) return [];
  if (sessionStore.has(sessionId)) return sessionStore.get(sessionId);
  try {
    const limit = config.reply.historyLimit;
    // 只取最近的 limit 条；旧服务端忽略 latest 时自动改取最后一页
    // 服务端在本条消息落库后才通知，所以要把当前 msg_id 排除掉，避免模型看到同一个问题两次
    const list = await loadRecentMessages(im, sessionId, limit, { excludeMsgId: currentMsgId });
    const turns = list
      .map((m) => {
        const sendType = Number(m.send_type);
        if (!m.content) return null;
        if (sendType === 1) {
          const content = String(m.content);
          // 服务端历史中的命令/注入消息不进入 Agent 上下文（保留轮次结构，内容脱敏）
          if (config.reply.blockCommandInput && inspectVisitorText(content).blocked) {
            return { role: 'user', content: '[该条访客消息已被安全策略拦截]' };
          }
          return { role: 'user', content };
        }
        if (sendType === 2 || sendType === 3) return { role: 'assistant', content: String(m.content) };
        return null;
      })
      .filter(Boolean);
    sessionStore.hydrate(sessionId, turns);
    return sessionStore.get(sessionId);
  } catch (err) {
    logger.warn('拉取历史消息失败，仅使用当前消息', { session_id: maskId(sessionId), err });
    return [];
  }
}

function handleIncoming(data) {
  const msgId = String(data?.msg_id || '');
  const sessionId = String(data?.session_id || '');
  if (!msgId || !sessionId) {
    stats.ignored += 1;
    logger.warn('收到缺少 msg_id/session_id 的事件，已忽略');
    return;
  }

  if (isDuplicate(msgId)) {
    stats.duplicates += 1;
    logger.info('重复推送已忽略', { msg_id: msgId, session_id: maskId(sessionId) });
    return;
  }

  // 仅处理机器人阶段：已转人工/已关闭的会话不再由 Bot 接管
  const serveStatus = Number(data.serve_status ?? 0);
  const serveType = Number(data.serve_type ?? 0);
  if (serveStatus !== 0 || serveType === 2) {
    stats.ignored += 1;
    logger.debug('非机器人阶段消息已忽略', { session_id: maskId(sessionId), serve_status: serveStatus, serve_type: serveType });
    return;
  }

  // WS 会话事件先到而消息体的 serve_status 尚未刷新时，仍按静默处理
  if (muted.isMuted(sessionId)) {
    stats.muted += 1;
    logger.debug('会话已转人工或已关闭，忽略消息', { session_id: maskId(sessionId) });
    return;
  }

  stats.received += 1;

  const msgType = Number(data.msg_type || 1);
  const text = String(data.content || '').trim();
  const visitorName = String(data.visitor_name || '访客');

  queue
    .run(sessionId, async () => {
      // 排队期间可能已被坐席接入或会话已关闭：不再进入 Agent
      if (muted.isMuted(sessionId)) {
        stats.muted += 1;
        logger.info('会话已转人工或已关闭，跳过排队消息', { session_id: maskId(sessionId), msg_id: msgId });
        return;
      }

      // 非文本消息：按配置转人工或给出提示
      if (msgType !== 1 && msgType !== 6) {
        const hint = '已收到您的文件/图片，正在为您转接人工客服，请稍候。';
        await sendReply(sessionId, hint, msgId);
        stats.replied += 1;
        if (config.reply.transferOnUnsupported) {
          await transfer(sessionId, 'unsupported_message_type');
        }
        return;
      }

      if (!text) {
        stats.ignored += 1;
        return;
      }

      const keyword = matchTransferKeyword(text);
      if (keyword) {
        await transfer(sessionId, `keyword:${keyword}`);
        return;
      }

      // 访客只能提问：命令/注入类消息直接拒绝，不进入 Agent，也不写入对话历史
      if (config.reply.blockCommandInput) {
        const verdict = inspectVisitorText(text);
        if (verdict.blocked) {
          stats.blocked += 1;
          logger.warn('访客消息命中命令/注入拦截，不进入 Agent', {
            session_id: maskId(sessionId),
            msg_id: msgId,
            rule: verdict.ruleId,
            reason: verdict.reason
          });
          await sendReply(sessionId, config.reply.commandBlockReply, msgId);
          stats.replied += 1;
          return;
        }
      }

      // 纯问候：直接回确定性接待语，不进入模型。
      // 问候走 Agent 时，排队、历史、检索与模型耗时叠加，最容易碰 60s 窗口下限；
      // 秒回同时不占知识库检索与模型配额。
      const greeting = isGreetingText(text);
      if (greeting && config.reply.greetingFastReply) {
        const greetTenant = await im.ensureTenant().catch(() => null);
        await sendReply(sessionId, buildGreetingReply(greetTenant), msgId);
        stats.greeting += 1;
        stats.replied += 1;
        logger.info('纯问候直接秒回，未调用 Agent', {
          session_id: maskId(sessionId),
          msg_id: msgId
        });
        return;
      }

      const history = await loadHistory(sessionId, msgId);
      // 企业资料用于自我介绍（企业名等）：按 token 绑定租户查询并缓存，
      // 失败时传 null，Agent 回退成中性身份，绝不使用平台名。
      const tenant = config.agent.guardAgentNotice ? await im.ensureTenant().catch(() => null) : null;
      // 知识库检索：服务端知识库是次优先来源（本地知识库优先）；
      // 命中情况记录到会话，出站时按 Agent 声明的来源定稿。
      // echo 只是链路自检，不参与知识库标注。
      const knowledgeEnabled = config.agent.mode !== 'echo';
      // 纯问候必然未命中，跳过检索可省掉最长 3s 的串行等待；
      // 此时也不记录知识库状态，出站不会给「你好」追加「知识库未收录」。
      // （仅关闭 greetingFastReply、问候仍交给 Agent 时才会走到这里）
      const greetingOnly = greeting && config.reply.skipKnowledgeForGreeting;
      let knowledge = greetingOnly ? { matched: false, skipped: true } : null;
      if (knowledgeEnabled && !greetingOnly) {
        try {
          knowledge = await im.searchKnowledge(text);
        } catch (err) {
          // 检索失败 ≠ 未命中：标记为不可用，出站只说「AI 生成」
          knowledge = { matched: false, unavailable: true };
          logger.warn('知识库检索失败，按不可用处理', {
            session_id: maskId(sessionId),
            error: err?.message
          });
        }
        recordKnowledgeState(
          sessionId,
          knowledge?.matched === true,
          knowledge?.unavailable === true
        );
      }
      let result;
      try {
        result = await agent.handle({
          sessionId,
          visitorId: String(data.visitor_id || ''),
          visitorName,
          text,
          msgId,
          history,
          tenant,
          knowledge
        });
      } catch (err) {
        stats.failed += 1;
        logger.error('Agent 处理失败，发送兜底提示', { session_id: maskId(sessionId), agent: agent.name, err });
        await sendReply(sessionId, config.reply.fallback, `${msgId}-fallback`);
        stats.replied += 1;
        if (config.reply.transferOnError) {
          await transfer(sessionId, 'agent_error');
        }
        return;
      }

      if (result?.transfer) {
        await transfer(sessionId, result.reason || 'agent_requested');
        return;
      }

      let reply = String(result?.reply || '').trim();
      // 兜底文案不是模型生成的，不该被标记成「AI 生成」
      let answeredByAgent = true;
      if (!reply) {
        reply = config.reply.fallback;
        answeredByAgent = false;
        stats.failed += 1;
        logger.warn('Agent 返回空回复，使用兜底文案', { session_id: maskId(sessionId), agent: agent.name });
      }

      // 输出侧兜底：Agent 回复里出现终端/私钥等执行痕迹时替换为安全话术
      let sanitizeReplaced = false;
      if (config.reply.sanitizeAgentOutput) {
        const leak = inspectAgentReply(reply);
        if (leak.blocked) {
          stats.filtered += 1;
          logger.warn('Agent 回复包含执行痕迹，已替换为安全话术', {
            session_id: maskId(sessionId),
            agent: agent.name,
            rule: leak.ruleId
          });
          reply = DEFAULT_OUTPUT_BLOCK_REPLY;
          sanitizeReplaced = true;
        }
      }

      // 出站定稿：剥除来源标记，并按「本地 > 服务端 > 通用」的声明决定是否加说明。
      // 兜底文案/安全话术不是模型回答，不做标注，也不消费入站状态：
      // 否则同会话后续真正回复就拿不到知识库命中信息了。
      const parsedReply = extractReplySource(reply);
      const canned = !answeredByAgent || sanitizeReplaced || reply === config.reply.fallback;
      const knowledgeEntry = canned ? null : consumeKnowledgeState(sessionId);
      const outbound = canned
        ? reply
        : knowledgeEntry
          ? finalizeReply(parsedReply.text, {
              serverMatched: knowledgeEntry.serverMatched,
              requireSource: config.reply.knowledgeRequireSource,
              unavailable: knowledgeEntry.unavailable === true,
              source: parsedReply.source
            })
          : parsedReply.text;

      await sendReply(sessionId, outbound, msgId);
      if (config.reply.historyLimit > 0) {
        sessionStore.append(sessionId, 'user', text);
        // 历史存未加标记的原文：标记只用于出站，避免模型后续模仿
        sessionStore.append(sessionId, 'assistant', parsedReply.text);
      }
      stats.replied += 1;
      logger.info('已回复访客', {
        session_id: maskId(sessionId),
        msg_id: msgId,
        agent: agent.name,
        knowledge_matched: knowledge?.matched === true,
        knowledge_source: parsedReply.source || 'undeclared',
        reply_len: outbound.length
      });
    })
    .catch(async (err) => {
      stats.failed += 1;
      logger.error('处理消息失败', { session_id: maskId(sessionId), msg_id: msgId, err });
      try {
        await sendReply(sessionId, config.reply.fallback, `${msgId}-fallback`);
        stats.replied += 1;
      } catch (sendErr) {
        logger.error('兜底消息发送失败', { session_id: maskId(sessionId), err: sendErr });
      }
      if (config.reply.transferOnError) {
        await transfer(sessionId, 'process_error').catch((e) =>
          logger.error('失败后转人工未成功', { session_id: maskId(sessionId), err: e })
        );
      }
    });
}

// ---------------------------------------------------------------- 对外 HTTP

function getStats() {
  return {
    agent_mode: config.agent.mode,
    agent_name: agent.name,
    bot_id: config.im.botId,
    uptime_s: Math.round((Date.now() - startedAt) / 1000),
    queue: queue.status,
    sessions: sessionStore.size,
    counters: { ...stats },
    muted_sessions: muted.size,
    im: im.getStatus()
  };
}

const httpServer = createPluginServer({
  config,
  imClient: im,
  getStats,
  isMuted: muted.isMuted,
  onSent: () => {
    stats.replied += 1;
  },
  onTransferred: (sessionId, data) => {
    stats.transferred += 1;
    // 工具（REST / MCP）发起的转人工同样立即静默，避免智能体继续往该会话发消息
    if (sessionId) muted.mute(String(sessionId), 'tool_transfer');
    logger.info('工具接口转人工，Bot 停止回复', {
      session_id: maskId(String(sessionId || '')),
      queue: data?.queue ?? null
    });
  }
});

httpServer.listen(config.http.port, config.http.host, () => {
  logger.info('插件 HTTP 已启动', {
    host: config.http.host,
    port: config.http.port,
    tool_auth: config.http.toolToken ? 'bearer' : 'loopback-only'
  });
  if (!config.http.toolToken && config.http.host !== '127.0.0.1') {
    logger.warn('未配置 TOOL_TOKEN 且监听地址不是 127.0.0.1，工具接口存在被外部调用的风险');
  }
});

logger.info('豆包办公插件启动', {
  im: config.im.baseUrl,
  bot_id: maskId(config.im.botId),
  agent_mode: config.agent.mode,
  history_limit: config.reply.historyLimit,
  max_concurrency: config.reply.maxConcurrency
});

im.start().catch((err) => {
  logger.error('IM 客户端主循环异常退出', { err });
  process.exitCode = 1;
});

// 预热企业资料：首条消息的自我介绍需要，失败不阻塞启动
im.ensureTenant().catch(() => {});

// ---------------------------------------------------------------- 退出与异常

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('收到退出信号，正在关闭插件', { signal });
  httpServer.close(() => logger.info('插件 HTTP 已关闭'));
  await im.stop();
  muted.clear();
  setTimeout(() => process.exit(0), 300).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error('未处理的 Promise 拒绝', { err: reason instanceof Error ? reason : String(reason) });
});
process.on('uncaughtException', (err) => {
  logger.error('未捕获异常', { err });
});

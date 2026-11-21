/**
 * 果唯云客服 Bot 协议客户端。
 *
 * 负责：
 *   - 用 bot_id + bot_secret 换取 access token
 *   - 建立 WebSocket，首帧携带 Authorization 完成认证，接收 bot_message_receive
 *   - 断线自动重连（指数退避 + 抖动），token 失效时自动刷新
 *   - 调用 HTTP 接口回复访客、转人工、拉取历史消息
 *   - 接收 session_transfer / session_closed 会话事件，转人工或关闭后停止回复
 *
 * 协议要点（服务端 handlers/bot、common/websocket）：
 *   - 同一 Bot 只保留最新一条 WebSocket；重复连接会踢掉旧连接
 *   - 收到消息后需在 60s 内回复或转人工，否则服务端回退内置机器人/兜底提示
 */
import WebSocket from 'ws';
import { logger, maskId } from './logger.js';
import { uuidv7 } from './uuid.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ApiError extends Error {
  constructor(message, { status = 0, code = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export class ImClient {
  constructor(config, { onMessage, onSessionEvent }) {
    this.cfg = config;
    this.onMessage = onMessage;
    this.onSessionEvent = onSessionEvent;

    this.token = '';
    this.tenant = null;
    this.tenantFetchedAt = 0;
    // 知识库接口不可用后的熔断截止时间（毫秒时间戳）
    this.knowledgeDisabledUntil = 0;
    this.ws = null;
    this.connected = false;
    this.stopping = false;
    this.loopPromise = null;
    this.waiters = [];
    this.reconnectDelay = config.im.reconnectMinMs;

    this.stats = {
      connects: 0,
      disconnects: 0,
      lastConnectedAt: null,
      lastMessageAt: null,
      lastError: null
    };
  }

  start() {
    this.stopping = false;
    this.loopPromise = this.runLoop();
    return this.loopPromise;
  }

  async stop() {
    this.stopping = true;
    this.rejectWaiters(new Error('插件正在退出'));
    if (this.ws) {
      try {
        this.ws.close(1000, 'plugin shutdown');
      } catch {
        /* 忽略关闭异常 */
      }
    }
    await Promise.race([this.loopPromise, sleep(3000)]).catch(() => {});
  }

  getStatus() {
    return {
      connected: this.connected,
      bot_id: this.cfg.im.botId,
      ws_url: this.cfg.im.wsUrl,
      ...this.stats
    };
  }

  // ---------------------------------------------------------------- 主循环

  async runLoop() {
    while (!this.stopping) {
      try {
        if (!this.token) await this.fetchToken();
        await this.connectOnce();
      } catch (err) {
        this.stats.lastError = err.message;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          // 凭证错误 / Bot 被禁用 / 密钥已重置：清空 token，按退避继续尝试（便于密钥轮换后自愈）
          this.token = '';
          logger.warn('Bot 凭证无效或已失效，稍后重试', { status: err.status, message: err.message });
        } else {
          logger.warn('连接异常，稍后重试', { err });
        }
      }
      if (this.stopping) break;

      const delay = this.nextDelay();
      logger.info('准备重连', { delay_ms: delay });
      await sleep(delay);
    }
  }

  nextDelay() {
    const { reconnectMinMs, reconnectMaxMs } = this.cfg.im;
    const base = Math.min(this.reconnectDelay, reconnectMaxMs);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, reconnectMaxMs);
    // ±20% 抖动，避免多实例同时重连
    return Math.round(base * (0.8 + Math.random() * 0.4));
  }

  // ---------------------------------------------------------------- HTTP

  async fetchToken() {
    const data = await this.request('/api/v1/bot/token', {
      method: 'POST',
      auth: false,
      body: { bot_id: this.cfg.im.botId, bot_secret: this.cfg.im.botSecret }
    });
    if (!data || !data.token) throw new ApiError('token 接口未返回 token');
    this.token = data.token;
    logger.info('已获取 Bot token', { bot_id: maskId(this.cfg.im.botId) });
  }

  /**
   * 获取 Bot 所属企业资料（企业名、机器人名、欢迎语、工作时间），供自我介绍使用。
   * 按 TTL 缓存；失败时返回 null，调用方用中性称呼兜底，且不会每条消息都重试。
   */
  async ensureTenant({ ttlMs = 10 * 60 * 1000, timeoutMs = 5000 } = {}) {
    // 失败时 tenant 为 null，但 tenantFetchedAt 已写入：同样在 TTL 内不再重试
    if (this.tenantFetchedAt && Date.now() - this.tenantFetchedAt < ttlMs) return this.tenant;
    try {
      if (!this.token) await this.fetchToken();
      const data = await this.request('/api/v1/bot/tenant', { timeoutMs });
      this.tenant = data && typeof data === 'object' ? data : null;
    } catch (err) {
      // 服务端未升级或临时故障时不能阻塞访客消息
      this.tenant = null;
      logger.warn('获取企业信息失败，自我介绍使用中性称呼', { error: err?.message });
    } finally {
      this.tenantFetchedAt = Date.now();
    }
    return this.tenant;
  }

  /**
   * 检索企业知识库（FAQ）。命中返回 {matched:true,faq}，未命中返回 {matched:false}；
   * 接口不可用（旧服务端/网络故障）返回 {matched:false,unavailable:true}，
   * 调用方据此只说「AI 生成」，不得谎称「知识库未收录」。
   * 失败后 5 分钟内不再重试，避免每条消息都白等超时。
   */
  async searchKnowledge(text, { timeoutMs = 3000 } = {}) {
    const question = String(text ?? '').trim();
    if (!question) return { matched: false, unavailable: true };
    if (this.knowledgeDisabledUntil && Date.now() < this.knowledgeDisabledUntil) {
      return { matched: false, unavailable: true };
    }
    try {
      if (!this.token) await this.fetchToken();
      const data = await this.request(
        `/api/v1/bot/knowledge/search?q=${encodeURIComponent(question.slice(0, 500))}`,
        { timeoutMs }
      );
      if (!data || typeof data !== 'object') return { matched: false, unavailable: true };
      return data;
    } catch (err) {
      this.knowledgeDisabledUntil = Date.now() + 5 * 60 * 1000;
      logger.warn('知识库检索不可用，5 分钟内按不可用处理', { error: err?.message });
      return { matched: false, unavailable: true };
    }
  }

  async request(path, { method = 'GET', body, auth = true, timeoutMs = 15000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (auth) headers.Authorization = `Bearer ${this.token}`;

      const res = await fetch(`${this.cfg.im.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      const text = await res.text();
      let json = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new ApiError(`接口返回非 JSON（HTTP ${res.status}）`, { status: res.status });
      }
      if (!res.ok) {
        throw new ApiError(json.message || `HTTP ${res.status}`, {
          status: res.status,
          code: Number(json.code || 0)
        });
      }
      if (json.code !== 0 && json.code !== 200) {
        throw new ApiError(json.message || `业务错误 code=${json.code}`, {
          status: res.status,
          code: Number(json.code || 0)
        });
      }
      return json.data ?? {};
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new ApiError(`请求超时：${path}`, { status: 0 });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async sendMessage({ sessionId, content, msgType = 1, clientMsgId }) {
    const body = {
      session_id: sessionId,
      content,
      msg_type: msgType,
      client_msg_id: clientMsgId
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.waitReady(20000);
      try {
        return await this.request('/api/v1/bot/messages', { method: 'POST', body });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && attempt === 0) {
          // 后台重置了密钥 / token 过期：刷新 token 后重试一次
          logger.warn('发送消息遇到 401，刷新 token 后重试', { session_id: maskId(sessionId) });
          this.token = '';
          this.reconnectNow('token expired');
          continue;
        }
        throw err;
      }
    }
    throw new ApiError('发送消息失败：重试后仍未成功');
  }

  async transferToHuman(sessionId) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.waitReady(20000);
      try {
        return await this.request(`/api/v1/bot/sessions/${encodeURIComponent(sessionId)}/transfer`, {
          method: 'POST',
          body: {}
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401 && attempt === 0) {
          this.token = '';
          this.reconnectNow('token expired');
          continue;
        }
        throw err;
      }
    }
    throw new ApiError('转人工失败：重试后仍未成功');
  }

  async getMessagesPage(sessionId, { page = 1, pageSize = 20, latest = false } = {}) {
    const qs = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
    if (latest) qs.set('latest', 'true');
    const data = await this.request(
      `/api/v1/bot/sessions/${encodeURIComponent(sessionId)}/messages?${qs.toString()}`
    );
    return {
      list: Array.isArray(data.list) ? data.list : [],
      total: Number(data.total) || 0,
      // 旧版服务端会忽略 latest，用它区分是否已经拿到“最近 N 条”
      latest: data.latest === true
    };
  }

  async getMessages(sessionId, opts = {}) {
    const { list } = await this.getMessagesPage(sessionId, opts);
    return list;
  }

  // ---------------------------------------------------------------- WebSocket

  reconnectNow(reason) {
    if (!this.ws) return;
    logger.info('主动重建连接', { reason });
    try {
      this.ws.close(4001, reason);
    } catch {
      /* 忽略关闭异常 */
    }
  }

  async connectOnce() {
    const ws = new WebSocket(this.cfg.im.wsUrl, { handshakeTimeout: 15000 });
    this.ws = ws;

    const closed = new Promise((resolve) => {
      ws.once('close', (code, reason) => {
        this.connected = false;
        this.stats.disconnects += 1;
        if (this.ws === ws) this.ws = null;
        this.rejectWaiters(new Error(`WebSocket 已断开（code=${code}）`));
        logger.info('WebSocket 已断开', { code, reason: String(reason || '') });
        resolve();
      });
    });

    let authSettled = false;
    const auth = new Promise((resolve, reject) => {
      const authReqId = uuidv7();
      const timer = setTimeout(() => reject(new ApiError('WebSocket 认证超时')), 15000);

      ws.once('open', () => {
        ws.send(
          JSON.stringify({
            method: 'GET',
            path: '/api/v1/bot/ping',
            headers: {
              Authorization: `Bearer ${this.token}`,
              'X-Request-ID': authReqId
            }
          })
        );
      });

      ws.on('message', (raw) => {
        let frame;
        try {
          frame = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (frame.type === 'resp') {
          const id = frame.headers?.['X-Request-ID'];
          if (id !== authReqId) return;
          clearTimeout(timer);
          const code = Number(frame.headers?.['X-Code'] ?? 0);
          if (code === 0 || code === 200) {
            authSettled = true;
            this.connected = true;
            this.reconnectDelay = this.cfg.im.reconnectMinMs;
            this.stats.connects += 1;
            this.stats.lastConnectedAt = new Date().toISOString();
            this.stats.lastError = null;
            logger.info('WebSocket 已认证', { bot_id: maskId(this.cfg.im.botId) });
            this.flushWaiters();
            resolve();
          } else {
            authSettled = true;
            reject(
              new ApiError(`WebSocket 认证失败：${frame.headers?.['X-Msg'] || code}`, {
                status: code || 401
              })
            );
          }
          return;
        }
        if (frame.type === 'notify') this.handleNotify(frame);
      });

      // 常驻 error 监听：认证阶段失败会中断本次连接；认证后仅记录，避免未处理的 error 事件导致进程退出
      ws.on('error', (err) => {
        this.stats.lastError = err.message;
        if (!authSettled) {
          authSettled = true;
          clearTimeout(timer);
          reject(new ApiError(`WebSocket 错误：${err.message}`));
          return;
        }
        logger.warn('WebSocket 异常', { err });
      });
    });

    try {
      await auth;
    } catch (err) {
      try {
        ws.terminate();
      } catch {
        /* 忽略 */
      }
      await closed;
      throw err;
    }
    await closed;
  }

  handleNotify(frame) {
    if (frame.event === 'bot_auth_revoked') {
      logger.warn('Bot 授权已被吊销（禁用/删除/重置密钥），等待配置更新');
      return;
    }
    // 坐席接入 / 会话关闭：通知业务层立即停止本会话的 Bot 回复，不等下一条消息的 serve_status
    if (frame.event === 'session_transfer' || frame.event === 'session_closed') {
      try {
        this.onSessionEvent?.(frame.event, frame.data || {});
      } catch (err) {
        logger.error('会话事件回调异常', { err });
      }
      return;
    }
    if (frame.event !== 'bot_message_receive') {
      logger.debug('忽略通知事件', { event: frame.event });
      return;
    }
    this.stats.lastMessageAt = new Date().toISOString();
    try {
      this.onMessage(frame.data || {});
    } catch (err) {
      logger.error('消息处理回调异常', { err });
    }
  }

  // ---------------------------------------------------------------- 就绪等待

  waitReady(timeoutMs = 15000) {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let waiter = null;
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('等待 WebSocket 连接超时'));
      }, timeoutMs);
      const wrappedResolve = () => {
        cleanup();
        resolve();
      };
      const wrappedReject = (err) => {
        cleanup();
        reject(err);
      };
      waiter = { resolve: wrappedResolve, reject: wrappedReject };
      this.waiters.push(waiter);
    });
  }

  flushWaiters() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w.resolve();
  }

  rejectWaiters(err) {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w.reject(err);
  }
}

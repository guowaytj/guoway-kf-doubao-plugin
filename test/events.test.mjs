import test from 'node:test';
import assert from 'node:assert/strict';

import { ImClient } from '../src/im-client.js';
import { createMuteStore } from '../src/session-mute.js';
import { createTools } from '../src/tools.js';

function buildClient({ onMessage = () => {}, onSessionEvent } = {}) {
  return new ImClient(
    {
      im: {
        botId: 'bot-1',
        botSecret: 'secret-1',
        baseUrl: 'https://guoway.test',
        wsUrl: 'wss://guoway.test/ws',
        reconnectMinMs: 1000,
        reconnectMaxMs: 5000
      }
    },
    { onMessage, onSessionEvent }
  );
}

test('WS：session_transfer / session_closed 触发会话事件回调，不进消息回调', () => {
  const events = [];
  const messages = [];
  const client = buildClient({
    onMessage: (data) => messages.push(data),
    onSessionEvent: (event, data) => events.push({ event, data })
  });

  client.handleNotify({
    type: 'notify',
    event: 'session_transfer',
    data: { session_id: 's1', reason: 'agent_accepted' }
  });
  client.handleNotify({
    type: 'notify',
    event: 'session_closed',
    data: { session_id: 's2', reason: 'closed' }
  });

  assert.deepEqual(events.map((e) => e.event), ['session_transfer', 'session_closed']);
  assert.equal(events[0].data.session_id, 's1');
  assert.equal(messages.length, 0);
});

test('WS：未知事件不触发会话事件回调', () => {
  const events = [];
  const client = buildClient({ onSessionEvent: (event, data) => events.push({ event, data }) });

  client.handleNotify({ type: 'notify', event: 'unknown_event', data: { session_id: 's1' } });
  assert.equal(events.length, 0);

  // 缺少 data 时用空对象兜底，由业务层按 session_id 判空忽略
  client.handleNotify({ type: 'notify', event: 'session_transfer' });
  assert.deepEqual(events, [{ event: 'session_transfer', data: {} }]);
});

test('静默表：TTL 到期自动解除，超过上限淘汰最旧', async () => {
  const store = createMuteStore({ ttlMs: 30, maxEntries: 2 });
  assert.equal(store.isMuted('s1'), false);
  assert.equal(store.mute('', 'empty'), false);

  store.mute('s1', 'session_transfer:agent_accepted');
  store.mute('s2', 'session_closed:closed');
  store.mute('s3', 'bot_transfer:keyword');
  assert.equal(store.size, 2);
  assert.equal(store.isMuted('s1'), false);
  assert.equal(store.isMuted('s2'), true);
  assert.equal(store.isMuted('s3'), true);

  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(store.isMuted('s2'), false);
  assert.equal(store.isMuted('s3'), false);
  assert.equal(store.size, 0);
});

function makeImClient() {
  const sent = [];
  return {
    sent,
    async sendMessage(args) {
      sent.push(args);
      return { msg_id: 'm1' };
    },
    async transferToHuman() {
      return {
        session_id: 's3',
        status: 'transferred',
        queue: { online_agents: 1, queued: true, queue_position: 1 }
      };
    }
  };
}

test('工具：已静默会话拒绝主动发消息，转人工回调带 sessionId 与排队态势', async () => {
  const imClient = makeImClient();
  const transfers = [];
  const tools = createTools({
    imClient,
    isMuted: (sessionId) => sessionId === 's1',
    onTransferred: (sessionId, data) => transfers.push({ sessionId, data })
  });

  await assert.rejects(
    () => tools.send_message({ session_id: 's1', content: '你好' }),
    (err) => err.status === 409
  );
  assert.equal(imClient.sent.length, 0);

  const sent = await tools.send_message({ session_id: 's2', content: '你好' });
  assert.deepEqual(sent, { msg_id: 'm1' });
  assert.equal(imClient.sent.length, 1);

  const data = await tools.transfer_to_human({ session_id: 's3' });
  assert.equal(data.status, 'transferred');
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].sessionId, 's3');
  assert.equal(transfers[0].data.queue.queue_position, 1);
});

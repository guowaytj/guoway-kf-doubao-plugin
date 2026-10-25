import test from 'node:test';
import assert from 'node:assert/strict';

import { ImClient } from '../src/im-client.js';

const KNOWLEDGE_PATH = '/api/v1/bot/knowledge/search';

function buildClient() {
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
    { onMessage() {} }
  );
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/** 替换 global.fetch 并保证用例结束后恢复，避免影响其它测试文件。 */
async function withFetch(fake, run) {
  const original = global.fetch;
  global.fetch = fake;
  try {
    return await run();
  } finally {
    global.fetch = original;
  }
}

test('knowledge：检索命中时带上问题与 Bot token', async () => {
  const calls = [];
  await withFetch(
    async (url, options) => {
      calls.push({ url, options });
      return jsonResponse({
        code: 0,
        data: { matched: true, faq: { keyword: '退款', answer: '7 天内可申请全额退款。' } }
      });
    },
    async () => {
      const client = buildClient();
      client.token = 'tk';
      const data = await client.searchKnowledge('怎么 退款？');

      assert.equal(data.matched, true);
      assert.equal(data.faq.answer, '7 天内可申请全额退款。');
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.includes(KNOWLEDGE_PATH));
      // 中文与空格必须编码，不能把原始问题直接拼进 URL
      assert.ok(!calls[0].url.includes(' '));
      assert.match(calls[0].url, /%E9%80%80%E6%AC%BE/);
      assert.equal(calls[0].options.headers.Authorization, 'Bearer tk');
    }
  );
});

test('knowledge：未命中时返回 matched=false', async () => {
  await withFetch(
    async () => jsonResponse({ code: 0, data: { matched: false } }),
    async () => {
      const client = buildClient();
      client.token = 'tk';
      const data = await client.searchKnowledge('你们周末上班吗');
      assert.equal(data.matched, false);
    }
  );
});

test('knowledge：接口不可用后熔断 5 分钟，不再逐条重试', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls += 1;
      return jsonResponse({ code: 500, message: 'boom' }, 500);
    },
    async () => {
      const client = buildClient();
      client.token = 'tk';

      // 接口坏了不是“未命中”：必须带 unavailable，出站才不会谎称“知识库未收录”
      assert.deepEqual(await client.searchKnowledge('怎么退款'), {
        matched: false,
        unavailable: true
      });
      assert.deepEqual(await client.searchKnowledge('怎么退款'), {
        matched: false,
        unavailable: true
      });
      assert.equal(calls, 1);
      assert.ok(client.knowledgeDisabledUntil > Date.now());
    }
  );
});

test('knowledge：空问题不发请求', async () => {
  let calls = 0;
  await withFetch(
    async () => {
      calls += 1;
      return jsonResponse({ code: 0, data: {} });
    },
    async () => {
      const client = buildClient();
      assert.deepEqual(await client.searchKnowledge('   '), {
        matched: false,
        unavailable: true
      });
      assert.equal(calls, 0);
    }
  );
});

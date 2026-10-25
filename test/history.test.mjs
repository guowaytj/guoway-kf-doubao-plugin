import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRecentMessages } from '../src/history.js';

// 模拟 IM 客户端：latest=true 只有新服务端支持，其余按 ASC 分页
function fakeClient(total, { latest = false, passThroughLatest = true } = {}) {
  const all = Array.from({ length: total }, (_, i) => ({ id: i + 1, msg_id: `m${i + 1}` }));
  const calls = [];
  return {
    calls,
    async getMessagesPage(sessionId, { page = 1, pageSize = 20, latest: wantLatest = false } = {}) {
      calls.push({ page, pageSize, latest: wantLatest });
      if (wantLatest && passThroughLatest) {
        return latest
          ? { list: all.slice(-pageSize), total, latest: true }
          : { list: all.slice(0, pageSize), total, latest: false };
      }
      const start = (page - 1) * pageSize;
      return { list: all.slice(start, start + pageSize), total, latest: false };
    }
  };
}

test('history：新服务端 latest=true，一次请求拿到最近 N 条', async () => {
  const client = fakeClient(100, { latest: true });
  const list = await loadRecentMessages(client, 's1', 30);
  assert.equal(client.calls.length, 1);
  assert.equal(list.length, 30);
  assert.equal(list[0].id, 71);
  assert.equal(list.at(-1).id, 100);
});

test('history：旧服务端忽略 latest 时改取最后一页', async () => {
  const client = fakeClient(20, { latest: false });
  const list = await loadRecentMessages(client, 's1', 10);
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0].latest, true);
  assert.equal(list.length, 10);
  assert.equal(list[0].id, 11);
  assert.equal(list.at(-1).id, 20);
});

test('history：最后一页不足 N 条时拼上一页，仍然只保留最近 N 条', async () => {
  const client = fakeClient(25, { latest: false });
  const list = await loadRecentMessages(client, 's1', 10);
  assert.equal(client.calls.length, 3);
  assert.equal(list.length, 10);
  assert.equal(list[0].id, 16);
  assert.equal(list.at(-1).id, 25);
});

test('history：消息总量不超过 N 条时一次请求返回全部', async () => {
  const client = fakeClient(5, { latest: false });
  const list = await loadRecentMessages(client, 's1', 10);
  assert.equal(client.calls.length, 1);
  assert.deepEqual(
    list.map((m) => m.id),
    [1, 2, 3, 4, 5]
  );
});

test('history：排除当前这条消息，避免同一个问题在上下文里出现两次', async () => {
  // 服务端先落库当前消息再通知 Bot：latest 列表最后一条就是当前消息
  const client = fakeClient(5, { latest: true });
  const list = await loadRecentMessages(client, 's1', 10, { excludeMsgId: 'm5' });
  assert.deepEqual(
    list.map((m) => m.id),
    [1, 2, 3, 4]
  );
  // 旧服务端分页分支同样要排除
  const legacy = fakeClient(20, { latest: false });
  const list2 = await loadRecentMessages(legacy, 's1', 10, { excludeMsgId: 'm20' });
  assert.equal(list2.length, 9);
  assert.equal(list2.at(-1).id, 19);
});

test('history：服务端忽略 latest 且消息不足 N 条时直接返回全部', async () => {
  // passThroughLatest=false 模拟服务端直接忽略查询参数、也不返回 latest 标记
  const client = fakeClient(8, { latest: false, passThroughLatest: false });
  const list = await loadRecentMessages(client, 's1', 10);
  assert.equal(client.calls.length, 1);
  assert.equal(list.length, 8);
});

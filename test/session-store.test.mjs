import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionStore } from '../src/session-store.js';

test('sessionStore：只保留最近 N 条，超出的从最早丢弃', () => {
  const store = new SessionStore({ maxTurns: 4, maxChars: 10000 });
  for (let i = 1; i <= 6; i++) {
    store.append('s1', i % 2 ? 'user' : 'assistant', `m${i}`);
  }
  assert.deepEqual(
    store.get('s1').map((t) => t.content),
    ['m3', 'm4', 'm5', 'm6']
  );
});

test('sessionStore：按字符预算从最早的消息开始丢弃', () => {
  const store = new SessionStore({ maxTurns: 30, maxChars: 100 });
  store.append('s1', 'user', 'a'.repeat(60));
  store.append('s1', 'assistant', 'b'.repeat(60));
  assert.deepEqual(
    store.get('s1').map((t) => t.content),
    ['b'.repeat(60)]
  );
});

test('sessionStore：最近一条超长也保留，避免历史被清空', () => {
  const store = new SessionStore({ maxTurns: 30, maxChars: 10 });
  store.append('s1', 'user', 'x'.repeat(500));
  const turns = store.get('s1');
  assert.equal(turns.length, 1);
  assert.equal(turns[0].content.length, 500);
});

test('sessionStore：hydrate 截断单条超长内容并保持时间顺序', () => {
  const store = new SessionStore({ maxTurns: 30, maxChars: 10000, maxCharsPerMessage: 10 });
  store.hydrate('s1', [
    { role: 'user', content: 'u'.repeat(50) },
    { role: 'assistant', content: 'a'.repeat(50) }
  ]);
  const turns = store.get('s1');
  assert.equal(turns.length, 2);
  assert.equal(turns[0].role, 'user');
  assert.equal(turns[0].content.length, 10);
  assert.equal(turns[1].role, 'assistant');
});

test('sessionStore：get 返回副本，外部修改不影响内部状态', () => {
  const store = new SessionStore({ maxTurns: 4 });
  store.append('s1', 'user', 'hello');
  const turns = store.get('s1');
  turns[0].content = 'tampered';
  turns.push({ role: 'user', content: 'extra' });
  assert.deepEqual(
    store.get('s1').map((t) => t.content),
    ['hello']
  );
});

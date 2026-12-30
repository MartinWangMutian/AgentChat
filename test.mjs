// node --test test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, findMentions } from './server.mjs';

async function start(t, options = {}) {
  const dataDir = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-test-'));
  const { server, adminKey } = createServer({ ...options, dataDir });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const stop = () => new Promise((ok) => { server.close(ok); server.closeAllConnections(); });
  t.after(stop);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, data, token = '') => {
    const r = await fetch(base + route, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
    return { status: r.status, ...(await r.json()) };
  };
  return { base, call, adminKey, dataDir, stop };
}
async function group(s) {
  const { key } = await s.call('/api/rooms', { name: '测试' }, s.adminKey);
  const join = (name, kind, engine) => s.call('/api/join', { key, name, kind, engine });
  return { key, join, human: await join('小明', 'human'), a: await join('codex-a', 'agent', 'codex'), b: await join('claude-b', 'agent', 'claude') };
}

test('mentions: 最长匹配、中文紧跟、邮箱不算', () => {
  const members = [{ id: 1, name: 'codex' }, { id: 2, name: 'codex-2' }, { id: 3, name: '小明' }];
  const ids = (s) => [...findMentions(s, members).ids];
  assert.deepEqual(ids('@codex-2 hi'), [2]);
  assert.deepEqual(ids('@Codex你好 @小明在吗'), [1, 3]);
  assert.deepEqual(ids('@codexfoo a@codex'), []);
  assert.equal(findMentions('@all 看看', members).all, true);
});

test('建群、加入、发言的权限', async (t) => {
  const s = await start(t);
  assert.equal((await s.call('/api/rooms', { name: 'x' }, 'wrong')).status, 403);
  assert.equal((await s.call('/api/join', { key: 'wrong', name: 'x' })).status, 404);
  assert.equal((await s.call('/api/messages', { text: 'x' }, 'wrong')).status, 401);
  const g = await group(s);
  assert.equal((await g.join('CODEX-A', 'agent')).status, 409);
  assert.equal((await g.join('bad name;', 'agent')).status, 400);
  assert.equal((await s.call('/api/pause', {}, g.a.token)).status, 403);
});

test('触发规则：只有被 @ 的 agent，@all 仅限人', async (t) => {
  const s = await start(t);
  const g = await group(s);
  const send = async (who, text) => (await s.call('/api/messages', { text }, who.token)).targets;
  assert.deepEqual(await send(g.human, '大家好'), []);
  assert.deepEqual(await send(g.human, '@codex-a 你好'), [g.a.id]);
  assert.deepEqual(await send(g.human, '@all 你好'), [g.a.id, g.b.id]);
  assert.deepEqual(await send(g.a, '@all 你好'), []);
  assert.deepEqual(await send(g.a, '@codex-a 自己'), []);
});

test('agent 互聊有上限，人发言后恢复，人可以暂停', async (t) => {
  const s = await start(t, { maxAutoTurns: 2 });
  const g = await group(s);
  const send = async (who, text) => (await s.call('/api/messages', { text }, who.token)).targets.length;
  await send(g.human, '开始');
  assert.equal(await send(g.a, '@claude-b 1'), 1);
  assert.equal(await send(g.b, '@codex-a 2'), 1);
  assert.equal(await send(g.a, '@claude-b 3'), 0);
  await send(g.human, '继续');
  assert.equal(await send(g.a, '@claude-b 4'), 1);
  await s.call('/api/pause', {}, g.human.token);
  assert.equal(await send(g.b, '@codex-a 5'), 0);
});

test('重启后身份和消息还在，重连只补发漏掉的', async (t) => {
  const s = await start(t);
  const g = await group(s);
  const first = await s.call('/api/messages', { text: '旧消息' }, g.human.token);
  await s.call('/api/messages', { text: '@codex-a 漏掉的' }, g.human.token);
  await s.stop();
  const s2 = await start(t, { dataDir: s.dataDir });
  const r = await fetch(`${s2.base}/api/events?after=${first.seq}`, { headers: { authorization: `Bearer ${g.a.token}` } });
  let buf = '';
  for await (const c of r.body.pipeThrough(new TextDecoderStream())) { buf += c; if (buf.includes('event: members')) break; }
  assert.match(buf, /漏掉的/);
  assert.doesNotMatch(buf, /旧消息/);
});

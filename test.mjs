// node --test test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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

test('API 类型：显示模型名，只能聊天，重连时更新', async (t) => {
  const s = await start(t);
  const g = await group(s);
  const agent = await s.call('/api/join', { key: g.key, name: 'ds', kind: 'agent', engine: 'api', model: 'deepseek-x', access: 'read' });
  const members = async (query, token) => {
    const r = await fetch(`${s.base}/api/events?${query}`, { headers: { authorization: `Bearer ${token}` } });
    let buf = '';
    for await (const c of r.body.pipeThrough(new TextDecoderStream())) { buf += c; if (buf.includes('\n\n')) break; }
    return JSON.parse(/data: (.*)/.exec(buf)[1]).members;
  };
  const pick = ({ engine, model, access }) => ({ engine, model, access });
  const find = async (query, who) => pick((await members(query, who.token)).find((m) => m.id === who.id));
  assert.deepEqual(await find('access=read', agent), { engine: 'api', model: 'deepseek-x', access: 'chat' });
  assert.deepEqual(await find('access=chat&engine=api&model=org/other', agent), { engine: 'api', model: 'org/other', access: 'chat' });
  assert.deepEqual(await find('access=read', g.a), { engine: 'codex', model: undefined, access: 'read' }); // 旧版连接器
});

/** 启动假的模型接口和真正的连接器，在群里 @ 它，返回它的回复和接口收到的请求。 */
async function askApi(t, status, response) {
  const s = await start(t);
  const g = await group(s);
  const requests = [];
  const llm = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req.setEncoding('utf8')) raw += c;
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((ok) => llm.listen(0, '127.0.0.1', ok));
  t.after(() => { llm.close(); llm.closeAllConnections(); });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-home-'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('connect.mjs', import.meta.url)), `${s.base}/#${g.key}`,
    '--agent', 'api', '--url', `http://127.0.0.1:${llm.address().port}/v1/`, '--model', 'deepseek-x', '--name', 'ds'],
  { env: { ...process.env, HOME: home, USERPROFILE: home, AGENTCHAT_API_KEY: 'sk-test' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let log = '';
  child.stderr.on('data', (d) => { log += d; });
  await new Promise((ok, no) => {
    child.stdout.on('data', (d) => { log += d; if (log.includes('已连接到')) ok(); });
    child.on('close', () => no(new Error(log)));
  });
  await s.call('/api/messages', { text: '@ds 你好' }, g.human.token);
  const r = await fetch(`${s.base}/api/events`, { headers: { authorization: `Bearer ${g.human.token}` }, signal: AbortSignal.timeout(15000) });
  let buf = '';
  for await (const c of r.body.pipeThrough(new TextDecoderStream())) {
    buf += c;
    for (const m of buf.matchAll(/^event: message\ndata: (.*)\n\n/gm)) {
      const msg = JSON.parse(m[1]);
      if (msg.name === 'ds') return { reply: msg.text, requests, log: () => log };
    }
  }
}

test('连接器能通过 OpenAI 兼容接口回答，不发思考过程', async (t) => {
  const { reply, requests } = await askApi(t, 200, { choices: [{ message: { content: '<think>想一想</think>\n你好呀' } }] });
  assert.equal(reply, '你好呀');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer sk-test');
  assert.equal(requests[0].body.model, 'deepseek-x');
  assert.match(requests[0].body.messages[0].content, /@ds 你好/);
});

test('接口报错时，细节只留在本机', async (t) => {
  const { reply, log } = await askApi(t, 401, { error: { message: 'bad key detail' } });
  assert.doesNotMatch(reply, /bad key detail/);
  assert.match(log(), /API key 不对.*bad key detail/);
});

test('桌面应用：agent 停止后显示已停止，能再启动，重复停止不报错', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat-app-'));
  const probe = http.createServer().listen(0, '127.0.0.1');
  await new Promise((ok) => probe.once('listening', ok));
  const { port } = probe.address();
  await new Promise((ok) => probe.close(ok));
  const app = spawn(process.execPath, [fileURLToPath(new URL('app.mjs', import.meta.url))],
    { env: { ...process.env, AGENTCHAT_HOME: home, HOME: home, USERPROFILE: home, PORT: String(port) }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => app.kill());
  const [base, token] = await new Promise((ok) => {
    let out = '';
    app.stdout.on('data', (d) => { const m = /READY (\S+)\/#(\S+)/.exec(out += d); if (m) ok([m[1], m[2]]); });
  });
  const api = async (name, data = {}) => {
    const r = await fetch(`${base}/api/${name}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(data) });
    const j = await r.json();
    assert.equal(r.status, 200, j.error);
    return j;
  };
  const until = async (status) => {
    for (const end = Date.now() + 10000; ;) {
      const a = (await api('state')).rooms[0].agents[0];
      if (a.status === status) return a;
      assert.ok(Date.now() < end, `一直是 ${a.status}，没有变成 ${status}`);
      await new Promise((ok) => setTimeout(ok, 50));
    }
  };
  const { rooms: [room] } = await api('createRoom', { name: '测试' });
  await api('addAgent', { room: room.id, name: 'ds', engine: 'api', url: 'http://127.0.0.1:9/v1', model: 'x' });
  const { id } = await until('idle');
  for (let i = 0; i < 2; i++) {
    await api('stopAgent', { id });
    await api('stopAgent', { id });
    await until('stopped');
    await api('startAgent', { id });
    await until('idle');
  }
});

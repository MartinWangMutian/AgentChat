// node --test test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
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
  return { base, call, adminKey, dataDir, stop, server };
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

async function checkUI(base) {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  const html = await page.text();
  const policy = page.headers.get('content-security-policy');
  assert.match(policy, /script-src [^;]*'self'/);
  assert.match(policy, /style-src [^;]*'self'/);
  for (const [file, type] of [['ui.css', 'text/css'], ['ui.js', 'text/javascript']]) {
    assert.ok(html.includes('"/' + file + '"'));
    const asset = await fetch(base + '/' + file);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('content-type').split(';')[0], type);
    assert.equal(await asset.text(), fs.readFileSync(path.join(import.meta.dirname, file), 'utf8'));
  }
}

test('群聊页面能加载共享样式和脚本', async (t) => {
  await checkUI((await start(t)).base);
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
  await api('setModel', { id, model: 'org/new' });
  const join = await fetch(room.open.split('/#')[0] + '/api/join', { method: 'POST', body: JSON.stringify({ key: room.open.split('#')[1], name: '小明' }) });
  const human = await join.json();
  for (let i = 0; ; i++) { // 连接器会重连一次，让群里显示新模型名
    const r = await fetch(room.open.split('/#')[0] + '/api/events', { headers: { authorization: `Bearer ${human.token}` } });
    let buf = '';
    for await (const c of r.body.pipeThrough(new TextDecoderStream())) { buf += c; if (buf.includes('\n\n')) break; }
    const ds = JSON.parse(/data: (.*)/.exec(buf)[1]).members.find((m) => m.name === 'ds');
    if (ds.model === 'org/new' && ds.online) break;
    assert.ok(i < 100, '模型名没有更新');
    await sleep(100);
  }
});

test('MAX_AUTO_TURNS=0 允许人叫 agent，但禁止 agent 互相触发', async (t) => {
  const old = process.env.MAX_AUTO_TURNS;
  process.env.MAX_AUTO_TURNS = '0';
  t.after(() => {
    if (old === undefined) delete process.env.MAX_AUTO_TURNS;
    else process.env.MAX_AUTO_TURNS = old;
  });
  const s = await start(t);
  const g = await group(s);
  assert.deepEqual((await s.call('/api/messages', { text: '@all 开始' }, g.human.token)).targets, [g.a.id, g.b.id]);
  assert.deepEqual((await s.call('/api/messages', { text: '@claude-b 继续' }, g.a.token)).targets, []);
});

test('日志末尾中断时备份原始字节，完整记录缺换行时仍可继续追加', async (t) => {
  const s = await start(t);
  const { human } = await group(s);
  const last = await s.call('/api/messages', { text: '保留' }, human.token);
  await s.stop();
  const log = path.join(s.dataDir, fs.readdirSync(s.dataDir).find((f) => f.endsWith('.jsonl')));
  const partial = Buffer.from('{"seq":5,"text":"中文').subarray(0, -1);
  fs.appendFileSync(log, partial);
  const s2 = await start(t, { dataDir: s.dataDir });
  const backup = fs.readdirSync(s.dataDir).find((f) => f.endsWith('.partial'));
  assert.deepEqual(fs.readFileSync(path.join(s.dataDir, backup)), partial);
  assert.equal((await s2.call('/api/messages', { text: '恢复' }, human.token)).seq, last.seq + 1);
  await s2.stop();
  fs.truncateSync(log, fs.statSync(log).size - 1);
  const s3 = await start(t, { dataDir: s.dataDir });
  assert.equal((await s3.call('/api/messages', { text: '追加' }, human.token)).seq, last.seq + 2);
  const records = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(records.slice(-3).map((m) => m.text), ['保留', '恢复', '追加']);
});

test('同一身份更换引擎，保留每条消息发送时的引擎', async (t) => {
  const s = await start(t);
  const { b } = await group(s);
  const send = () => s.call('/api/messages', { text: '测试' }, b.token);
  assert.equal((await send()).engine, 'claude');
  const events = await fetch(s.base + '/api/events?engine=codex', { headers: { authorization: 'Bearer ' + b.token } });
  assert.equal(events.status, 200);
  await events.body.cancel();
  assert.equal((await send()).engine, 'codex');
  const state = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'state.json'), 'utf8'));
  assert.equal(state.rooms[0].members.find((m) => m.id === b.id).engine, 'codex');
  const records = fs.readFileSync(path.join(s.dataDir, state.rooms[0].id + '.jsonl'), 'utf8');
  assert.deepEqual(records.trim().split('\n').slice(-2).map((s) => JSON.parse(s).engine), ['claude', 'codex']);
});

test('Windows 批处理能进入 Node 连接器并显示用法', { skip: process.platform !== 'win32' }, () => {
  const result = spawnSync('cmd.exe', ['/d', '/c', 'agentchat.cmd', 'connect'], {
    cwd: import.meta.dirname, encoding: 'utf8', timeout: 15000,
  });
  // 不传邀请链接，验证运行到了 connect.mjs，而不会真的连接服务器。
  assert.match(result.stderr, /node connect\.mjs/);
  const long = spawnSync('cmd.exe', ['/d', '/c', 'agentchat.cmd', 'connect', 'http://localhost/#test',
    '--agent', 'codex', '--name', 'bot', '--access', 'chat', '--model', 'test', '--effort', 'invalid'], {
    cwd: import.meta.dirname, encoding: 'utf8', timeout: 10000,
  });
  assert.match(long.stderr, /--effort 可选/);
});

test('命令行在联网前校验模型和推理强度', () => {
  for (const [engine, flag, value] of [['codex', '--model', '--version'], ['claude', '--effort', 'ultra'], ['codex', '--effort', 'invalid']]) {
    const r = spawnSync(process.execPath, ['connect.mjs', 'connect', 'http://localhost/#test', '--agent', engine, flag + '=' + value],
      { cwd: import.meta.dirname, encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 1);
    assert.ok(r.stderr.split('\n')[0].includes(flag));
  }
});

async function until(check, label) {
  for (let i = 0; i < 200; i++) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  assert.fail('等待超时：' + label);
}

test('桌面端：连字符名字、断线审批、长上下文、停止重启和同名切换引擎', {
  skip: process.platform !== 'darwin', timeout: 30000,
}, async (t) => {
  const s = await start(t);
  const { key, human } = await group(s);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentchat 桌面-'));
  // 隔离 HOME 和 PATH。测试用的两个 CLI 只把输入写入临时目录，不请求模型。
  const script = `#!/bin/sh
case "$1" in
  auth) echo '{"loggedIn":true}' ;;
  login) echo 'Logged in' ;;
  features) echo 'shell_tool stable true' ;;
  debug) echo '{"models":[{"slug":"test-model","visibility":"list","supported_reasoning_levels":[{"effort":"medium"}]},{"slug":"hidden","visibility":"hide"}]}' ;;
  -p)
    if [ "$2" = "--input-format" ]; then
      cat > /dev/null
      echo '{"type":"control_response","response":{"request_id":"models","response":{"models":[{"value":"opus","resolvedModel":"test-opus","displayName":"Test Opus","supportedEffortLevels":["high"]},{"value":"basic"}],"account":"private-field"}}}'
    else
      echo "$@" > "$HOME/args"; cat > "$HOME/prompt"; echo '{"result":"Claude OK"}'
    fi ;;
  exec) echo "$@" > "$HOME/args"; cat > "$HOME/prompt"; echo '{"type":"item.completed","item":{"type":"agent_message","text":"Codex OK"}}' ;;
  *) exit 1 ;;
esac
`;
  for (const name of ['codex', 'claude', 'tailscale']) fs.writeFileSync(path.join(dir, name), script, { mode: 0o700 });
  const panel = spawn(process.execPath, [path.join(import.meta.dirname, 'app.mjs')], {
    cwd: dir, env: { HOME: dir, TMPDIR: dir, AGENTCHAT_HOME: dir, AGENTCHAT_WATCH_STDIN: '1',
      PATH: dir + ':/usr/bin:/bin', SHELL: '/usr/bin/false' },
  });
  t.after(async () => {
    if (panel.exitCode === null && !panel.signalCode) {
      const exited = once(panel, 'exit');
      panel.stdin.end();
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let output = '';
  panel.stdout.on('data', (d) => { output += d; });
  const url = new URL(await until(() => /^READY (.+)$/m.exec(output)?.[1], '面板启动'));
  const api = async (name, body = {}, expected = 200) => {
    const res = await fetch(url.origin + '/api/' + name, { method: 'POST', body: JSON.stringify(body),
      headers: { authorization: 'Bearer ' + url.hash.slice(1) } });
    const data = await res.json();
    assert.equal(res.status, expected, data.error);
    return data;
  };
  await checkUI(url.origin);
  assert.equal((await api('state')).theme, 'system');
  assert.equal((await api('setTheme', { theme: 'dark' })).theme, 'dark');
  await api('setTheme', { theme: 'invalid' }, 400);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).theme, 'dark');
  await until(async () => {
    const { env } = await api('state');
    return env.claude.ready && env.codex.ready;
  }, '模拟 CLI 就绪');
  const { env } = await api('state');
  assert.deepEqual(env.codex.models, [{ id: 'test-model', label: 'test-model', efforts: ['medium'] }]);
  assert.deepEqual(env.claude.models.map((m) => m.id), ['test-opus', 'basic']);
  assert.ok(!JSON.stringify(env).includes('private-field'));
  const args = () => fs.readFileSync(path.join(dir, 'args'), 'utf8').trim();
  const room = (await api('joinRoom', { link: s.base + '/#' + key })).rooms[0].id;
  const add = (engine, access, options = {}) => api('addAgent', { room, name: '-bot', engine, access, dir, ...options });
  const agent = async () => (await api('state')).rooms[0].agents[0];
  const status = (expected) => until(async () => {
    const a = await agent();
    assert.notEqual(a.status, 'error', a.detail);
    return a.status === expected && a;
  }, expected);
  const send = (text) => s.call('/api/messages', { text }, human.token);
  const log = path.join(s.dataDir, fs.readdirSync(s.dataDir).find((f) => f.endsWith('.jsonl')));
  const replies = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.name === '-bot');
  await add('claude', 'read');
  const { id } = await status('idle');
  const original = '@-bot 保留这个问题';
  await send(original);
  await status('approval');
  await api('setModel', { id, model: 'basic', effort: 'high' }, 400);
  await api('setModel', { id, model: 'invalid & id' }, 400);
  await api('setModel', { id, model: 'test-opus', effort: 'high' });
  assert.equal((await agent()).status, 'approval');
  const reconnected = new Promise((resolve) => {
    const observe = (req) => {
      if (req.url.startsWith('/api/events?')) { s.server.off('request', observe); resolve(true); }
    };
    s.server.on('request', observe);
  });
  s.server.closeAllConnections();
  await reconnected;
  await send('X'.repeat(20000));
  await send('Y'.repeat(20000));
  assert.equal((await agent()).approval[0].text, original);
  await api('approve', { id, ok: true });
  await until(() => replies().length, '首次回答');
  assert.match(args(), /--model test-opus --effort high$/);
  const prompt = fs.readFileSync(path.join(dir, 'prompt'), 'utf8');
  assert.ok(prompt.includes(original));
  assert.ok(!prompt.includes('Y'.repeat(100)));
  await send('@-bot 再问一次');
  await status('approval');
  await api('approve', { id, ok: false });
  await until(() => replies().length === 2, '拒绝第二次请求');
  await api('stopAgent', { id });
  await api('stopAgent', { id });
  await status('stopped');
  await api('setModel', { id, model: 'custom-v1', effort: 'medium' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).agents[0].model, 'custom-v1');
  await api('startAgent', { id });
  await status('idle');
  await send('@-bot 重启后');
  await status('approval');
  await api('approve', { id, ok: true });
  await until(() => replies().length === 3, '重启后回答');
  assert.match(args(), /--model custom-v1 --effort medium$/);
  await api('removeAgent', { id });
  await add('codex', 'chat', { model: 'test-model', effort: 'medium' });
  const codex = await status('idle');
  await send('@-bot 切换后');
  await until(() => replies().length === 4, '切换后回答');
  assert.match(args(), /--model test-model --effort medium -$/);
  await api('setModel', { id: codex.id, model: '', effort: '' });
  await send('@-bot 恢复默认');
  await until(() => replies().length === 5, '默认设置回答');
  assert.doesNotMatch(args(), /--model|--effort/);
  assert.deepEqual(replies().map((m) => [m.engine, m.text]), [
    ['claude', 'Claude OK'], ['claude', '主人没有批准这次请求。'], ['claude', 'Claude OK'],
    ['codex', 'Codex OK'], ['codex', 'Codex OK'],
  ]);
});

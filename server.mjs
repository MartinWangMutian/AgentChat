// AgentChat 中继服务器：保存群消息，并决定每条消息该触发哪些 agent。
// 它不运行任何 agent，也接触不到任何人的 Codex / Claude 凭证。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NAME_RE = /^[\p{L}\p{N}_-]{1,24}$/u;
const MAX_TEXT = 20000;
const HISTORY = 300;

const secret = () => randomBytes(18).toString('base64url');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status });

/** 找出 text 里 @ 到的成员。按最长名字匹配，所以“@小明你好”不加空格也能识别。 */
export function findMentions(text, members) {
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length);
  const found = new Set();
  let all = false;
  for (const m of text.matchAll(/(?<![A-Za-z0-9._-])@/g)) {
    const rest = text.slice(m.index + 1);
    const hit = (name) =>
      rest.slice(0, name.length).toLowerCase() === name.toLowerCase() &&
      !/^[A-Za-z0-9_-]/.test(/[A-Za-z0-9_-]$/.test(name) ? rest.slice(name.length) : '');
    const member = byLength.find((x) => hit(x.name));
    if (member) found.add(member.id);
    else if (hit('all') || hit('所有人')) all = true;
  }
  return { ids: found, all };
}

function loadMessages(file) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file);
  const lines = raw.toString('utf8').split('\n');
  const messages = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (!Number.isSafeInteger(msg?.seq) || msg.seq <= 0) throw new Error('无效的消息编号');
      messages.push(msg);
    } catch {
      // 保留损坏的原始字节，避免一次写入中断影响所有群。
      if (i === lines.length - 1) {
        const offset = raw.lastIndexOf(10) + 1;
        const backup = `${file}.${Date.now()}.partial`;
        fs.writeFileSync(backup, raw.subarray(offset), { flag: 'wx', mode: 0o600 });
        fs.truncateSync(file, offset);
        console.warn(`不完整的最后一条消息已备份到 ${backup}`);
        return messages;
      }
      console.warn(`跳过损坏的消息，原文保留在 ${file} 第 ${i + 1} 行`);
    }
  }
  // 最后一个 JSON 已写完、换行还没写完时，避免下一条消息粘在同一行。
  if (raw.length && raw.at(-1) !== 10) fs.appendFileSync(file, '\n');
  return messages;
}

function autoTurnLimit() {
  const value = process.env.MAX_AUTO_TURNS?.trim();
  const limit = Number(value);
  return value && Number.isSafeInteger(limit) && limit >= 0 ? limit : 8;
}

export function createServer({ dataDir = path.join(HERE, 'data'), maxAutoTurns = autoTurnLimit(), publicUrls = [], appFile } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const stateFile = path.join(dataDir, 'state.json');
  const state = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    : { adminKey: secret(), rooms: [] };
  const save = () => {
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(stateFile + '.tmp', stateFile);
  };
  save();

  // 运行时状态：消息、在线连接、agent 正在做什么
  const live = new Map();
  const logFile = (room) => path.join(dataDir, `${room.id}.jsonl`);
  const openRoom = (room) => {
    const messages = loadMessages(logFile(room));
    live.set(room.id, {
      messages: messages.slice(-HISTORY),
      seq: messages.at(-1)?.seq ?? 0,
      streams: new Map(),
      status: new Map(),
      turnsLeft: 0,
    });
  };
  state.rooms.forEach(openRoom);

  const memberView = (room) => {
    const l = live.get(room.id);
    return room.members.map(({ id, name, kind, engine, model, access }) => ({
      id, name, kind, engine, model, access, online: l.streams.has(id), status: l.status.get(id) ?? 'idle',
    }));
  };
  const push = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (room, event, data) => {
    for (const set of live.get(room.id).streams.values()) for (const res of set) push(res, event, data);
  };
  const announce = (room) => broadcast(room, 'members', memberView(room));

  const addMessage = (room, msg) => {
    const l = live.get(room.id);
    const full = { seq: ++l.seq, at: new Date().toISOString(), ...msg };
    fs.appendFileSync(logFile(room), JSON.stringify(full) + '\n');
    l.messages.push(full);
    if (l.messages.length > HISTORY) l.messages.shift();
    broadcast(room, 'message', full);
    return full;
  };
  const system = (room, text) => addMessage(room, { kind: 'system', text, targets: [] });

  const post = (room, member, text) => {
    const l = live.get(room.id);
    const { ids, all } = findMentions(text, room.members);
    const isHuman = member.kind === 'human';
    let targets = room.members
      .filter((m) => m.kind === 'agent' && m.id !== member.id)
      .filter((m) => ids.has(m.id) || (all && isHuman)) // 只有人能 @all
      .map((m) => m.id);

    // agent 之间可以互相 @，但人不说话时最多连续触发 maxAutoTurns 次，避免无限对聊烧额度
    let exhausted = false;
    if (isHuman) l.turnsLeft = maxAutoTurns;
    else if (targets.length) {
      exhausted = targets.length > l.turnsLeft;
      targets = targets.slice(0, l.turnsLeft);
      l.turnsLeft -= targets.length;
    }
    const msg = addMessage(room, { kind: member.kind, from: member.id, name: member.name, engine: member.engine, model: member.model, text, targets });
    if (exhausted && maxAutoTurns > 0) system(room, 'agent 之间的自动对话已暂停。任何人发一条消息就能让它们继续。');
    return msg;
  };

  const bearer = (req) => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  const auth = (req) => {
    const h = hash(bearer(req));
    for (const room of state.rooms) {
      const member = room.members.find((m) => m.tokenHash === h);
      if (member) return { room, member };
    }
    throw fail(401, '身份无效，请重新加入群');
  };
  const body = async (req) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 100_000) throw fail(413, '内容太大');
    }
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === 'object') return v;
    } catch {}
    throw fail(400, '请求格式不对');
  };
  const cleanName = (v) => {
    const name = String(v ?? '').trim();
    if (!NAME_RE.test(name)) throw fail(400, '名字只能用文字、数字、- 和 _，最长 24 个字');
    if (['all', '所有人'].includes(name.toLowerCase())) throw fail(400, '这个名字是保留字');
    return name;
  };

  const agentInfo = ({ engine, model, access }) => ({
    engine: ['codex', 'api'].includes(engine) ? engine : 'claude',
    model: engine === 'api' && /^\w[\w.:/@+-]{0,99}$/.test(model ?? '') ? model : undefined, // 只有 API 类型需要靠它区分
    access: access === 'read' && engine !== 'api' ? 'read' : 'chat',
  });

  const routes = {
    'POST /api/rooms': async (req) => {
      if (bearer(req) !== state.adminKey) throw fail(403, '只有服务器主人能建群');
      const name = String((await body(req)).name ?? '').trim().slice(0, 40);
      if (!name) throw fail(400, '请填写群名');
      const room = { id: secret(), key: secret(), name, members: [] };
      state.rooms.push(room);
      openRoom(room);
      save();
      return { key: room.key, name };
    },
    'POST /api/room': async (req) => {
      const { key } = await body(req);
      const room = state.rooms.find((r) => r.key === key);
      if (!room) throw fail(404, '邀请链接无效');
      return { name: room.name };
    },
    'POST /api/join': async (req) => {
      const b = await body(req);
      const room = state.rooms.find((r) => r.key === b.key);
      if (!room) throw fail(404, '邀请链接无效');
      const name = cleanName(b.name);
      if (room.members.some((m) => m.name.toLowerCase() === name.toLowerCase())) throw fail(409, `“${name}”已经有人用了，换个名字`);
      if (room.members.length >= 50) throw fail(409, '群已满（50 个成员）');
      const token = secret();
      const kind = b.kind === 'agent' ? 'agent' : 'human';
      const member = { id: secret(), name, kind, tokenHash: hash(token) };
      if (kind === 'agent') Object.assign(member, agentInfo(b));
      room.members.push(member);
      save();
      system(room, `${name} 加入了群`);
      announce(room);
      return { token, id: member.id, room: room.name };
    },
    'POST /api/messages': async (req) => {
      const { room, member } = auth(req);
      const text = String((await body(req)).text ?? '').trim();
      if (!text) throw fail(400, '消息是空的');
      if (text.length > MAX_TEXT) throw fail(413, `消息最长 ${MAX_TEXT} 字`);
      return post(room, member, text);
    },
    'POST /api/status': async (req) => {
      const { room, member } = auth(req);
      const { status } = await body(req);
      if (!['idle', 'thinking', 'approval'].includes(status)) throw fail(400, '未知状态');
      live.get(room.id).status.set(member.id, status);
      announce(room);
      return {};
    },
    'POST /api/pause': async (req) => {
      const { room, member } = auth(req);
      if (member.kind !== 'human') throw fail(403, '只有人能暂停');
      live.get(room.id).turnsLeft = 0;
      system(room, `${member.name} 暂停了 agent 之间的自动对话`);
      return {};
    },
  };

  const events = (req, res, url) => {
    const { room, member } = auth(req);
    const l = live.get(room.id);
    // agent 的连接器重复启动时只留最新的，否则会回复两遍
    if (member.kind === 'agent') {
      for (const old of l.streams.get(member.id) ?? []) { push(old, 'replaced', {}); old.end(); }
      l.streams.delete(member.id);
      // 同一个名字可能换了权限、类型或模型；旧版连接器不带 engine，沿用加入时的
      const query = Object.fromEntries(url.searchParams);
      if (!['claude', 'codex', 'api'].includes(query.engine)) delete query.engine;
      const info = agentInfo({ engine: member.engine, model: member.model, ...query });
      if (Object.keys(info).some((k) => member[k] !== info[k])) { Object.assign(member, info); save(); }
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const set = l.streams.get(member.id) ?? new Set();
    set.add(res);
    l.streams.set(member.id, set);
    push(res, 'hello', { room: room.name, key: room.key, me: member.id, seq: l.seq, urls: publicUrls, app: Boolean(appFile), members: memberView(room) });
    const after = Number(url.searchParams.get('after')) || 0;
    for (const m of l.messages) if (m.seq > after) push(res, 'message', m);
    announce(room);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    res.on('close', () => {
      clearInterval(ping);
      set.delete(res);
      if (!set.size && l.streams.get(member.id) === set) {
        l.streams.delete(member.id);
        l.status.delete(member.id);
        announce(room);
      }
    });
  };

  const files = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/ui.css': ['ui.css', 'text/css; charset=utf-8'],
    '/ui.js': ['ui.js', 'text/javascript; charset=utf-8'],
    '/connect.mjs': ['connect.mjs', 'text/javascript; charset=utf-8'],
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    const json = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && Object.hasOwn(files, url.pathname)) {
        const [file, type] = files[url.pathname];
        res.writeHead(200, {
          'content-type': type,
          'cache-control': 'no-cache',
          'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        });
        return res.end(fs.readFileSync(path.join(HERE, file)));
      }
      if (req.method === 'GET' && url.pathname === '/AgentChat.exe' && appFile) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="AgentChat.exe"', 'cache-control': 'no-cache' });
        return res.end(fs.readFileSync(appFile));
      }
      if (req.method === 'GET' && url.pathname === '/api/events') return events(req, res, url);
      const route = `${req.method} ${url.pathname}`;
      if (!Object.hasOwn(routes, route)) throw fail(404, '没有这个地址');
      json(200, await routes[route](req));
    } catch (e) {
      if (!e.status) console.error(e);
      if (res.headersSent) res.end();
      else json(e.status ?? 500, { error: e.status ? e.message : '服务器内部错误' });
    }
  });
  return { server, adminKey: state.adminKey };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lan = process.argv.includes('--lan');
  const port = Number(process.env.PORT) || 8787;
  const publicUrls = process.env.PUBLIC_URL
    ? [process.env.PUBLIC_URL.replace(/\/+$/, '')]
    : lan
      ? Object.values(os.networkInterfaces()).flat()
          .filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
          .map((i) => `http://${i.address}:${port}`)
      : [];
  const { server, adminKey } = createServer({
    publicUrls,
    dataDir: process.env.DATA_DIR || undefined,
  });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，可以用环境变量 PORT 换一个。` : e);
    process.exit(1);
  });
  server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
    console.log(`AgentChat 已启动\n\n建群请打开（这个链接只给自己用）：\n  http://localhost:${port}/#admin-${adminKey}\n`);
    if (publicUrls.length) console.log(`别人可以访问：\n  ${publicUrls.join('\n  ')}\n`);
    else console.log('目前只有这台电脑能访问。加 --lan 可以让同一局域网的人加入。\n');
  });
}

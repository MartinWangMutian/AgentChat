// AgentChat 桌面应用的后台：检查环境、运行群服务器、管理本机 agent。
// 由 AgentChat.exe（Windows）或 AgentChat.app（macOS）启动；界面是 app.html，只在本机可用，并且需要启动时生成的令牌。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createServer } from './server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const mac = process.platform === 'darwin';
const HOME = process.env.AGENTCHAT_HOME
  || path.join(mac ? path.join(os.homedir(), 'Library', 'Application Support') : process.env.LOCALAPPDATA || os.homedir(), 'AgentChat');
const PORT = Number(process.env.PORT) || 8787;
const LOCAL = `http://localhost:${PORT}`;
fs.mkdirSync(HOME, { recursive: true });

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const newId = () => randomBytes(8).toString('hex');

const configFile = path.join(HOME, 'config.json');
const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : { rooms: [], agents: [] };
const save = () => {
  fs.writeFileSync(configFile + '.tmp', JSON.stringify(config, null, 2), { mode: 0o600 }); // 里面有 API key
  fs.renameSync(configFile + '.tmp', configFile);
};

const exec = (file, args, timeout = 20000, input) => new Promise((ok) => {
  const child = execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', shell: /\.cmd$/i.test(file) }, (e, out, err) => ok({ code: e ? (e.code ?? 1) : 0, out: out ?? '', err: err ?? '' }));
  if (input !== undefined) {
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  }
});
const openUrl = (url) => (mac ? spawn('/usr/bin/open', [url], { stdio: 'ignore' }) : spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore' }));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

if (mac) {
  process.env.TAILSCALE_BE_CLI = '1'; // Tailscale.app 的主程序兼作命令行工具，这样它不会去打开界面
  // 启动器握着 stdin 的另一端；它无论怎么退出，管道都会断开，这里跟着退出
  if (process.env.AGENTCHAT_WATCH_STDIN) process.stdin.on('error', () => process.exit(0)).on('end', () => process.exit(0)).resume();
}

// ---------- 环境 ----------

const TOOLS = {
  codex: { pkg: 'OpenAI.Codex', script: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', page: 'https://developers.openai.com/codex/cli', login: ['login'] },
  claude: { pkg: 'Anthropic.ClaudeCode', script: 'curl -fsSL https://claude.ai/install.sh | bash', page: 'https://code.claude.com/docs/en/setup', login: ['auth', 'login'] },
  tailscale: { pkg: 'Tailscale.Tailscale', page: 'https://tailscale.com/download' },
};
const env = Object.fromEntries(Object.keys(TOOLS).map((k) => [k, { installed: null, ready: false }]));
const tasks = {}; // 正在进行的安装、登录：{ [tool]: { label, link?, error? } }

/** 刚装好的程序只写进了注册表（Windows）或 shell 配置（macOS）里的 PATH，这里重新读一遍，用户不用重启应用。 */
async function refreshPath() {
  if (mac) {
    // 从访达启动的应用拿不到终端里的 PATH，所以问一下用户的登录 shell，再补上常见的安装位置
    const { out } = await exec(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "\\n__PATH__%s\\n" "$PATH"'], 10000);
    const shellPath = /^__PATH__(.*)$/m.exec(out)?.[1] ?? '';
    process.env.PATH = [...new Set([...shellPath.split(':'), ...(process.env.PATH ?? '').split(':'),
      path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'])].filter(Boolean).join(':');
    return;
  }
  const seen = new Set((process.env.PATH ?? '').split(';'));
  for (const k of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
    const { out } = await exec('reg.exe', ['query', k, '/v', 'Path']);
    const value = /REG_(?:EXPAND_)?SZ\s+(.*)/.exec(out)?.[1]?.trim() ?? '';
    for (const p of value.replace(/%([^%]+)%/g, (all, v) => process.env[v] ?? all).split(';')) if (p) seen.add(p);
  }
  process.env.PATH = [...seen].join(';');
}
async function find(tool) {
  if (mac) {
    const app = { codex: '/Applications/Codex.app/Contents/Resources/codex', tailscale: '/Applications/Tailscale.app/Contents/MacOS/Tailscale' }[tool];
    const onPath = (process.env.PATH ?? '').split(':').map((dir) => path.join(dir, tool));
    return (tool === 'tailscale' ? [app, ...onPath] : [...onPath, app]).find((f) => f && fs.existsSync(f)) ?? null;
  }
  if (tool === 'tailscale') {
    const file = path.join(process.env.ProgramFiles ?? '', 'Tailscale', 'tailscale.exe');
    return fs.existsSync(file) ? file : null;
  }
  for (const dir of (process.env.PATH ?? '').split(';')) {
    for (const ext of ['.exe', '.cmd']) {
      const file = path.join(dir, tool + ext);
      if (dir && fs.existsSync(file)) return file;
    }
  }
  if (tool === 'codex') {
    const { out } = await exec('powershell.exe', ['-NoProfile', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation"]);
    const file = path.join(out.trim(), 'app', 'resources', 'codex.exe');
    if (out.trim() && fs.existsSync(file)) return file;
  }
  return null;
}
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };

const MODEL_ID = /^[\w][\w.:[\]-]{0,127}$/;
const levels = {
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
};

// 只取本机 CLI 的模型信息。Claude 的初始化响应还包含账号等字段，不能原样传给面板。
async function listModels(engine, file) {
  const models = [];
  function add(id, label, efforts) {
    if (typeof id !== 'string' || !MODEL_ID.test(id) || models.some((m) => m.id === id)) return;
    models.push({ id, label: String(label || id), efforts: levels[engine].filter((v) => efforts?.includes(v)) });
  }
  if (engine === 'codex') {
    const { out } = await exec(file, ['debug', 'models'], 10000);
    let catalog = json(out);
    if (!catalog?.models) {
      const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
      catalog = json(await fs.promises.readFile(path.join(home, 'models_cache.json'), 'utf8').catch(() => ''));
    }
    for (const m of catalog?.models ?? []) {
      if (m.visibility === 'list') add(m.slug, m.display_name, m.supported_reasoning_levels?.map((v) => v.effort));
    }
  } else {
    // 仅初始化，不发送用户消息，不生成回复。
    const init = { type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } };
    const { out } = await exec(file, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--no-session-persistence', '--restricted', '--strict-mcp-config', '--disable-slash-commands', '--tools='],
      10000, JSON.stringify(init) + '\n');
    const response = out.split('\n').map(json).find((m) => m?.type === 'control_response' && m.response?.request_id === 'models');
    for (const m of response?.response.response?.models ?? []) {
      if (m.value !== 'default') add(m.resolvedModel || m.value, m.displayName, m.supportedEffortLevels);
    }
  }
  return models;
}

function selection(engine, b) {
  const model = String(b.model ?? '').trim(), effort = String(b.effort ?? '').trim();
  if (engine === 'api') {
    if (!/^\w[\w.:/@+-]{0,99}$/.test(model)) throw fail('模型名不对，请从服务商的文档里复制。');
    return { model };
  }
  if (model && !MODEL_ID.test(model)) throw fail('请填写有效的模型 ID，不能包含空格。');
  const known = env[engine].models?.find((m) => m.id === model);
  if (effort && !(known?.efforts ?? levels[engine]).includes(effort)) throw fail('此模型不支持所选推理强度。');
  return { model, effort };
}

async function checkOne(tool) {
  const file = await find(tool);
  if (!file) return { installed: false, ready: false };
  const e = { installed: true, ready: false, file };
  if (tool === 'codex') {
    const r = await exec(file, ['login', 'status']);
    e.ready = r.code === 0 && /logged in/i.test(r.out + r.err) && !/not logged in/i.test(r.out + r.err);
  } else if (tool === 'claude') {
    e.ready = json((await exec(file, ['auth', 'status'])).out)?.loggedIn === true;
  } else {
    const s = json((await exec(file, ['status', '--json'])).out);
    e.loggedIn = s?.BackendState === 'Running';
    if (e.loggedIn) {
      const f = json((await exec(file, ['funnel', 'status', '--json'])).out) ?? {};
      for (const [host, web] of Object.entries(f.Web ?? {})) {
        const target = web.Handlers?.['/']?.Proxy;
        if (/:443$/.test(host) && target) {
          if (!new RegExp(`:${PORT}/?$`).test(target)) e.taken = true;
          else if (f.AllowFunnel?.[host]) { e.ready = true; e.url = `https://${host.replace(/:443$/, '')}`; }
        }
      }
    }
  }
  if (e.ready && levels[tool]) e.models = await listModels(tool, file).catch(() => []);
  return e;
}
let checking = null;
const check = () => (checking ??= (async () => {
  await refreshPath();
  await Promise.all(Object.keys(TOOLS).map(async (t) => { env[t] = await checkOne(t); }));
  publicUrls.splice(0, publicUrls.length, ...(env.tailscale.url ? [env.tailscale.url] : []));
})().finally(() => { checking = null; }));

/** macOS：每隔几秒看一次某个工具，直到 done 成立。用户点了“取消等待”或超时就返回 false。 */
async function waitFor(tool, task, done) {
  for (const end = Date.now() + 20 * 60 * 1000; Date.now() < end;) {
    await sleep(3000);
    if (tasks[tool] !== task) return false;
    const e = await checkOne(tool);
    if (done(e)) { await check(); if (tasks[tool] === task) delete tasks[tool]; return true; }
  }
  Object.assign(task, { label: '', error: '等太久了，请再试一次。' });
  return false;
}
/** macOS：在看得见的“终端”窗口里运行命令，返回退出码；用户取消或超时返回 null。 */
async function runInTerminal(tool, task, command) {
  const file = path.join(HOME, `${tool}.command`), done = `${file}.done`;
  fs.rmSync(done, { force: true });
  fs.writeFileSync(file, `#!/bin/bash
set -o pipefail
done_file=${quote(done)}
trap 'echo $? > "$done_file"; echo; echo "结束了，可以关掉这个窗口，回到 AgentChat。"' EXIT
cd ~
export PATH=${quote(process.env.PATH)}
${command}
`, { mode: 0o700 });
  const r = await exec('/usr/bin/open', ['-a', 'Terminal', file]);
  if (r.code) return 1;
  for (const end = Date.now() + 20 * 60 * 1000; Date.now() < end && tasks[tool] === task;) {
    await sleep(1000);
    const code = fs.existsSync(done) ? fs.readFileSync(done, 'utf8').trim() : '';
    if (code) return Number(code);
  }
  return null;
}
const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

async function installMac(tool) {
  const { script, page } = TOOLS[tool];
  if (!script) {
    const task = (tasks[tool] = { label: '请在打开的网页上下载并安装，装好后这里会自动更新。', link: page });
    openUrl(page);
    return waitFor(tool, task, (e) => e.installed);
  }
  const task = (tasks[tool] = { label: '正在“终端”窗口里运行官方安装脚本，可能要几分钟。' });
  await runInTerminal(tool, task, script);
  await check();
  if (tasks[tool] !== task) return;
  if (env[tool].installed) delete tasks[tool];
  else Object.assign(task, { label: '', link: page, error: '自动安装没有成功，请从官网下载安装，装好后点“重新检查”。' });
}

async function install(tool) {
  if (mac) return installMac(tool);
  const { pkg, page } = TOOLS[tool];
  const task = (tasks[tool] = { label: '正在下载并安装，可能要几分钟。如果弹出管理员确认，请点“是”。' });
  const r = await exec('winget.exe', ['install', '--id', pkg, '--exact', '--source', 'winget',
    '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'], 20 * 60 * 1000);
  await check();
  if (env[tool].installed) delete tasks[tool];
  else {
    task.label = '';
    task.link = page;
    task.error = r.code === 'ENOENT' ? '这台电脑没有 Windows 软件包管理器，请从官网下载安装。' : '自动安装没有成功，请从官网下载安装，装好后点“重新检查”。';
  }
}

// Codex 和 Claude 的登录可能需要在终端里操作，所以开一个看得见的窗口
async function login(tool) {
  const task = (tasks[tool] = { label: '请在弹出的窗口和浏览器里完成登录。' });
  if (mac) {
    await runInTerminal(tool, task, `${quote(env[tool].file)} ${TOOLS[tool].login.join(' ')}`);
    await check();
    if (tasks[tool] !== task) return;
    if (env[tool].ready) delete tasks[tool];
    else Object.assign(task, { label: '', error: '还没有登录成功，请再试一次。' });
    return;
  }
  spawn('cmd.exe', ['/d', '/s', '/c', `"start "" /wait "${env[tool].file}" ${TOOLS[tool].login.join(' ')}"`], { windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore' })
    .on('exit', async () => {
      await check();
      if (tasks[tool] !== task) return;
      if (env[tool].ready) delete tasks[tool];
      else { task.label = ''; task.error = '还没有登录成功，请再试一次。'; }
    });
}

/** 运行 tailscale 命令；它需要用户在网页上确认时，会输出一个链接。 */
function tailscale(args, label) {
  const task = (tasks.tailscale = { label });
  const child = spawn(env.tailscale.file, args, { windowsHide: true });
  let out = '';
  const onData = (d) => {
    out += d;
    const link = /https:\/\/login\.tailscale\.com\/\S+/.exec(out)?.[0];
    if (link && !task.link) { task.link = link; task.label = '请在打开的网页上确认，完成后这里会自动更新。'; openUrl(link); }
  };
  child.stdout.setEncoding('utf8').on('data', onData);
  child.stderr.setEncoding('utf8').on('data', onData);
  const timer = setTimeout(() => child.kill(), 10 * 60 * 1000);
  child.on('error', () => {});
  child.on('close', async (code) => {
    clearTimeout(timer);
    await check();
    if (tasks.tailscale !== task) return;
    if (code === 0) delete tasks.tailscale;
    else Object.assign(task, { label: '', error: `没有成功：${out.replace(/https:\S+/g, '').trim().split('\n').at(-1) || '请再试一次'}` });
  });
}

// ---------- 群服务器 ----------

const publicUrls = [];
let host = null, hostError = '';
async function startHost() {
  if (host) return host;
  const exe = process.env.AGENTCHAT_EXE;
  const h = createServer({ dataDir: path.join(HOME, 'data'), publicUrls, appFile: exe && fs.existsSync(exe) ? exe : undefined });
  await new Promise((ok, no) => {
    h.server.once('error', (e) => no(fail(e.code === 'EADDRINUSE' ? `端口 ${PORT} 被别的程序占用了，请关掉它再试。` : e.message)));
    h.server.listen(PORT, '127.0.0.1', ok);
  });
  return (host = h);
}
async function post(url, data, token = '') {
  let r;
  try { r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(data), signal: AbortSignal.timeout(15000) }); }
  catch { throw fail('连不上这个群的服务器。请确认建群的人已经打开 AgentChat。'); }
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw fail(j?.error ?? '这个地址不是 AgentChat 群。');
  return j;
}

// ---------- 本机 agent ----------

const running = new Map(); // agent id -> { child, status, detail, approval }
function startAgent(a) {
  const previous = running.get(a.id);
  if (previous?.child) {
    if (previous.stopping) throw fail('正在停止，请稍后再启动。');
    return;
  }
  const room = config.rooms.find((r) => r.id === a.room);
  const isApi = a.engine === 'api';
  if (!isApi && !env[a.engine].ready) throw fail(`${a.engine === 'codex' ? 'Codex' : 'Claude'} 还没准备好，请先安装并登录。`);
  if (a.access === 'read' && !fs.existsSync(a.dir)) throw fail('项目文件夹不见了，请移除后重新添加。');
  const r = { status: 'connecting', detail: '', approval: null };
  const args = [`${room.base}/#${room.key}`, '--agent', a.engine, `--name=${a.name}`, '--access', a.access];
  if (isApi) args.push('--url', a.url);
  if (a.model) args.push('--model', a.model);
  if (a.effort) args.push('--effort', a.effort);
  r.child = fork(path.join(HERE, 'connect.mjs'), args, {
    cwd: a.access === 'read' ? a.dir : HOME, silent: true, windowsHide: true,
    env: { ...process.env, ...(isApi ? { AGENTCHAT_API_KEY: a.apiKey } : { [`${a.engine.toUpperCase()}_PATH`]: env[a.engine].file }) },
  });
  running.set(a.id, r);
  r.child.stdout.resume();
  let errors = '';
  r.child.stderr.setEncoding('utf8').on('data', (d) => { errors = (errors + d).slice(-4000); });
  r.child.on('message', (m) => {
    if (r.stopping || !r.child) return;
    if (m.type === 'status') { r.status = m.status; r.detail = m.detail ?? ''; if (m.status !== 'approval') r.approval = null; }
    if (m.type === 'approval') {
      r.status = 'approval';
      r.approval = m.asks;
      console.log(`NOTIFY ${a.name} 需要你批准一个请求`);
    }
  });
  const finish = () => {
    if (!r.child) return;
    r.child = null;
    r.approval = null;
    r.status = r.stopping ? 'stopped' : 'error';
    r.detail = r.stopping ? '' : /^FATAL (.*)/m.exec(errors)?.[1] ?? '意外退出，请重新启动。';
  };
  // 主动断开 IPC 后可能只有 exit；启动失败则可能只有 error 和 close。
  // 意外退出时稍等一下，好读完 stderr 里的原因。
  r.child.once('exit', () => (r.stopping ? finish() : setTimeout(finish, 500)));
  r.child.once('close', finish);
  r.child.on('error', (e) => {
    errors = 'FATAL ' + e.message;
    if (!r.child?.pid) finish();
  });
}
function stopAgent(id) {
  const r = running.get(id);
  if (!r?.child || r.stopping) return;
  r.stopping = true;
  r.approval = null;
  if (r.child.connected) r.child.disconnect();
}

// ---------- 界面接口 ----------

const view = () => ({
  theme: config.theme ?? 'system',
  levels,
  env: Object.fromEntries(Object.entries(env).map(([k, { file, ...e }]) => [k, { ...e, task: tasks[k] }])),
  hostError,
  rooms: config.rooms.map((r) => ({
    id: r.id, name: r.name, mine: r.mine, open: `${r.base}/#${r.key}`,
    invite: r.mine ? (env.tailscale.url ? `${env.tailscale.url}/#${r.key}` : null) : `${r.base}/#${r.key}`,
    agents: config.agents.filter((a) => a.room === r.id).map((a) => {
      const { status = 'stopped', detail = '', approval = null } = running.get(a.id) ?? {};
      return { id: a.id, name: a.name, engine: a.engine, model: a.model ?? '', effort: a.effort ?? '',
        access: a.access, dir: a.dir, status, detail, approval };
    }),
  })),
});
const byId = (list, id) => list.find((x) => x.id === id) ?? (() => { throw fail('找不到这一项，请刷新。', 404); })();
const toolOf = (b) => { if (!Object.hasOwn(TOOLS, b.tool)) throw fail('未知的工具'); return b.tool; };
const idle = (tool) => { if (tasks[tool]?.label) throw fail('正在进行中，请稍等。'); };

const routes = {
  state: () => {},
  setTheme: ({ theme }) => {
    if (!['light', 'dark', 'system'].includes(theme)) throw fail('请选择有效的外观。');
    config.theme = theme;
    save();
  },
  check: () => { for (const t in tasks) if (tasks[t].error) delete tasks[t]; return check(); },
  install: (b) => { const t = toolOf(b); idle(t); install(t); },
  login: (b) => {
    const t = toolOf(b);
    idle(t);
    if (!env[t].installed) throw fail('请先安装。');
    if (t === 'tailscale' && mac && env[t].file.includes('.app/')) {
      // Tailscale.app 要自己申请网络扩展权限，所以登录在它的界面里完成
      const task = (tasks[t] = { label: '请在 Tailscale 里完成登录（图标在屏幕顶部的菜单栏），完成后这里会自动更新。' });
      exec('/usr/bin/open', ['-a', 'Tailscale']);
      waitFor(t, task, (e) => e.loggedIn);
    } else if (t === 'tailscale') tailscale(['login'], '正在打开登录网页…');
    else login(t);
  },
  funnel: async (b) => {
    idle('tailscale');
    if (!env.tailscale.loggedIn) throw fail('请先登录 Tailscale。');
    if (b.on && env.tailscale.taken) throw fail('这台电脑的 Tailscale 公网地址已经用在别的程序上了，为避免影响它，没有改动。');
    if (b.on) await startHost();
    tailscale(['funnel', '--bg', String(PORT), ...(b.on ? [] : ['off'])], b.on ? '正在开启外网访问…' : '正在关闭…');
  },
  cancel: (b) => { delete tasks[toolOf(b)]; },
  createRoom: async (b) => {
    const h = await startHost();
    const r = await post(`${LOCAL}/api/rooms`, { name: b.name }, h.adminKey);
    config.rooms.push({ id: newId(), name: r.name, key: r.key, base: LOCAL, mine: true });
    save();
  },
  joinRoom: async (b) => {
    let u;
    try { u = new URL(String(b.link).trim()); } catch { throw fail('这不像邀请链接，请完整复制后再粘贴。'); }
    const key = u.hash.slice(1);
    if (!key || key.startsWith('admin-') || !['http:', 'https:'].includes(u.protocol)) throw fail('这不像邀请链接，请完整复制后再粘贴。');
    if (config.rooms.some((r) => r.key === key)) throw fail('你已经在这个群里了。');
    const { name } = await post(`${u.origin}/api/room`, { key });
    config.rooms.push({ id: newId(), name, key, base: u.origin, mine: false });
    save();
  },
  forgetRoom: (b) => {
    const room = byId(config.rooms, b.id);
    if (room.mine) throw fail('自己建的群不能从列表移除。');
    config.agents.filter((a) => a.room === room.id).forEach((a) => stopAgent(a.id));
    config.agents = config.agents.filter((a) => a.room !== room.id);
    config.rooms = config.rooms.filter((r) => r !== room);
    save();
  },
  pickDir: async () => {
    if (mac) {
      const { out } = await exec('/usr/bin/osascript', ['-e', 'tell current application to activate',
        '-e', 'POSIX path of (choose folder with prompt "选择 agent 可以读取的项目文件夹")'], 10 * 60 * 1000);
      return { dir: out.trim() }; // 取消时是空的
    }
    // 父窗口要真的显示出来（全透明），置顶才有效；否则对话框会被 AgentChat 自己的窗口挡住
    const ps = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $o=New-Object System.Windows.Forms.Form -Property @{TopMost=$true; ShowInTaskbar=$false; FormBorderStyle='None'; Opacity=0; StartPosition='CenterScreen'}; $o.Show(); $o.Activate(); $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='选择 agent 可以读取的项目文件夹'; if($d.ShowDialog($o) -eq 'OK'){$d.SelectedPath}";
    const { out } = await exec('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], 10 * 60 * 1000);
    return { dir: out.trim() };
  },
  addAgent: (b) => {
    const room = byId(config.rooms, b.room);
    const name = String(b.name ?? '').trim();
    if (!/^[\p{L}\p{N}_-]{1,24}$/u.test(name)) throw fail('名字只能用文字、数字、- 和 _，最长 24 个字。');
    if (!['codex', 'claude', 'api'].includes(b.engine)) throw fail('请选择一种 agent。');
    const isApi = b.engine === 'api';
    const access = b.access === 'read' && !isApi ? 'read' : 'chat';
    const url = String(b.url ?? '').trim(), apiKey = String(b.apiKey ?? '').trim();
    if (isApi) {
      const u = URL.canParse(url) ? new URL(url) : null;
      if (!u || !['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw fail('接口地址不对，应该以 https:// 开头。');
      if (/[^\x21-\x7e]/.test(apiKey)) throw fail('API key 里有空格或特殊字符，请重新复制。');
      if (apiKey && u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw fail('这个接口地址不是 https，API key 会明文传输，请换成 https 地址。');
    }
    if (access === 'read' && !(b.dir && fs.existsSync(b.dir) && fs.statSync(b.dir).isDirectory())) throw fail('请选择项目文件夹。');
    if (config.agents.some((a) => a.room === room.id && a.name.toLowerCase() === name.toLowerCase())) throw fail('你在这个群里已经有同名的 agent 了。');
    const a = { id: newId(), room: room.id, name, engine: b.engine, ...selection(b.engine, b),
      access, on: true, dir: access === 'read' ? b.dir : undefined, ...(isApi && { url, apiKey }) };
    startAgent(a);
    config.agents.push(a);
    save();
  },
  setModel: (b) => {
    const a = byId(config.agents, b.id);
    const next = selection(a.engine, b);
    const r = running.get(a.id);
    Object.assign(a, next);
    save();
    if (r?.child?.connected && !r.stopping) r.child.send({ type: 'selection', ...next });
  },
  startAgent: (b) => { const a = byId(config.agents, b.id); startAgent(a); a.on = true; save(); },
  stopAgent: (b) => { stopAgent(b.id); byId(config.agents, b.id).on = false; save(); },
  removeAgent: (b) => {
    const a = byId(config.agents, b.id);
    stopAgent(a.id);
    config.agents = config.agents.filter((x) => x !== a);
    save();
  },
  approve: (b) => {
    const r = running.get(b.id);
    if (!r?.approval || !r.child?.connected) throw fail('这个请求已经处理过了。');
    r.approval = null;
    r.status = 'idle';
    r.child.send({ type: 'approval', ok: b.ok === true });
  },
};

const token = randomBytes(24).toString('base64url');
const panel = http.createServer(async (req, res) => {
  const reply = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  try {
    // 只认本机地址，防止恶意网页借 DNS 重绑定访问
    if (req.headers.host !== `127.0.0.1:${panel.address().port}`) return reply(403, { error: '拒绝访问' });
    if (req.method === 'GET' && (req.url === '/ui.css' || req.url === '/ui.js')) {
      res.writeHead(200, { 'content-type': req.url === '/ui.css' ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(HERE, req.url.slice(1))));
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      return res.end(fs.readFileSync(path.join(HERE, 'app.html')));
    }
    const name = req.url.slice(5);
    if (req.method !== 'POST' || !req.url.startsWith('/api/') || !Object.hasOwn(routes, name)) return reply(404, { error: '没有这个地址' });
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { error: '请从 AgentChat 图标重新打开这个窗口。' });
    let raw = '';
    for await (const c of req.setEncoding('utf8')) if ((raw += c).length > 100000) throw fail('内容太大', 413);
    const extra = await routes[name](json(raw) ?? {});
    reply(200, { ...view(), ...extra });
  } catch (e) {
    if (!e.status) console.error(e);
    reply(e.status ?? 500, { error: e.status ? e.message : '出错了，请重试。' });
  }
});

if (config.rooms.some((r) => r.mine)) await startHost().catch((e) => { hostError = e.message; });
check().then(() => {
  // 上次开着的 agent 自动恢复；起不来的把原因显示在界面上
  for (const a of config.agents) if (a.on) {
    try { startAgent(a); } catch (e) { running.set(a.id, { child: null, status: 'error', detail: e.message }); }
  }
});
panel.listen(0, '127.0.0.1', () => console.log(`READY http://127.0.0.1:${panel.address().port}/#${token}`));

'use strict';
/**
 * room/server.js — 本地"作战室"：一句话 → 调度器分工 → 多代理并行 → 实时回传。
 * 零依赖，只监听 127.0.0.1。执行逻辑复用 ../runner.js，与 MCP 服务共用一套 agents.json。
 *
 * v2 新增：
 *   - 目录浏览 API（选项目文件夹，不用手打绝对路径）
 *   - GUI 代理投递（kind=gui 的代理不 spawn，任务落 inbox，等人工或 MCP 认领）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { loadConfig, resolveCommand, runAgent } = require('../runner');
const { listAccounts, SWITCH_SCRIPT } = require('../accounts');
const { listQuotas, loadKeys, saveKeys } = require('../quotas');

const PORT = Number(process.env.ROOM_PORT || 7788);
const CONFIG_PATH = process.env.CHORUS_CONFIG || path.join(__dirname, '..', 'agents.json');
const ROLES_PATH = path.join(__dirname, 'roles.json');
const INBOX_PATH = path.join(__dirname, 'inbox.json');
const UI_PATH = path.join(__dirname, 'ui.html');

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}

function writeJsonAtomic(p, obj) {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

const AGENTS = loadConfig(CONFIG_PATH);
const ROLES = readJson(ROLES_PATH, { room: { router: 'gpt', maxTasks: 3 }, roles: {} });

function agentKind(name) {
  const a = AGENTS.agents[name] || {};
  if (a.kind === 'gui') return 'gui';
  return resolveCommand(a.command) ? 'cli' : 'missing';
}

function isRoutable(name) {
  const a = AGENTS.agents[name] || {};
  if (a.enabled === false) return false;
  const k = agentKind(name);
  return k === 'cli' || k === 'gui';
}

function availableAgents() {
  return Object.keys(AGENTS.agents).filter(isRoutable);
}

function cliAgents() {
  return Object.keys(AGENTS.agents).filter((n) => agentKind(n) === 'cli');
}

function rolesFor(names) {
  return names.map((n) => {
    const r = ROLES.roles[n] || {};
    const a = AGENTS.agents[n] || {};
    const kind = agentKind(n);
    const tag = kind === 'gui' ? '【GUI·需人工投递，不会有实时结果】' : '';
    return `- ${n}（${a.label || n}）${tag}：${r.strengths || '通用'}`;
  }).join('\n');
}

/* --------------------------- 收件箱 --------------------------- */

function readInbox() {
  const d = readJson(INBOX_PATH, { tasks: [] });
  if (!Array.isArray(d.tasks)) d.tasks = [];
  return d;
}

function addInboxTask(task) {
  const d = readInbox();
  d.tasks.unshift(task);
  d.tasks = d.tasks.slice(0, 200);
  writeJsonAtomic(INBOX_PATH, d);
  return task;
}

function patchInboxTask(id, patch) {
  const d = readInbox();
  const t = d.tasks.find((x) => x.id === id);
  if (!t) return null;
  Object.assign(t, patch, { updatedAt: new Date().toISOString() });
  writeJsonAtomic(INBOX_PATH, d);
  return t;
}

/* --------------------------- 目录浏览 --------------------------- */

const SYS_HIDE = new Set([
  '$RECYCLE.BIN', 'System Volume Information', 'Config.Msi', '$WinREAgent',
  'Recovery', 'PerfLogs', 'Documents and Settings', 'node_modules'
]);

function normalizeDir(p) {
  let s = String(p || '').trim();
  if (!s) return null;
  s = s.replace(/^["']+|["']+$/g, '');
  s = s.replace(/\//g, path.sep);
  return path.resolve(s);
}

function listDirs(target) {
  const entries = fs.readdirSync(target, { withFileTypes: true });
  const dirs = [];
  for (const it of entries) {
    if (SYS_HIDE.has(it.name)) continue;
    if (it.name.startsWith('.')) continue;
    const full = path.join(target, it.name);
    let isDir = it.isDirectory();
    if (!isDir && it.isSymbolicLink()) {
      try { isDir = fs.statSync(full).isDirectory(); } catch (_) { isDir = false; }
    }
    if (isDir) dirs.push({ name: it.name, path: full });
    if (dirs.length >= 500) break;
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
  return dirs;
}

function driveList() {
  const out = [];
  for (const L of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const d = `${L}:\\`;
    try { if (fs.existsSync(d)) out.push({ name: d, path: d, drive: true }); } catch (_) {}
  }
  return out;
}

function firstDir(list) {
  for (const p of list) {
    try { if (p && fs.existsSync(p) && fs.statSync(p).isDirectory()) return p; } catch (_) {}
  }
  return null;
}

function places() {
  const home = os.homedir();
  const od = process.env.OneDrive || path.join(home, 'OneDrive');
  const list = [];
  const push = (name, p) => {
    if (p && !list.some((x) => x.path === p)) list.push({ name, path: p });
  };
  push('桌面', firstDir([path.join(home, 'Desktop'), path.join(od, 'Desktop'), path.join(od, '桌面')]));
  push('文档', firstDir([path.join(home, 'Documents'), path.join(od, 'Documents'), path.join(od, '文档')]));
  push('下载', firstDir([path.join(home, 'Downloads'), path.join(od, '下载')]));
  push('用户目录', home);
  for (const p of ROLES.room.places || []) push(path.basename(p) || p, p);
  return list;
}

/* --------------------------- 调度 --------------------------- */

function buildRouterPrompt(task) {
  const names = availableAgents();
  return `你是多代理调度器。下面是用户请求与可用代理清单。

【用户请求】
${task}

【可用代理】
${rolesFor(names)}

【输出要求】
只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。格式：
{"assignments":[{"agent":"代理名","subtask":"给该代理的完整任务说明","why":"一句话理由"}],"summary":"一句话说明分工"}

【约束】
1. agent 必须是清单里的名字，不能用清单外的。
2. 子任务最多 ${ROLES.room.maxTasks || 3} 个；能一个代理做完就不要拆。
3. subtask 必须自包含：对方看不到用户原话以外的任何上下文，要把背景、目标、输出格式写清楚。
4. 标了【GUI·需人工投递】的代理拿不到实时结果。除非用户明确点名要用它，或任务必须在其 IDE 界面里完成，否则一律优先派给 CLI 代理。
5. 标了【GUI】的代理最多派一个，其余分工交给 CLI。
6. subtask 必须自包含：对方看不到用户原话以外的任何上下文，要把背景、目标、输出格式写清楚。
7. 如果请求明显只该归一个代理，就只输出一条 assignment。`;
}

function parsePlan(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(text.slice(start, end + 1));
    if (!obj || !Array.isArray(obj.assignments) || !obj.assignments.length) return null;
    const valid = new Set(availableAgents());
    obj.assignments = obj.assignments
      .filter((x) => x && valid.has(x.agent))
      .slice(0, ROLES.room.maxTasks || 3)
      .map((x) => ({ agent: x.agent, subtask: String(x.subtask || ''), why: String(x.why || '') }));
    return obj.assignments.length ? obj : null;
  } catch (e) {
    return null;
  }
}

/* --------------------------- HTTP --------------------------- */

function sendEvent(res, obj) {
  try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch (_) {}
}

function json(res, obj, code) {
  res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function handleRun(req, res, body) {
  const task = String(body.task || '').trim();
  const cwd = body.cwd ? String(body.cwd) : undefined;
  const allowGui = body.allowGui !== false;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });

  if (!task) {
    sendEvent(res, { type: 'error', text: '任务为空' });
    return res.end();
  }

  const pool = allowGui ? availableAgents() : cliAgents();
  const router = pool.includes(ROLES.room.router) ? ROLES.room.router : pool[0];
  if (!router) {
    sendEvent(res, { type: 'error', text: '没有可用的代理，先装一个 CLI（例如 npm i -g @openai/codex）' });
    return res.end();
  }

  const t0 = Date.now();
  sendEvent(res, { type: 'stage', text: `调度中：交给 ${router} 判断分工…` });

  let plan = null;
  try {
    const r = await runAgent(AGENTS, router, buildRouterPrompt(task), { timeout_sec: 180, cwd });
    plan = parsePlan(r.text);
    if (!plan) sendEvent(res, { type: 'warn', text: '调度器没给出合法 JSON，退化为单代理执行', raw: r.text.slice(0, 400) });
  } catch (e) {
    sendEvent(res, { type: 'warn', text: '调度失败：' + e.message });
  }

  if (!plan) {
    const fallback = pool[0];
    plan = { assignments: [{ agent: fallback, subtask: task, why: '调度器未给出分工，默认单代理' }], summary: '单代理执行' };
  }

  sendEvent(res, { type: 'plan', plan, routedMs: Date.now() - t0 });

  const jobs = plan.assignments.map((a) => {
    const ag = AGENTS.agents[a.agent] || {};

    if (ag.kind === 'gui') {
      const id = 'T' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const item = addInboxTask({
        id,
        agent: a.agent,
        label: ag.label || a.agent,
        app: ag.app || '',
        prompt: a.subtask,
        why: a.why,
        cwd: cwd || '',
        status: 'pending',
        createdAt: new Date().toISOString()
      });
      sendEvent(res, { type: 'manual', task: item });
      return Promise.resolve({ ok: true, manual: true });
    }

    sendEvent(res, { type: 'start', agent: a.agent, why: a.why, subtask: a.subtask });

    let pending = '';
    const onEvent = (ev) => {
      if (ev.stream !== 'stderr') return;
      pending += ev.text;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t || t.length > 300) continue;
        sendEvent(res, { type: 'log', agent: a.agent, text: t });
      }
    };

    return runAgent(AGENTS, a.agent, a.subtask, { cwd, onEvent }).then((r) => {
      sendEvent(res, { type: 'result', agent: a.agent, ok: r.ok, ms: r.ms, code: r.code, text: r.text });
      return r;
    });
  });

  await Promise.all(jobs);
  sendEvent(res, { type: 'done', totalMs: Date.now() - t0 });
  res.end();
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(UI_PATH));
  }

  // 轻量探活：桌面启动器用它判断服务是否就绪。
  // 不能用 /api/agents —— 那个要逐个探测代理可执行文件是否在，冷启动时接近 1 秒。
  if (req.method === 'GET' && url.pathname === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end('ok');
  }

  if (req.method === 'GET' && url.pathname === '/api/agents') {
    const list = Object.entries(AGENTS.agents).map(([k, a]) => {
      const kind = agentKind(k);
      return {
        name: k,
        label: a.label || k,
        kind,
        available: isRoutable(k),
        hint: a.hint || '',
        strengths: (ROLES.roles[k] || {}).strengths || ''
      };
    });
    return json(res, { agents: list, router: ROLES.room.router });
  }

  if (req.method === 'GET' && url.pathname === '/api/fs/places') {
    return json(res, { places: places(), drives: driveList(), home: os.homedir() });
  }

  if (req.method === 'GET' && url.pathname === '/api/fs/list') {
    const raw = url.searchParams.get('path');
    const target = raw ? normalizeDir(raw) : null;
    if (!target) return json(res, { path: '', parent: null, dirs: driveList() });
    try {
      const st = fs.statSync(target);
      if (!st.isDirectory()) return json(res, { error: '这不是文件夹' }, 400);
      const parent = path.dirname(target);
      return json(res, {
        path: target,
        parent: parent === target ? null : parent,
        dirs: listDirs(target)
      });
    } catch (e) {
      return json(res, { error: `打不开：${e.code || e.message}` }, 400);
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/quotas') {
    return listQuotas()
      .then((d) => json(res, d))
      .catch((e) => json(res, { error: e.message, items: [] }, 500));
  }

  if (req.method === 'POST' && url.pathname === '/api/keys') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      let b = {};
      try { b = JSON.parse(raw || '{}'); } catch (_) {}
      const provider = String(b.provider || '').trim();
      const key = String(b.key || '').trim();
      if (!['deepseek'].includes(provider)) return json(res, { ok: false, error: '暂只支持 deepseek' }, 400);
      const keys = loadKeys();
      if (!key) {
        delete keys[provider];
        saveKeys(keys);
        return json(res, { ok: true, cleared: true });
      }
      // 先验证再用，避免存一个假 key 让面板一直报错
      try {
        const r = await fetch('https://api.deepseek.com/user/balance', {
          headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }
        });
        const body = await r.json().catch(() => null);
        if (!r.ok) {
          return json(res, { ok: false, error: `校验失败（${r.status}）：${body && body.error ? body.error.message : 'Key 无效'}` }, 400);
        }
        keys[provider] = key;
        saveKeys(keys);
        return json(res, { ok: true, balance: body });
      } catch (e) {
        return json(res, { ok: false, error: '校验请求失败：' + e.message }, 500);
      }
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/accounts') {
    try {
      return json(res, listAccounts());
    } catch (e) {
      return json(res, { ok: false, error: e.message, accounts: [] }, 500);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/switch') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(raw || '{}'); } catch (_) {}
      const uid = String(b.uid || '').trim();
      if (!/^[0-9a-f-]{20,40}$/i.test(uid)) return json(res, { ok: false, error: 'uid 不合法' }, 400);
      if (!SWITCH_SCRIPT) {
        return json(res, {
          ok: false,
          error: '未找到 WorkDaddy 的 switch.js',
          hint: '设置环境变量 WORKDADDY_SWITCH，或在 agents.local.json 的 paths.workdaddySwitch 里写上绝对路径。'
        }, 400);
      }
      const child = spawn(process.execPath, [SWITCH_SCRIPT, uid], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => {
        json(res, {
          ok: code === 0,
          code,
          detail: (out || err).trim().slice(0, 600),
          hint: code === 0 ? '登录文件已替换。GUI 需重启 WorkBuddy 才会显示新账号；命令行下一次调用即生效。' : ''
        });
      });
      child.on('error', (e) => json(res, { ok: false, error: e.message }, 500));
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/inbox') {
    const d = readInbox();
    const since = url.searchParams.get('since');
    let tasks = d.tasks;
    if (since) tasks = tasks.filter((t) => (t.updatedAt || t.createdAt || '') > since);
    return json(res, { tasks: tasks.slice(0, 60) });
  }

  if (req.method === 'POST' && url.pathname === '/api/inbox/patch') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(raw || '{}'); } catch (_) {}
      if (!b.id) return json(res, { error: '缺 id' }, 400);
      const t = patchInboxTask(b.id, { status: b.status || 'claimed', result: b.result, note: b.note });
      return json(res, t ? { ok: true, task: t } : { error: '找不到该任务' }, t ? 200 : 404);
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/open') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(raw || '{}'); } catch (_) {}
      const target = b.path ? String(b.path) : '';
      if (!target || !fs.existsSync(target)) return json(res, { error: '路径不存在' }, 400);
      try {
        const child = spawn(target, [], { detached: true, stdio: 'ignore' });
        child.unref();
        return json(res, { ok: true });
      } catch (e) {
        return json(res, { error: '启动失败，请手动打开：' + e.message }, 500);
      }
    });
    return;
  }

  // 退出应用：桌面快捷方式启动后，用户从面板里关掉整个后台进程。
  // 要求自定义请求头，网页里的跨站表单无法伪造，避免误杀。
  if (req.method === 'POST' && url.pathname === '/api/shutdown') {
    req.resume();
    if (req.headers['x-chorus-action'] !== 'shutdown') {
      return json(res, { ok: false, error: '缺少确认头' }, 403);
    }
    json(res, { ok: true });
    setTimeout(() => process.exit(0), 150);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/run') {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 5e6) req.destroy(); });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch (e) { body = {}; }
      handleRun(req, res, body).catch((e) => {
        try { sendEvent(res, { type: 'error', text: e.message }); res.end(); } catch (_) {}
      });
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[room] http://127.0.0.1:${PORT}  router=${ROLES.room.router}`);
  console.log(`[room] cli: ${cliAgents().join(', ') || '(无)'}`);
  console.log(`[room] gui: ${Object.keys(AGENTS.agents).filter((n) => agentKind(n) === 'gui').join(', ') || '(无)'}`);
});

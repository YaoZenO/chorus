'use strict';
/**
 * runner.js — chorus 的执行核心，被 MCP 服务与作战室面板共用。
 * 只负责：解析命令、启动子进程、把提示词塞进 stdin、收集输出。不含任何协议。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const IS_WIN = process.platform === 'win32';
const MAX_CHARS = 100000;

const PATHEXT = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
// Windows 上 npm 会同时生成无扩展名 sh 垫片与 .cmd 垫片，cmd.exe 只能跑后者。
const WIN_ORDER = ['.EXE', '.CMD', '.BAT', '.COM'].concat(PATHEXT).filter((v, i, a) => a.indexOf(v) === i);

/** 展开 ${VAR} 与 %VAR% 形式的路径占位符；未定义的变量原样保留，方便报错时看清缺哪个。 */
function expandVars(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, k) => (process.env[k] != null ? process.env[k] : m))
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => (process.env[k] != null ? process.env[k] : m));
}

function deepExpand(value) {
  if (typeof value === 'string') return expandVars(value);
  if (Array.isArray(value)) return value.map(deepExpand);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = deepExpand(value[k]);
    return out;
  }
  return value;
}

/** 对象深合并，数组整体替换（args 不能被逐项拼接）。 */
function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * 读代理表。同目录若存在 agents.local.json（本机私有，不进版本库）则深度覆盖，
 * 这样仓库里可以只放占位符路径，真实安装位置留在本机。
 */
function loadConfig(configPath) {
  const raw = fs.readFileSync(configPath, 'utf8');
  const cfg = JSON.parse(raw);
  cfg.agents = cfg.agents || {};
  cfg.defaults = cfg.defaults || {};

  const localPath = path.join(path.dirname(configPath), 'agents.local.json');
  if (fs.existsSync(localPath)) {
    try {
      const local = JSON.parse(fs.readFileSync(localPath, 'utf8'));
      cfg.agents = deepMerge(cfg.agents, local.agents || {});
      cfg.defaults = { ...cfg.defaults, ...(local.defaults || {}) };
      cfg.paths = deepMerge(cfg.paths || {}, local.paths || {});
    } catch (err) {
      process.stderr.write(`[config] agents.local.json 解析失败，已忽略：${err.message}\n`);
    }
  }

  cfg.agents = deepExpand(cfg.agents);
  cfg.paths = deepExpand(cfg.paths || {});
  return cfg;
}

function resolveCommand(cmd) {
  if (!cmd) return null;
  if (cmd.includes('/') || cmd.includes('\\') || path.isAbsolute(cmd)) {
    return fs.existsSync(cmd) ? cmd : null;
  }
  const dirs = (process.env.PATH || '').split(IS_WIN ? ';' : ':').filter(Boolean);
  const exts = IS_WIN ? WIN_ORDER : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch (_) { /* 跳过 */ }
    }
  }
  return null;
}

function quoteWin(token) {
  const t = String(token);
  if (t && !/[\s"&|<>^]/.test(t)) return t;
  return '"' + t.replace(/"/g, '\\"') + '"';
}

function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
}

function truncate(text) {
  if (text.length <= MAX_CHARS) return text;
  const half = Math.floor(MAX_CHARS / 2);
  return text.slice(0, half) + `\n\n…[中间省略 ${text.length - MAX_CHARS} 字符]…\n\n` + text.slice(-half);
}

/**
 * 运行一个代理。
 * @param {object} cfg     loadConfig() 的返回值
 * @param {string} name    agents.json 里的 key
 * @param {string} prompt  完整任务说明
 * @param {object} opts    { cwd, timeout_sec, write, onEvent }
 * @returns {Promise<{ok:boolean, text:string, code:number, ms:number}>}
 */
function runAgent(cfg, name, prompt, opts = {}) {
  const agent = cfg.agents[name];
  if (!agent) return Promise.resolve({ ok: false, text: `未知代理 "${name}"`, code: -1, ms: 0 });
  if (agent.kind === 'gui') {
    return Promise.resolve({
      ok: false, code: -1, ms: 0,
      text: `"${name}" 是 GUI 应用（${agent.app || '无 exe 路径'}），没有非交互入口，不能被子进程调用。请改走投递通道：作战室会把指令写入收件箱，由人或它自己的 MCP 认领。`
    });
  }
  if (agent.enabled === false) return Promise.resolve({ ok: false, text: `代理 "${name}" 已禁用`, code: -1, ms: 0 });

  const exe = resolveCommand(agent.command);
  if (!exe) return Promise.resolve({ ok: false, text: `找不到命令 "${agent.command}"，请先安装 ${agent.label || name}`, code: -1, ms: 0 });

  const timeoutSec = Math.min(Number(opts.timeout_sec) || Number(agent.timeoutSec) || Number(cfg.defaults.timeoutSec) || 600, 3600);
  const cwd = opts.cwd || agent.cwd || cfg.defaults.cwd || process.cwd();
  const mode = agent.promptVia || 'stdin';

  let args = [...(agent.args || [])];
  if (opts.write === true && Array.isArray(agent.writeArgs)) args = args.concat(agent.writeArgs);

  let promptFile = null;
  if (mode === 'file') {
    promptFile = path.join(os.tmpdir(), `chorus-${process.pid}-${Date.now()}.md`);
    fs.writeFileSync(promptFile, prompt, 'utf8');
    args = args.map((a) => String(a).replace(/\{promptFile\}/g, promptFile));
  }

  const isScript = IS_WIN && /\.(cmd|bat)$/i.test(exe);
  const childEnv = { ...process.env, ...(agent.env || {}) };
  let child;

  try {
    if (isScript) {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const inner = [quoteWin(exe), ...args.map(quoteWin)].join(' ');
      child = spawn(comspec, ['/d', '/s', '/c', `"${inner}"`], {
        cwd, env: childEnv, windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'pipe']
      });
    } else {
      child = spawn(exe, args, { cwd, env: childEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    }
  } catch (err) {
    return Promise.resolve({ ok: false, text: `启动失败：${err.message}`, code: -1, ms: 0 });
  }

  const started = Date.now();
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const emit = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};

  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch (_) {}
  }, timeoutSec * 1000);

  child.stdout.on('data', (d) => {
    const s = stripAnsi(d.toString('utf8'));
    if (stdout.length < MAX_CHARS * 2) stdout += s;
    emit({ stream: 'stdout', text: s });
  });
  child.stderr.on('data', (d) => {
    const s = stripAnsi(d.toString('utf8'));
    if (stderr.length < 40000) stderr += s;
    emit({ stream: 'stderr', text: s });
  });

  if (mode !== 'file') {
    child.stdin.on('error', () => {});
    child.stdin.end(prompt, 'utf8');
  } else {
    child.stdin.end();
  }

  return new Promise((resolve) => {
    const cleanup = () => { if (promptFile) { try { fs.unlinkSync(promptFile); } catch (_) {} } };

    child.on('error', (err) => {
      clearTimeout(timer); cleanup();
      resolve({ ok: false, text: `执行出错：${err.message}`, code: -1, ms: Date.now() - started });
    });

    child.on('close', (code) => {
      clearTimeout(timer); cleanup();
      const out = stdout.trim();
      const errTail = stderr.trim().split('\n').slice(-12).join('\n');
      const ms = Date.now() - started;

      if (timedOut) return resolve({ ok: false, code, ms, text: `[${name}] 超时（${timeoutSec}s）\n${truncate(out)}\n${errTail}` });
      if (!out && errTail) {
        return resolve({ ok: false, code, ms, text: `[${name}] 没有标准输出（退出码 ${code}），错误信息：\n${truncate(errTail)}` });
      }
      if (code !== 0 && !out) return resolve({ ok: false, code, ms, text: `[${name}] 退出码 ${code}\n${errTail}` });
      resolve({ ok: code === 0, code, ms, text: truncate(out) || '(空输出)' });
    });
  });
}

module.exports = { IS_WIN, loadConfig, resolveCommand, runAgent, stripAnsi, truncate, expandVars };

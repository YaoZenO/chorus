#!/usr/bin/env node
/**
 * server.js — MCP stdio 服务：把 agents.json 里的每个 CLI 暴露成 MCP 工具。
 * 协议实现（换行分隔 JSON-RPC 2.0）在此，执行逻辑在 runner.js。
 *
 * 设计要点：
 * 1. 提示词一律走 stdin（或写入临时文件由 CLI 自己读），永不出现在命令行上，避免 Windows cmd 的引号地狱。
 * 2. 复用各 CLI 自己的登录态，不碰 API Key。
 * 3. .cmd/.bat 在 Windows 上必须经 cmd.exe 启动，.exe 直接 spawn。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { loadConfig, resolveCommand, runAgent } = require('./runner');

const VERSION = '1.2.0';
const CONFIG_PATH = process.env.CHORUS_CONFIG || path.join(__dirname, 'agents.json');
const INBOX_PATH = path.join(__dirname, 'room', 'inbox.json');

function log(...args) {
  try { process.stderr.write('[chorus] ' + args.join(' ') + '\n'); } catch (_) {}
}

let CONFIG = { agents: {}, defaults: {} };
try {
  CONFIG = loadConfig(CONFIG_PATH);
} catch (err) {
  log('配置读取失败:', err.message);
}

function enabledAgents() {
  return Object.entries(CONFIG.agents).filter(([, a]) => a.enabled !== false);
}

/* 可被 spawn 的代理：CLI 且命令真实存在 */
function callableAgents() {
  return Object.entries(CONFIG.agents).filter(
    ([, a]) => a.enabled !== false && a.kind !== 'gui' && resolveCommand(a.command)
  );
}

/* ------------------------- 收件箱（与作战室共用 room/inbox.json） ------------------------- */

function readInbox() {
  try {
    const d = JSON.parse(fs.readFileSync(INBOX_PATH, 'utf8'));
    if (!Array.isArray(d.tasks)) d.tasks = [];
    return d;
  } catch (_) {
    return { tasks: [] };
  }
}

function writeInbox(d) {
  try {
    fs.mkdirSync(path.dirname(INBOX_PATH), { recursive: true });
    const tmp = `${INBOX_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2), 'utf8');
    fs.renameSync(tmp, INBOX_PATH);
  } catch (err) {
    log('写收件箱失败:', err.message);
  }
}

function claimInbox(agent) {
  const d = readInbox();
  const STALE = 10 * 60 * 1000;
  const now = Date.now();
  const mine = d.tasks.filter((t) => {
    if (agent && t.agent !== agent) return false;
    if (t.status === 'pending') return true;
    if (t.status === 'claimed') {
      const at = Date.parse(t.updatedAt || t.createdAt || '') || 0;
      return now - at > STALE;
    }
    return false;
  });
  if (mine.length) {
    for (const t of mine) {
      t.status = 'claimed';
      t.updatedAt = new Date().toISOString();
    }
    writeInbox(d);
  }
  return mine;
}

function replyInbox(id, result, status) {
  const d = readInbox();
  const t = d.tasks.find((x) => x.id === id);
  if (!t) return null;
  t.status = status || 'done';
  if (result != null) t.result = String(result);
  t.updatedAt = new Date().toISOString();
  writeInbox(d);
  return t;
}

function toolsList() {
  const names = callableAgents().map(([k]) => k);
  const catalog = callableAgents().map(([k, a]) => `- ${k}：${a.label || k}（命令 ${a.command}）`).join('\n')
    || '（本机暂无可用 CLI 代理）';

  return [
    {
      name: 'list_agents',
      description: '列出本机已配置、可被调用的 AI 代理，以及它们的命令是否存在、是 CLI 还是 GUI。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'ask_agent',
      description:
        '把一个任务交给本机另一个 AI 代理（独立 CLI 进程）执行，并返回它的最终回答。' +
        '用于借其他模型的视角做交叉验证、代码审查、二次意见，或把重活外包出去。\n\n可用代理：\n' + catalog,
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', enum: names, description: '目标代理名' },
          prompt: { type: 'string', description: '完整、自包含的任务说明。对方看不到当前对话。' },
          cwd: { type: 'string', description: '可选，子进程工作目录' },
          timeout_sec: { type: 'number', description: '可选，超时秒数，默认 600' },
          write: { type: 'boolean', description: '可选，是否允许对方修改文件' }
        },
        required: ['agent', 'prompt'],
        additionalProperties: false
      }
    },
    {
      name: 'ask_many',
      description: '把同一份任务并行发给多个代理，返回各自答案，便于对比或做共识判断。',
      inputSchema: {
        type: 'object',
        properties: {
          agents: { type: 'array', items: { type: 'string', enum: names }, description: '目标代理名列表' },
          prompt: { type: 'string', description: '完整、自包含的任务说明' },
          cwd: { type: 'string' },
          timeout_sec: { type: 'number' }
        },
        required: ['agents', 'prompt'],
        additionalProperties: false
      }
    },
    {
      name: 'check_inbox',
      description:
        '查看作战室投递给"本机 GUI 代理"的待办任务。你自己就是 GUI 代理时，用这个工具取单：' +
        '返回的每条任务都带完整的 prompt 与工作目录，取到后直接执行，再用 reply_task 回帖。',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: '可选，你的代理名（如 antigravity）；给了就只取投给你的单' }
        },
        additionalProperties: false
      }
    },
    {
      name: 'reply_task',
      description: '把某个收件箱任务的执行结果回帖到作战室，作战室页面会实时显示。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '任务 id（来自 check_inbox）' },
          result: { type: 'string', description: '你的最终结果' },
          status: { type: 'string', enum: ['claimed', 'done'], description: '默认 done' }
        },
        required: ['id', 'result'],
        additionalProperties: false
      }
    }
  ];
}

async function handleToolCall(name, args) {
  if (name === 'list_agents') {
    const lines = Object.entries(CONFIG.agents).map(([k, a]) => {
      if (a.kind === 'gui') {
        const has = a.app && fs.existsSync(a.app);
        return `- ${k}（${a.label || k}）：GUI 型${a.enabled === false ? '，已禁用' : ''} → ${has ? a.app : '无 exe 路径'}（只能投递，不能自动执行）`;
      }
      const found = resolveCommand(a.command);
      const state = a.enabled === false ? '已禁用' : found ? '可用' : '命令未安装';
      return `- ${k}（${a.label || k}）：CLI·${state}${found ? ' → ' + found : ' → 未找到 ' + a.command}`;
    });
    return [{ type: 'text', text: lines.join('\n') || '（未配置任何代理）' }];
  }

  if (name === 'ask_agent') {
    if (!args || !args.agent || !args.prompt) throw new Error('缺参数：agent / prompt 必填');
    const r = await runAgent(CONFIG, args.agent, args.prompt, args);
    const head = `[${args.agent} · ${(r.ms / 1000).toFixed(1)}s · exit ${r.code}]`;
    return [{ type: 'text', text: `${head}\n${r.text}`, isError: !r.ok }];
  }

  if (name === 'ask_many') {
    const list = Array.isArray(args && args.agents) ? args.agents : [];
    if (!list.length || !args.prompt) throw new Error('缺参数：agents / prompt 必填');
    const results = await Promise.all(
      list.map((a) => runAgent(CONFIG, a, args.prompt, { cwd: args.cwd, timeout_sec: args.timeout_sec }))
    );
    return [{ type: 'text', text: results.map((r) => `[${(r.ms / 1000).toFixed(1)}s] ${r.text}`).join('\n\n' + '─'.repeat(40) + '\n\n') }];
  }

  if (name === 'check_inbox') {
    const agent = args && args.agent ? String(args.agent) : '';
    const tasks = claimInbox(agent);
    if (!tasks.length) {
      return [{ type: 'text', text: agent ? `投给 ${agent} 的收件箱是空的。` : '收件箱是空的。' }];
    }
    const text = tasks.map((t) => [
      `【任务 ${t.id}】`,
      `投给：${t.label || t.agent}`,
      `工作目录：${t.cwd || '（未指定）'}`,
      `理由：${t.why || '—'}`,
      `投递时间：${t.createdAt || '—'}`,
      '',
      t.prompt || ''
    ].join('\n')).join('\n\n' + '─'.repeat(44) + '\n\n');
    return [{ type: 'text', text: `${text}\n\n完成后调用 reply_task，id 用上面的任务编号。` }];
  }

  if (name === 'reply_task') {
    if (!args || !args.id || args.result == null) throw new Error('缺参数：id / result 必填');
    const t = replyInbox(String(args.id), args.result, args.status);
    if (!t) throw new Error(`找不到任务 ${args.id}`);
    return [{ type: 'text', text: `已回帖：${t.id} → ${t.status}。作战室页面会显示这条结果。` }];
  }

  throw new Error(`未知工具：${name}`);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function ok(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function onMessage(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      return ok(id, {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'chorus', version: VERSION }
      });
    }
    if (method === 'notifications/initialized' || method === 'initialized') return;
    if (method === 'ping') return ok(id, {});
    if (method === 'tools/list') return ok(id, { tools: toolsList() });
    if (method === 'resources/list') return ok(id, { resources: [] });
    if (method === 'prompts/list') return ok(id, { prompts: [] });
    if (method === 'tools/call') {
      const content = await handleToolCall(params && params.name, (params && params.arguments) || {});
      return ok(id, { content });
    }
    if (!isNotification) return fail(id, -32601, `未实现的方法：${method}`);
  } catch (err) {
    log('处理异常:', err.stack || err.message);
    if (!isNotification) {
      if (method === 'tools/call') return ok(id, { content: [{ type: 'text', text: '调用失败：' + err.message }], isError: true });
      return fail(id, -32603, err.message);
    }
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { log('收到非 JSON 行:', line.slice(0, 200)); continue; }
    onMessage(msg).catch((e) => log('未捕获错误:', e && e.message));
  }
});

process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', (e) => log('uncaughtException:', e.stack || e.message));
process.on('unhandledRejection', (e) => log('unhandledRejection:', String(e)));

log(`已启动 v${VERSION}，配置：${CONFIG_PATH}，代理：${Object.keys(CONFIG.agents).join(', ') || '(无)'}`);

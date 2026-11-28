'use strict';

/**
 * 统一额度采集。
 *
 * 三档数据，绝不混为一谈：
 *   official     厂商自己返回的真实额度（Codex 的 rate_limits、DeepSeek 的余额接口）
 *   local        本地日志能算出来的真实消耗（不是额度，但有数字）
 *   unconfigured 本地没有任何可读数据，必须登录或给凭据
 *
 * 所有路径都来自本机实测，不存在猜的字段。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const APP = path.join(__dirname);
const KEYS_PATH = path.join(APP, 'config', 'keys.json');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/* ------------------------------ 通用 ------------------------------ */

function safe(fn, fallback = null) {
  try { return fn(); } catch (_) { return fallback; }
}

function readJson(p) {
  return safe(() => JSON.parse(fs.readFileSync(p, 'utf8')), null);
}

function exists(p) {
  return safe(() => fs.existsSync(p), false);
}

function windowLabel(minutes) {
  if (!minutes) return '额度窗口';
  if (minutes % 10080 === 0) {
    const w = minutes / 10080;
    return w === 1 ? '每周' : `${w} 周`;
  }
  if (minutes % 1440 === 0) {
    const d = minutes / 1440;
    return d === 1 ? '每日' : `${d} 天`;
  }
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return h === 24 ? '每日' : `${h} 小时`;
  }
  return `${minutes} 分钟`;
}

function humanLeft(ts) {
  if (!ts) return '';
  const ms = ts > 1e12 ? ts : ts * 1000;
  const diff = ms - Date.now();
  if (diff <= 0) return '已重置';
  const d = Math.floor(diff / DAY);
  const h = Math.floor((diff % DAY) / HOUR);
  const m = Math.floor((diff % HOUR) / MINUTE);
  if (d > 0) return `${d} 天 ${h} 小时后`;
  if (h > 0) return `${h} 小时 ${m} 分钟后`;
  return `${m} 分钟后`;
}

function loadKeys() {
  return readJson(KEYS_PATH) || {};
}

function saveKeys(obj) {
  fs.mkdirSync(path.dirname(KEYS_PATH), { recursive: true });
  fs.writeFileSync(KEYS_PATH, JSON.stringify(obj, null, 2), 'utf8');
}

function maskKey(k) {
  if (!k) return '';
  const s = String(k);
  return s.length <= 8 ? '****' : `${s.slice(0, 4)}****${s.slice(-4)}`;
}

/* ------------------------------ Codex ------------------------------ */

function walkSessions(root, sinceMs) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      if (!e.name.endsWith('.jsonl')) continue;
      const st = safe(() => fs.statSync(p));
      if (st && st.mtimeMs >= sinceMs) out.push({ path: p, mtime: st.mtimeMs, name: e.name });
    }
  }
  return out;
}

function quotaCodex() {
  const root = path.join(HOME, '.codex', 'sessions');
  const since = Date.now() - 8 * DAY;
  const files = walkSessions(root, since);
  if (!files.length) {
    return {
      id: 'gpt', name: 'ChatGPT / Codex', vendor: 'OpenAI', badge: '未接入', status: 'unconfigured',
      note: '本机没有近 8 天的 Codex 会话记录', source: '~/.codex/sessions'
    };
  }

  let latestRL = null;
  let latestRLAt = 0;
  const points = []; // { ts, tokens }
  const models = new Set();

  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f.path, 'utf8'); } catch (_) { continue; }
    let sessionTokens = 0;
    let lastTs = f.mtime;
    for (const line of text.split('\n')) {
      if (!line || line.indexOf('token_count') === -1) continue;
      let j;
      try { j = JSON.parse(line); } catch (_) { continue; }
      const p = j.payload || {};
      if (p.type !== 'token_count') continue;
      const ts = Date.parse(j.timestamp || '') || f.mtime;
      lastTs = ts;
      const total = safe(() => p.info.total_token_usage.total_tokens, 0) || 0;
      if (total > sessionTokens) sessionTokens = total;
      if (p.rate_limits && ts >= latestRLAt) {
        latestRL = p.rate_limits;
        latestRLAt = ts;
      }
      const m = safe(() => j.payload.model, '');
      if (m) models.add(m);
    }
    if (sessionTokens > 0) points.push({ ts: lastTs, tokens: sessionTokens });
  }

  const now = Date.now();
  const sum = (ms) => points.filter((p) => now - p.ts <= ms).reduce((a, p) => a + p.tokens, 0);
  const cnt = (ms) => points.filter((p) => now - p.ts <= ms).length;

  const windows = [];
  if (latestRL) {
    for (const key of ['primary', 'secondary']) {
      const w = latestRL[key];
      if (!w) continue;
      windows.push({
        label: windowLabel(w.window_minutes),
        usedPercent: typeof w.used_percent === 'number' ? w.used_percent : null,
        remainingPercent: typeof w.used_percent === 'number' ? Math.max(0, 100 - w.used_percent) : null,
        resetsAt: w.resets_at || null,
        resetIn: humanLeft(w.resets_at)
      });
    }
  }

  const credits = latestRL && latestRL.credits;
  return {
    id: 'gpt',
    name: 'ChatGPT / Codex',
    vendor: 'OpenAI',
    badge: windows.length ? '官方' : '本地',
    status: windows.length ? 'ok' : 'partial',
    plan: (latestRL && latestRL.plan_type) || '',
    windows,
    credits: credits && credits.balance != null
      ? { amount: credits.balance, unit: 'credits' }
      : null,
    usage: {
      unit: 'tokens',
      h5: { count: cnt(5 * HOUR), tokens: sum(5 * HOUR) },
      d1: { count: cnt(DAY), tokens: sum(DAY) },
      d7: { count: cnt(7 * DAY), tokens: sum(7 * DAY) }
    },
    models: [...models].slice(0, 4),
    source: '~/.codex/sessions 里 API 返回的 rate_limits',
    note: windows.length ? '' : '会话里没有 rate_limits 记录，只显示本地 token 统计',
    updatedAt: latestRLAt ? new Date(latestRLAt).toISOString() : null
  };
}

/* ---------------------------- WorkBuddy ---------------------------- */

function quotaWorkBuddy() {
  const { listAccounts } = require('./accounts');
  const data = safe(() => listAccounts(), null);
  if (!data || !data.accounts || !data.accounts.length) {
    return {
      id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', badge: '未接入', status: 'unconfigured',
      note: '没有读到 WorkDaddy 的账号表', source: '%APPDATA%\\WorkDaddy'
    };
  }

  const now = Date.now();
  const total = data.accounts.reduce((a, x) => a + (x.credit.total || 0), 0);

  // 到期分桶要从原始分段算，accounts.js 的 segments 只是段数
  const cache = readJson(path.join(HOME, 'AppData', 'Roaming', 'WorkDaddy', 'account-credit-cache.json')) || {};
  const expiringWithin = (days) => {
    let s = 0;
    for (const entry of Object.values(cache)) {
      for (const seg of entry.creditSegments || []) {
        const exp = Number(seg.expiresAt) || 0;
        const rem = Number(seg.remaining) || 0;
        if (rem > 0 && exp > now && exp - now <= days * DAY) s += rem;
      }
    }
    return Number(s.toFixed(2));
  };
  const in7 = expiringWithin(7);
  const in30 = expiringWithin(30);

  return {
    id: 'workbuddy',
    name: 'WorkBuddy',
    vendor: '腾讯',
    badge: '官方',
    status: 'ok',
    plan: `${data.accounts.length} 个账号`,
    balance: { amount: Number(total.toFixed(2)), unit: '积分' },
    windows: [
      { label: '7 天内到期', usedPercent: total ? Math.round((in7 / total) * 100) : 0, barText: `占总额 ${total ? Math.round((in7 / total) * 100) : 0}%`, amount: in7, unit: '分', resetIn: '' },
      { label: '30 天内到期', usedPercent: total ? Math.round((in30 / total) * 100) : 0, barText: `占总额 ${total ? Math.round((in30 / total) * 100) : 0}%`, amount: in30, unit: '分', resetIn: '' }
    ],
    accounts: data.accounts.map((a) => ({
      nickname: a.nickname, uin: a.uin, current: a.current,
      credits: a.credit.total, soonExpiring: a.credit.soonExpiring,
      nextExpireIn: a.credit.nextExpireIn
    })),
    usage: null,
    source: '%APPDATA%\\WorkDaddy\\account-credit-cache.json',
    note: '积分由 WorkDaddy 缓存，过期时间来自积分段',
    updatedAt: data.updatedAt || null
  };
}

/* ------------------------------ Gemini ----------------------------- */

function quotaGemini() {
  const creds = path.join(HOME, '.gemini', 'oauth_creds.json');
  const hasCreds = exists(creds);

  let chatFiles = [];
  const tmpRoot = path.join(HOME, '.gemini', 'tmp');
  const stack = [tmpRoot];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith('.json') && dir.includes('chats')) chatFiles.push(p);
    }
  }

  const now = Date.now();
  let tokens = { h5: 0, d1: 0, d7: 0 };
  let chats = { h5: 0, d1: 0, d7: 0 };
  for (const f of chatFiles) {
    const st = safe(() => fs.statSync(f));
    if (!st) continue;
    const age = now - st.mtimeMs;
    const j = readJson(f);
    let t = 0;
    if (j && Array.isArray(j.messages)) {
      for (const m of j.messages) {
        t += (m.tokens && (m.tokens.total || 0)) || 0;
      }
    }
    if (age <= 7 * DAY) {
      tokens.d7 += t; chats.d7 += 1;
      if (age <= DAY) { tokens.d1 += t; chats.d1 += 1; }
      if (age <= 5 * HOUR) { tokens.h5 += t; chats.h5 += 1; }
    }
  }

  return {
    id: 'gemini',
    name: 'Gemini CLI',
    vendor: 'Google',
    badge: hasCreds ? '官方' : '未接入',
    status: hasCreds ? 'partial' : 'unconfigured',
    plan: hasCreds ? '已登录' : '未登录',
    windows: [],
    usage: { unit: chatFiles.length ? 'tokens' : '会话',
      h5: { count: chats.h5, tokens: tokens.h5 },
      d1: { count: chats.d1, tokens: tokens.d1 },
      d7: { count: chats.d7, tokens: tokens.d7 } },
    source: chatFiles.length ? '~/.gemini/tmp/*/chats' : '~/.gemini',
    note: hasCreds
      ? '已检测到 Google 登录态，但 Gemini CLI 不落盘额度；免费额度按模型每分钟/每天限次，官方只在网页显示'
      : '终端跑一次 gemini 完成 Google 授权后，这里才会出现登录态',
    link: 'https://aistudio.google.com/usage',
    updatedAt: new Date(now).toISOString()
  };
}

/* --------------------------- Antigravity --------------------------- */

function parseAgyTime(s) {
  if (!s) return 0;
  const fixed = String(s).replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const t = Date.parse(fixed);
  return Number.isFinite(t) ? t : 0;
}

function quotaAntigravity() {
  const dbPath = path.join(HOME, '.gemini', 'antigravity', 'conversation_summaries.db');
  if (!exists(dbPath)) {
    return {
      id: 'antigravity', name: 'Antigravity', vendor: 'Google', badge: '未接入', status: 'unconfigured',
      note: '没找到 Antigravity 的会话库', source: '~/.gemini/antigravity'
    };
  }

  let rows = [];
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    rows = db.prepare('select last_modified_time, step_count from conversation_summaries').all();
    db.close();
  } catch (e) {
    return {
      id: 'antigravity', name: 'Antigravity', vendor: 'Google', badge: '未接入', status: 'error',
      note: `会话库读不了：${e.message}`, source: dbPath
    };
  }

  const now = Date.now();
  const bucket = (ms) => {
    const hit = rows.filter((r) => now - parseAgyTime(r.last_modified_time) <= ms);
    return { count: hit.length, steps: hit.reduce((a, r) => a + (r.step_count || 0), 0) };
  };
  const d7 = bucket(7 * DAY);

  return {
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google',
    badge: '本地',
    status: 'partial',
    plan: 'GUI',
    windows: [],
    usage: {
      unit: '轮对话',
      h5: bucket(5 * HOUR),
      d1: bucket(DAY),
      d7
    },
    source: '~/.gemini/antigravity/conversation_summaries.db',
    note: 'Antigravity 的模型额度只在客户端界面里，本地库不落额度；这里显示的是真实对话数与步数',
    link: 'https://antigravity.google',
    updatedAt: new Date(now).toISOString()
  };
}

/* ------------------------------- Trae ------------------------------ */

function quotaTrae() {
  const dir = path.join(HOME, 'AppData', 'Roaming', 'Trae CN');
  const installed = exists(path.join(dir, 'User'));
  return {
    id: 'trae',
    name: 'Trae CN',
    vendor: '字节跳动',
    badge: '未接入',
    status: 'unconfigured',
    plan: installed ? '已安装' : '未安装',
    windows: [],
    usage: null,
    source: installed ? dir : '',
    note: installed
      ? 'Trae 的额度只在账号中心网页，客户端 localStorage 里没有任何用量字段（已逐个扫描）'
      : '未检测到安装',
    link: 'https://www.trae.cn'
  };
}

/* ------------------------------ 豆包 ------------------------------- */

function quotaDoubao() {
  const dir = path.join(HOME, 'AppData', 'Roaming', 'Doubao');
  const cfg = readJson(path.join(dir, 'public_config.json'));
  const installed = exists(dir);
  const keys = loadKeys();
  const hasArk = !!(keys.ark && keys.ark.accessKeyId);

  return {
    id: 'doubao',
    name: '豆包',
    vendor: '字节跳动',
    badge: hasArk ? '官方' : '未接入',
    status: hasArk ? 'partial' : 'unconfigured',
    plan: installed ? `桌面端 ${cfg && cfg.text_picker ? '' : ''}`.trim() || '已安装' : '未安装',
    windows: [],
    usage: null,
    source: installed ? dir : '',
    note: hasArk
      ? '已存火山 AK/SK，但方舟的余额与用量要调计费接口（需签名），尚未实现，先在控制台看'
      : '豆包桌面端不落额度；要看真实用量得在火山方舟控制台，或提供 AK/SK',
    link: 'https://console.volcengine.com/ark'
  };
}

/* ----------------------------- DeepSeek ---------------------------- */

async function quotaDeepSeek() {
  const keys = loadKeys();
  const key = keys.deepseek || process.env.DEEPSEEK_API_KEY || '';
  const base = {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: '深度求索',
    badge: key ? '官方' : '未接入',
    status: key ? 'ok' : 'unconfigured',
    windows: [],
    usage: null,
    source: 'https://api.deepseek.com/user/balance'
  };

  if (!key) {
    return {
      ...base,
      status: 'unconfigured',
      keyMasked: '',
      note: '余额要 API Key 才能查；把 key 填进来就能实时显示余额与赠送/充值分项',
      link: 'https://platform.deepseek.com/usage'
    };
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9000);
    const r = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: ctrl.signal
    });
    clearTimeout(timer);
    const body = await r.json().catch(() => null);
    if (!r.ok) {
      return { ...base, status: 'error', keyMasked: maskKey(key), note: `接口返回 ${r.status}：${body && body.error ? body.error.message : '未知错误'}` };
    }
    const infos = (body && body.balance_infos) || [];
    const cny = infos.find((x) => x.currency === 'CNY') || infos[0] || null;
    return {
      ...base,
      status: 'ok',
      keyMasked: maskKey(key),
      available: !!(body && body.is_available),
      balance: cny ? { amount: Number(cny.total_balance), unit: 'CNY', currency: cny.currency } : null,
      detail: cny ? {
        granted: Number(cny.granted_balance),
        toppedUp: Number(cny.topped_up_balance)
      } : null,
      note: body && body.is_available === false ? '账户余额不足，接口已停用' : '实时余额',
      updatedAt: new Date().toISOString()
    };
  } catch (e) {
    return { ...base, status: 'error', keyMasked: maskKey(key), note: `请求失败：${e.message}` };
  }
}

/* ------------------------------- 汇总 ------------------------------ */

async function listQuotas() {
  const items = [];
  const push = (x) => { if (x) items.push(x); };

  push(safe(quotaCodex));
  push(safe(quotaWorkBuddy));
  push(safe(quotaAntigravity));
  push(safe(quotaGemini));
  push(await safeAsync(quotaDeepSeek));
  push(safe(quotaTrae));
  push(safe(quotaDoubao));

  return {
    updatedAt: new Date().toISOString(),
    keys: { deepseek: maskKey(loadKeys().deepseek || '') },
    items
  };
}

async function safeAsync(fn) {
  try { return await fn(); } catch (e) { return { error: e.message }; }
}

module.exports = { listQuotas, loadKeys, saveKeys, maskKey };

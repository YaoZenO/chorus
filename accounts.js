'use strict';
/**
 * accounts.js — 读取 WorkDaddy 维护的多账号档案（只读）。
 *
 * 数据来源（全部由 WorkDaddy 自己写入，不猜测、不伪造）：
 *   %APPDATA%\WorkDaddy\meta.json                  账号表：uid / nickname / uin / phone / sort
 *   %APPDATA%\WorkDaddy\accounts\<uid>.info        登录凭据（加密）+ 明文 avatarUrl / uin
 *   %APPDATA%\WorkDaddy\account-credit-cache.json  积分余额与分段明细
 *   %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info  当前生效的登录文件
 *
 * 隐私：手机号一律脱敏输出，token 永不外传（本地文件里本来就是加密的）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const WD_DIR = path.join(os.homedir(), 'AppData', 'Roaming', 'WorkDaddy');
const META_FILE = path.join(WD_DIR, 'meta.json');
const ACCOUNTS_DIR = path.join(WD_DIR, 'accounts');
const CREDIT_FILE = path.join(WD_DIR, 'account-credit-cache.json');
const STATS_FILE = path.join(WD_DIR, 'credit-stats-cache.json');
const CHECKIN_FILE = path.join(WD_DIR, 'checkin-cache.json');
const ACTIVE_AUTH = path.join(
  os.homedir(), 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'
);
/**
 * switch.js 是 WorkDaddy 自带的账号切换脚本，安装位置因人而异。
 * 查找顺序：环境变量 WORKDADDY_SWITCH → agents.local.json 的 paths.workdaddySwitch → 常见安装目录探测。
 * 找不到就返回空串，页面上会提示「未配置」，而不是抛错。
 */
function findWorkdaddySwitch() {
  const fromEnv = process.env.WORKDADDY_SWITCH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;

  try {
    const local = JSON.parse(fs.readFileSync(path.join(__dirname, 'agents.local.json'), 'utf8'));
    const p = local && local.paths && local.paths.workdaddySwitch;
    if (p && fs.existsSync(p)) return p;
  } catch (_) { /* 没有本机配置，继续探测 */ }

  const roots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'WorkDaddy'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'WorkDaddy')
  ].filter(Boolean);
  for (const root of roots) {
    const p = path.join(root, 'scripts', 'switch.js');
    if (fs.existsSync(p)) return p;
  }
  return '';
}

const SWITCH_SCRIPT = findWorkdaddySwitch();

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; }
}

function hashCode(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

function maskPhone(phone) {
  const s = String(phone || '').replace(/\s/g, '');
  if (s.length < 7) return s ? '***' : '';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

function dayLeft(ts) {
  if (!ts) return null;
  return Math.ceil((Number(ts) - Date.now()) / 86400000);
}

/**
 * 把一个账号的积分段拆成「积分包」并按剩余天数分桶。
 * 段结构（WorkDaddy 写入）：{remaining, total, expiresAt, source, packageCode}
 * source 就是账号页里显示的「CodeBuddy个人版国内运营裂变包」这类包名。
 */
function creditDetail(entry) {
  const segs = Array.isArray(entry && entry.creditSegments) ? entry.creditSegments : [];
  const now = Date.now();
  const packs = segs
    .map((s) => ({
      source: String(s.source || '积分包'),
      remaining: Number(s.remaining) || 0,
      total: Number(s.total) || 0,
      expiresAt: Number(s.expiresAt) || 0,
      days: Number(s.expiresAt) ? Math.ceil((Number(s.expiresAt) - now) / 86400000) : null
    }))
    .filter((p) => p.remaining > 0 && (!p.expiresAt || p.expiresAt > now))
    .sort((a, b) => (a.expiresAt || Infinity) - (b.expiresAt || Infinity));

  const map = new Map();
  for (const p of packs) {
    const k = p.days == null ? -1 : p.days;
    const cur = map.get(k) || { days: k, amount: 0, count: 0 };
    cur.amount += p.remaining;
    cur.count += 1;
    map.set(k, cur);
  }
  const buckets = [...map.values()]
    .sort((a, b) => (a.days < 0 ? 1 : b.days < 0 ? -1 : a.days - b.days))
    .map((b) => ({ days: b.days, amount: Number(b.amount.toFixed(2)), count: b.count }));

  return { packs, buckets };
}

/** 本地日期 YYYY-MM-DD，避免 toISOString 的 UTC 偏移把「今天」算错 */
function localDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** WorkDaddy 自己的每日用量账本 + 今日签到状态 */
function usageStats() {
  const stats = readJson(STATS_FILE, { daily: [] });
  const checkin = readJson(CHECKIN_FILE, {});
  const today = localDate(0);
  const since = localDate(-6);
  const byUid = new Map();

  for (const d of Array.isArray(stats.daily) ? stats.daily : []) {
    if (!d || !d.uid || !d.date || d.date < since) continue;
    const cur = byUid.get(d.uid) || { todayUsed: 0, todayCount: 0, models: [], week7Used: 0 };
    const used = Number(d.used) || 0;
    cur.week7Used += used;
    if (d.date === today) {
      cur.todayUsed = Number(used.toFixed(2));
      cur.todayCount = Number(d.count) || 0;
      cur.models = Object.keys(d.models || {}).slice(0, 4);
    }
    byUid.set(d.uid, cur);
  }

  const signedToday = new Set(
    Object.entries(checkin)
      .filter(([, v]) => v && v.date === today && v.ok)
      .map(([k]) => k)
  );
  return { byUid, signedToday, today };
}


function summarizeCredits(entry) {
  const segs = Array.isArray(entry && entry.creditSegments) ? entry.creditSegments : [];
  const now = Date.now();
  const live = segs.filter((s) => Number(s.remaining) > 0 && (!s.expiresAt || Number(s.expiresAt) > now));
  const soon = live.filter((s) => s.expiresAt && Number(s.expiresAt) - now < 7 * 86400000);
  const next = live
    .filter((s) => s.expiresAt)
    .sort((a, b) => Number(a.expiresAt) - Number(b.expiresAt))[0] || null;
  return {
    total: Number(entry && entry.credits) || 0,
    unlimited: Boolean(entry && entry.creditUnlimited),
    segments: live.length,
    soonExpiring: Number(soon.reduce((a, s) => a + Number(s.remaining || 0), 0).toFixed(2)),
    soonCount: soon.length,
    nextExpireAt: next ? Number(next.expiresAt) : null,
    nextExpireIn: next ? dayLeft(next.expiresAt) : null,
    sources: [...new Set(live.map((s) => String(s.source || '积分')))].slice(0, 4)
  };
}

function activeUid() {
  try {
    const buf = fs.readFileSync(ACTIVE_AUTH);
    const h = hashCode(buf);
    for (const f of fs.readdirSync(ACCOUNTS_DIR)) {
      if (!f.endsWith('.info')) continue;
      const p = path.join(ACCOUNTS_DIR, f);
      if (hashCode(fs.readFileSync(p)) === h) return path.basename(f, '.info');
    }
  } catch (_) { /* 读不到就当没有当前账号 */ }
  return '';
}

function listAccounts() {
  const meta = readJson(META_FILE, { accounts: {} });
  const credit = readJson(CREDIT_FILE, {});
  const current = activeUid();
  const stats = usageStats();
  const list = [];

  for (const [uid, a] of Object.entries(meta.accounts || {})) {
    let info = {};
    try { info = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, `${uid}.info`), 'utf8')); } catch (_) {}
    const acct = info.account || {};
    const auth = info.auth || {};
    const c = credit[uid];
    const u = stats.byUid.get(uid) || { todayUsed: 0, todayCount: 0, models: [], week7Used: 0 };
    const detail = creditDetail(c);

    list.push({
      uid,
      shortUid: uid.slice(0, 8),
      nickname: a.nickname || maskPhone(a.phone) || '(未命名)',
      uin: a.uin || acct.uin || '',
      phone: maskPhone(a.phone),
      type: a.type || acct.type || 'personal',
      avatar: acct.avatarUrl || '',
      sort: Number(a.sort) || 99,
      current: uid === current,
      tokenExpiresAt: Number(auth.expiresAt) || Number(a.tokenExpiresAt) || null,
      tokenValid: auth.expiresAt ? Number(auth.expiresAt) > Date.now() : Boolean(a.authValid),
      credit: summarizeCredits(c),
      todayUsed: u.todayUsed,
      todayCount: u.todayCount,
      models: u.models,
      week7Used: Number(u.week7Used.toFixed(2)),
      checkedIn: stats.signedToday.has(uid),
      expiry: detail
    });
  }

  list.sort((x, y) => (y.current - x.current) || (x.sort - y.sort));

  // 三号合并后的到期分布，账号页那个 popover 就是这张表
  const merged = new Map();
  for (const acc of list) {
    for (const b of acc.expiry.buckets) {
      const cur = merged.get(b.days) || { days: b.days, amount: 0, count: 0 };
      cur.amount += b.amount;
      cur.count += b.count;
      merged.set(b.days, cur);
    }
  }
  const expiryAll = [...merged.values()]
    .sort((a, b) => a.days - b.days)
    .map((b) => ({ days: b.days, amount: Number(b.amount.toFixed(2)), count: b.count }));

  const total = list.reduce((a, x) => a + (x.credit.unlimited ? 0 : x.credit.total), 0);
  return {
    ok: true,
    updatedAt: fs.existsSync(CREDIT_FILE) ? fs.statSync(CREDIT_FILE).mtime.toISOString() : null,
    currentUid: current,
    totalCredits: Number(total.toFixed(2)),
    todayUsedTotal: Number(list.reduce((a, x) => a + x.todayUsed, 0).toFixed(2)),
    packedToday: stats.today,
    accounts: list,
    expiryAll,
    switchScript: SWITCH_SCRIPT
  };
}

module.exports = { listAccounts, maskPhone, WD_DIR, SWITCH_SCRIPT, STATS_FILE, CHECKIN_FILE, creditDetail };

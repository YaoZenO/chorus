'use strict';
/**
 * chorus.exe 的入口（由 Node SEA 烧进 node 二进制）。
 *
 * 双击后的动作：
 *   1. 找到项目根目录
 *   2. 若服务没在跑，后台静默起一个（detached，关掉启动器也不影响它）
 *   3. 用 Edge 的应用模式开窗口，没有地址栏，任务栏是独立图标
 *   4. 启动器自己退出
 *
 * 找不到项目根、或服务起不来时，把原因写进 app\launcher.log 并打开它，
 * 免得双击后一片安静让人以为程序坏了。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const URL_BASE = 'http://127.0.0.1:7788';
const PORT = 7788;

// 日志放 %APPDATA%\chorus\ ：exe 会被复制到桌面和开始菜单，
// 如果按 exe 自身位置写，桌面上就会凭空多出一个 launcher.log。
const LOG_DIR = path.join(process.env.APPDATA || path.dirname(process.execPath), 'chorus');
const logPath = path.join(LOG_DIR, 'launcher.log');
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(logPath, line, 'utf8');
  } catch (_) {}
}

function findRoot() {
  const candidates = [];
  const cfgFile = path.join(process.env.APPDATA || '', 'chorus', 'home.txt');
  try {
    if (fs.existsSync(cfgFile)) candidates.push(fs.readFileSync(cfgFile, 'utf8').trim());
  } catch (_) {}
  if (process.env.CHORUS_HOME) candidates.push(process.env.CHORUS_HOME);
  const exeDir = path.dirname(process.execPath);
  candidates.push(exeDir, path.dirname(exeDir));

  for (const dir of candidates) {
    if (!dir) continue;
    if (fs.existsSync(path.join(dir, 'room', 'server.js'))) return dir;
  }
  return null;
}

function probe() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/ping', timeout: 600 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function nodePath(root) {
  if (process.env.CHORUS_NODE && fs.existsSync(process.env.CHORUS_NODE)) return process.env.CHORUS_NODE;
  const beside = path.join(root, 'runtime', 'node.exe');
  if (fs.existsSync(beside)) return beside;
  return 'node';
}

function startService(root) {
  const out = fs.openSync(path.join(root, 'app', 'server.log'), 'a');
  const child = spawn(nodePath(root), [path.join(root, 'room', 'server.js')], {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true
  });
  child.unref();
  log(`service spawned pid=${child.pid} root=${root}`);
}

function edgePath() {
  const list = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ];
  return list.find((p) => p && fs.existsSync(p)) || null;
}

function openWindow() {
  const edge = edgePath();
  if (edge) {
    spawn(edge, [`--app=${URL_BASE}`, '--window-size=1380,920', '--window-position=70,50'], {
      detached: true, stdio: 'ignore'
    }).unref();
    log('window opened via edge app mode');
  } else {
    spawn('cmd', ['/c', 'start', '', URL_BASE], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    log('window opened via default browser');
  }
}

function fail(msg) {
  log('FAILED: ' + msg);
  try { spawn('cmd', ['/c', 'start', '', logPath], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (_) {}
  process.exit(1);
}

(async () => {
  const root = findRoot();
  if (!root) return fail('找不到 chorus 项目目录');

  if (!(await probe())) {
    startService(root);
    let ok = false;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 180));
      if (await probe()) { ok = true; break; }
    }
    if (!ok) return fail('服务启动超时，请看 app\\server.log');
  }

  openWindow();
  log('done');
  process.exit(0);
})();

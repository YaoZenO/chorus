/**
 * 把构建好的 app\chorus.exe 装成"能双击的东西"。
 *
 *   node app/install.mjs
 *
 * 做三件事：
 *   1. 写 %APPDATA%\chorus\home.txt —— 告诉 exe 项目在哪（exe 被复制到别处时靠它定位）
 *   2. 复制一份到开始菜单 Programs\chorus\（Win 键搜 chorus 就能出来，可固定到任务栏）
 *   3. 复制一份到桌面
 *
 * 重复运行会覆盖，文件名固定为 chorus.exe。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(APP, '..');
const EXE = path.join(APP, 'chorus.exe');

if (!fs.existsSync(EXE)) {
  console.error('找不到 app\\chorus.exe，先运行：node app/build.mjs');
  process.exit(1);
}

const sizeMb = (fs.statSync(EXE).size / 1024 / 1024).toFixed(1);

// 1. home.txt
const cfgDir = path.join(process.env.APPDATA || '', 'chorus');
fs.mkdirSync(cfgDir, { recursive: true });
fs.writeFileSync(path.join(cfgDir, 'home.txt'), ROOT, 'utf8');
console.log(`项目位置已记录：${path.join(cfgDir, 'home.txt')}`);

// 2. 开始菜单
const startDir = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'chorus');
fs.mkdirSync(startDir, { recursive: true });
const startExe = path.join(startDir, 'chorus.exe');
fs.copyFileSync(EXE, startExe);
console.log(`开始菜单：${startExe}`);

// 3. 桌面（本机桌面被重定向到 OneDrive，按顺序找第一个存在的）
const home = process.env.USERPROFILE || '';
const desktopCandidates = [
  path.join(home, 'OneDrive', '桌面'),
  path.join(home, 'OneDrive', 'Desktop'),
  path.join(home, 'Desktop'),
  path.join(home, '桌面')
];
const desktop = desktopCandidates.find((p) => fs.existsSync(p));
if (desktop) {
  const deskExe = path.join(desktop, 'chorus.exe');
  fs.copyFileSync(EXE, deskExe);
  console.log(`桌面：${deskExe}`);
} else {
  console.log('没找到桌面目录，已跳过（开始菜单里的入口仍可用）');
}

console.log(`\n完成，每份 ${sizeMb} MB。双击 chorus 即可启动。`);

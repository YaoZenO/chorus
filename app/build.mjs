/**
 * 一键构建 app\chorus.exe。
 *
 *   node app/build.mjs              用当前运行的 node 作为底座
 *   node app/build.mjs E:\Nodejs\node.exe   指定底座
 *
 * 流程：生成 SEA blob → 复制 node 二进制 → 注入 blob → 换图标/写属性/改 GUI 子系统。
 * 需要一次性的构建依赖：npm i --no-save resedit
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(APP, '..');
const NODE_EXE = process.argv[2] || process.execPath;
const OUT = path.join(APP, 'chorus.exe');

const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function step(msg) { console.log('\n▶ ' + msg); }

if (!fs.existsSync(path.join(ROOT, 'node_modules', 'resedit'))) {
  console.error('缺少构建依赖，请先运行：npm i --no-save resedit');
  process.exit(1);
}

step('生成 SEA blob');
execFileSync(process.execPath, ['--experimental-sea-config', path.join(APP, 'sea-config.json')], {
  cwd: ROOT, stdio: 'inherit'
});

step(`复制 node 二进制 (${NODE_EXE})`);
fs.copyFileSync(NODE_EXE, OUT);

step('注入 blob');
execFileSync('npx', [
  '--yes', 'postject', OUT, 'NODE_SEA_BLOB', path.join(APP, 'sea-prep.blob'),
  '--sentinel-fuse', FUSE
], { cwd: ROOT, stdio: 'inherit', shell: true });

step('换图标 / 写属性 / 改 GUI 子系统');
execFileSync(process.execPath, [path.join(APP, 'set-icon.mjs')], { stdio: 'inherit' });

fs.rmSync(path.join(APP, 'sea-prep.blob'), { force: true });

const mb = (fs.statSync(OUT).size / 1024 / 1024).toFixed(1);
console.log(`\n✓ 构建完成：${OUT}  ${mb} MB`);

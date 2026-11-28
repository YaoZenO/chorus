/**
 * 给 app\chorus.exe 换图标、写文件属性、把子系统改成 GUI。
 *
 * 为什么改 GUI：SEA 产出的 exe 沿用 node.exe 的控制台子系统，双击会先闪
 * 一个黑窗口。启动器本身不需要控制台，改成 GUI 就干净了。
 *
 * resedit 3.x 是纯 ESM，且没有从顶层导出 IconFile，所以这里用 .mjs 并从
 * 包的 dist 目录直接取那个文件。
 *
 * 用法：npm i --no-save resedit && node app/set-icon.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NtExecutable, NtExecutableResource, Resource } from 'resedit';

const APP = path.dirname(fileURLToPath(import.meta.url));
const EXE = path.join(APP, 'chorus.exe');
const ICO = path.join(APP, 'chorus.ico');

const iconMod = await import(new URL('../node_modules/resedit/dist/data/IconFile.js', import.meta.url).href);
const IconFile = iconMod.default;

const buf = fs.readFileSync(EXE);
const exe = NtExecutable.from(buf, { ignoreCert: true });
const res = NtExecutableResource.from(exe);

// ---- 图标 ----
const ico = IconFile.from(fs.readFileSync(ICO));
Resource.IconGroupEntry.replaceIconsForResource(
  res.entries,
  1,
  1033,
  ico.icons.map((i) => i.data)
);
console.log(`替换图标：${ico.icons.length} 个尺寸`);

// ---- 文件属性 ----
const versions = Resource.VersionInfo.fromEntries(res.entries);
if (versions.length) {
  const vi = versions[0];
  vi.setStringValues({ lang: 1033, codepage: 1200 }, {
    CompanyName: 'YaoZenO',
    FileDescription: 'chorus - 本机多 AI 调度台',
    ProductName: 'chorus',
    InternalName: 'chorus',
    OriginalFilename: 'chorus.exe',
    LegalCopyright: 'MIT License'
  });
  vi.setFileVersion(1, 0, 0, 0);
  vi.setProductVersion(1, 0, 0, 0);
  vi.outputToResourceEntries(res.entries);
  console.log('版本信息已写入');
}

res.outputResource(exe);
const out = Buffer.from(exe.generate());

// ---- 子系统改为 GUI：PE optional header 偏移 68，PE32 与 PE32+ 一致 ----
const peOffset = out.readUInt32LE(0x3c);
const optHeader = peOffset + 4 + 20;
const oldSub = out.readUInt16LE(optHeader + 68);
out.writeUInt16LE(2, optHeader + 68);

fs.writeFileSync(EXE, out);
console.log(`子系统：${oldSub} → 2 (GUI)`);
console.log(`输出：${EXE}  ${(out.length / 1024 / 1024).toFixed(1)} MB`);

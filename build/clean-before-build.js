#!/usr/bin/env node
'use strict';

// 打包前清理：删除上一轮构建残留、旧便携版缓存与本项目测试临时目录，
// 避免反复调试时这些可再生的缓存叠加占满磁盘。
// 只清理能自动重建的目录；用户工作目录（dist/data）、electron/npm 下载缓存一概不动。

const fs = require('fs');
const path = require('path');
const os = require('os');

const projectRoot = path.resolve(__dirname, '..');
const distDir = path.join(projectRoot, 'dist');
const dryRun = process.argv.includes('--dry-run');

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index ? 1 : 0)} ${units[index]}`;
}

function directorySize(target) {
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return 0;
  }
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) total += directorySize(full);
    else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // 文件可能在统计期间被占用，忽略即可。
      }
    }
  }
  return total;
}

let freed = 0;
function clean(label, target) {
  if (!fs.existsSync(target)) return;
  const size = directorySize(target);
  if (dryRun) {
    console.log(`[clean:dry] ${label}: ${formatSize(size)} -> ${target}`);
    return;
  }
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
    freed += size;
    console.log(`[clean] ${label}: 释放 ${formatSize(size)} (${target})`);
  } catch (error) {
    // 目录被占用时不要中断构建，electron-builder 会自行处理活动目录。
    console.warn(`[clean] 跳过 ${label}（${error.code || error.message}）: ${target}`);
  }
}

// 1) 构建中间产物：每次打包 electron-builder 都会重新生成。
clean('构建中间目录', path.join(distDir, 'win-unpacked'));
clean('构建临时目录', path.join(distDir, 'win-unpacked.tmp'));

// 2) 过去为避免删除守卫而 mv 出来的旧构建目录。
if (fs.existsSync(distDir)) {
  for (const name of fs.readdirSync(distDir)) {
    if (/^win-unpacked(?:\.tmp)?-old-/.test(name)) {
      clean(`旧构建目录 ${name}`, path.join(distDir, name));
    }
  }
}

// 3) 便携版运行缓存：按签名分版本目录，按修改时间保留最新一个，删除其余。
const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const cacheRoot = path.join(localAppData, 'PHPIDE-1.1.0');
if (fs.existsSync(cacheRoot)) {
  const versions = fs.readdirSync(cacheRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const full = path.join(cacheRoot, entry.name);
      return { name: entry.name, full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
  for (const version of versions.slice(1)) {
    clean(`旧便携版缓存 ${version.name}`, version.full);
  }
  if (versions.length) {
    console.log(`[clean] 保留最新便携版缓存 ${versions[0].name}（避免下次启动重新解压）`);
  }
}

// 4) 本项目调试脚本在临时目录留下的目录。
// 注意：Temp/php-ide-versions 是旧版导入 PHP 版本的存放位置，属于用户数据，绝不能清理。
const tmpRoot = os.tmpdir();
if (fs.existsSync(tmpRoot)) {
  for (const name of fs.readdirSync(tmpRoot)) {
    if (/^(php86-ini-test|phpini-repair-|php-import-test|phpide-)/.test(name)) {
      const full = path.join(tmpRoot, name);
      try {
        if (fs.statSync(full).isDirectory()) clean(`测试临时目录 ${name}`, full);
      } catch {
        // 忽略已消失的临时项。
      }
    }
  }
}

// 刻意不清理 electron 下载缓存与 npm 缓存：前者删掉后需重新下载，网络不稳会导致打包失败；
// 后者由 npm 自带 gc 维护。
console.log(dryRun
  ? '[clean] 以上为预览，未删除任何内容。'
  : `[clean] 完成，共释放 ${formatSize(freed)}`);

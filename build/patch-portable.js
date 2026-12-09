// 构建前把自定义 NSIS 模板覆盖到 electron-builder 的模板目录，
// 使 portable 版真正复用缓存（默认模板每次启动都删除并重新解压）。
// 缓存标记使用源码 + 内置运行时的内容哈希，任何改动都会触发重新解压。
// 用法：node build/patch-portable.js [restore]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const projectDir = path.join(__dirname, '..');
const custom = path.join(__dirname, 'portable-cache.nsi');
const target = path.join(
  projectDir,
  'node_modules',
  'app-builder-lib',
  'templates',
  'nsis',
  'portable.nsi'
);
const backup = path.join(__dirname, 'portable-original.nsi');

function restore() {
  if (fs.existsSync(backup)) {
    fs.copyFileSync(backup, target);
    fs.unlinkSync(backup);
    console.log('[portable] original template restored');
  }
}

function buildSignature() {
  const hash = crypto.createHash('sha256');
  const appFiles = [
    'main.js',
    'preload.js',
    'package.json',
    'renderer/index.html',
    'renderer/app.js',
    'renderer/styles.css',
    'renderer/splash.html',
    'renderer/splash-renderer.js',
    'renderer/splash-preload.js',
    'main/config.js',
    'main/services.js'
  ];
  for (const rel of appFiles) {
    const file = path.join(projectDir, rel);
    if (fs.existsSync(file)) {
      hash.update(rel);
      hash.update(fs.readFileSync(file));
    }
  }
  // 运行时用「相对路径 + 文件大小」参与哈希，避免遍历读取 494MB 内容
  const runtimeRoot = path.join(projectDir, 'runtime');
  if (fs.existsSync(runtimeRoot)) {
    const walk = (dir, base) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.join(base, entry.name);
        if (entry.isDirectory()) walk(full, rel);
        else {
          hash.update(rel);
          hash.update(String(fs.statSync(full).size));
        }
      }
    };
    walk(runtimeRoot, 'runtime');
  }
  return hash.digest('hex').slice(0, 16);
}

function patch() {
  if (!fs.existsSync(target)) {
    throw new Error(`找不到 NSIS 模板：${target}`);
  }
  if (!fs.existsSync(backup)) {
    fs.copyFileSync(target, backup);
  }
  const signature = buildSignature();
  const template = fs.readFileSync(custom, 'utf8').replace(/\$\{VERSION\}/g, signature);
  fs.writeFileSync(target, template, 'utf8');
  console.log(`[portable] cache-reuse template applied (cache tag: ${signature})`);
}

if (process.argv[2] === 'restore') restore();
else patch();

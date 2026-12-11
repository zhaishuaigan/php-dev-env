const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG_VERSION = 2;
// 全新初始化的默认 PHP 版本：内置 8.5.13。
const DEFAULT_PHP_VERSION_ID = 'php-8.5';
const RUNTIME_DIR = 'runtime';
const RUNTIME_MANIFEST = '.runtime-manifest.json';
const RUNTIME_CHECKS = [
  ['nginx', 'nginx.exe'],
  ['php', '8.4', 'php.exe'],
  ['php', '8.4', 'php-cgi.exe'],
  ['mysql', 'bin', 'mysqld.exe'],
  ['redis', 'redis-server.exe']
];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function toUnixPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/$/, '');
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 随 exe 一起分发的内置环境：便携版缓存目录或开发模式下的项目 runtime。
function bundledRuntimeRoot() {
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, 'runtime') : '';
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, '..', 'runtime');
}

function isRuntimeComplete(dir) {
  return RUNTIME_CHECKS.every((segments) => fs.existsSync(path.join(dir, ...segments)));
}

// 优先使用已安装到工作目录的副本；未安装或不完整时回退到内置环境。
function runtimeRoot(rootDir) {
  if (rootDir) {
    const local = path.join(rootDir, RUNTIME_DIR);
    if (fs.existsSync(path.join(local, RUNTIME_MANIFEST)) && isRuntimeComplete(local)) return local;
  }
  return bundledRuntimeRoot();
}

// 用户导入的 PHP 与内置版本放在同一个工作目录 runtime/php 下。
// 这里固定指向工作目录，不回退到随 EXE 分发的只读 runtime。
function importedPhpDir(rootDir) {
  return path.join(rootDir, RUNTIME_DIR, 'php');
}

function bundled(rootDir, ...segments) {
  const target = path.join(runtimeRoot(rootDir), ...segments);
  return fs.existsSync(target) ? target : '';
}

function bundledExecutable(rootDir, fallback, ...candidates) {
  for (const segments of candidates) {
    const parts = Array.isArray(segments) ? segments : [segments];
    const target = path.join(runtimeRoot(rootDir), ...parts);
    if (fs.existsSync(target)) return target;
  }
  return fallback;
}

function runtimeInfo(rootDir) {
  const root = runtimeRoot(rootDir);
  return {
    root,
    available: fs.existsSync(root),
    // VC++ 2015-2022 运行库母版：内置 PHP / MySQL 已随 runtime 分发，
    // 用户手动添加或导入的 PHP 版本需要从中补齐，避免干净系统报 0xC0000135。
    vcRuntimeDir: path.join(bundledRuntimeRoot(), 'vc-runtime'),
    nginx: {
      root: bundled(rootDir, 'nginx') || path.join(root, 'nginx'),
      executable: bundledExecutable(rootDir, 'nginx', ['nginx', 'nginx.exe']),
      version: '1.30.8'
    },
    mysql: {
      root: bundled(rootDir, 'mysql') || path.join(root, 'mysql'),
      executable: bundledExecutable(rootDir, 'mysql', ['mysql', 'bin', 'mysql.exe']),
      dumpExecutable: bundledExecutable(rootDir, 'mysqldump', ['mysql', 'bin', 'mysqldump.exe']),
      serverExecutable: bundledExecutable(rootDir, 'mysqld', ['mysql', 'bin', 'mysqld.exe']),
      adminExecutable: bundledExecutable(rootDir, 'mysqladmin', ['mysql', 'bin', 'mysqladmin.exe']),
      version: '8.4.13'
    },
    php: [
      {
        id: 'php-8.3',
        name: 'PHP 8.3.37（内置）',
        phpPath: bundledExecutable(rootDir, 'php', ['php', '8.3', 'php.exe']),
        phpCgiPath: bundledExecutable(rootDir, 'php-cgi', ['php', '8.3', 'php-cgi.exe']),
        version: '8.3.37'
      },
      {
        id: 'php-8.4',
        name: 'PHP 8.4.28（内置）',
        phpPath: bundledExecutable(rootDir, 'php', ['php', '8.4', 'php.exe']),
        phpCgiPath: bundledExecutable(rootDir, 'php-cgi', ['php', '8.4', 'php-cgi.exe']),
        version: '8.4.28'
      },
      {
        id: 'php-8.5',
        name: 'PHP 8.5.13（内置）',
        phpPath: bundledExecutable(rootDir, 'php', ['php', '8.5', 'php.exe']),
        phpCgiPath: bundledExecutable(rootDir, 'php-cgi', ['php', '8.5', 'php-cgi.exe']),
        version: '8.5.13'
      }
    ],
    redis: {
      root: bundled(rootDir, 'redis') || path.join(root, 'redis'),
      executable: bundledExecutable(rootDir, 'redis-cli', ['redis', 'redis-cli.exe']),
      serverExecutable: bundledExecutable(rootDir, 'redis-server', ['redis', 'redis-server.exe']),
      version: '8.12.1'
    }
  };
}

function runtimeSignature(root) {
  const hash = crypto.createHash('sha256');
  const walk = (dir, base) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.join(base, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        hash.update(rel.replace(/\\/g, '/'));
        hash.update(String(fs.statSync(full).size));
      }
    }
  };
  walk(root, '');
  return hash.digest('hex');
}

function listRuntimeFiles(root) {
  const files = [];
  let totalBytes = 0;
  const walk = (dir, base) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.join(base, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        const size = fs.statSync(full).size;
        files.push({ src: full, rel, size });
        totalBytes += size;
      }
    }
  };
  walk(root, '');
  return { files, totalBytes };
}

// 直接读取 app.json，避免 ensureStructure/readConfig 递归调用。
function readStoredConfig(rootDir) {
  const file = configPath(rootDir);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function moveDirectory(source, destination) {
  ensureDir(path.dirname(destination));
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.cpSync(source, destination, { recursive: true });
    fs.rmSync(source, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// 找出配置中位于工作目录 runtime/php 下的导入版本，供 runtime 整体替换时保留。
function collectImportedPhpDirs(rootDir) {
  const phpRoot = importedPhpDir(rootDir);
  const stored = readStoredConfig(rootDir);
  const result = [];
  for (const item of stored?.php?.versions || []) {
    if (item.source !== 'imported' || !item.phpDir) continue;
    const dir = path.resolve(item.phpDir);
    if (!isInside(phpRoot, dir) || !fs.existsSync(dir)) continue;
    if (!result.some((existing) => path.resolve(existing) === dir)) result.push(dir);
  }
  return result;
}

// 把内置环境复制到工作目录，使工作目录成为完整可迁移的开发环境。
// 清单签名一致时直接复用；复制先写暂存目录，成功后原子替换，失败可回滚。
async function ensureLocalRuntime(rootDir, onProgress = () => {}) {
  const source = bundledRuntimeRoot();
  const target = path.join(rootDir, RUNTIME_DIR);
  if (!isRuntimeComplete(source)) throw new Error('内置环境不完整，无法复制到工作目录');
  if (path.resolve(source) === path.resolve(target)) {
    onProgress({ phase: 'done', percent: 100, message: '内置环境已位于工作目录' });
    return { root: target, copied: false };
  }
  if (isInside(source, target) || isInside(target, source)) {
    throw new Error('工作目录不能与内置环境目录相互包含');
  }

  const manifestPath = path.join(target, RUNTIME_MANIFEST);
  const signature = runtimeSignature(source);
  if (isRuntimeComplete(target)) {
    try {
      const cached = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (cached.signature === signature) {
        onProgress({ phase: 'done', percent: 100, message: '内置环境已是最新版本' });
        return { root: target, copied: false, signature };
      }
    } catch {
      // 清单损坏时按更新处理。
    }
  }

  const { files, totalBytes } = listRuntimeFiles(source);
  // 首启向导选的目录此时可能尚未创建，先建好再检查磁盘空间。
  ensureDir(rootDir);
  if (typeof fs.statfsSync === 'function') {
    const stats = fs.statfsSync(rootDir);
    if (stats.bavail * stats.bsize < Math.ceil(totalBytes * 1.05)) {
      throw new Error(`磁盘可用空间不足，需要约 ${Math.ceil(totalBytes / 1024 / 1024)} MB`);
    }
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const staging = path.join(rootDir, `.runtime-installing-${stamp}`);
  const backup = path.join(rootDir, `.runtime-backup-${stamp}`);
  ensureDir(staging);

  let copiedBytes = 0;
  let lastReport = 0;
  try {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const destination = path.join(staging, file.rel);
      ensureDir(path.dirname(destination));
      await fs.promises.copyFile(file.src, destination);
      copiedBytes += file.size;
      const now = Date.now();
      if (now - lastReport >= 120 || index === files.length - 1) {
        lastReport = now;
        const percent = Math.round((copiedBytes / totalBytes) * 100);
        onProgress({
          phase: 'copy',
          percent,
          copiedBytes,
          totalBytes,
          copiedFiles: index + 1,
          totalFiles: files.length,
          message: `正在解压内置环境 ${percent}%`
        });
      }
    }
    fs.writeFileSync(path.join(staging, RUNTIME_MANIFEST), JSON.stringify({
      signature,
      source,
      files: files.length,
      bytes: totalBytes,
      installedAt: new Date().toISOString()
    }, null, 2), 'utf8');

    // 用户生成/编辑的内置版本 php.ini 位于 runtime/php/<版本>/php.ini；
    // 更新 runtime 时保留，避免升级内置环境后丢失自定义配置。
    for (const version of runtimeInfo(rootDir).php) {
      const rel = path.join('php', String(version.id).replace('php-', ''), 'php.ini');
      const oldIni = path.join(target, rel);
      if (fs.existsSync(oldIni)) fs.copyFileSync(oldIni, path.join(staging, rel));
    }

    onProgress({ phase: 'replace', percent: 99, message: '正在切换内置环境目录' });
    // 导入的 PHP 与内置版本同在 runtime/php 下；整体替换 runtime 前先挪出来，
    // 替换成功后再放回，避免更新内置环境时误删用户导入的版本。
    const preserveRoot = path.join(rootDir, `.runtime-imported-php-${stamp}`);
    const preserved = [];
    let movedOld = false;
    let switched = false;
    try {
      for (const dir of collectImportedPhpDirs(rootDir)) {
        const saved = path.join(preserveRoot, path.basename(dir));
        moveDirectory(dir, saved);
        preserved.push({ original: dir, saved });
      }
      if (fs.existsSync(target)) {
        fs.renameSync(target, backup);
        movedOld = true;
      }
      fs.renameSync(staging, target);
      switched = true;
      for (const item of preserved) moveDirectory(item.saved, item.original);
      if (fs.existsSync(preserveRoot)) {
        fs.rmSync(preserveRoot, { recursive: true, force: true, maxRetries: 3 });
      }
      if (movedOld) {
        fs.promises.rm(backup, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
    } catch (error) {
      if (!switched && movedOld && fs.existsSync(backup)) fs.renameSync(backup, target);
      // 尽量把导入版本放回原位置；仍失败的留在 preserveRoot，避免误删用户数据。
      for (const item of preserved) {
        if (!fs.existsSync(item.saved)) continue;
        try {
          moveDirectory(item.saved, item.original);
        } catch {
          // 保留待恢复
        }
      }
      try {
        if (!fs.existsSync(preserveRoot) || fs.readdirSync(preserveRoot).length === 0) {
          fs.rmSync(preserveRoot, { recursive: true, force: true, maxRetries: 3 });
        }
      } catch {
        // 保留待恢复
      }
      fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      throw error;
    }
  } catch (error) {
    fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    throw error;
  }

  onProgress({ phase: 'done', percent: 100, message: '内置环境已就绪' });
  return { root: target, copied: true, signature, totalBytes };
}

function remapRuntimePath(value, sourceRoot, targetRoot) {
  if (typeof value !== 'string' || !value) return value;
  const normalized = value.replace(/\\/g, '/');
  const source = sourceRoot.replace(/\\/g, '/');
  const target = targetRoot.replace(/\\/g, '/');
  if (normalized.toLowerCase().startsWith(`${source.toLowerCase()}/`)) {
    return path.join(targetRoot, ...normalized.slice(source.length + 1).split('/'));
  }
  return value;
}

// 老配置里记录的是 exe 缓存中的内置路径，迁移后改为指向工作目录副本。
function remapConfigRuntimePaths(config, rootDir) {
  const sourceRoot = bundledRuntimeRoot();
  const targetRoot = runtimeRoot(rootDir);
  if (path.resolve(sourceRoot) === path.resolve(targetRoot)) return false;
  let changed = false;
  const apply = (object, key) => {
    if (!object || !(key in object)) return;
    const next = remapRuntimePath(object[key], sourceRoot, targetRoot);
    if (next !== object[key]) {
      object[key] = next;
      changed = true;
    }
  };
  apply(config.nginx, 'executable');
  apply(config.mysql, 'executable');
  apply(config.mysql, 'dumpExecutable');
  apply(config.redis, 'executable');
  for (const version of config.php.versions || []) {
    // 导入版本也位于工作目录 runtime/php，但路径以配置中的 phpDir 为准，不跟随内置 runtime 重映射。
    if (version.phpDir) continue;
    apply(version, 'phpPath');
    apply(version, 'phpCgiPath');
    apply(version, 'iniPath');
  }
  return changed;
}

function defaultConfig(rootDir) {
  const runtime = runtimeInfo(rootDir);
  return {
    version: CONFIG_VERSION,
    rootDir,
    theme: 'dark',
    autoStartServices: true,
    nginx: {
      executable: runtime.nginx.executable,
      vhostDir: path.join(rootDir, 'nginx', 'vhost'),
      reloadEnabled: false
    },
    mysql: {
      host: '127.0.0.1',
      port: 3306,
      user: 'root',
      password: '',
      database: '',
      executable: runtime.mysql.executable,
      dumpExecutable: runtime.mysql.dumpExecutable
    },
    php: {
      activeVersionId: DEFAULT_PHP_VERSION_ID,
      versions: runtime.php.map((item) => ({
        id: item.id,
        name: item.name,
        phpPath: item.phpPath,
        iniPath: phpIniTarget(item, rootDir)
      }))
    },
    redis: {
      host: '127.0.0.1',
      port: 6379,
      password: '',
      database: 0,
      executable: runtime.redis.executable
    }
  };
}

function mergeDefaults(config, rootDir) {
  const base = defaultConfig(rootDir);
  const seedBuiltin = Number(config.version || 1) < CONFIG_VERSION ||
    !Array.isArray(config.php?.versions) ||
    config.php.versions.length === 0;

  const merged = {
    ...base,
    ...config,
    version: CONFIG_VERSION,
    rootDir,
    nginx: {
      ...base.nginx,
      ...(config.nginx || {}),
      ...(seedBuiltin ? { executable: base.nginx.executable } : {})
    },
    mysql: {
      ...base.mysql,
      ...(config.mysql || {}),
      ...(seedBuiltin
        ? { executable: base.mysql.executable, dumpExecutable: base.mysql.dumpExecutable }
        : {})
    },
    php: {
      ...base.php,
      ...(config.php || {}),
      ...(seedBuiltin
        ? { activeVersionId: base.php.activeVersionId, versions: base.php.versions }
        : { versions: config.php.versions })
    },
    redis: {
      ...base.redis,
      ...(config.redis || {}),
      ...(seedBuiltin ? { executable: base.redis.executable } : {})
    }
  };
  // 新增内置 PHP 版本（如 8.5）升级后要出现在老配置的列表中；
  // 按 id 补齐缺失的内置版本，不覆盖用户已导入的版本与激活选择。
  for (const builtin of base.php.versions) {
    if (merged.php.versions.some((item) => item.id === builtin.id)) continue;
    merged.php.versions.push({ ...builtin });
  }
  remapConfigRuntimePaths(merged, rootDir);
  return merged;
}

function configPath(rootDir) {
  return path.join(rootDir, 'config', 'app.json');
}

function writeNginxConf(rootDir) {
  const runtime = runtimeInfo(rootDir);
  const mimeTypes = path.join(runtime.nginx.root, 'conf', 'mime.types');
  const content = `worker_processes 1;
error_log "${toUnixPath(path.join(rootDir, 'logs', 'nginx-error.log'))}";
pid "${toUnixPath(path.join(rootDir, 'nginx', 'nginx.pid'))}";

events {
    worker_connections 1024;
}

http {
    include "${toUnixPath(mimeTypes)}";
    default_type application/octet-stream;

    access_log "${toUnixPath(path.join(rootDir, 'logs', 'nginx-access.log'))}";
    sendfile on;
    keepalive_timeout 65;

    client_body_temp_path "${toUnixPath(path.join(rootDir, 'nginx', 'temp', 'client_body'))}";
    proxy_temp_path "${toUnixPath(path.join(rootDir, 'nginx', 'temp', 'proxy'))}";
    fastcgi_temp_path "${toUnixPath(path.join(rootDir, 'nginx', 'temp', 'fastcgi'))}";
    uwsgi_temp_path "${toUnixPath(path.join(rootDir, 'nginx', 'temp', 'uwsgi'))}";
    scgi_temp_path "${toUnixPath(path.join(rootDir, 'nginx', 'temp', 'scgi'))}";

    include "${toUnixPath(path.join(rootDir, 'nginx', 'vhost', '*.conf'))}";
}
`;
  fs.writeFileSync(path.join(rootDir, 'nginx', 'nginx.conf'), content, 'utf8');
}

function writeRedisConf(rootDir, port = 6379) {
  const content = `bind 127.0.0.1
protected-mode yes
port ${Number(port) || 6379}
dir "${toUnixPath(path.join(rootDir, 'redis', 'data'))}"
dbfilename dump.rdb
appendonly yes
appendfilename "appendonly.aof"
logfile "${toUnixPath(path.join(rootDir, 'logs', 'redis.log'))}"
pidfile "${toUnixPath(path.join(rootDir, 'redis', 'redis.pid'))}"
`;
  fs.writeFileSync(path.join(rootDir, 'redis', 'redis.conf'), content, 'utf8');
}

function writeMysqlConf(rootDir) {
  const content = `[mysqld]
datadir="${path.join(rootDir, 'mysql', 'data')}"
port=3306
bind-address=127.0.0.1
socket="${path.join(rootDir, 'mysql', 'mysql.sock')}"
pid-file="${path.join(rootDir, 'mysql', 'mysql.pid')}"
log-error="${path.join(rootDir, 'logs', 'mysql-error.log')}"
character-set-server=utf8mb4
collation-server=utf8mb4_unicode_ci
sql_mode=STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION

[client]
default-character-set=utf8mb4
`;
  fs.writeFileSync(path.join(rootDir, 'mysql', 'my.ini'), content, 'utf8');
}

const PHP_INI_MARKER = '; php-ide-managed = 1';
// 探针页面检查的常用扩展；生成/修复 ini 时按 ext 目录里实际存在的 dll 启用。
const PHP_PROBE_EXTENSIONS = ['mysqli', 'pdo_mysql', 'mbstring', 'curl', 'openssl', 'intl', 'gd'];

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 保证 extension_dir 是一条生效的绝对路径，而不是模板里的 ";extension_dir = ext"。
function ensureExtensionDir(content, phpDir) {
  const expected = toUnixPath(path.join(phpDir, 'ext'));
  const active = new RegExp(`^[ \\t]*extension_dir[ \\t]*=[ \\t]*["']?${escapeRegExp(expected)}["']?[ \\t]*(?:;.*)?$`, 'm');
  if (active.test(content)) return content;
  const directive = new RegExp(`^[ \\t]*;?[ \\t]*extension_dir[ \\t]*=.*$`, 'm');
  if (directive.test(content)) return content.replace(directive, `extension_dir = "${expected}"`);
  return `extension_dir = "${expected}"\n${content}`;
}

// 若扩展行只有注释形式，则取消注释；完全没有则插到最后一条 extension 之后。
function enableExtensionLine(content, name) {
  const active = new RegExp(`^[ \\t]*(?:zend_)?extension[ \\t]*=[ \\t]*["']?(?:php_)?${escapeRegExp(name)}(?:\\.dll)?["']?[ \\t]*(?:;.*)?$`, 'im');
  const commented = new RegExp(`^([ \\t]*);[ \\t]*(?:zend_)?extension[ \\t]*=[ \\t]*["']?(?:php_)?${escapeRegExp(name)}(?:\\.dll)?["']?[ \\t]*(?:;.*)?$`, 'im');
  if (active.test(content)) return content;
  const lines = content.split('\n');
  let lastExtension = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^[ \t]*;?[ \t]*(?:zend_)?extension[ \t]*=/.test(lines[i])) lastExtension = i;
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (commented.test(lines[i])) {
      lines[i] = lines[i].replace(/^([ \t]*);[ \t]*/, '$1');
      return lines.join('\n');
    }
  }
  lines.splice(lastExtension + 1, 0, `extension=${name}`);
  return lines.join('\n');
}

function ensureRedisExtensionLine(content) {
  // 只认生效的配置行；";extension=redis" 不算已启用。
  const active = /^[ \t]*(?:zend_)?extension[ \t]*=[ \t]*["']?(?:php_)?redis(?:\.dll)?["']?[ \t]*(?:;.*)?$/im;
  if (active.test(content)) return content;
  const commented = /^([ \t]*);[ \t]*(?:zend_)?extension[ \t]*=[ \t]*["']?(?:php_)?redis(?:\.dll)?["']?[ \t]*(?:;.*)?$/im;
  if (commented.test(content)) return content.replace(commented, '$1extension=redis');
  const lines = content.split(/\r?\n/);
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  let insertAt = -1;
  lines.forEach((line, index) => {
    if (/^\s*;?\s*(?:zend_)?extension\s*=/.test(line)) insertAt = index;
  });
  lines.splice(insertAt + 1, 0, 'extension=redis');
  return lines.join(newline);
}

// PHP 版本所在目录：导入版本以 phpDir 为准；内置版本按 id 对应 runtime/php/<版本>。
// 配置里若仍记录 EXE 内置 runtime 的路径，统一映射到工作目录副本，避免把 ini 写进只读缓存。
function phpDirForVersion(version, rootDir) {
  const runtime = runtimeInfo(rootDir);
  if (version?.phpDir) return version.phpDir;
  if (version?.phpPath) {
    const dir = path.dirname(version.phpPath);
    if (isInside(bundledRuntimeRoot(), dir)) {
      return path.join(runtime.root, 'php', String(version.id || '').replace('php-', ''));
    }
    return dir;
  }
  return path.join(runtime.root, 'php', String(version.id || '').replace('php-', ''));
}

// 生成的 ini 放在版本目录内；用户手动指定的非旧生成目录路径保持原样。
function phpIniTarget(version, rootDir) {
  const configured = String(version?.iniPath || '').trim();
  if (configured) {
    const legacyDir = path.resolve(path.join(rootDir, 'php'));
    if (path.dirname(path.resolve(configured)) !== legacyDir) return configured;
  }
  return path.join(phpDirForVersion(version, rootDir), 'php.ini');
}

// 老版本把 ini 集中放在 rootDir/php/*.ini，迁移到对应版本目录并保留用户修改。
function migratePhpIniLocations(rootDir) {
  const stored = readStoredConfig(rootDir);
  const versions = stored?.php?.versions;
  if (!Array.isArray(versions)) return false;
  const legacyDir = path.resolve(path.join(rootDir, 'php'));
  let changed = false;
  for (const version of versions) {
    const current = String(version.iniPath || '').trim();
    if (!current || !/\.ini$/i.test(current)) continue;
    const resolved = path.resolve(current);
    if (path.dirname(resolved) !== legacyDir) continue;
    const target = path.join(phpDirForVersion(version, rootDir), 'php.ini');
    if (path.resolve(target) === resolved) continue;
    ensureDir(path.dirname(target));
    if (!fs.existsSync(target) && fs.existsSync(resolved)) {
      fs.copyFileSync(resolved, target);
      fs.rmSync(resolved, { force: true });
    }
    version.iniPath = target;
    changed = true;
  }
  // 直接写原始配置：ensureStructure() 不能调用 writeConfig()，否则会递归。
  if (changed) fs.writeFileSync(configPath(rootDir), JSON.stringify(stored, null, 2), 'utf8');
  return changed;
}

function preparePhpIni(version, rootDir) {
  // 内置版本靠 id 推导目录；导入版本也在 runtime/php 下，但路径以配置中的 phpDir 为准。
  const phpDir = phpDirForVersion(version, rootDir);
  const target = phpIniTarget(version, rootDir);
  const extDir = path.join(phpDir, 'ext');
  const hasRedisDll = fs.existsSync(path.join(extDir, 'php_redis.dll'));
  const tempPath = toUnixPath(path.join(rootDir, 'php', 'temp'));
  ensureDir(path.dirname(target));

  if (!fs.existsSync(target)) {
    const source = path.join(phpDir, 'php.ini-development');
    if (!fs.existsSync(source)) return;
    const raw = fs.readFileSync(source, 'utf8');
    const newline = raw.includes('\r\n') ? '\r\n' : '\n';
    // 先统一成 LF：\s 会跨行匹配，CRLF 模板下直接用 \s* 会把上一行注释吞进来。
    let content = `${PHP_INI_MARKER}\n${raw.replace(/\r\n/g, '\n')}`;
    content = ensureExtensionDir(content, phpDir);
    PHP_PROBE_EXTENSIONS.forEach((name) => {
      if (fs.existsSync(path.join(extDir, `php_${name}.dll`))) content = enableExtensionLine(content, name);
    });
    content = content.replace(/^[ \t]*;?[ \t]*date\.timezone[ \t]*=.*$/m, 'date.timezone = Asia/Shanghai');
    content = content.replace(/^[ \t]*;?[ \t]*session\.save_path[ \t]*=.*$/m, `session.save_path = "${tempPath}"`);
    content = content.replace(/^[ \t]*;?[ \t]*upload_tmp_dir[ \t]*=.*$/m, `upload_tmp_dir = "${tempPath}"`);
    if (hasRedisDll) content = ensureRedisExtensionLine(content);
    fs.writeFileSync(target, content.replace(/\n/g, newline), 'utf8');
    return;
  }

  // 已存在的 ini：修复错误的 extension_dir；旧版本生成的 ini 没有标记时补齐常用扩展。
  // 一旦写入标记，用户之后手动关闭的扩展不会被再次自动打开。
  const raw = fs.readFileSync(target, 'utf8');
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  let content = raw.replace(/\r\n/g, '\n');
  let changed = false;

  const withDir = ensureExtensionDir(content, phpDir);
  if (withDir !== content) {
    content = withDir;
    changed = true;
  }
  if (!content.includes(PHP_INI_MARKER)) {
    PHP_PROBE_EXTENSIONS.forEach((name) => {
      if (!fs.existsSync(path.join(extDir, `php_${name}.dll`))) return;
      const next = enableExtensionLine(content, name);
      if (next !== content) {
        content = next;
        changed = true;
      }
    });
    // Redis 也只在首次生成/旧配置升级时自动打开；已有标记时尊重用户手动禁用。
    if (hasRedisDll) {
      const withRedis = ensureRedisExtensionLine(content);
      if (withRedis !== content) {
        content = withRedis;
        changed = true;
      }
    }
    content = `${PHP_INI_MARKER}\n${content}`;
    changed = true;
  }
  if (changed) fs.writeFileSync(target, content.replace(/\n/g, newline), 'utf8');
}

// runtime 目录整体搬迁后，刷新已有 php.ini 中指向旧位置的路径。
function refreshPhpIniPaths(rootDir) {
  const stored = readStoredConfig(rootDir);
  const versions = stored?.php?.versions || runtimeInfo(rootDir).php;
  versions.forEach((version) => {
    const iniPath = phpIniTarget(version, rootDir);
    if (!fs.existsSync(iniPath)) return;
    const phpDir = phpDirForVersion(version, rootDir);
    const raw = fs.readFileSync(iniPath, 'utf8');
    const newline = raw.includes('\r\n') ? '\r\n' : '\n';
    let content = raw.replace(/\r\n/g, '\n');
    content = content.replace(/^[ \t]*;?[ \t]*extension_dir[ \t]*=.*$/m,
      `extension_dir = "${toUnixPath(path.join(phpDir, 'ext'))}"`);
    content = content.replace(/^[ \t]*;?[ \t]*session\.save_path[ \t]*=.*$/m,
      `session.save_path = "${toUnixPath(path.join(rootDir, 'php', 'temp'))}"`);
    content = content.replace(/^[ \t]*;?[ \t]*upload_tmp_dir[ \t]*=.*$/m,
      `upload_tmp_dir = "${toUnixPath(path.join(rootDir, 'php', 'temp'))}"`);
    const output = content.replace(/\n/g, newline);
    if (output !== raw) fs.writeFileSync(iniPath, output, 'utf8');
  });
}

// 把旧版放在 %APPDATA%/php-versions 或 %TEMP%/php-ide-versions 的导入版本
// 迁移到工作目录 runtime/php，并同步修正配置与 php.ini 中的 extension_dir。
function migrateImportedPhpVersions(rootDir) {
  const stored = readStoredConfig(rootDir);
  const versions = stored?.php?.versions;
  if (!Array.isArray(versions)) return false;

  const phpRoot = importedPhpDir(rootDir);
  let changed = false;
  for (const version of versions) {
    if (version.source !== 'imported' || !version.phpDir) continue;
    const source = path.resolve(version.phpDir);
    if (isInside(phpRoot, source) || !fs.existsSync(source)) continue;

    let name = path.basename(source);
    let destination = path.join(phpRoot, name);
    let serial = 2;
    while (fs.existsSync(destination)) destination = path.join(phpRoot, `${name}-${serial++}`);
    try {
      moveDirectory(source, destination);
    } catch (error) {
      console.warn(`[php] 迁移导入版本失败：${error.message}`);
      continue;
    }

    version.phpDir = destination;
    version.phpPath = path.join(destination, process.platform === 'win32' ? 'php.exe' : 'php');
    version.phpCgiPath = path.join(destination, process.platform === 'win32' ? 'php-cgi.exe' : 'php-cgi');
    changed = true;
  }

  if (!changed) return false;
  fs.writeFileSync(configPath(rootDir), JSON.stringify(stored, null, 2), 'utf8');
  versions.filter((item) => item.source === 'imported').forEach((item) => preparePhpIni(item, rootDir));
  return true;
}

// 一次性迁移：把仍停留在旧默认 PHP 8.4 的激活版本升级到新默认 8.5。
// 用标记文件保证只迁移一次；用户之后主动切回 8.4 不会被反复改走。
function migrateDefaultPhpVersion(rootDir) {
  const marker = path.join(rootDir, 'config', '.default-php-8.5.migrated');
  if (fs.existsSync(marker)) return;
  const file = configPath(rootDir);
  try {
    if (fs.existsSync(file)) {
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (stored.php && stored.php.activeVersionId === 'php-8.4' &&
          (stored.php.versions || []).some((item) => item.id === DEFAULT_PHP_VERSION_ID)) {
        stored.php.activeVersionId = DEFAULT_PHP_VERSION_ID;
        fs.writeFileSync(file, JSON.stringify(stored, null, 2), 'utf8');
      }
    }
    fs.writeFileSync(marker, '1', 'utf8');
  } catch {
    // 配置文件暂时不可读时忽略，下次启动再迁移。
  }
}

function ensureStructure(rootDir) {
  const dirs = [
    rootDir,
    path.join(rootDir, 'config'),
    path.join(rootDir, 'sites'),
    path.join(rootDir, 'www'),
    path.join(rootDir, 'mysql', 'exports'),
    path.join(rootDir, 'mysql', 'imports'),
    path.join(rootDir, 'mysql', 'data'),
    path.join(rootDir, 'php', 'bin'),
    path.join(rootDir, 'php', 'temp'),
    path.join(rootDir, 'redis', 'data'),
    path.join(rootDir, 'nginx', 'vhost'),
    path.join(rootDir, 'nginx', 'logs'),
    path.join(rootDir, 'nginx', 'temp', 'client_body'),
    path.join(rootDir, 'nginx', 'temp', 'proxy'),
    path.join(rootDir, 'nginx', 'temp', 'fastcgi'),
    path.join(rootDir, 'nginx', 'temp', 'uwsgi'),
    path.join(rootDir, 'nginx', 'temp', 'scgi'),
    path.join(rootDir, 'logs')
  ];
  dirs.forEach(ensureDir);

  // 先迁移旧位置导入的 PHP 与旧版集中存放的 ini，再按版本目录生成/修复 ini。
  migrateImportedPhpVersions(rootDir);
  migratePhpIniLocations(rootDir);
  migrateDefaultPhpVersion(rootDir);
  const runtime = runtimeInfo(rootDir);
  runtime.php.forEach((version) => preparePhpIni(version, rootDir));
  // 导入版本的配置在 app.json 里，直接读文件避免 readConfig() 递归调用 ensureStructure()。
  // 这里会修复旧版本生成的 ini（例如 extension_dir 仍指向旧目录、扩展行仍是注释）。
  try {
    const cfgPath = configPath(rootDir);
    if (fs.existsSync(cfgPath)) {
      const stored = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      (stored.php?.versions || []).filter((item) => item.source === 'imported')
        .forEach((item) => preparePhpIni(item, rootDir));
    }
  } catch {
    // 配置暂时不可读时忽略，下次启动再修复。
  }
  if (!fs.existsSync(path.join(rootDir, 'nginx', 'nginx.conf'))) writeNginxConf(rootDir);
  if (!fs.existsSync(path.join(rootDir, 'redis', 'redis.conf'))) writeRedisConf(rootDir);
  if (!fs.existsSync(path.join(rootDir, 'mysql', 'my.ini'))) writeMysqlConf(rootDir);
}

function readConfig(rootDir) {
  ensureStructure(rootDir);
  const file = configPath(rootDir);
  if (!fs.existsSync(file)) {
    const config = defaultConfig(rootDir);
    writeConfig(rootDir, config);
    return config;
  }
  try {
    return mergeDefaults(JSON.parse(fs.readFileSync(file, 'utf8')), rootDir);
  } catch (error) {
    throw new Error(`配置文件读取失败：${error.message}`);
  }
}

function writeConfig(rootDir, config) {
  ensureStructure(rootDir);
  const normalized = mergeDefaults(config, rootDir);
  fs.writeFileSync(configPath(rootDir), JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

function updateConfig(rootDir, patch) {
  const current = readConfig(rootDir);
  const next = {
    ...current,
    ...patch,
    nginx: { ...current.nginx, ...(patch.nginx || {}) },
    mysql: { ...current.mysql, ...(patch.mysql || {}) },
    php: { ...current.php, ...(patch.php || {}) },
    redis: { ...current.redis, ...(patch.redis || {}) }
  };
  return writeConfig(rootDir, next);
}

function sitesPath(rootDir) {
  return path.join(rootDir, 'sites', 'sites.json');
}

function readSites(rootDir) {
  ensureStructure(rootDir);
  const file = sitesPath(rootDir);
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, '[]', 'utf8');
    return [];
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (error) {
    throw new Error(`站点配置读取失败：${error.message}`);
  }
}

function writeSites(rootDir, sites) {
  ensureStructure(rootDir);
  fs.writeFileSync(sitesPath(rootDir), JSON.stringify(sites, null, 2), 'utf8');
}

module.exports = {
  CONFIG_VERSION,
  ensureDir,
  defaultConfig,
  configPath,
  ensureStructure,
  readConfig,
  writeConfig,
  updateConfig,
  preparePhpIni,
  refreshPhpIniPaths,
  phpDirForVersion,
  phpIniTarget,
  migratePhpIniLocations,
  writeNginxConf,
  writeRedisConf,
  readSites,
  writeSites,
  runtimeRoot,
  importedPhpDir,
  bundledRuntimeRoot,
  runtimeInfo,
  ensureLocalRuntime,
  migrateImportedPhpVersions,
  remapConfigRuntimePaths,
  bundled,
  bundledExecutable
};

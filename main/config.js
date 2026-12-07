const fs = require('fs');
const path = require('path');

const CONFIG_VERSION = 2;

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function toUnixPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/$/, '');
}

function runtimeRoot() {
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, 'runtime') : '';
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, '..', 'runtime');
}

function bundled(...segments) {
  const target = path.join(runtimeRoot(), ...segments);
  return fs.existsSync(target) ? target : '';
}

function bundledExecutable(fallback, ...candidates) {
  for (const segments of candidates) {
    const parts = Array.isArray(segments) ? segments : [segments];
    const target = path.join(runtimeRoot(), ...parts);
    if (fs.existsSync(target)) return target;
  }
  return fallback;
}

function runtimeInfo() {
  const root = runtimeRoot();
  return {
    root,
    available: fs.existsSync(root),
    nginx: {
      root: bundled('nginx') || path.join(root, 'nginx'),
      executable: bundledExecutable('nginx', ['nginx', 'nginx.exe']),
      version: '1.30.8'
    },
    mysql: {
      root: bundled('mysql') || path.join(root, 'mysql'),
      executable: bundledExecutable('mysql', ['mysql', 'bin', 'mysql.exe']),
      dumpExecutable: bundledExecutable('mysqldump', ['mysql', 'bin', 'mysqldump.exe']),
      serverExecutable: bundledExecutable('mysqld', ['mysql', 'bin', 'mysqld.exe']),
      adminExecutable: bundledExecutable('mysqladmin', ['mysql', 'bin', 'mysqladmin.exe']),
      version: '8.4.13'
    },
    php: [
      {
        id: 'php-8.3',
        name: 'PHP 8.3.37（内置）',
        phpPath: bundledExecutable('php', ['php', '8.3', 'php.exe']),
        phpCgiPath: bundledExecutable('php-cgi', ['php', '8.3', 'php-cgi.exe']),
        iniPathTemplate: 'php-8.3.ini',
        version: '8.3.37'
      },
      {
        id: 'php-8.4',
        name: 'PHP 8.4.28（内置）',
        phpPath: bundledExecutable('php', ['php', '8.4', 'php.exe']),
        phpCgiPath: bundledExecutable('php-cgi', ['php', '8.4', 'php-cgi.exe']),
        iniPathTemplate: 'php-8.4.ini',
        version: '8.4.28'
      }
    ],
    redis: {
      root: bundled('redis') || path.join(root, 'redis'),
      executable: bundledExecutable('redis-cli', ['redis', 'redis-cli.exe']),
      serverExecutable: bundledExecutable('redis-server', ['redis', 'redis-server.exe']),
      version: '8.12.1'
    }
  };
}

function defaultConfig(rootDir) {
  const runtime = runtimeInfo();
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
      activeVersionId: 'php-8.4',
      versions: runtime.php.map((item) => ({
        id: item.id,
        name: item.name,
        phpPath: item.phpPath,
        iniPath: path.join(rootDir, 'php', item.iniPathTemplate)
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

  return {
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
}

function configPath(rootDir) {
  return path.join(rootDir, 'config', 'app.json');
}

function writeNginxConf(rootDir) {
  const runtime = runtimeInfo();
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

function ensureRedisExtensionLine(content) {
  if (/^\s*;?\s*(?:zend_)?extension\s*=\s*["']?(?:php_)?redis(?:\.dll)?["']?\s*(?:;.*)?$/im.test(content)) {
    return content;
  }
  const lines = content.split(/\r?\n/);
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  let insertAt = -1;
  lines.forEach((line, index) => {
    if (/^\s*;?\s*(?:zend_)?extension\s*=/.test(line)) insertAt = index;
  });
  lines.splice(insertAt + 1, 0, 'extension=redis');
  return lines.join(newline);
}

function preparePhpIni(version, rootDir) {
  const runtime = runtimeInfo();
  // 内置版本靠 id 推导目录；导入版本直接携带 phpDir / iniPath，避免依赖 runtime 布局。
  const phpDir = version.phpDir || path.join(runtime.root, 'php', version.id.replace('php-', ''));
  const target = version.iniPath || path.join(rootDir, 'php', version.iniPathTemplate || `${version.id}.ini`);
  const hasRedisDll = fs.existsSync(path.join(phpDir, 'ext', 'php_redis.dll'));

  if (fs.existsSync(target)) {
    // 已存在的 ini：仅在完全没有 redis 配置行时补一次，尊重用户手动启停的状态。
    if (!hasRedisDll) return;
    const content = fs.readFileSync(target, 'utf8');
    const updated = ensureRedisExtensionLine(content);
    if (updated !== content) fs.writeFileSync(target, updated, 'utf8');
    return;
  }

  const source = path.join(phpDir, 'php.ini-development');
  if (!fs.existsSync(source)) return;
  const raw = fs.readFileSync(source, 'utf8');
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  // 先统一成 LF：\s 会跨行匹配，CRLF 模板下直接用 \s* 会把上一行注释吞进来。
  let content = raw.replace(/\r\n/g, '\n');
  content = content.replace(/^[ \t]*;?[ \t]*extension_dir[ \t]*=.*$/m, `extension_dir = "${toUnixPath(path.join(phpDir, 'ext'))}"`);
  // 只匹配行首紧邻分号的标准配置行，避免把说明文档里的 ";   extension=mysqli" 也启用造成重复加载。
  content = content.replace(/^;extension=(mysqli|pdo_mysql|mbstring|curl|openssl|intl)\b/gm, 'extension=$1');
  content = content.replace(/^[ \t]*;?[ \t]*date\.timezone[ \t]*=.*$/m, 'date.timezone = Asia/Shanghai');
  content = content.replace(/^[ \t]*;?[ \t]*session\.save_path[ \t]*=.*$/m, `session.save_path = "${toUnixPath(path.join(rootDir, 'php', 'temp'))}"`);
  content = content.replace(/^[ \t]*;?[ \t]*upload_tmp_dir[ \t]*=.*$/m, `upload_tmp_dir = "${toUnixPath(path.join(rootDir, 'php', 'temp'))}"`);
  if (hasRedisDll) content = ensureRedisExtensionLine(content);
  fs.writeFileSync(target, content.replace(/\n/g, newline), 'utf8');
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

  const runtime = runtimeInfo();
  runtime.php.forEach((version) => preparePhpIni(version, rootDir));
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
  writeRedisConf,
  readSites,
  writeSites,
  runtimeRoot,
  runtimeInfo,
  bundled,
  bundledExecutable
};

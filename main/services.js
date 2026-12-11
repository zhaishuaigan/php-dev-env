const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn } = require('child_process');
const configStore = require('./config');

const MAX_BUFFER = 20 * 1024 * 1024;

function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function runCommand(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || process.cwd(),
      env: { ...process.env, ...(options.env || {}) },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const stdout = [];
    const stderr = [];
    let settled = false;
    let timer = null;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };

    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));

    child.on('error', (error) => {
      finish(new Error(`无法执行 ${command}：${error.message}。请检查命令路径或 PATH 配置。`));
    });

    child.on('close', (code) => {
      finish(null, {
        code,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr)
      });
    });

    if (options.timeout) {
      timer = setTimeout(() => {
        child.kill();
        finish(new Error(`${command} 执行超时（${options.timeout / 1000} 秒）`));
      }, options.timeout);
    }

    if (options.stdin !== undefined && options.stdin !== null) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

async function runText(command, args = [], options = {}) {
  const result = await runCommand(command, args, options);
  const stdout = result.stdout.toString('utf8');
  const stderr = result.stderr.toString('utf8');
  if (result.code !== 0) {
    throw new Error(stderr.trim() || stdout.trim() || `${command} 退出码 ${result.code}`);
  }
  return { stdout, stderr, code: result.code };
}

function parseBatchTable(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((line) => line.length > 0);
  if (!lines.length) return { columns: [], rows: [], message: '执行成功（无返回数据）' };
  const columns = lines[0].split('\t');
  const rows = lines.slice(1).map((line) => line.split('\t'));
  return { columns, rows, message: `${rows.length} 行结果` };
}

function parseSingleColumn(text) {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function safeFileName(value) {
  return String(value || 'item').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
}

function quoteIdentifier(value) {
  if (!/^[A-Za-z0-9_$]+$/.test(String(value))) {
    throw new Error('名称只能包含字母、数字、下划线和美元符号');
  }
  return `\`${value}\``;
}

/* ------------------------------ MySQL ------------------------------ */

function mysqlEnv(config) {
  return config.password ? { MYSQL_PWD: String(config.password) } : {};
}

function mysqlBaseArgs(config) {
  return [
    '--host', String(config.host || '127.0.0.1'),
    '--port', String(config.port || 3306),
    '--user', String(config.user || 'root'),
    '--default-character-set=utf8mb4',
    '--batch',
    '--raw'
  ];
}

async function mysqlExecute(rootDir, sql, database, patch) {
  const config = patch
    ? configStore.updateConfig(rootDir, { mysql: patch }).mysql
    : configStore.readConfig(rootDir).mysql;
  const args = [...mysqlBaseArgs(config)];
  if (database) args.push(database);
  args.push('--execute', sql);
  const { stdout, stderr } = await runText(config.executable || 'mysql', args, {
    env: mysqlEnv(config),
    timeout: 60000,
    cwd: rootDir
  });
  return { stdout, stderr };
}

async function mysqlQuery(rootDir, sql, database, patch) {
  const { stdout } = await mysqlExecute(rootDir, sql, database, patch);
  return parseBatchTable(stdout);
}

// 在 SQL 顶层（跳过字符串、反引号标识符和括号内部）查找关键字最后出现的位置。
// 用于剥离原有的 ORDER BY / LIMIT，避免与分页、点击表头排序生成的子句冲突。
function findTopLevelClause(sql, pattern) {
  const re = new RegExp(pattern.source, pattern.flags.includes('i') ? pattern.flags : `${pattern.flags}i`);
  let depth = 0;
  let quote = null;
  let last = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) {
        if (sql[i + 1] === quote) { i += 1; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') { depth += 1; continue; }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    re.lastIndex = i;
    const match = re.exec(sql);
    if (!match || match.index !== i) continue;
    const before = i > 0 ? sql[i - 1] : '';
    const after = sql[i + match[0].length] || '';
    if (/[A-Za-z0-9_$]/.test(before) || /[A-Za-z0-9_$]/.test(after)) continue;
    last = { index: i, length: match[0].length };
    i += match[0].length - 1;
  }
  return last;
}

function preparePagedSql(sql) {
  let text = String(sql || '').trim().replace(/;\s*$/, '').trim();
  const limit = findTopLevelClause(text, /limit\b/g);
  if (limit) text = text.slice(0, limit.index).trim();
  const order = findTopLevelClause(text, /order\s+by\b/g);
  if (order) text = text.slice(0, order.index).trim();
  return text;
}

function escapeSortColumn(column) {
  return `\`${String(column).replace(/`/g, '``')}\``;
}

// 查询结果分页：把 ORDER BY / LIMIT 下推到 SQL，由数据库返回当前页数据。
// 非 SELECT 语句（如 SHOW / DESCRIBE）保持原行为，不做分页。
async function mysqlQueryPage(rootDir, sql, database, patch, options = {}) {
  const rawSql = String(sql || '').trim();
  const pageSize = Math.min(500, Math.max(1, parseInt(options.pageSize, 10) || 20));
  const requestedPage = Math.max(1, parseInt(options.page, 10) || 1);
  const sortColumn = options.sortColumn ? String(options.sortColumn) : '';
  const sortDirection = String(options.sortDirection || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const baseSql = /^select\b/i.test(rawSql.replace(/;\s*$/, '').trim()) ? preparePagedSql(rawSql) : '';

  if (!baseSql) {
    const result = await mysqlQuery(rootDir, rawSql, database, patch);
    return {
      ...result,
      total: result.rows.length,
      page: 1,
      pageSize: Math.max(result.rows.length, 1),
      pageCount: 1,
      paged: false
    };
  }

  let total = null;
  try {
    const counted = await mysqlQuery(
      rootDir,
      `SELECT COUNT(*) AS \`__total\` FROM (${baseSql}) AS \`__page_source\``,
      database,
      patch
    );
    const rawTotal = counted.rows[0]?.[0];
    if (rawTotal !== undefined && rawTotal !== null && rawTotal !== 'NULL') total = Number(rawTotal) || 0;
  } catch (_) {
    // 某些复杂 SQL 无法作为派生表统计总数，退化为仅显示“下一页/上一页”。
    total = null;
  }

  const pageCount = total === null ? null : Math.max(1, Math.ceil(total / pageSize));
  const page = pageCount === null ? requestedPage : Math.min(requestedPage, pageCount);
  const order = sortColumn ? ` ORDER BY ${escapeSortColumn(sortColumn)} ${sortDirection}` : '';
  const pagedSql = `${baseSql}${order} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`;
  const result = await mysqlQuery(rootDir, pagedSql, database, patch);

  return { ...result, total, page, pageSize, pageCount, paged: true };
}

async function listDatabases(rootDir, patch) {
  const result = await mysqlQuery(rootDir, 'SHOW DATABASES', '', patch);
  return result.rows.map((row) => row[0]).filter(Boolean);
}

async function listTables(rootDir, database, patch) {
  if (!database) return [];
  const result = await mysqlQuery(rootDir, 'SHOW TABLES', database, patch);
  return result.rows.map((row) => row[0]).filter(Boolean);
}

async function describeTable(rootDir, database, table, patch) {
  if (!database || !table) return { columns: [], rows: [] };
  return mysqlQuery(rootDir, `DESCRIBE ${quoteIdentifier(table)}`, database, patch);
}

async function importSql(rootDir, filePath, database, patch) {
  const config = patch
    ? configStore.updateConfig(rootDir, { mysql: patch }).mysql
    : configStore.readConfig(rootDir).mysql;
  if (!fs.existsSync(filePath)) throw new Error('SQL 文件不存在');
  if (!database) throw new Error('请先选择要导入的数据库');
  const args = [...mysqlBaseArgs(config), database];
  const content = fs.readFileSync(filePath);
  await runText(config.executable || 'mysql', args, {
    env: mysqlEnv(config),
    stdin: content,
    timeout: 10 * 60 * 1000,
    cwd: rootDir
  });
  return { filePath, database, size: content.length };
}

async function exportSql(rootDir, outputPath, database, patch) {
  const config = patch
    ? configStore.updateConfig(rootDir, { mysql: patch }).mysql
    : configStore.readConfig(rootDir).mysql;
  const args = [
    '--host', String(config.host || '127.0.0.1'),
    '--port', String(config.port || 3306),
    '--user', String(config.user || 'root'),
    '--default-character-set=utf8mb4'
  ];
  if (database === '__ALL__') args.push('--all-databases');
  else {
    if (!database) throw new Error('请选择要导出的数据库');
    args.push('--databases', database);
  }
  const { stdout } = await runText(config.dumpExecutable || 'mysqldump', args, {
    env: mysqlEnv(config),
    timeout: 10 * 60 * 1000,
    cwd: rootDir
  });
  const target = path.isAbsolute(outputPath)
    ? outputPath
    : path.join(rootDir, 'mysql', 'exports', safeFileName(path.basename(outputPath)));
  configStore.ensureDir(path.dirname(target));
  fs.writeFileSync(target, stdout, 'utf8');
  return { outputPath: target, size: Buffer.byteLength(stdout, 'utf8') };
}

// 一键备份：按时间戳写到工作目录的 mysql/backups，避免覆盖历史备份。
async function backupDatabase(rootDir, database, patch) {
  if (!database) throw new Error('请选择要备份的数据库');
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const target = path.join(rootDir, 'mysql', 'backups', `${safeFileName(database)}-${stamp}.sql`);
  return exportSql(rootDir, target, database, patch);
}

/* ------------------------------ Redis ------------------------------ */

// 探测本机端口是否可绑定。Windows 的 Hyper-V/WSL2 会保留一段动态端口，
// 落在保留段内的端口 bind 会报 EACCES（Permission denied），Redis 因此启动失败。
function isPortBindable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(Number(port), host);
  });
}

// 为 Redis 挑选可用端口：优先用配置端口，被占用或被系统保留时依次尝试备用端口。
// 返回 { port, changed }，changed 表示是否偏离了配置端口。
async function pickRedisPort(config) {
  const host = config.host || '127.0.0.1';
  const preferred = Number(config.port) || 6379;
  if (await isPortBindable(preferred, host)) return { port: preferred, changed: false };

  // 备用端口：优先常见的 Redis 备用端口，再在常用高位段顺序探测。
  const candidates = [16379, 6380, 6381, 7379, 10079];
  for (let p = 20000; p <= 20100; p += 1) candidates.push(p);
  for (const port of candidates) {
    if (port === preferred) continue;
    if (await isPortBindable(port, host)) return { port, changed: true };
  }
  throw new Error(`Redis 端口 ${preferred} 不可用，且找不到可用备用端口`);
}

// 用户若在设置里留空保存，config.redis.executable 会变成裸命令 "redis-cli"，
// 而系统 PATH 里通常没有它。此时回落到内置 redis-cli 的绝对路径。
function redisCliExecutable(config, rootDir) {
  const configured = String(config.executable || '').trim();
  if (configured && configured !== 'redis-cli') return configured;
  const runtime = configStore.runtimeInfo(rootDir);
  return runtime.redis.executable || 'redis-cli';
}

function redisEnv(config) {
  return config.password ? { REDISCLI_AUTH: String(config.password) } : {};
}

function redisArgs(config, commandArgs) {
  return [
    '-h', String(config.host || '127.0.0.1'),
    '-p', String(config.port || 6379),
    '-n', String(config.database || 0),
    '--raw',
    ...commandArgs
  ];
}

async function redisCommand(rootDir, commandArgs, patch, timeout = 30000) {
  const config = patch
    ? configStore.updateConfig(rootDir, { redis: patch }).redis
    : configStore.readConfig(rootDir).redis;
  const { stdout } = await runText(redisCliExecutable(config, rootDir), redisArgs(config, commandArgs), {
    env: redisEnv(config),
    timeout,
    cwd: rootDir
  });
  return stdout.replace(/\r\n/g, '\n');
}

function splitLines(text) {
  return text.split('\n').map((line) => line.trimEnd()).filter((line) => line.length > 0);
}

function parseInfo(text) {
  const result = {};
  splitLines(text).forEach((line) => {
    if (line.startsWith('#') || !line.includes(':')) return;
    const index = line.indexOf(':');
    result[line.slice(0, index)] = line.slice(index + 1);
  });
  return result;
}

async function redisKeys(rootDir, pattern = '*', patch) {
  const output = await redisCommand(rootDir, ['--scan', '--pattern', pattern || '*'], patch);
  return splitLines(output);
}

async function redisKeyDetail(rootDir, key, patch) {
  if (!key) throw new Error('请输入键名');
  const type = (await redisCommand(rootDir, ['TYPE', key], patch)).trim() || 'none';
  const ttlRaw = (await redisCommand(rootDir, ['TTL', key], patch)).trim();
  const ttl = Number(ttlRaw);
  let value = '';
  let entries = [];

  if (type === 'string') {
    value = await redisCommand(rootDir, ['GET', key], patch);
  } else if (type === 'hash') {
    const lines = splitLines(await redisCommand(rootDir, ['HGETALL', key], patch));
    entries = [];
    for (let i = 0; i < lines.length; i += 2) {
      entries.push({ field: lines[i], value: lines[i + 1] ?? '' });
    }
  } else if (type === 'list') {
    value = splitLines(await redisCommand(rootDir, ['LRANGE', key, '0', '-1'], patch)).join('\n');
  } else if (type === 'set') {
    value = splitLines(await redisCommand(rootDir, ['SMEMBERS', key], patch)).join('\n');
  } else if (type === 'zset') {
    const lines = splitLines(await redisCommand(rootDir, ['ZRANGE', key, '0', '-1', 'WITHSCORES'], patch));
    entries = [];
    for (let i = 0; i < lines.length; i += 2) {
      entries.push({ field: lines[i], value: lines[i + 1] ?? '' });
    }
  }

  return { key, type, ttl: Number.isFinite(ttl) ? ttl : -2, value, entries };
}

async function redisStats(rootDir, patch) {
  const [sizeText, infoText, keyspaceText] = await Promise.all([
    redisCommand(rootDir, ['DBSIZE'], patch),
    redisCommand(rootDir, ['INFO'], patch),
    redisCommand(rootDir, ['INFO', 'keyspace'], patch)
  ]);
  const info = parseInfo(infoText);
  const keyspace = parseInfo(keyspaceText);
  return {
    keys: Number(sizeText.trim()) || 0,
    memory: info.used_memory_human || '-',
    clients: Number(info.connected_clients) || 0,
    uptime: Number(info.uptime_in_seconds) || 0,
    version: info.redis_version || '-',
    keyspace: Object.entries(keyspace)
      .filter(([key]) => key.startsWith('db'))
      .map(([key, raw]) => {
        const values = {};
        raw.split(',').forEach((part) => {
          const [name, val] = part.split('=');
          values[name] = val;
        });
        return { db: key, keys: Number(values.keys) || 0, expires: Number(values.expires) || 0 };
      })
  };
}

async function redisSet(rootDir, key, type, value, field, patch) {
  if (!key) throw new Error('请输入键名');
  let args;
  if (type === 'hash') {
    if (!field) throw new Error('Hash 类型需要填写字段名');
    args = ['HSET', key, field, value ?? ''];
  } else if (type === 'list') {
    args = ['RPUSH', key, value ?? ''];
  } else if (type === 'set') {
    args = ['SADD', key, value ?? ''];
  } else {
    args = ['SET', key, value ?? ''];
  }
  await redisCommand(rootDir, args, patch);
  return { key, type };
}

/* ------------------------------ Nginx 站点 ------------------------------ */

const FRAMEWORKS = {
  static: { label: '静态网站', description: 'HTML / CSS / JS 纯静态站点' },
  php: { label: 'PHP 通用', description: 'PHP 站点，入口 index.php（FastCGI 9000）' },
  spa: { label: 'Vue / React SPA', description: '前端单页应用，刷新回退 index.html' },
  laravel: { label: 'Laravel', description: 'PHP Laravel，入口 public/index.php' },
  thinkphp: { label: 'ThinkPHP', description: 'PHP ThinkPHP，入口 public/index.php' },
  wordpress: { label: 'WordPress', description: 'PHP WordPress，伪静态配置' },
  proxy: { label: '反向代理', description: '代理到本地 Node / Python 等服务' }
};

function toUnixPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/$/, '');
}

function phpLocation(rootDir) {
  const fastcgiParams = path.join(configStore.runtimeInfo(rootDir).nginx.root, 'conf', 'fastcgi_params');
  return `
    location ~ \\.php$ {
        fastcgi_pass 127.0.0.1:9000;
        fastcgi_index index.php;
        include "${toUnixPath(fastcgiParams)}";
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
    }`;
}

function generateVhost(site, rootDir) {
  const root = toUnixPath(site.root);
  const domain = site.domain || 'localhost';
  const port = site.port || 80;
  let body = '';

  if (site.framework === 'php') {
    body = `    location / {\n        try_files $uri $uri/ /index.php?$query_string;\n    }${phpLocation(rootDir)}`;
  } else if (site.framework === 'spa') {
    body = `    location / {\n        try_files $uri $uri/ /index.html;\n    }`;
  } else if (site.framework === 'laravel' || site.framework === 'thinkphp') {
    body = `    location / {\n        try_files $uri $uri/ /index.php?$query_string;\n    }${phpLocation(rootDir)}`;
  } else if (site.framework === 'wordpress') {
    body = `    location / {\n        try_files $uri $uri/ /index.php?$args;\n    }${phpLocation(rootDir)}`;
  } else if (site.framework === 'proxy') {
    body = `    location / {\n        proxy_pass ${site.proxyTarget || 'http://127.0.0.1:3000'};\n        proxy_http_version 1.1;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection "upgrade";\n    }`;
  } else {
    body = `    location / {\n        try_files $uri $uri/ =404;\n    }`;
  }

  const docRoot = ['laravel', 'thinkphp'].includes(site.framework) ? `${root}/public` : root;

  return `# ${site.name || 'site'} - ${FRAMEWORKS[site.framework]?.label || '自定义'}
# 由 PHP集成开发环境 生成，可直接在下方修改
server {
    listen ${port};
    server_name ${domain};
    root "${docRoot}";
    index ${site.framework === 'php' ? 'index.php index.html index.htm' : 'index.html index.htm index.php'};

${body}
}
`;
}

function siteFileName(site) {
  return `${safeFileName(site.name || 'site')}_${safeFileName(site.id || 'site')}.conf`;
}

function writeSiteVhost(rootDir, config, site) {
  const vhostDir = config.nginx.vhostDir || path.join(rootDir, 'nginx', 'vhost');
  configStore.ensureDir(vhostDir);
  const fileName = site.vhostFile || siteFileName(site);
  const enabledPath = path.join(vhostDir, fileName);
  const disabledPath = `${enabledPath}.disabled`;
  [enabledPath, disabledPath].forEach((file) => {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  });
  const content = site.customConfig && site.customConfig.trim() ? site.customConfig : generateVhost(site, rootDir);
  fs.writeFileSync(site.enabled === false ? disabledPath : enabledPath, content, 'utf8');
  return { fileName, enabled: site.enabled !== false };
}

// runtime 搬迁后，重新生成由程序管理的 vhost（保留用户自定义配置）。
function regenerateVhosts(rootDir) {
  const config = configStore.readConfig(rootDir);
  const sites = configStore.readSites(rootDir);
  sites.forEach((site) => {
    if (site.customConfig && site.customConfig.trim()) return;
    writeSiteVhost(rootDir, config, site);
  });
  return sites.length;
}

function removeSiteVhost(rootDir, config, site) {
  const vhostDir = config.nginx.vhostDir || path.join(rootDir, 'nginx', 'vhost');
  const fileName = site.vhostFile || siteFileName(site);
  [path.join(vhostDir, fileName), `${path.join(vhostDir, fileName)}.disabled`].forEach((file) => {
    if (fs.existsSync(file)) fs.unlinkSync(file);
  });
}

function normalizeSite(input, existing) {
  const site = {
    ...(existing || {}),
    ...input,
    id: existing?.id || input.id || uid('site'),
    name: String(input.name || existing?.name || '').trim(),
    domain: String(input.domain || existing?.domain || 'localhost').trim(),
    port: Number(input.port || existing?.port || 80),
    root: String(input.root || existing?.root || '').trim(),
    framework: input.framework || existing?.framework || 'static',
    proxyTarget: String(input.proxyTarget || existing?.proxyTarget || '').trim(),
    phpVersion: input.phpVersion || existing?.phpVersion || '',
    enabled: input.enabled === undefined ? existing?.enabled !== false : Boolean(input.enabled),
    customConfig: input.customConfig === undefined ? existing?.customConfig || '' : input.customConfig,
    notes: String(input.notes || existing?.notes || '').trim(),
    updatedAt: new Date().toISOString()
  };
  if (!site.name) throw new Error('请填写站点名称');
  if (!site.root) throw new Error('请填写网站根目录');
  if (!Number.isFinite(site.port) || site.port < 1 || site.port > 65535) throw new Error('端口不合法');
  if (!FRAMEWORKS[site.framework]) throw new Error('不支持的框架类型');
  if (!site.vhostFile) site.vhostFile = siteFileName(site);
  return site;
}

function listSites(rootDir) {
  return configStore.readSites(rootDir);
}

function addSite(rootDir, input) {
  const config = configStore.readConfig(rootDir);
  const sites = configStore.readSites(rootDir);
  const site = normalizeSite(input);
  writeSiteVhost(rootDir, config, site);
  sites.push(site);
  configStore.writeSites(rootDir, sites);
  return site;
}

function updateSite(rootDir, id, input) {
  const config = configStore.readConfig(rootDir);
  const sites = configStore.readSites(rootDir);
  const index = sites.findIndex((item) => item.id === id);
  if (index < 0) throw new Error('站点不存在');
  const site = normalizeSite(input, sites[index]);
  writeSiteVhost(rootDir, config, site);
  sites[index] = site;
  configStore.writeSites(rootDir, sites);
  return site;
}

function deleteSite(rootDir, id) {
  const config = configStore.readConfig(rootDir);
  const sites = configStore.readSites(rootDir);
  const site = sites.find((item) => item.id === id);
  if (!site) throw new Error('站点不存在');
  removeSiteVhost(rootDir, config, site);
  configStore.writeSites(rootDir, sites.filter((item) => item.id !== id));
  return { id };
}

/* ------------------------------ hosts 文件 ------------------------------ */

function hostsFilePath() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'drivers', 'etc', 'hosts');
}

function readHostsFile(filePath = hostsFilePath()) {
  if (!fs.existsSync(filePath)) throw new Error(`找不到 hosts 文件：${filePath}`);
  return { path: filePath, content: fs.readFileSync(filePath, 'utf8') };
}

function isHostsPermissionError(error) {
  return ['EACCES', 'EPERM', 'EBUSY'].includes(error?.code);
}

// 直接写入失败（普通权限）时，把目标内容落到临时文件，再请求管理员提权复制。
// 用户取消 UAC 时 runText 会抛错，界面提示重新操作。
async function writeHostsFile(content, filePath = hostsFilePath()) {
  const text = String(content ?? '');
  try {
    fs.writeFileSync(filePath, text, 'utf8');
    return { path: filePath, elevated: false };
  } catch (error) {
    if (!isHostsPermissionError(error)) throw error;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phpide-hosts-'));
  const tempFile = path.join(tempDir, 'hosts.new');
  const scriptFile = path.join(tempDir, 'write-hosts.ps1');
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  try {
    fs.writeFileSync(tempFile, text, 'utf8');
    fs.writeFileSync(scriptFile, [
      "$ErrorActionPreference = 'Stop'",
      `Copy-Item -LiteralPath ${quote(tempFile)} -Destination ${quote(filePath)} -Force`
    ].join('\r\n'), 'utf8');
    await runText('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',${quote(scriptFile)} -Verb RunAs -Wait`
    ], { timeout: 120000, cwd: tempDir });
    if (!fs.readFileSync(tempFile).equals(fs.readFileSync(filePath))) {
      throw new Error('hosts 文件内容校验失败');
    }
    return { path: filePath, elevated: true };
  } catch (error) {
    if (error.message === 'hosts 文件内容校验失败') throw error;
    throw new Error(`写入 hosts 需要管理员权限，操作已取消或失败：${error.message}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// 把域名指向 127.0.0.1：已有同 IP 映射则不动；映射到其它 IP 则改写该行；否则追加一行。
async function addHostsDomain(domain, ip = '127.0.0.1', filePath = hostsFilePath()) {
  const name = String(domain || '').trim().toLowerCase();
  if (!/^[a-z0-9_.-]+$/.test(name) || name.startsWith('.') || name.endsWith('.')) {
    throw new Error('域名不合法');
  }
  const address = String(ip || '127.0.0.1').trim();
  const { content } = readHostsFile(filePath);
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const hostTokens = (line) => {
    const trimmed = String(line).trim();
    if (!trimmed || trimmed.startsWith('#')) return null;
    const parts = trimmed.split(/\s+/);
    return parts.length >= 2 ? parts : null;
  };
  const alreadyMapped = lines.some((line) => {
    const parts = hostTokens(line);
    return Boolean(parts) && parts[0] === address
      && parts.slice(1).some((host) => host.toLowerCase() === name);
  });
  if (alreadyMapped) return { path: filePath, changed: false };

  let changed = false;
  const updated = lines.map((line) => {
    const parts = hostTokens(line);
    if (!parts || !parts.slice(1).some((host) => host.toLowerCase() === name)) return line;
    parts[0] = address;
    changed = true;
    return parts.join(' ');
  });
  let text = updated.join(eol);
  if (!changed) {
    if (text && !text.endsWith(eol)) text += eol;
    text += `${address} ${name}${eol}`;
  }
  await writeHostsFile(text, filePath);
  return { path: filePath, changed: true };
}

/* ------------------------------ 初始化默认探针站点 ------------------------------ */

const DEFAULT_PROBE_SITE_ID = 'site_localhost_probe';
const DEFAULT_PROBE_MARKER = 'default-site.json';

function defaultSiteMarker(rootDir) {
  return path.join(rootDir, 'config', DEFAULT_PROBE_MARKER);
}

// 探针页面模板独立放在 main/templates/php-probe.php，方便直接修改（打包时随 asar 一起分发）。
const PROBE_TEMPLATE = path.join(__dirname, 'templates', 'php-probe.php');

function phpProbePage() {
  if (!fs.existsSync(PROBE_TEMPLATE)) {
    throw new Error(`探针模板不存在：${PROBE_TEMPLATE}`);
  }
  return fs.readFileSync(PROBE_TEMPLATE, 'utf8');
}

function samePath(left, right) {
  return path.resolve(String(left || '')).toLowerCase() === path.resolve(String(right || '')).toLowerCase();
}

// 幂等：仅在首次初始化数据目录时创建一次；用户删除站点后不会在下次启动又冒出来。
function ensureDefaultSite(rootDir) {
  const marker = defaultSiteMarker(rootDir);
  const sites = configStore.readSites(rootDir);
  const probeRoot = path.join(rootDir, 'www', 'localhost');
  const indexPath = path.join(probeRoot, 'index.php');
  let site = sites.find((item) => item.id === DEFAULT_PROBE_SITE_ID) ||
    sites.find((item) => String(item.domain || '').toLowerCase() === 'localhost' && Number(item.port || 80) === 80);

  if (fs.existsSync(marker)) {
    return { created: false, site: site || null, indexCreated: false };
  }

  let created = false;
  let indexCreated = false;
  if (!site) {
    configStore.ensureDir(probeRoot);
    if (!fs.existsSync(indexPath)) {
      fs.writeFileSync(indexPath, phpProbePage(), 'utf8');
      indexCreated = true;
    }
    site = addSite(rootDir, {
      id: DEFAULT_PROBE_SITE_ID,
      name: '本地 PHP 探针',
      domain: 'localhost',
      port: 80,
      root: probeRoot,
      framework: 'php',
      notes: '初始化时自动创建，访问 http://localhost/ 查看 PHP 探针'
    });
    created = true;
  } else if (samePath(site.root, probeRoot) && !fs.existsSync(indexPath)) {
    configStore.ensureDir(probeRoot);
    fs.writeFileSync(indexPath, phpProbePage(), 'utf8');
    indexCreated = true;
  }

  fs.writeFileSync(marker, JSON.stringify({
    siteId: site.id,
    created,
    createdAt: new Date().toISOString()
  }, null, 2), 'utf8');
  return { created, site, indexCreated };
}

function toggleSite(rootDir, id) {
  const config = configStore.readConfig(rootDir);
  const sites = configStore.readSites(rootDir);
  const index = sites.findIndex((item) => item.id === id);
  if (index < 0) throw new Error('站点不存在');
  sites[index].enabled = !sites[index].enabled;
  writeSiteVhost(rootDir, config, sites[index]);
  configStore.writeSites(rootDir, sites);
  return sites[index];
}

function nginxBaseArgs(rootDir) {
  return ['-p', path.join(rootDir, 'nginx'), '-c', path.join(rootDir, 'nginx', 'nginx.conf')];
}

async function nginxAction(rootDir, action) {
  const config = configStore.readConfig(rootDir);
  const executable = config.nginx.executable || 'nginx';
  const args = nginxBaseArgs(rootDir);
  if (action === 'test') {
    const { stderr } = await runText(executable, [...args, '-t'], { cwd: rootDir, timeout: 15000 });
    return { message: stderr.trim() || '配置检查通过' };
  }
  if (action === 'reload') {
    await runText(executable, [...args, '-s', 'reload'], { cwd: rootDir, timeout: 15000 });
    return { message: 'Nginx 已重新加载' };
  }
  throw new Error('不支持的 Nginx 操作');
}

// 站点变更后重载 Nginx：正在运行时立即 reload，未运行则跳过（配置在下次启动时生效）。
// 重载失败不抛出，随操作结果一并返回给 UI 提示，避免回滚已保存的站点配置。
async function reloadNginxIfRunning(rootDir) {
  let probe;
  try {
    probe = await probeService(rootDir, 'nginx');
  } catch (error) {
    return { reloaded: false, skipped: true, message: `无法检测 Nginx 状态，已跳过重载：${error.message}` };
  }
  if (!probe.running) {
    return { reloaded: false, skipped: true, message: 'Nginx 未运行，配置将在下次启动时生效' };
  }
  try {
    await nginxAction(rootDir, 'reload');
    return { reloaded: true, skipped: false, message: 'Nginx 已自动重载' };
  } catch (error) {
    return { reloaded: false, skipped: false, message: `Nginx 重载失败：${error.message}` };
  }
}

/* ------------------------------ PHP ------------------------------ */

// PHP / MySQL 的可执行文件依赖 VC++ 2015-2022 运行库。
// 用户手动添加/导入的 PHP 目录、以及旧版本复制出来的工作目录 runtime 副本
// 可能不含这些 dll，在干净系统（未装 VC++ Redistributable）上会以 0xC0000135
// （STATUS_DLL_NOT_FOUND）启动失败。此处从内置母版补齐缺失的 dll。
const VC_RUNTIME_DLLS = ['MSVCP140.dll', 'VCRUNTIME140.dll', 'VCRUNTIME140_1.dll'];

function ensureVcRuntime(rootDir, executable) {
  if (process.platform !== 'win32' || !executable) return { copied: [], missingSource: false };
  const runtime = configStore.runtimeInfo(rootDir);
  const sourceDir = runtime.vcRuntimeDir;
  const targetDir = path.dirname(executable);
  const copied = [];
  let missingSource = false;
  for (const dll of VC_RUNTIME_DLLS) {
    const target = path.join(targetDir, dll);
    if (fs.existsSync(target)) continue; // 不覆盖已有的（可能更新的）运行库
    const source = path.join(sourceDir, dll);
    if (!fs.existsSync(source)) {
      missingSource = true;
      continue;
    }
    configStore.ensureDir(targetDir);
    fs.copyFileSync(source, target);
    copied.push(dll);
  }
  return { copied, missingSource };
}

function normalizeVersion(input, existing) {
  const version = {
    ...(existing || {}),
    ...input,
    id: existing?.id || input.id || uid('php'),
    name: String(input.name || existing?.name || '').trim(),
    phpPath: String(input.phpPath || existing?.phpPath || '').trim(),
    iniPath: String(input.iniPath || existing?.iniPath || '').trim()
  };
  if (!version.name) throw new Error('请填写版本名称');
  if (!version.phpPath) throw new Error('请填写 php 可执行文件路径');
  return version;
}

async function testPhp(rootDir, phpPath) {
  if (!phpPath) throw new Error('请填写 php 可执行文件路径');
  const { stdout } = await runText(phpPath, ['-v'], { cwd: rootDir, timeout: 15000 });
  return stdout.split('\n')[0];
}

function writePhpLauncher(rootDir, version) {
  const binDir = path.join(rootDir, 'php', 'bin');
  configStore.ensureDir(binDir);
  const phpPath = version.phpPath;
  // CLI 也必须使用界面生成的 ini，否则 php -m 会显示所有扩展都未启用。
  const iniArg = version.iniPath ? ` -c "${version.iniPath}"` : '';
  if (process.platform === 'win32') {
    const batch = `@echo off\r\n"${phpPath}"${iniArg} %*\r\n`;
    fs.writeFileSync(path.join(binDir, 'php.bat'), batch, 'utf8');
    fs.writeFileSync(path.join(binDir, 'php.cmd'), batch, 'utf8');
  } else {
    const script = `#!/bin/sh\nexec "${phpPath}"${iniArg} "$@"\n`;
    const file = path.join(binDir, 'php');
    fs.writeFileSync(file, script, 'utf8');
    fs.chmodSync(file, 0o755);
  }
  fs.writeFileSync(
    path.join(binDir, 'current.json'),
    JSON.stringify({ id: version.id, name: version.name, phpPath, iniPath: version.iniPath }, null, 2),
    'utf8'
  );
  return binDir;
}

async function addPhpVersion(rootDir, input) {
  const config = configStore.readConfig(rootDir);
  const version = normalizeVersion(input);
  if (config.php.versions.some((item) => item.name === version.name)) {
    throw new Error('该版本名称已存在');
  }
  config.php.versions.push(version);
  configStore.writeConfig(rootDir, config);
  ensureVcRuntime(rootDir, version.phpPath);
  if (!config.php.activeVersionId) {
    await setPhpVersion(rootDir, version.id);
  }
  return version;
}

/* ------------------------------ PHP 压缩包导入 ------------------------------ */

const PHP_DOWNLOAD_URL = 'https://windows.php.net/download/';

function escapePowerShell(value) {
  return String(value).replace(/'/g, "''");
}

// 优先用系统自带的 PowerShell Expand-Archive，失败时回退到 tar.exe（Win10 1803+ 内置 bsdtar）。
async function extractZipArchive(archivePath, targetDir) {
  configStore.ensureDir(targetDir);
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [];
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (fs.existsSync(powershell)) {
    const script = `Expand-Archive -LiteralPath '${escapePowerShell(archivePath)}' -DestinationPath '${escapePowerShell(targetDir)}' -Force -ErrorAction Stop`;
    candidates.push({
      label: 'PowerShell',
      command: powershell,
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]
    });
  }
  const tar = path.join(systemRoot, 'System32', 'tar.exe');
  if (fs.existsSync(tar)) {
    candidates.push({ label: 'tar', command: tar, args: ['-xf', archivePath, '-C', targetDir] });
  }

  let lastError = null;
  for (const candidate of candidates) {
    try {
      const result = await runCommand(candidate.command, candidate.args, {
        cwd: targetDir,
        timeout: 10 * 60 * 1000
      });
      if (result.code === 0) return candidate.label;
      const detail = result.stderr.toString('utf8').trim() || result.stdout.toString('utf8').trim();
      lastError = new Error(`${candidate.label} 解压失败：${detail || `退出码 ${result.code}`}`);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('系统未提供可用的 ZIP 解压工具（需要 PowerShell 或 tar.exe）');
}

// 官方 zip 通常带一层 php-x.y.z-Win32-vsXX-x64/ 目录，这里按路径深度找 php.exe。
function findPhpDirectory(root, maxDepth = 4) {
  const queue = [{ dir: root, depth: 0 }];
  const found = [];
  while (queue.length) {
    const { dir, depth } = queue.shift();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const names = new Set(entries.map((entry) => entry.name.toLowerCase()));
    if (names.has('php.exe') && names.has('php-cgi.exe')) found.push(dir);
    if (depth < maxDepth) {
      entries.filter((entry) => entry.isDirectory()).forEach((entry) => {
        queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
      });
    }
  }
  return found.sort((left, right) => left.length - right.length)[0] || '';
}

async function detectPhpBanner(phpPath) {
  const { stdout } = await runText(phpPath, ['-v'], {
    cwd: path.dirname(phpPath),
    timeout: 20000
  });
  const lines = stdout.replace(/\r/g, '').split('\n').map((line) => line.trim()).filter(Boolean);
  const banner = lines.find((line) => /^PHP\s/i.test(line)) || lines[0] || '';
  const matched = banner.match(/PHP\s+(\d+\.\d+\.\d+(?:[A-Za-z0-9_.-]*)?)/i);
  if (!matched) throw new Error(`无法识别 PHP 版本：${banner || 'php -v 无输出'}`);
  return { banner, version: matched[1] };
}

async function importPhpArchive(rootDir, archivePath, installRoot, onProgress) {
  // 进度统一为结构化数据：{ phase, message, percent }，供导入进度窗口分阶段展示。
  // 兼容旧的字符串调用方式。
  const report = (progress) => {
    if (typeof onProgress !== 'function') return;
    if (typeof progress === 'string') {
      onProgress({ message: progress });
      return;
    }
    onProgress(progress);
  };
  const file = String(archivePath || '').trim();
  if (!file) throw new Error('请选择 PHP 压缩包');
  if (!fs.existsSync(file)) throw new Error('压缩包不存在或已被移动');
  if (!/\.zip$/i.test(file)) throw new Error('仅支持导入 .zip 格式的 PHP 压缩包');
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size < 4) throw new Error('压缩包为空或无效');
  const handle = fs.openSync(file, 'r');
  const signature = Buffer.alloc(4);
  try {
    fs.readSync(handle, signature, 0, 4, 0);
  } finally {
    fs.closeSync(handle);
  }
  if (!['504b0304', '504b0506'].includes(signature.toString('hex'))) {
    throw new Error('文件格式不正确，请选择 PHP 官网下载的 .zip 压缩包');
  }

  report({ phase: 'verify', message: '压缩包校验通过', percent: 10 });
  const baseDir = installRoot || configStore.importedPhpDir(rootDir);
  configStore.ensureDir(baseDir);
  const tempDir = path.join(baseDir, `.import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);

  try {
    report({ phase: 'extract', message: '正在解压 PHP 压缩包…', percent: 25 });
    const method = await extractZipArchive(file, tempDir);

    report({ phase: 'detect', message: '正在识别 PHP 版本…', percent: 65 });
    const phpDir = findPhpDirectory(tempDir);
    if (!phpDir) {
      throw new Error('压缩包中未找到 php.exe 与 php-cgi.exe，请确认下载的是 PHP Windows 官方 Zip 包');
    }
    // 官方 PHP Zip 包不含 VC++ 运行库，识别版本前先补齐，否则干净系统上 php.exe 直接退出。
    const detectExe = path.join(phpDir, process.platform === 'win32' ? 'php.exe' : 'php');
    ensureVcRuntime(rootDir, detectExe);
    const { banner, version } = await detectPhpBanner(detectExe);

    const config = configStore.readConfig(rootDir);
    const alreadyImported = config.php.versions.find((item) =>
      item.source === 'imported' && (samePath(item.archivePath, file) || item.version === version)
    );
    if (alreadyImported) {
      throw new Error(`该 PHP 版本已导入：${alreadyImported.name}（如需更换请先删除旧版本）`);
    }

    report({ phase: 'install', message: '正在安装 PHP 并生成配置…', percent: 85 });
    const suffix = Math.random().toString(36).slice(2, 8);
    const targetDir = path.join(baseDir, `php-${version}-${suffix}`);
    if (fs.existsSync(targetDir)) throw new Error('目标目录已存在，请重试');
    fs.renameSync(phpDir, targetDir);

    const usedNames = new Set(config.php.versions.map((item) => item.name));
    let name = `PHP ${version}（导入）`;
    let serial = 2;
    while (usedNames.has(name)) name = `PHP ${version}（导入 ${serial++}）`;

    const executable = process.platform === 'win32' ? 'php.exe' : 'php';
    const imported = {
      id: `php-imported-${version}-${suffix}`,
      name,
      phpPath: path.join(targetDir, executable),
      phpCgiPath: path.join(targetDir, process.platform === 'win32' ? 'php-cgi.exe' : 'php-cgi'),
      iniPath: path.join(rootDir, 'php', `php-imported-${version}-${suffix}.ini`),
      phpDir: targetDir,
      source: 'imported',
      version,
      banner,
      archivePath: file
    };
    // 用压缩包自带的 php.ini-development 生成独立 ini；目录与路径均指向导入后的实际位置。
    configStore.preparePhpIni(imported, rootDir);
    await addPhpVersion(rootDir, imported);
    report({ phase: 'done', message: '导入完成', percent: 100 });
    return { version: imported, method, iniPath: imported.iniPath, phpDir: targetDir };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // 临时目录清理失败不影响导入结果，下次启动可再次清理。
    }
  }
}

async function removePhpVersion(rootDir, id) {
  const config = configStore.readConfig(rootDir);
  const version = config.php.versions.find((item) => item.id === id);
  if (!version) throw new Error('PHP 版本不存在');
  const wasActive = config.php.activeVersionId === id;
  config.php.versions = config.php.versions.filter((item) => item.id !== id);
  if (wasActive) config.php.activeVersionId = '';
  configStore.writeConfig(rootDir, config);
  if (wasActive && config.php.versions.length) {
    // 删除当前版本会自动切到第一个可用版本，同样需要让 PHP-CGI 跟随新版本重启。
    const switched = await setPhpVersion(rootDir, config.php.versions[0].id);
    return { id, restarted: switched.restarted, restartError: switched.restartError };
  }
  return { id };
}

// PHP-CGI 正在运行时先停后启，确保 fastcgi 9000 由新版本的 php-cgi.exe 提供。
// 未运行时保持用户当前状态，不主动拉起服务。
async function restartPhpServiceIfRunning(rootDir) {
  let before;
  try {
    before = await probeService(rootDir, 'php');
  } catch (error) {
    return { restarted: false, skipped: false, restartError: error.message || String(error) };
  }
  if (!before.running) return { restarted: false, skipped: true, restartError: '' };

  try {
    await stopService(rootDir, 'php');
    await startService(rootDir, 'php');
    // php-cgi 若端口绑定失败会立刻退出，等待一小段时间再确认进程仍存活。
    await sleep(400);
    const after = await probeService(rootDir, 'php');
    if (!after.running) throw new Error('PHP-CGI 启动后未保持运行，请检查 9000 端口是否被占用');
    return { restarted: true, skipped: false, restartError: '' };
  } catch (error) {
    return { restarted: false, skipped: false, restartError: error.message || String(error) };
  }
}

async function setPhpVersion(rootDir, id) {
  const config = configStore.readConfig(rootDir);
  const version = config.php.versions.find((item) => item.id === id);
  if (!version) throw new Error('PHP 版本不存在');
  config.php.activeVersionId = id;
  configStore.writeConfig(rootDir, config);
  // 切换到导入版本时再做一次 ini 自愈，修复旧版本导入时可能留下的注释扩展 / 错误 extension_dir。
  configStore.preparePhpIni(version, rootDir);
  const binDir = writePhpLauncher(rootDir, version);
  // 先写配置再重启：startService() 会按新的 activeVersionId 选择 php-cgi.exe。
  const restart = await restartPhpServiceIfRunning(rootDir);
  return { version, binDir, ...restart };
}

function phpCliInfo(rootDir) {
  const config = configStore.readConfig(rootDir);
  const version = config.php.versions.find((item) => item.id === config.php.activeVersionId);
  const binDir = path.join(rootDir, 'php', 'bin');
  const executable = process.platform === 'win32' ? 'php.bat' : 'php';
  return {
    version,
    binDir,
    executablePath: path.join(binDir, executable),
    pathTip: process.platform === 'win32'
      ? `set PATH=${binDir};%PATH%`
      : `export PATH="${binDir}:$PATH"`
  };
}

async function openPhpTerminal(rootDir) {
  const info = phpCliInfo(rootDir);
  const binDir = info.binDir;
  configStore.ensureDir(binDir);

  // 用户可能从未手动切换过版本，确保 php.bat / php.cmd 启动器存在
  if (info.version && !fs.existsSync(path.join(binDir, 'php.bat'))) {
    writePhpLauncher(rootDir, info.version);
  }

  if (process.platform === 'win32') {
    const batPath = path.join(binDir, 'php-cli.bat');
    const script = [
      '@echo off',
      `set "PATH=${binDir};%PATH%"`,
      `cd /d "${rootDir}"`,
      'title PHP CLI',
      'echo --------------------------------------------',
      `echo  PHP CLI ready - ${info.version?.name || 'PHP'}`,
      `echo  PATH: ${binDir}`,
      'echo  Type "exit" to close this window.',
      'echo --------------------------------------------',
      'echo.',
      'php -v',
      'echo.'
    ].join('\r\n') + '\r\n';
    fs.writeFileSync(batPath, script, 'utf8');

    // 必须通过 start 创建带独立控制台的新窗口：
    // 直接 spawn cmd /K + stdio:'ignore' 时 stdin 会变成 NUL，
    // /K 读到 EOF 后立即退出，表现为「窗口一闪而过」。
    const child = spawn(process.env.ComSpec || 'cmd.exe', [
      '/C', 'start', 'PHP CLI', 'cmd.exe', '/K', batPath
    ], {
      cwd: rootDir,
      env: { ...process.env, PATH: `${binDir};${process.env.PATH || ''}` },
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    child.unref();
    return { opened: true, binDir };
  }

  const shell = process.env.SHELL || '/bin/bash';
  const child = spawn(shell, ['-l'], {
    cwd: rootDir,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` },
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  });
  child.unref();
  return { opened: true, binDir };
}

function getPhpIni(rootDir) {
  const config = configStore.readConfig(rootDir);
  const version = config.php.versions.find((item) => item.id === config.php.activeVersionId);
  const fallback = path.join(rootDir, 'php', 'php.ini');
  const iniPath = version?.iniPath || fallback;
  return {
    path: iniPath,
    content: fs.existsSync(iniPath) ? fs.readFileSync(iniPath, 'utf8') : ''
  };
}

function savePhpIni(rootDir, content, targetPath) {
  const config = configStore.readConfig(rootDir);
  const version = config.php.versions.find((item) => item.id === config.php.activeVersionId);
  const iniPath = targetPath || version?.iniPath || path.join(rootDir, 'php', 'php.ini');
  configStore.ensureDir(path.dirname(iniPath));
  fs.writeFileSync(iniPath, content, 'utf8');
  return { path: iniPath };
}

/* ------------------------------ PHP 常用扩展 ------------------------------ */

const PHP_EXTENSION_CATALOG = [
  { id: 'mysqli', label: 'MySQLi', description: '连接 MySQL 数据库，面向对象与过程式 API', group: '数据库' },
  { id: 'pdo_mysql', label: 'PDO MySQL', description: 'PDO 的 MySQL 驱动，推荐用于新项目', group: '数据库' },
  { id: 'pdo_sqlite', label: 'PDO SQLite', description: 'PDO 的 SQLite 驱动', group: '数据库' },
  { id: 'sqlite3', label: 'SQLite3', description: 'SQLite3 原生接口', group: '数据库' },
  { id: 'mbstring', label: '多字节字符串', description: '中文等 UTF-8 字符串处理，许多框架依赖', group: '文本' },
  { id: 'intl', label: '国际化', description: '日期、数字、货币格式化与排序', group: '文本' },
  { id: 'gettext', label: 'Gettext', description: '多语言翻译支持', group: '文本' },
  { id: 'curl', label: 'cURL', description: 'HTTP / HTTPS 请求与接口调用', group: '网络' },
  { id: 'openssl', label: 'OpenSSL', description: 'HTTPS、加密与证书相关功能', group: '网络' },
  { id: 'sockets', label: 'Sockets', description: '底层 TCP / UDP 套接字通信', group: '网络' },
  { id: 'soap', label: 'SOAP', description: 'SOAP Web Service 客户端与服务端', group: '网络' },
  { id: 'ftp', label: 'FTP', description: 'FTP 文件传输', group: '网络' },
  { id: 'gd', label: 'GD', description: '图片处理、验证码与缩略图', group: '图像' },
  { id: 'exif', label: 'EXIF', description: '读取图片元数据，依赖 mbstring', group: '图像' },
  { id: 'zip', label: 'Zip', description: '创建与解压 ZIP 压缩包', group: '文件' },
  { id: 'fileinfo', label: 'Fileinfo', description: '检测文件类型与 MIME', group: '文件' },
  { id: 'bcmath', label: 'BCMath', description: '任意精度数学计算', group: '常用' },
  { id: 'opcache', label: 'OPcache', description: '字节码缓存，显著提升 PHP 性能', group: '常用', directive: 'zend_extension' },
  { id: 'redis', label: 'Redis', description: 'Redis 客户端扩展（内置 6.3.0）', group: '常用' }
];

function phpExtensionDirective(item) {
  return item.directive || 'extension';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phpExtensionPattern(item) {
  const directive = phpExtensionDirective(item);
  const name = escapeRegExp(item.id);
  return new RegExp(`^\\s*(;?)${directive}\\s*=\\s*["']?(?:php_)?${name}(?:\\.dll)?["']?(?:\\s*;.*)?$`, 'i');
}

function activePhpVersion(rootDir) {
  const config = configStore.readConfig(rootDir);
  const version = config.php.versions.find((item) => item.id === config.php.activeVersionId) ||
    config.php.versions[0];
  if (!version) throw new Error('请先配置 PHP 版本');
  return version;
}

function activePhpIniPath(rootDir, version) {
  const iniPath = version.iniPath || path.join(rootDir, 'php', 'php.ini');
  configStore.ensureDir(path.dirname(iniPath));
  if (!fs.existsSync(iniPath)) fs.writeFileSync(iniPath, '; php.ini\n', 'utf8');
  return iniPath;
}

function phpExtensionDir(version) {
  if (!version?.phpPath) return '';
  const dir = path.join(path.dirname(version.phpPath), 'ext');
  return fs.existsSync(dir) ? dir : '';
}

function phpExtensionDll(version, id) {
  const dir = phpExtensionDir(version);
  return dir ? path.join(dir, `php_${id}.dll`) : '';
}

function phpExtensions(rootDir) {
  const version = activePhpVersion(rootDir);
  const iniPath = activePhpIniPath(rootDir, version);
  const lines = fs.readFileSync(iniPath, 'utf8').split(/\r?\n/);
  return PHP_EXTENSION_CATALOG.map((item) => {
    const pattern = phpExtensionPattern(item);
    const match = lines.map((line) => line.match(pattern)).find(Boolean);
    const dll = phpExtensionDll(version, item.id);
    return {
      ...item,
      directive: phpExtensionDirective(item),
      enabled: Boolean(match && !match[1]),
      available: Boolean(dll) && fs.existsSync(dll)
    };
  });
}

async function setPhpExtension(rootDir, id, enabled) {
  const item = PHP_EXTENSION_CATALOG.find((entry) => entry.id === id);
  if (!item) throw new Error('不支持的扩展');
  const version = activePhpVersion(rootDir);
  const dll = phpExtensionDll(version, id);
  if (!dll || !fs.existsSync(dll)) {
    throw new Error(`当前 PHP 未提供 ${item.label} 扩展，请检查 ext 目录`);
  }

  const iniPath = activePhpIniPath(rootDir, version);
  const content = fs.readFileSync(iniPath, 'utf8');
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const pattern = phpExtensionPattern(item);
  const directive = phpExtensionDirective(item);
  let firstIndex = -1;
  let matched = false;

  lines.forEach((line, index) => {
    if (!pattern.test(line)) return;
    matched = true;
    if (firstIndex < 0) firstIndex = index;
    // 重复配置只保留第一条生效，其余统一注释掉，避免误判。
    lines[index] = `${enabled && index === firstIndex ? '' : ';'}${directive}=${id}`;
  });

  if (!matched) {
    let insertAt = -1;
    lines.forEach((line, index) => {
      if (/^\s*;?(?:zend_)?extension\s*=/.test(line)) insertAt = index;
    });
    if (insertAt >= 0) lines.splice(insertAt + 1, 0, `${directive}=${id}`);
    else lines.push(`${directive}=${id}`);
  }
  fs.writeFileSync(iniPath, lines.join(newline), 'utf8');

  // PHP-CGI 正在运行时必须重启，否则探针与站点仍用旧配置。
  const restart = await restartPhpServiceIfRunning(rootDir);
  return { id, enabled: Boolean(enabled), iniPath, ...restart };
}

/* ------------------------------ 内置服务控制 ------------------------------ */

function servicePidFile(rootDir, name) {
  return path.join(rootDir, 'logs', `${name}.pid`);
}

function readServicePid(rootDir, name) {
  const file = servicePidFile(rootDir, name);
  if (!fs.existsSync(file)) return null;
  const value = Number(fs.readFileSync(file, 'utf8').trim());
  return Number.isFinite(value) && value > 0 ? value : null;
}

function writeServicePid(rootDir, name, pid) {
  fs.writeFileSync(servicePidFile(rootDir, name), String(pid), 'utf8');
}

function removeServicePid(rootDir, name) {
  const file = servicePidFile(rootDir, name);
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function startDetached(command, args, options = {}) {
  // Windows 下 detached 会创建新控制台（Windows Terminal 会弹出窗口），
  // 改用 windowsHide + unref，既隐藏窗口又不阻塞父进程退出。
  const child = spawn(command, args, {
    cwd: options.cwd || process.cwd(),
    env: { ...process.env, ...(options.env || {}) },
    stdio: 'ignore',
    windowsHide: true
  });
  child.unref();
  return child.pid;
}

function requireBundled(command, label) {
  if (!command || command === label) {
    throw new Error(`未找到内置 ${label}，请检查 runtime 目录是否完整`);
  }
  return command;
}

function phpCgiExecutable(version) {
  if (!version?.phpPath) return '';
  const name = process.platform === 'win32' ? 'php-cgi.exe' : 'php-cgi';
  const besidePhp = path.join(path.dirname(version.phpPath), name);
  if (fs.existsSync(besidePhp)) return besidePhp;
  return version.phpCgiPath || '';
}

// MySQL 数据目录是否已完成初始化，与 ensureMysqlInitialized 的判断保持一致。
// 仅作只读探测，不创建目录，避免查询服务状态时意外触发初始化。
function isMysqlInitialized(rootDir) {
  return fs.existsSync(path.join(rootDir, 'mysql', 'data', 'mysql'));
}

async function ensureMysqlInitialized(rootDir, runtime) {
  const dataDir = path.join(rootDir, 'mysql', 'data');
  configStore.ensureDir(dataDir);
  if (isMysqlInitialized(rootDir)) return;
  const server = requireBundled(runtime.mysql.serverExecutable, 'mysqld');
  await runText(server, [
    '--no-defaults',
    '--initialize-insecure',
    `--basedir=${runtime.mysql.root}`,
    `--datadir=${dataDir}`,
    '--console'
  ], { cwd: rootDir, timeout: 3 * 60 * 1000 });
}

async function startService(rootDir, name) {
  const config = configStore.readConfig(rootDir);
  const runtime = configStore.runtimeInfo(rootDir);

  if (name === 'php') {
    const version = config.php.versions.find((item) => item.id === config.php.activeVersionId) ||
      config.php.versions[0];
    const executable = requireBundled(phpCgiExecutable(version), 'php-cgi');
    ensureVcRuntime(rootDir, executable);
    const args = ['-b', '127.0.0.1:9000'];
    if (version?.iniPath && fs.existsSync(version.iniPath)) args.push('-c', version.iniPath);
    const pid = startDetached(executable, args, { cwd: rootDir });
    writeServicePid(rootDir, name, pid);
    return { name, running: true, pid };
  }

  if (name === 'nginx') {
    const executable = requireBundled(config.nginx.executable || runtime.nginx.executable, 'nginx');
    const pid = startDetached(executable, [
      ...nginxBaseArgs(rootDir),
      '-g',
      'daemon off;'
    ], { cwd: rootDir });
    writeServicePid(rootDir, name, pid);
    return { name, running: true, pid };
  }

  if (name === 'mysql') {
    // 旧版工作目录 runtime 副本可能缺 VC++ 运行库，初始化与启动前都要补齐。
    const executable = requireBundled(runtime.mysql.serverExecutable, 'mysqld');
    ensureVcRuntime(rootDir, executable);
    await ensureMysqlInitialized(rootDir, runtime);
    const dataDir = path.join(rootDir, 'mysql', 'data');
    const pid = startDetached(executable, [
      `--basedir=${runtime.mysql.root}`,
      `--datadir=${dataDir}`,
      `--port=${config.mysql.port || 3306}`,
      '--bind-address=127.0.0.1',
      `--socket=${path.join(rootDir, 'mysql', 'mysql.sock')}`,
      `--pid-file=${path.join(rootDir, 'mysql', 'mysql.pid')}`,
      `--log-error=${path.join(rootDir, 'logs', 'mysql-error.log')}`,
      '--character-set-server=utf8mb4',
      '--console'
    ], { cwd: path.join(rootDir, 'mysql') });
    writeServicePid(rootDir, name, pid);
    return { name, running: true, pid };
  }

  if (name === 'redis') {
    const executable = requireBundled(runtime.redis.serverExecutable, 'redis-server');
    configStore.ensureDir(path.join(rootDir, 'redis'));
    // 端口可能被 Windows 动态端口保留机制占用（bind: Permission denied），
    // 启动前先探测；若需切换则同步写回配置与 redis.conf，保证客户端能连上。
    const selected = await pickRedisPort(config.redis);
    if (selected.changed) {
      configStore.updateConfig(rootDir, { redis: { port: selected.port } });
    }
    // 始终用最终端口重写 conf：覆盖用户手动改过配置端口、但 conf 仍是旧端口的情况。
    configStore.writeRedisConf(rootDir, selected.port);
    const pid = startDetached(executable, ['redis.conf'], { cwd: path.join(rootDir, 'redis') });
    writeServicePid(rootDir, name, pid);
    return {
      name,
      running: true,
      pid,
      port: selected.port,
      portChanged: selected.changed,
      previousPort: selected.changed ? Number(config.redis.port) || 6379 : undefined
    };
  }

  throw new Error('不支持的内置服务');
}

async function stopService(rootDir, name) {
  const config = configStore.readConfig(rootDir);
  const runtime = configStore.runtimeInfo(rootDir);

  if (name === 'php') {
    const pid = readServicePid(rootDir, name);
    if (pid && isPidAlive(pid)) {
      try {
        process.kill(pid);
      } catch {
        // 进程可能刚好退出，下面统一按 PID 存活状态判断。
      }
      for (let i = 0; i < 10 && isPidAlive(pid); i += 1) await sleep(100);
      if (isPidAlive(pid)) throw new Error('PHP-CGI 停止失败，请手动结束进程');
    }
    removeServicePid(rootDir, name);
    return { name, running: false };
  }

  if (name === 'nginx') {
    const executable = requireBundled(config.nginx.executable || runtime.nginx.executable, 'nginx');
    try {
      await runText(executable, [...nginxBaseArgs(rootDir), '-s', 'quit'], { cwd: rootDir, timeout: 15000 });
    } catch (error) {
      const pid = readServicePid(rootDir, name);
      if (pid && isPidAlive(pid)) throw error;
    }
    removeServicePid(rootDir, name);
    return { name, running: false };
  }

  if (name === 'mysql') {
    const executable = requireBundled(runtime.mysql.adminExecutable, 'mysqladmin');
    try {
      await runText(executable, [
        '-h', String(config.mysql.host || '127.0.0.1'),
        '-P', String(config.mysql.port || 3306),
        '-u', String(config.mysql.user || 'root'),
        'shutdown'
      ], { env: mysqlEnv(config.mysql), cwd: rootDir, timeout: 20000 });
    } catch (error) {
      const pid = readServicePid(rootDir, name);
      if (pid && isPidAlive(pid)) throw error;
    }
    removeServicePid(rootDir, name);
    return { name, running: false };
  }

  if (name === 'redis') {
    const executable = redisCliExecutable(config.redis, rootDir);
    try {
      await runText(executable, [
        '-h', String(config.redis.host || '127.0.0.1'),
        '-p', String(config.redis.port || 6379),
        'SHUTDOWN'
      ], { env: redisEnv(config.redis), cwd: rootDir, timeout: 15000 });
    } catch (error) {
      const pid = readServicePid(rootDir, name);
      if (pid && isPidAlive(pid)) throw error;
    }
    removeServicePid(rootDir, name);
    return { name, running: false };
  }

  throw new Error('不支持的内置服务');
}

async function probeService(rootDir, name) {
  const config = configStore.readConfig(rootDir);
  const pid = readServicePid(rootDir, name);
  if (pid && isPidAlive(pid)) return { running: true, pid };

  if (name === 'mysql') {
    const executable = config.mysql.executable || 'mysql';
    try {
      const result = await runText(executable, [
        '-h', String(config.mysql.host || '127.0.0.1'),
        '-P', String(config.mysql.port || 3306),
        '-u', String(config.mysql.user || 'root'),
        '--execute', 'SELECT 1'
      ], { env: mysqlEnv(config.mysql), cwd: rootDir, timeout: 5000 });
      if (result.code === 0) return { running: true, pid: null, external: true };
    } catch {
      return { running: false, pid: null };
    }
  }

  if (name === 'redis') {
    const executable = redisCliExecutable(config.redis, rootDir);
    try {
      const output = await runText(executable, [
        '-h', String(config.redis.host || '127.0.0.1'),
        '-p', String(config.redis.port || 6379),
        'PING'
      ], { env: redisEnv(config.redis), cwd: rootDir, timeout: 5000 });
      if (output.stdout.trim().toUpperCase().includes('PONG')) return { running: true, pid: null, external: true };
    } catch {
      return { running: false, pid: null };
    }
  }

  return { running: false, pid: null };
}

// 手工启动 / 停止后确认实际状态：IPC 不再在「进程刚拉起」时就返回成功。
// 启动后 PID 存活或可连通即算完成；停止后必须探测不到运行实例才算完成。
async function waitForServiceState(rootDir, name, expectedRunning, timeout = 5000) {
  const labels = { php: 'PHP-CGI', nginx: 'Nginx', mysql: 'MySQL', redis: 'Redis' };
  const label = labels[name] || name;
  const deadline = Date.now() + timeout;
  for (;;) {
    const status = await probeService(rootDir, name);
    if (Boolean(status.running) === Boolean(expectedRunning)) return status;
    if (Date.now() >= deadline) break;
    await sleep(200);
  }
  throw new Error(`${label} ${expectedRunning ? '启动' : '停止'}后状态未确认，请稍后刷新或查看运行日志`);
}

async function serviceStatuses(rootDir) {
  const runtime = configStore.runtimeInfo(rootDir);
  const config = configStore.readConfig(rootDir);
  const [nginx, mysql, php, redis] = await Promise.all([
    probeService(rootDir, 'nginx'),
    probeService(rootDir, 'mysql'),
    probeService(rootDir, 'php'),
    probeService(rootDir, 'redis')
  ]);
  return {
    nginx: { ...nginx, name: 'Nginx', version: runtime.nginx.version, executable: runtime.nginx.executable },
    mysql: {
      ...mysql,
      name: 'MySQL',
      version: runtime.mysql.version,
      executable: runtime.mysql.executable,
      initialized: isMysqlInitialized(rootDir)
    },
    php: {
      ...php,
      name: 'PHP-CGI',
      version: runtime.php.map((item) => item.version).join(' / '),
      executable: phpCgiExecutable(config.php.versions.find((item) => item.id === config.php.activeVersionId) ||
        config.php.versions[0]),
      versions: config.php.versions.length
    },
    redis: { ...redis, name: 'Redis', version: runtime.redis.version, executable: runtime.redis.executable }
  };
}

/* ------------------------------ 启动时自动拉起服务 ------------------------------ */

const AUTO_START_ORDER = ['php', 'nginx', 'mysql', 'redis'];
const AUTO_START_LABELS = { php: 'PHP-CGI', nginx: 'Nginx', mysql: 'MySQL', redis: 'Redis' };
let autoStartPromise = null;
// 供界面读取的自动启动进度：每个服务在启动期间为 'starting'，结束后为结果状态。
let autoStartStatus = { active: false, services: {} };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setAutoStartState(name, state) {
  autoStartStatus.services = { ...autoStartStatus.services, [name]: state };
}

async function runAutoStart(rootDir) {
  const config = configStore.readConfig(rootDir);
  if (config.autoStartServices === false) {
    return { skipped: true, results: [] };
  }

  autoStartStatus = { active: true, services: {} };
  AUTO_START_ORDER.forEach((name) => setAutoStartState(name, 'pending'));
  const results = [];
  try {
    for (const name of AUTO_START_ORDER) {
      const label = AUTO_START_LABELS[name];
      try {
        const status = await probeService(rootDir, name);
        if (status.running) {
          setAutoStartState(name, 'already');
          results.push({ name, label, status: 'already', pid: status.pid || null, external: Boolean(status.external) });
          continue;
        }
        setAutoStartState(name, 'starting');
        const started = await startService(rootDir, name);
        // 端口被占用或配置有误时，子进程会立即退出；这里确认它真的存活下来。
        await sleep(500);
        if (!isPidAlive(started.pid)) {
          removeServicePid(rootDir, name);
          throw new Error('进程启动后立即退出，请检查端口占用或运行日志');
        }
        setAutoStartState(name, 'started');
        results.push({
          name,
          label,
          status: 'started',
          pid: started.pid,
          ...(started.portChanged
            ? { portChanged: true, port: started.port, previousPort: started.previousPort }
            : {})
        });
      } catch (error) {
        setAutoStartState(name, 'failed');
        results.push({ name, label, status: 'failed', error: error?.message || String(error) });
      }
    }
  } finally {
    autoStartStatus = { ...autoStartStatus, active: false };
  }
  return { skipped: false, results };
}

// 主进程启动阶段与渲染进程进入应用时都会调用，这里保证同一进程内只执行一次。
function autoStartAll(rootDir) {
  if (!rootDir) return Promise.resolve({ skipped: true, results: [] });
  if (!autoStartPromise) autoStartPromise = runAutoStart(rootDir);
  return autoStartPromise;
}

function getAutoStartStatus() {
  return { active: autoStartStatus.active, services: { ...autoStartStatus.services } };
}

// 切换工作目录后重置自动启动状态，使新目录的服务可以重新自动启动。
function resetAutoStart() {
  autoStartPromise = null;
  autoStartStatus = { active: false, services: {} };
}

// 退出前按逆序停止所有正在运行的内置服务（含外部实例），避免残留进程占用端口。
// onProgress 用于把每个服务的停止进度推给界面，便于在关窗前展示。
async function stopAllServices(rootDir, onProgress = () => {}) {
  if (!rootDir) return { results: [] };
  // 若自动启动仍在进行，等待它结束，避免与停止动作竞争。
  if (autoStartPromise) await autoStartPromise.catch(() => {});
  const names = [...AUTO_START_ORDER].reverse();
  const results = [];
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const label = AUTO_START_LABELS[name];
    const report = (payload) => {
      try { onProgress({ name, label, index: index + 1, total: names.length, ...payload }); } catch { /* 忽略回调异常 */ }
    };
    report({ state: 'stopping' });
    try {
      const status = await probeService(rootDir, name);
      if (!status.running) {
        results.push({ name, label, status: 'skipped' });
        report({ state: 'done', status: 'skipped' });
        continue;
      }
      await stopService(rootDir, name);
      // 停止命令返回后再探测一次，确认进程真的退出。
      await sleep(300);
      const after = await probeService(rootDir, name);
      if (after.running) throw new Error('服务仍在运行');
      results.push({ name, label, status: 'stopped' });
      report({ state: 'done', status: 'stopped' });
    } catch (error) {
      const message = error?.message || String(error);
      results.push({ name, label, status: 'failed', error: message });
      report({ state: 'done', status: 'failed', error: message });
    }
  }
  return { results };
}

/* ------------------------------ 概览与工具 ------------------------------ */

async function getStats(rootDir) {
  const config = configStore.readConfig(rootDir);
  const tasks = [
    Promise.resolve({ key: 'sites', value: configStore.readSites(rootDir).length }),
    listDatabases(rootDir)
      .then((items) => ({ key: 'mysql', value: items.length }))
      .catch((error) => ({ key: 'mysql', value: null, error: error.message })),
    Promise.resolve({ key: 'php', value: config.php.versions.length }),
    redisStats(rootDir)
      .then((data) => ({ key: 'redis', value: data.keys }))
      .catch((error) => ({ key: 'redis', value: null, error: error.message }))
  ];
  const results = await Promise.all(tasks);
  return results.reduce((acc, item) => {
    acc[item.key] = item;
    return acc;
  }, {});
}

module.exports = {
  uid,
  runCommand,
  runText,
  parseBatchTable,
  FRAMEWORKS,
  generateVhost,
  mysqlExecute,
  mysqlQuery,
  mysqlQueryPage,
  listDatabases,
  listTables,
  describeTable,
  importSql,
  exportSql,
  backupDatabase,
  redisCommand,
  redisKeys,
  redisKeyDetail,
  redisStats,
  redisSet,
  listSites,
  addSite,
  updateSite,
  deleteSite,
  toggleSite,
  regenerateVhosts,
  ensureDefaultSite,
  readHostsFile,
  writeHostsFile,
  addHostsDomain,
  nginxAction,
  reloadNginxIfRunning,
  PHP_DOWNLOAD_URL,
  testPhp,
  addPhpVersion,
  importPhpArchive,
  removePhpVersion,
  setPhpVersion,
  phpCliInfo,
  openPhpTerminal,
  getPhpIni,
  savePhpIni,
  phpExtensions,
  setPhpExtension,
  startService,
  stopService,
  isMysqlInitialized,
  serviceStatuses,
  waitForServiceState,
  autoStartAll,
  getAutoStartStatus,
  resetAutoStart,
  stopAllServices,
  getStats
};

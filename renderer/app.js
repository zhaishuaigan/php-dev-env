const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const state = {
  bootstrap: null,
  config: null,
  currentView: 'dashboard',
  windowMaximized: false,
  frameworks: {},
  sites: [],
  mysql: {
    databases: [],
    tablesByDb: {},      // { [dbName]: string[] } 每个数据库的表列表，展开时按需加载
    expandedDbs: {},     // { [dbName]: true } 树中已展开的数据库
    tables: [],          // 兼容旧代码：当前选中库的表列表
    selectedDb: '',
    selectedTable: '',
    result: null,        // 当前查询结果：{ columns, rows, sql, database, table, primaryKeys, sort, page, pageSize, total }
    querying: false,     // 是否正在执行查询（排序/翻页期间禁用重复请求）
    tableSchemas: {}     // { [database.table]: { primaryKeys: string[] } } 主键缓存
  },
  redis: {
    keys: [],
    selectedKey: ''
  },
  services: {},
  // 服务的临时状态：'starting' / 'stopping'，用于卡片显示"启动中/停止中"并禁用开关。
  servicePending: {}
};

const SERVICE_LABELS = { php: 'PHP-CGI', nginx: 'Nginx', mysql: 'MySQL', redis: 'Redis' };

const VIEW_TITLES = {
  dashboard: ['总览', '查看各模块状态与数据概况'],
  sites: ['网站管理', '站点与 Nginx 虚拟主机配置'],
  mysql: ['MySQL 管理', '数据库、数据表、SQL 与导入导出'],
  php: ['PHP 管理', '版本、配置与 CLI 切换'],
  redis: ['Redis 管理', '键值搜索、查看与统计']
};

async function call(channel, payload) {
  const response = await window.stackdesk.call(channel, payload);
  if (!response.ok) throw new Error(response.error || '请求失败');
  return response.data;
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formValue(form, name) {
  const element = form.elements[name];
  return element ? String(element.value ?? '').trim() : '';
}

function checked(form, name) {
  const element = form.elements[name];
  return Boolean(element && element.checked);
}

function toast(message, type = 'info') {
  const host = $('#toast-host');
  const item = document.createElement('div');
  item.className = `toast ${type === 'error' ? 'error' : ''}`;
  item.textContent = message;
  host.appendChild(item);
  setTimeout(() => item.remove(), 4200);
}

function setStatus(selector, text, isError = false) {
  const element = $(selector);
  if (!element) return;
  element.textContent = text;
  element.classList.toggle('error-text', isError);
}

// 首启 / 切换目录时展示内置环境的解压进度（挂在 body 下，避免弹窗重建时被覆盖）。
function bindRuntimeProgress() {
  window.stackdesk.onRuntimeProgress((progress) => {
    let hint = $('#runtime-progress');
    if (!hint) {
      hint = document.createElement('div');
      hint.id = 'runtime-progress';
      hint.className = 'runtime-progress hidden';
      document.body.appendChild(hint);
    }
    if (!progress || progress.phase === 'done') {
      hint.classList.add('hidden');
      return;
    }
    hint.classList.remove('hidden');
    hint.textContent = progress.message || `正在解压内置环境 ${progress.percent || 0}%`;
  });
}

// 关闭程序时展示停服进度遮罩：等所有服务停止后主进程才会真正关闭窗口。
function bindShutdown() {
  const serviceState = new Map();
  window.stackdesk.onShutdown((payload = {}) => {
    let overlay = $('#shutdown-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'shutdown-overlay';
      overlay.className = 'shutdown-overlay hidden';
      overlay.innerHTML = `
        <div class="shutdown-card">
          <div class="shutdown-spinner"></div>
          <h2>正在停止服务</h2>
          <p class="muted">正在安全关闭内置服务，全部停止后将自动退出，请勿强制关闭窗口。</p>
          <div id="shutdown-list" class="shutdown-list"></div>
        </div>`;
      document.body.appendChild(overlay);
    }
    if (payload.phase === 'start') {
      serviceState.clear();
      overlay.classList.remove('hidden');
      renderShutdownList(serviceState);
      return;
    }
    if (payload.phase === 'progress') {
      // state='stopping' 时 status 为空，先标记为停止中；state='done' 用具体结果。
      serviceState.set(payload.name, {
        label: payload.label,
        status: payload.state === 'stopping' ? 'stopping' : (payload.status || 'stopped'),
        error: payload.error || ''
      });
      renderShutdownList(serviceState);
      return;
    }
    if (payload.phase === 'done') {
      const list = $('#shutdown-list');
      if (list) list.innerHTML = '<div class="shutdown-finished">所有服务已停止，正在退出…</div>';
    }
  });
}

function renderShutdownList(serviceState) {
  const list = $('#shutdown-list');
  if (!list) return;
  const labels = { stopping: '停止中…', stopped: '已停止', skipped: '未运行', failed: '停止失败' };
  list.innerHTML = Array.from(serviceState.entries()).map(([name, item]) => {
    const text = item.status === 'failed' && item.error ? `${labels.failed}（${esc(item.error)}）` : (labels[item.status] || '处理中…');
    return `<div class="shutdown-item ${esc(item.status || '')}"><span class="shutdown-name">${esc(item.label || name)}</span><span class="shutdown-status">${text}</span></div>`;
  }).join('');
}

/* ------------------------------ 启动中遮罩 ------------------------------ */

const STARTUP_SERVICE_ORDER = [
  ['php', 'PHP-CGI'],
  ['nginx', 'Nginx'],
  ['mysql', 'MySQL'],
  ['redis', 'Redis']
];

// 自动拉起服务期间显示全屏遮罩，覆盖整个界面禁止操作；全部就绪后隐藏。
function showStartupOverlay() {
  let overlay = $('#startup-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'startup-overlay';
    overlay.className = 'startup-overlay';
    overlay.innerHTML = `
      <div class="startup-card">
        <div class="startup-spinner"></div>
        <h2>正在启动服务</h2>
        <p class="muted">正在依次拉起内置服务，全部就绪后即可使用，请稍候。首次启动 MySQL 可能需要几十秒。</p>
        <div id="startup-list" class="startup-list"></div>
      </div>`;
    document.body.appendChild(overlay);
  }
  overlay.classList.remove('hidden');
  renderStartupList({});
}

function hideStartupOverlay() {
  const overlay = $('#startup-overlay');
  if (overlay) overlay.classList.add('hidden');
}

function renderStartupList(services) {
  const list = $('#startup-list');
  if (!list) return;
  const labels = {
    pending: '等待中…',
    starting: '启动中…',
    already: '已在运行',
    started: '已启动',
    failed: '启动失败'
  };
  list.innerHTML = STARTUP_SERVICE_ORDER.map(([name, label]) => {
    const status = services[name] || 'pending';
    return `<div class="startup-item ${esc(status)}"><span class="startup-name">${esc(label)}</span><span class="startup-status">${labels[status] || '处理中…'}</span></div>`;
  }).join('');
}

// 站点变更后，根据 Nginx 自动重载结果给出提示；Nginx 未运行（跳过）时保持安静。
function notifyNginxReload(reload) {
  if (!reload || reload.skipped) return;
  if (reload.reloaded) toast(reload.message || 'Nginx 已自动重载');
  else toast(reload.message || 'Nginx 重载失败', 'error');
}

function showModal({ title, body, submitText = '保存', wide = false, onConfirm, onReady }) {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-card ${wide ? 'wide' : ''}">
          <div class="modal-head">
            <h2>${esc(title)}</h2>
            <button class="modal-close" type="button" aria-label="关闭">×</button>
          </div>
          <form class="modal-form">
            <div class="modal-body">${body}</div>
            <div class="modal-foot">
              <button class="btn btn-ghost cancel-btn" type="button">取消</button>
              <button class="btn btn-primary submit-btn" type="submit">${esc(submitText)}</button>
            </div>
          </form>
        </div>
      </div>
    `;

    const form = $('.modal-form', root);
    const submit = $('.submit-btn', root);
    let done = false;

    const close = (value) => {
      if (done) return;
      done = true;
      root.innerHTML = '';
      resolve(value);
    };

    $('.modal-close', root).addEventListener('click', () => close(false));
    $('.cancel-btn', root).addEventListener('click', () => close(false));
    // 点击遮罩不关闭弹窗，避免误触丢失未提交内容；只能通过右上角 × 或取消按钮关闭。

    // 弹窗中带 data-pick-dir 的按钮：调用系统目录选择框并回填到同名输入框。
    form.addEventListener('click', async (event) => {
      const button = event.target.closest('button[data-pick-dir]');
      if (!button) return;
      const input = form.elements[button.dataset.pickDir];
      if (!input) return;
      try {
        const dir = await call('app:selectDirectory', {
          title: button.dataset.pickTitle || '选择目录',
          defaultPath: input.value || undefined
        });
        if (dir) input.value = dir;
      } catch (error) {
        toast(error.message || String(error), 'error');
      }
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      submit.disabled = true;
      submit.textContent = '处理中...';
      try {
        const result = await onConfirm(form, close);
        if (result !== false) close(result);
      } catch (error) {
        toast(error.message || String(error), 'error');
      } finally {
        if (!done) {
          submit.disabled = false;
          submit.textContent = submitText;
        }
      }
    });

    // 可选钩子：弹窗 DOM 与事件就绪后调用，供动态表单（如可视化建表）绑定行增删等事件。
    if (typeof onReady === 'function') onReady(form, root);
  });
}

function confirmAction(title, message, submitText = '确认') {
  return showModal({
    title,
    body: `<p class="muted" style="line-height:1.8;margin:0">${esc(message)}</p>`,
    submitText,
    onConfirm: () => true
  });
}

function field(name, label, value = '', type = 'text', extra = '') {
  return `<label class="field"><span>${esc(label)}</span><input name="${esc(name)}" type="${type}" value="${esc(value)}" ${extra} /></label>`;
}

function applyTheme(theme) {
  const active = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = active;
  $('#theme-btn').textContent = active === 'dark' ? '切换主题 · 白' : '切换主题 · 黑';
}

function updateMaximizeButtons() {
  $$('.maximize-glyph').forEach((button) => {
    button.textContent = state.windowMaximized ? '▧' : '□';
    button.title = state.windowMaximized ? '还原窗口' : '最大化窗口';
  });
}

function bindWindowEvents() {
  $$('[data-window-action]').forEach((button) => {
    button.addEventListener('click', async () => {
      try {
        await call('window:action', { action: button.dataset.windowAction });
      } catch (error) {
        toast(error.message, 'error');
      }
    });
  });

  window.stackdesk.onWindowMaximized((value) => {
    state.windowMaximized = Boolean(value);
    updateMaximizeButtons();
  });
  updateMaximizeButtons();
}

/* ------------------------------ 初始化 ------------------------------ */

async function init() {
  try {
    state.bootstrap = await call('app:getBootstrap');
    state.windowMaximized = Boolean(state.bootstrap.windowMaximized);
    $('#setup-dir').value = state.bootstrap.defaultDir;
    updateSetupPreview();
    bindGlobalEvents();
    bindWindowEvents();
    bindRuntimeProgress();
    bindShutdown();
    bindMysqlContextEvents();
    if (state.bootstrap.initialized) {
      await enterApp(state.bootstrap.bootResult);
    } else {
      $('#setup-screen').classList.remove('hidden');
      $('#app-shell').classList.add('hidden');
    }
  } catch (error) {
    toast(error.message, 'error');
  }
}

function updateSetupPreview() {
  const dir = $('#setup-dir').value.trim();
  $('#setup-preview').textContent = dir
    ? `将创建配置目录并把内置环境（约 500 MB）解压到 ${dir.replace(/[\\/]+$/, '')}\\runtime`
    : '目录结构与内置环境将在确认后自动创建';
}

async function enterApp(bootResult = null) {
  state.config = await call('app:getConfig');
  state.frameworks = await call('site:frameworks');
  applyTheme(state.config.theme);

  $('#root-dir-label').textContent = state.bootstrap.rootDir;
  $('#root-dir-label').title = state.bootstrap.rootDir;

  const filter = $('#site-framework-filter');
  filter.innerHTML = '<option value="">全部框架</option>' + Object.entries(state.frameworks)
    .map(([key, value]) => `<option value="${esc(key)}">${esc(value.label)}</option>`)
    .join('');

  $('#setup-screen').classList.add('hidden');
  $('#app-shell').classList.remove('hidden');

  await Promise.allSettled([loadStats(), loadServices(), loadSites(), loadPhp()]);
  renderMysqlConfig();
  renderRedisConfig();
  if (bootResult) {
    // 主进程启动窗口已完成服务自启：直接渲染结果，不再显示一遍启动遮罩。
    applyAutoStartResult(bootResult);
  } else {
    void autoStartServices();
  }
}

function openSwitchRootModal() {
  showModal({
    title: '重新设置工作目录',
    wide: true,
    body: `
      <p class="muted" style="line-height:1.8;margin:0 0 14px">
        当前工作目录：<code>${esc(state.bootstrap.rootDir)}</code><br />
        切换后会先停止当前所有服务，再把内置环境（约 500 MB）解压到新目录并初始化站点、数据库与配置。旧目录的数据不会被删除。
      </p>
      <div class="field-with-button">
        <input name="rootDir" type="text" value="${esc(state.bootstrap.rootDir)}" placeholder="选择新的工作目录" autocomplete="off" />
        <button class="btn btn-secondary pick-dir-btn" type="button" data-pick-dir="rootDir" data-pick-title="选择新的工作目录">选择目录</button>
      </div>
    `,
    submitText: '切换工作目录',
    onConfirm: async (form) => {
      const rootDir = String(form.elements.rootDir.value || '').trim();
      if (!rootDir) throw new Error('请选择工作目录');
      // 停止服务并切换目录由主进程完成（耗时可能较长）
      const result = await call('app:switchRootDir', { rootDir });
      state.bootstrap = { ...state.bootstrap, rootDir: result.rootDir, initialized: true };
      // 清空依赖旧目录的缓存状态，避免展示旧站点/数据库
      state.services = {};
      state.servicePending = {};
      state.mysql = { databases: [], tables: [], tablesByDb: {}, expandedDbs: {}, selectedDb: '', selectedTable: '', result: null, tableSchemas: {} };
      state.redis = { keys: [], selectedKey: '' };
      // 启动页已完成初始化与服务自启，直接渲染结果，不再显示应用内遮罩。
      await enterApp(result.bootResult);
      toast(result.defaultSite
        ? '工作目录已切换，已在新目录创建 localhost:80 PHP 探针站点'
        : '工作目录已切换，服务正在启动', 'info');
      return true;
    }
  });
}

// 消费一次自动启动结果：渲染服务状态、提示异常、刷新数据。
// overlay=true 时由调用方负责遮罩的显示与隐藏（传统启动路径）；启动窗口路径不显示遮罩。
async function applyAutoStartResult(result, overlay = false) {
  const finalServices = {};
  (result.results || []).forEach((item) => {
    finalServices[item.name] = item.status;
  });
  if (overlay) renderStartupList(finalServices);
  Object.keys(state.servicePending).forEach((name) => {
    if (state.servicePending[name] === 'starting') delete state.servicePending[name];
  });
  if (result.error) toast(`启动检查异常：${result.error}`, 'error');
  if (result.skipped) {
    if (overlay) hideStartupOverlay();
    renderServiceToggles();
    return;
  }
  const started = result.results.filter((item) => item.status === 'started');
  const already = result.results.filter((item) => item.status === 'already');
  const failed = result.results.filter((item) => item.status === 'failed');
  const parts = [];
  if (started.length) parts.push(`已自动启动 ${started.map((item) => item.label).join('、')}`);
  if (already.length) parts.push(`${already.map((item) => item.label).join('、')} 已在运行`);
  if (parts.length) toast(parts.join('；'));
  started.filter((item) => item.portChanged).forEach((item) =>
    toast(`Redis 原端口 ${item.previousPort} 被占用或保留，已自动切换到 ${item.port}，连接配置已同步`, 'error')
  );
  failed.forEach((item) => toast(`${item.label} 自动启动失败：${item.error}`, 'error'));
  renderServiceToggles();
  if (started.length || failed.length) {
    await Promise.allSettled([loadServices(), loadStats()]);
  }
  if (overlay) hideStartupOverlay();
}

async function autoStartServices() {
  // 显示全屏遮罩，启动期间禁止用户操作软件；服务全部就绪后隐藏。
  showStartupOverlay();
  // 后台主进程可能在界面加载前就已开始启动，这里轮询进度以实时更新遮罩与"启动中"卡片状态。
  const poll = setInterval(async () => {
    try {
      const progress = await call('service:autoStartStatus');
      renderStartupList(progress.services || {});
      let changed = false;
      Object.entries(progress.services || {}).forEach(([name, status]) => {
        const next = status === 'starting' ? 'starting' : undefined;
        if (next && !state.servicePending[name]) {
          state.servicePending[name] = next;
          changed = true;
        } else if (!next && state.servicePending[name] === 'starting') {
          delete state.servicePending[name];
          changed = true;
        }
      });
      if (changed) renderServiceToggles();
      if (!progress.active) clearInterval(poll);
    } catch {
      clearInterval(poll);
    }
  }, 400);

  try {
    const result = await call('service:autoStart');
    clearInterval(poll);
    // 用最终结果渲染一次遮罩列表，避免停留在"启动中…"的中间态。
    await applyAutoStartResult(result, true);
  } catch (error) {
    clearInterval(poll);
    Object.keys(state.servicePending).forEach((name) => {
      if (state.servicePending[name] === 'starting') delete state.servicePending[name];
    });
    renderServiceToggles();
    hideStartupOverlay();
    toast(`服务自动启动失败：${error.message}`, 'error');
  }
}

function bindGlobalEvents() {
  $('#setup-dir').addEventListener('input', updateSetupPreview);
  $('#setup-choose').addEventListener('click', async () => {
    try {
      const dir = await call('app:selectDirectory');
      if (dir) {
        $('#setup-dir').value = dir;
        updateSetupPreview();
      }
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  $('#setup-confirm').addEventListener('click', async () => {
    try {
      const rootDir = $('#setup-dir').value.trim();
      if (!rootDir) throw new Error('请选择数据与配置目录');
      const result = await call('app:setup', { rootDir });
      state.bootstrap = { ...state.bootstrap, initialized: true, rootDir: result.rootDir };
      // 启动页已完成初始化与服务自启，直接渲染结果，不再显示应用内遮罩。
      await enterApp(result.bootResult);
      toast(result.defaultSite
        ? '初始化完成，已创建 localhost:80 PHP 探针站点'
        : '初始化完成，已创建所需目录', 'info');
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $$('.nav-item').forEach((button) => {
    button.addEventListener('click', () => switchView(button.dataset.view));
  });
  $$('.stat-card').forEach((card) => {
    card.addEventListener('click', (event) => {
      if (event.target.closest('[data-service-toggle]')) return;
      switchView(card.dataset.goto);
    });
    card.addEventListener('keydown', (event) => {
      if (event.target !== card || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      switchView(card.dataset.goto);
    });
  });

  $('#dashboard').addEventListener('click', async (event) => {
    const toggle = event.target.closest('[data-service-toggle]');
    if (!toggle || toggle.disabled) return;
    const service = toggle.dataset.serviceToggle;
    const action = state.services[service]?.running ? 'stop' : 'start';
    const verb = action === 'start' ? '启动' : '停止';
    const label = SERVICE_LABELS[service] || service;
    try {
      // 先立即切到"启动中/停止中"并禁用开关，避免用户重复点击。
      state.servicePending[service] = action === 'start' ? 'starting' : 'stopping';
      renderServiceToggles();
      // 仅数据目录确实尚未初始化时才提示，避免每次启动 MySQL 都误报"首次启动"。
      if (service === 'mysql' && action === 'start' && state.services.mysql?.initialized === false) {
        toast('首次启动 MySQL 会初始化数据目录，可能需要几十秒');
      }
      // 主进程会在探测确认实际状态后才 resolve，这里才会进入成功分支。
      const result = await call(`service:${action}`, { service });
      delete state.servicePending[service];
      const statuses = await loadServices();
      const running = Boolean(statuses[service]?.running);
      if (running !== (action === 'start')) {
        throw new Error(`${label} ${verb}后状态未确认，请查看服务状态或刷新`);
      }
      if (result.portChanged) {
        toast(`Redis 原端口 ${result.previousPort} 不可用，已自动切换到 ${result.port}，连接配置已同步`, 'error');
      }
      // 状态已刷新且与目标一致，此时才提示成功，避免出现"操作中却已成功"。
      toast(`${label} 已${verb}`);
      // 统计卡片只做后台刷新：Redis 刚停止时探测可能较慢，不能挡住成功提示。
      loadStats().catch(() => {});
    } catch (error) {
      delete state.servicePending[service];
      toast(error.message, 'error');
      await loadServices().catch(() => {});
    }
  });

  $('#theme-btn').addEventListener('click', async () => {
    try {
      const next = state.config.theme === 'dark' ? 'light' : 'dark';
      state.config = await call('app:updateConfig', { patch: { theme: next } });
      applyTheme(state.config.theme);
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $('#background-btn').addEventListener('click', async () => {
    try {
      // 窗口随即隐藏，不弹 toast（隐藏后不可见，恢复时反而会残留）。
      await call('window:action', { action: 'hide-to-tray' });
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  $('#open-root').addEventListener('click', async () => {
    try {
      await call('app:openPath', { path: state.bootstrap.rootDir });
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  $('#change-root').addEventListener('click', () => openSwitchRootModal());

  bindSiteEvents();
  bindMysqlEvents();
  bindPhpEvents();
  bindRedisEvents();
}

function switchView(view) {
  if (!VIEW_TITLES[view]) return;
  state.currentView = view;
  $$('.nav-item').forEach((button) => button.classList.toggle('active', button.dataset.view === view));
  $$('.view').forEach((section) => section.classList.toggle('hidden', section.dataset.view !== view));
  $('#topbar-title').textContent = VIEW_TITLES[view][0];
  $('#topbar-subtitle').textContent = VIEW_TITLES[view][1];
  loadView(view);
}

function loadView(view, force = false) {
  const tasks = {
    dashboard: () => Promise.all([loadStats(), loadServices()]),
    sites: () => loadSites(),
    mysql: () => {
      renderMysqlConfig();
      if (force || !state.mysql.databases.length) return loadMysqlMetadata();
    },
    php: () => loadPhp(),
    redis: () => {
      renderRedisConfig();
      return refreshRedis();
    }
  };
  Promise.resolve(tasks[view]?.()).catch((error) => toast(error.message, 'error'));
}

/* ------------------------------ 总览 ------------------------------ */

async function loadStats() {
  const stats = await call('app:getStats');
  const labels = {
    sites: ['网站数量', 'Nginx 站点配置'],
    mysql: ['MySQL 数据库', '连接后可查看数据表'],
    php: ['PHP 版本', 'CLI 版本切换'],
    redis: ['Redis 键数量', '当前数据库键值统计']
  };
  Object.keys(labels).forEach((key) => {
    const item = stats[key];
    $(`#stat-${key}`).textContent = item?.value === null || item?.value === undefined ? '—' : item.value;
  });

  $('#env-status').innerHTML = Object.entries(labels).map(([key, label]) => {
    const item = stats[key];
    const ok = item && item.value !== null && item.value !== undefined;
    return `
      <div class="status-row">
        <span><span class="status-dot ${ok ? '' : 'off'}"></span>${esc(label[0])}</span>
        <span class="${ok ? 'muted' : 'status-error'}" title="${esc(item?.error || '')}">
          ${ok ? '可用' : esc(item?.error || '不可用')}
        </span>
      </div>
    `;
  }).join('');
}

async function loadServices() {
  state.services = await call('service:list');
  renderServiceToggles();
  return state.services;
}

function renderServiceToggles() {
  const order = ['nginx', 'mysql', 'php', 'redis'];
  order.forEach((key) => {
    const item = state.services[key];
    const toggle = document.querySelector(`[data-service-toggle="${key}"]`);
    const label = document.querySelector(`[data-service-state="${key}"]`);
    if (!toggle || !item) return;
    const pending = state.servicePending[key];
    const running = Boolean(item.running);
    toggle.setAttribute('aria-checked', String(running));
    toggle.disabled = Boolean(pending);
    if (pending) {
      const text = pending === 'starting' ? '启动中…' : '停止中…';
      toggle.setAttribute('aria-label', `${item.name || key} ${text}`);
      toggle.title = `${item.name || key} ${text}，请稍候`;
      if (label) {
        label.textContent = text;
        label.classList.add('pending');
      }
      return;
    }
    const action = running ? '停止' : '启动';
    toggle.setAttribute('aria-label', `${action} ${item.name || key}`);
    toggle.title = `${item.name || key} ${running ? '运行中，点击停止' : '未运行，点击启动'}`;
    if (label) {
      label.textContent = running ? '运行中' : '未运行';
      label.classList.remove('pending');
    }
  });
}

/* ------------------------------ 网站管理 ------------------------------ */

function bindSiteEvents() {
  $('#site-add').addEventListener('click', () => openSiteModal());
  $('#site-refresh').addEventListener('click', () => loadSites().catch((error) => toast(error.message, 'error')));
  $('#site-search').addEventListener('input', renderSites);
  $('#site-framework-filter').addEventListener('change', renderSites);

  $('#site-list').addEventListener('click', async (event) => {
    const rootLink = event.target.closest('[data-open-root]');
    if (rootLink) {
      try {
        await call('app:openPath', { path: rootLink.dataset.openRoot });
      } catch (error) {
        toast(error.message, 'error');
      }
      return;
    }
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const site = state.sites.find((item) => item.id === button.dataset.id);
    if (!site) return;
    try {
      if (button.dataset.action === 'open') {
        const domain = String(site.domain || 'localhost').trim() || 'localhost';
        const port = Number(site.port) || 80;
        const host = domain.includes('://') ? domain : `http://${domain}`;
        const url = port === 80 ? `${host}/` : `${host}:${port}/`;
        await call('app:openUrl', { url });
        toast(`已在浏览器中打开 ${url}`);
      } else if (button.dataset.action === 'edit') openSiteModal(site);
      else if (button.dataset.action === 'vhost') openVhostModal(site);
      else if (button.dataset.action === 'toggle') {
        const result = await call('site:toggle', { id: site.id });
        toast(site.enabled === false ? '站点已启用' : '站点已停用');
        notifyNginxReload(result.reload);
        await loadSites();
      } else if (button.dataset.action === 'delete') {
        const yes = await confirmAction('删除站点', `确定删除站点「${site.name}」及其配置文件吗？`, '删除');
        if (!yes) return;
        const result = await call('site:delete', { id: site.id });
        toast('站点已删除');
        notifyNginxReload(result.reload);
        await loadSites();
      }
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $('#hosts-manage').addEventListener('click', () => openHostsModal());

  $('#nginx-test').addEventListener('click', async () => {
    try {
      const result = await call('nginx:action', { action: 'test' });
      toast(result.message);
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  $('#nginx-reload').addEventListener('click', async () => {
    try {
      const result = await call('nginx:action', { action: 'reload' });
      toast(result.message);
    } catch (error) {
      toast(error.message, 'error');
    }
  });
}

async function loadSites() {
  state.sites = await call('site:list');
  renderSites();
}

function renderSites() {
  const keyword = $('#site-search').value.trim().toLowerCase();
  const framework = $('#site-framework-filter').value;
  const sites = state.sites.filter((site) => {
    const matchKeyword = !keyword || `${site.name} ${site.domain} ${site.root}`.toLowerCase().includes(keyword);
    const matchFramework = !framework || site.framework === framework;
    return matchKeyword && matchFramework;
  });

  if (!sites.length) {
    $('#site-list').innerHTML = '<div class="empty">暂无站点，点击「新建站点」开始配置</div>';
    return;
  }

  $('#site-list').innerHTML = `
    <table>
      <thead><tr><th>站点</th><th>域名 / 端口</th><th>框架</th><th>根目录</th><th>状态</th><th>操作</th></tr></thead>
      <tbody>
        ${sites.map((site) => `
          <tr>
            <td><strong>${esc(site.name)}</strong><div class="muted small">${esc(site.notes || '')}</div></td>
            <td>${esc(site.domain)}:${esc(site.port)}</td>
            <td>${esc(state.frameworks[site.framework]?.label || site.framework)}</td>
            <td class="muted small"><button class="root-link" type="button" data-open-root="${esc(site.root)}" title="在资源管理器中打开">${esc(site.root)}</button></td>
            <td>${site.enabled === false ? '停用' : '启用'}</td>
            <td>
              <div class="row-actions">
                <button class="mini-btn open-btn" data-action="open" data-id="${esc(site.id)}">在浏览器中打开</button>
                <button class="mini-btn" data-action="edit" data-id="${esc(site.id)}">编辑</button>
                <button class="mini-btn" data-action="vhost" data-id="${esc(site.id)}">配置</button>
                <button class="mini-btn" data-action="toggle" data-id="${esc(site.id)}">${site.enabled === false ? '启用' : '停用'}</button>
                <button class="mini-btn" data-action="delete" data-id="${esc(site.id)}">删除</button>
              </div>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

function frameworkOptions(selected) {
  return Object.entries(state.frameworks).map(([key, value]) =>
    `<option value="${esc(key)}" ${key === selected ? 'selected' : ''}>${esc(value.label)}</option>`
  ).join('');
}

async function openHostsModal() {
  let result;
  try {
    result = await call('hosts:read');
  } catch (error) {
    return toast(error.message, 'error');
  }
  await showModal({
    title: 'hosts 文件管理',
    body: `
      <label class="field">
        <span>系统 hosts 文件：${esc(result.path)}</span>
        <textarea name="hosts" class="code-editor" spellcheck="false">${esc(result.content)}</textarea>
      </label>
      <div class="hint">保存时若无权限，系统会弹出管理员授权提示，请点击「是」以写入；取消则不会修改。</div>
    `,
    wide: true,
    submitText: '保存 hosts',
    onConfirm: async (form) => {
      const saved = await call('hosts:write', { content: form.elements.hosts.value });
      toast(saved.elevated ? 'hosts 已保存（已请求管理员权限）' : 'hosts 已保存');
      return true;
    }
  });
}

function openSiteModal(site = null) {
  const editing = Boolean(site);
  const body = `
    <div class="form-grid one">
      ${field('name', '站点名称', site?.name || '', 'text', 'placeholder="例如 my-blog"')}
      ${field('domain', '域名', site?.domain || 'localhost')}
      ${editing ? '' : `
        <label class="checkbox-field">
          <input type="checkbox" name="writeHosts" /> 写入 hosts（域名指向 127.0.0.1）
        </label>
      `}
      ${field('port', '监听端口', site?.port || 80, 'number', 'min="1" max="65535"')}
      <label class="field">
        <span>网站根目录</span>
        <div class="field-with-button">
          <input name="root" type="text" value="${esc(site?.root || '')}" placeholder="D:/projects/my-blog" />
          <button class="btn btn-ghost pick-dir-btn" type="button" data-pick-dir="root" data-pick-title="选择网站根目录">选择</button>
        </div>
      </label>
      <label class="field">
        <span>框架预设</span>
        <select name="framework">${frameworkOptions(site?.framework || 'static')}</select>
      </label>
      ${editing ? `
      ${field('proxyTarget', '反向代理目标（proxy 框架使用）', site?.proxyTarget || '', 'text', 'placeholder="http://127.0.0.1:3000"')}
      ${field('phpVersion', '关联 PHP 版本（仅备注）', site?.phpVersion || '')}
      <label class="field">
        <span>状态</span>
        <select name="enabled">
          <option value="1" ${site?.enabled !== false ? 'selected' : ''}>启用</option>
          <option value="0" ${site?.enabled === false ? 'selected' : ''}>停用</option>
        </select>
      </label>
      ` : ''}
    </div>
    ${editing ? `
    ${field('notes', '备注', site?.notes || '')}
    <label class="field" style="margin-top:14px">
      <span>自定义 Nginx 配置（留空则根据框架预设生成）</span>
      <textarea name="customConfig" class="code-editor" spellcheck="false">${esc(site?.customConfig || '')}</textarea>
    </label>
    ` : ''}
    <div class="hint">Laravel / ThinkPHP 预设会指向 public 目录；PHP 站点默认使用 127.0.0.1:9000 的 fastcgi_pass。</div>
  `;

  showModal({
    title: editing ? `编辑站点 · ${site.name}` : '新建站点',
    body,
    wide: true,
    submitText: editing ? '保存修改' : '创建站点',
    onConfirm: async (form) => {
      // 新建时只提交基础字段；反向代理/关联PHP/状态/备注/自定义配置留空由后端补默认值
      // （enabled 不传时后端默认启用，customConfig 不传时按框架预设生成）。
      const input = {
        name: formValue(form, 'name'),
        domain: formValue(form, 'domain'),
        port: Number(formValue(form, 'port')),
        root: formValue(form, 'root'),
        framework: formValue(form, 'framework')
      };
      if (editing) {
        input.proxyTarget = formValue(form, 'proxyTarget');
        input.phpVersion = formValue(form, 'phpVersion');
        input.enabled = formValue(form, 'enabled') === '1';
        input.notes = formValue(form, 'notes');
        input.customConfig = form.elements.customConfig.value;
      }
      const result = editing
        ? await call('site:update', { id: site.id, input })
        : await call('site:add', input);
      let message = editing ? '站点已更新' : '站点已创建';
      if (!editing && form.elements.writeHosts?.checked) {
        try {
          const hosts = await call('hosts:addDomain', { domain: input.domain });
          message += hosts.changed ? '，域名已写入 hosts' : '，hosts 中已存在该域名';
        } catch (error) {
          toast(`站点已创建，但写入 hosts 失败：${error.message}`, 'error');
        }
      }
      toast(message);
      notifyNginxReload(result.reload);
      await loadSites();
      return true;
    }
  });
}

async function openVhostModal(site) {
  let content = await call('site:vhost', { id: site.id });
  await showModal({
    title: `Nginx 配置 · ${site.name}`,
    body: `<label class="field"><span>vhost 配置文件</span><textarea name="vhost" class="code-editor" spellcheck="false">${esc(content)}</textarea></label>`,
    wide: true,
    submitText: '保存配置',
    onConfirm: async (form) => {
      const result = await call('site:update', {
        id: site.id,
        input: { customConfig: form.elements.vhost.value }
      });
      toast('Nginx 配置已保存');
      notifyNginxReload(result.reload);
      await loadSites();
      return true;
    }
  });
}

/* ------------------------------ MySQL ------------------------------ */

// 主进程原生右键菜单点击后，把动作回传到这里统一执行。
function bindMysqlContextEvents() {
  window.stackdesk.onMysqlContextAction?.((payload = {}) => {
    void handleMysqlContextAction(payload).catch((error) => toast(error.message || String(error), 'error'));
  });
}

function bindMysqlEvents() {
  $('#mysql-save-config').addEventListener('click', async () => {
    try {
      state.config = await call('app:updateConfig', { section: 'mysql', patch: readMysqlConfig() });
      toast('MySQL 配置已保存');
      renderMysqlConfig();
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $('#mysql-test').addEventListener('click', async () => {
    try {
      setStatus('#mysql-connection-status', '正在连接...');
      await loadMysqlMetadata();
      toast('MySQL 连接成功');
    } catch (error) {
      setStatus('#mysql-connection-status', error.message, true);
    }
  });

  $('#mysql-refresh').addEventListener('click', () => loadMysqlMetadata().catch((error) => setStatus('#mysql-connection-status', error.message, true)));

  $('#mysql-tree').addEventListener('click', async (event) => {
    const tableButton = event.target.closest('button[data-table]');
    if (tableButton) {
      await selectTable(tableButton.dataset.table, tableButton.dataset.db);
      return;
    }
    const dbButton = event.target.closest('button[data-db]');
    if (dbButton) await toggleDatabase(dbButton.dataset.db);
  });

  $('#mysql-tree').addEventListener('contextmenu', (event) => {
    const tableButton = event.target.closest('button[data-table]');
    const dbButton = event.target.closest('button[data-db]');
    if (!tableButton && !dbButton) return;
    event.preventDefault();
    void call('mysql:contextMenu', tableButton
      ? { type: 'table', database: tableButton.dataset.db, table: tableButton.dataset.table }
      : { type: 'database', database: dbButton.dataset.db }
    ).catch((error) => toast(error.message, 'error'));
  });

  $('#mysql-results-info').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-table-action]');
    if (!button) return;
    await handleTableAction(button.dataset.tableAction);
  });

  $('#db-add').addEventListener('click', () => openCreateDatabaseModal());
  $('#table-add').addEventListener('click', () => openCreateTableModal());

  $('#sql-run').addEventListener('click', async () => {
    const sql = $('#sql-editor').value.trim();
    if (!sql) return toast('请输入 SQL 语句', 'error');
    await runSqlQuery(sql, { reset: true });
  });
  $('#sql-clear').addEventListener('click', () => {
    $('#sql-editor').value = '';
    $('#sql-result').innerHTML = '';
    $('#sql-pagination').innerHTML = '';
    $('#sql-summary').textContent = '';
    state.mysql.result = null;
  });

  // 结果表格：表头点击排序（重新执行 SQL）、行内编辑/删除按钮。
  $('#sql-result').addEventListener('click', async (event) => {
    const th = event.target.closest('th[data-sort-col]');
    if (th) return handleSortClick(Number(th.dataset.sortCol));
    const btn = event.target.closest('button[data-row-action]');
    if (!btn) return;
    const index = Number(btn.dataset.rowIndex);
    if (btn.dataset.rowAction === 'edit') await openEditRowModal(index);
    else if (btn.dataset.rowAction === 'delete') await deleteResultRow(index);
  });

  // 分页栏：翻页、首页/末页、每页条数切换。
  $('#sql-pagination').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-page-action]');
    if (!btn || btn.disabled || state.mysql.querying) return;
    const result = state.mysql.result;
    if (!result || !result.paged) return;
    const { page, pageCount } = result;
    let target = page;
    if (btn.dataset.pageAction === 'first') target = 1;
    else if (btn.dataset.pageAction === 'prev') target = Math.max(1, page - 1);
    else if (btn.dataset.pageAction === 'next') target = pageCount ? Math.min(pageCount, page + 1) : page + 1;
    else if (btn.dataset.pageAction === 'last') target = pageCount || page;
    if (target !== page) await reloadCurrentResult({ page: target });
  });
  $('#sql-pagination').addEventListener('change', async (event) => {
    const select = event.target.closest('select[data-page-size]');
    if (!select || state.mysql.querying) return;
    await reloadCurrentResult({ pageSize: Number(select.value) || DEFAULT_RESULT_PAGE_SIZE, page: 1 });
  });

  $('#import-choose').addEventListener('click', async () => {
    const file = await call('app:selectFile');
    if (file) $('#import-file').value = file;
  });
  $('#import-run').addEventListener('click', async () => {
    try {
      const filePath = $('#import-file').value.trim();
      if (!filePath) throw new Error('请选择 SQL 文件');
      if (!state.mysql.selectedDb) throw new Error('请先选择数据库');
      const result = await call('mysql:import', {
        filePath,
        database: state.mysql.selectedDb,
        config: readMysqlConfig()
      });
      toast(`导入完成：${result.database}（${(result.size / 1024).toFixed(1)} KB）`);
      await loadTables();
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $('#export-choose').addEventListener('click', async () => {
    const defaultName = state.mysql.selectedDb ? `${state.mysql.selectedDb}.sql` : 'export.sql';
    const file = await call('app:saveFile', { defaultPath: defaultName });
    if (file) $('#export-file').value = file;
  });
  $('#export-run').addEventListener('click', async () => {
    try {
      const outputPath = $('#export-file').value.trim();
      if (!outputPath) throw new Error('请设置导出文件路径');
      if (!state.mysql.selectedDb) throw new Error('请先选择数据库');
      const result = await call('mysql:export', {
        outputPath,
        database: state.mysql.selectedDb,
        config: readMysqlConfig()
      });
      toast(`导出完成：${result.outputPath}`);
    } catch (error) {
      toast(error.message, 'error');
    }
  });
}

function readMysqlConfig() {
  return {
    host: $('#mysql-host').value.trim() || '127.0.0.1',
    port: Number($('#mysql-port').value) || 3306,
    user: $('#mysql-user').value.trim() || 'root',
    password: $('#mysql-password').value,
    executable: $('#mysql-executable').value.trim() || 'mysql',
    dumpExecutable: $('#mysql-dump-executable').value.trim() || 'mysqldump',
    database: state.mysql.selectedDb
  };
}

function renderMysqlConfig() {
  const config = state.config?.mysql;
  if (!config) return;
  $('#mysql-host').value = config.host || '';
  $('#mysql-port').value = config.port || 3306;
  $('#mysql-user').value = config.user || '';
  $('#mysql-password').value = config.password || '';
  $('#mysql-executable').value = config.executable || 'mysql';
  $('#mysql-dump-executable').value = config.dumpExecutable || 'mysqldump';
}

async function loadMysqlMetadata() {
  const config = readMysqlConfig();
  setStatus('#mysql-connection-status', '正在连接...');
  state.mysql.databases = await call('mysql:listDatabases', { config });
  setStatus('#mysql-connection-status', `已发现 ${state.mysql.databases.length} 个数据库`);
  // 清理已不存在的库缓存与展开状态
  for (const db of Object.keys(state.mysql.tablesByDb)) {
    if (!state.mysql.databases.includes(db)) {
      delete state.mysql.tablesByDb[db];
      delete state.mysql.expandedDbs[db];
    }
  }
  renderMysqlTree();
  if (state.mysql.selectedDb && state.mysql.databases.includes(state.mysql.selectedDb)) {
    // 刷新所有已展开库的表列表
    for (const db of Object.keys(state.mysql.expandedDbs)) {
      if (state.mysql.databases.includes(db)) await loadTables(db);
    }
    // 选中的表若已不存在则清空
    if (state.mysql.selectedTable && !(state.mysql.tablesByDb[state.mysql.selectedDb] || []).includes(state.mysql.selectedTable)) {
      state.mysql.selectedTable = '';
      renderTableInfo();
    }
  } else {
    state.mysql.selectedDb = '';
    state.mysql.selectedTable = '';
    renderCurrentDb();
    renderTableInfo();
  }
}

// 树状菜单：数据库节点可展开显示其表，表节点点击后显示表数据。
function renderMysqlTree() {
  const host = $('#mysql-tree');
  if (!state.mysql.databases.length) {
    host.innerHTML = '<div class="empty">暂无数据库</div>';
    return;
  }
  host.innerHTML = state.mysql.databases.map((db) => {
    const expanded = Boolean(state.mysql.expandedDbs[db]);
    const tables = state.mysql.tablesByDb[db] || [];
    const children = expanded
      ? `<div class="tree-children">${
          tables.length
            ? tables.map((table) => `
                <button class="tree-item tree-table ${db === state.mysql.selectedDb && table === state.mysql.selectedTable ? 'active' : ''}" data-db="${esc(db)}" data-table="${esc(table)}" type="button">
                  <span class="tree-glyph">▤</span><span class="tree-name">${esc(table)}</span>
                </button>
              `).join('')
            : '<div class="tree-empty">暂无数据表</div>'
        }</div>`
      : '';
    return `
      <div class="tree-group">
        <button class="tree-item tree-db ${expanded ? 'active' : ''}" data-db="${esc(db)}" type="button">
          <span class="tree-caret ${expanded ? 'open' : ''}">▶</span>
          <span class="tree-glyph">▦</span>
          <span class="tree-name">${esc(db)}</span>
          <span class="tag">${tables.length || ''}</span>
        </button>
        ${children}
      </div>`;
  }).join('');
}

function renderCurrentDb() {
  $('#mysql-current-db').textContent = state.mysql.selectedDb || '未选择数据库';
}

// 节点下方的操作区：显示当前表及数据/结构切换、表管理操作。
function renderTableInfo() {
  const { selectedDb: db, selectedTable: table } = state.mysql;
  if (!db || !table) {
    $('#mysql-results-info').innerHTML = '点击数据库展开表，点击表名查看表数据';
    return;
  }
  $('#mysql-results-info').innerHTML = `
    <strong>${esc(db)}.${esc(table)}</strong>
    <div class="row-actions" style="margin-top:10px">
      <button class="mini-btn" data-table-action="data">表数据</button>
      <button class="mini-btn" data-table-action="structure">表结构</button>
      <button class="mini-btn" data-table-action="rename">重命名</button>
      <button class="mini-btn" data-table-action="truncate">清空数据</button>
      <button class="mini-btn" data-table-action="drop">删除表</button>
    </div>
  `;
}

// 点击数据库节点：展开（首次展开时加载表并设为当前库）/ 折叠。
async function toggleDatabase(database) {
  if (state.mysql.expandedDbs[database]) {
    delete state.mysql.expandedDbs[database];
    renderMysqlTree();
    return;
  }
  await selectDatabase(database);
}

async function selectDatabase(database) {
  state.mysql.selectedDb = database;
  state.mysql.expandedDbs[database] = true;
  state.mysql.selectedTable = '';
  renderMysqlTree();
  renderCurrentDb();
  renderTableInfo();
  await loadTables(database);
  const first = state.mysql.tablesByDb[database]?.[0] || 'table_name';
  $('#sql-editor').value = `SELECT * FROM \`${first}\` LIMIT 20;`;
}

async function loadTables(database = state.mysql.selectedDb) {
  if (!database) return;
  const tables = await call('mysql:listTables', {
    database,
    config: readMysqlConfig()
  });
  state.mysql.tablesByDb[database] = tables;
  if (database === state.mysql.selectedDb) state.mysql.tables = tables;
  renderMysqlTree();
}

// 点击表节点：查询并显示表数据（SELECT * LIMIT 20）。
async function selectTable(table, database = state.mysql.selectedDb) {
  if (!database) return toast('请先选择数据库', 'error');
  state.mysql.selectedDb = database;
  state.mysql.selectedTable = table;
  renderMysqlTree();
  renderCurrentDb();
  await showTableData(database, table);
}

async function showTableData(database, table) {
  // 不写死 LIMIT：由分页逻辑统一控制每页条数与偏移量。
  const sql = `SELECT * FROM \`${table}\``;
  $('#sql-editor').value = `${sql};`;
  await runSqlQuery(sql, {
    database,
    table,
    reset: true,
    summary: `表数据 · ${database}.${table}`
  });
  renderTableInfo();
}

async function showTableStructure(database, table) {
  const result = await call('mysql:describeTable', {
    database,
    table,
    config: readMysqlConfig()
  });
  // 表结构视图不可编辑，不传入表上下文（避免误生成 UPDATE/DELETE）。
  renderSqlResult(result, { sql: '', database, table: '', summary: `表结构 · ${table}` });
}

// 从 SELECT SQL 中解析主表名（取第一个 FROM 后的标识符），用于判断结果是否可编辑。
// 仅解析简单形式：FROM `table` / FROM table / FROM `db`.`table` / FROM db.table。
function parseSelectTable(sql) {
  const match = String(sql || '').match(/\bfrom\s+`?([A-Za-z0-9_$]+)`?(?:\s*\.\s*`?([A-Za-z0-9_$]+)`?)?/i);
  if (!match) return { database: '', table: '' };
  return { database: match[1] && match[2] ? match[1] : '', table: match[2] || match[1] };
}

// 判断一条 SQL 是否为"简单单表 SELECT"——只有这类结果支持行编辑/删除。
function isEditableSelect(sql) {
  const s = String(sql || '').trim().toLowerCase().replace(/;\s*$/, '');
  if (!/^select\b/.test(s)) return false;
  if (/\bjoin\b|\bunion\b|\bgroup\s+by\b|\bhaving\b|\bdistinct\b|\bwith\b|\bover\b/.test(s)) return false;
  // 聚合函数（count/sum/avg 等）结果不可定位到物理行。
  if (/\b(count|sum|avg|min|max)\s*\(/.test(s)) return false;
  // 子查询：FROM ( SELECT ...
  if (/\bfrom\s*\(/.test(s)) return false;
  return true;
}

// 获取表主键列（带缓存）。DESCRIBE 结果中 Key 列为 'PRI' 的即主键。
async function getTablePrimaryKeys(database, table) {
  if (!database || !table) return [];
  const key = `${database}.${table}`;
  if (state.mysql.tableSchemas[key]) return state.mysql.tableSchemas[key].primaryKeys;
  const desc = await call('mysql:describeTable', { database, table, config: readMysqlConfig() });
  const keyIdx = desc.columns.findIndex((c) => c.toLowerCase() === 'key');
  const fieldIdx = desc.columns.findIndex((c) => c.toLowerCase() === 'field');
  const primaryKeys = [];
  if (keyIdx >= 0 && fieldIdx >= 0) {
    desc.rows.forEach((row) => {
      if (String(row[keyIdx] || '').toUpperCase() === 'PRI') primaryKeys.push(String(row[fieldIdx]));
    });
  }
  state.mysql.tableSchemas[key] = { primaryKeys };
  return primaryKeys;
}

// 用主键（若有）构造定位单行的 WHERE 条件；无主键时退化为用所有列精确匹配。
function buildRowWhere(columns, row, primaryKeys) {
  const BT = '`';
  const pkSet = (primaryKeys || []).map((k) => k.toLowerCase());
  let idxs = columns.map((_, i) => i).filter((i) => pkSet.includes(String(columns[i]).toLowerCase()));
  const usingPk = idxs.length > 0;
  if (!usingPk) idxs = columns.map((_, i) => i);
  const parts = idxs.map((i) => {
    const value = row[i];
    const col = `${BT}${columns[i]}${BT}`;
    if (value === null || value === undefined || value === 'NULL') return `${col} IS NULL`;
    return `${col} = '${String(value).replace(/'/g, "''")}'`;
  });
  return { sql: parts.join(' AND '), usingPk };
}

function sqlEscape(value) {
  if (value === null || value === undefined) return 'NULL';
  const v = String(value);
  // 空字符串保留为空串；字面 NULL 当作 NULL；其余转义后加引号（MySQL 会自动转换数值列）。
  if (v === 'NULL') return 'NULL';
  return `'${v.replace(/'/g, "''")}'`;
}

const DEFAULT_RESULT_PAGE_SIZE = 20;
const RESULT_PAGE_SIZES = [20, 50, 100, 200];

// 执行查询：ORDER BY / LIMIT / OFFSET 全部下推给数据库，分页与排序状态保存在结果上下文中。
async function runSqlQuery(sql, options = {}) {
  const previous = state.mysql.result;
  const database = options.database || state.mysql.selectedDb;
  const sort = options.reset ? null : (options.sort !== undefined ? options.sort : (previous?.sort || null));
  const page = options.reset ? 1 : (options.page !== undefined ? options.page : (previous?.page || 1));
  const pageSize = options.pageSize || previous?.pageSize || DEFAULT_RESULT_PAGE_SIZE;
  const sortColumn = options.sortColumn !== undefined
    ? options.sortColumn
    : (sort && previous?.columns ? previous.columns[sort.colIndex] : '');
  // 翻页/排序/编辑刷新沿用现有表格，只在 tbody 上显示加载态，避免重建表头。
  const partial = Boolean(options.reload && previous && $('#sql-result tbody'));
  try {
    state.mysql.querying = true;
    $('#sql-run').disabled = true;
    $('#sql-pagination').classList.toggle('is-loading', partial);
    if (partial) showResultLoading(previous.columns.length + (previous.editable ? 1 : 0), page);
    else $('#sql-result').innerHTML = '<div class="empty">查询中…</div>';
    const data = await call('mysql:queryPage', {
      sql,
      database,
      config: readMysqlConfig(),
      page,
      pageSize,
      sortColumn,
      sortDirection: sort?.direction || 'asc'
    });
    renderSqlResult(data, {
      sql,
      database,
      table: options.table || (previous?.sql === sql ? previous.table : ''),
      sort,
      summary: options.summary,
      partial
    });
  } catch (error) {
    state.mysql.result = null;
    $('#sql-result').innerHTML = `<div class="empty">${esc(error.message)}</div>`;
    $('#sql-pagination').innerHTML = '';
    $('#sql-summary').textContent = '执行失败';
  } finally {
    state.mysql.querying = false;
    $('#sql-run').disabled = false;
    $('#sql-pagination').classList.remove('is-loading');
  }
}

function sameColumns(a, b) {
  return Array.isArray(a) && Array.isArray(b)
    && a.length === b.length
    && a.every((column, index) => String(column) === String(b[index]));
}

// 翻页/排序期间只替换 tbody 内容，保留表头 DOM 与滚动位置。
function showResultLoading(colspan, page) {
  const wrap = $('#sql-result');
  const tbody = wrap?.querySelector('tbody');
  if (!tbody) return;
  // 保持原有高度与滚动位置，加载期间表头和数据区都不会跳动。
  const height = Math.max(60, Math.round(tbody.getBoundingClientRect().height));
  const scrollTop = wrap.scrollTop;
  tbody.innerHTML = `<tr class="result-loading-row"><td colspan="${Math.max(1, colspan)}" style="height:${height}px"><span class="result-loading-spinner"></span>数据加载中…</td></tr>`;
  wrap.scrollTop = scrollTop;
  // 分页栏立即显示目标页，避免加载期间仍是旧页码。
  const position = $('#sql-pagination .pagination-position');
  if (position) position.textContent = `第 ${page} 页 · 加载中…`;
}

function buildResultBodyHtml(result) {
  const { columns, rows, editable } = result;
  return rows.map((row, index) => {
    const cells = columns.map((_, i) => `<td>${esc(row[i] ?? '')}</td>`).join('');
    const actions = editable
      ? `<td class="row-actions-cell"><button class="mini-btn" data-row-action="edit" data-row-index="${index}">编辑</button><button class="mini-btn danger" data-row-action="delete" data-row-index="${index}">删除</button></td>`
      : '';
    return `<tr>${cells}${actions}</tr>`;
  }).join('');
}

// 只更新已有表头的排序箭头，不重建 <th>。
function updateResultHeaderSort(result) {
  $('#sql-result').querySelectorAll('th[data-sort-col]').forEach((th, index) => {
    const active = result.sort?.colIndex === index;
    th.classList.toggle('sorted', active);
    const arrow = th.querySelector('.sort-arrow');
    if (arrow) arrow.textContent = active ? (result.sort.direction === 'asc' ? ' ▲' : ' ▼') : '';
  });
}

function renderSqlResult(result, context = {}) {
  if (!result || !result.columns?.length) {
    state.mysql.result = null;
    $('#sql-result').innerHTML = `<div class="empty">${esc(result?.message || '执行成功')}</div>`;
    $('#sql-pagination').innerHTML = '';
    $('#sql-summary').textContent = result?.message || '执行成功';
    return;
  }

  const previous = state.mysql.result;
  const sql = context.sql || '';
  let table = context.table || '';
  let database = context.database || state.mysql.selectedDb;
  if (!table && sql) {
    const parsed = parseSelectTable(sql);
    if (parsed.table) {
      table = parsed.table;
      if (!database && parsed.database) database = parsed.database;
    }
  }
  const editable = Boolean(table && database && isEditableSelect(sql));
  const sameTable = previous && previous.table === table && previous.database === database;
  const next = {
    columns: result.columns,
    rows: result.rows,
    sql,
    database,
    table,
    editable,
    primaryKeys: sameTable ? previous.primaryKeys : [],
    sort: context.sort || null,
    page: result.page || 1,
    pageSize: result.pageSize || DEFAULT_RESULT_PAGE_SIZE,
    total: result.total ?? null,
    pageCount: result.pageCount ?? null,
    paged: Boolean(result.paged),
    summary: context.summary || ''
  };
  // 列结构一致时仅替换数据行，表头（含排序箭头元素）保持原样。
  const partial = context.partial && previous && $('#sql-result tbody')
    && sameColumns(previous.columns, next.columns);
  state.mysql.result = next;

  if (partial) {
    $('#sql-result tbody').innerHTML = buildResultBodyHtml(next);
    updateResultHeaderSort(next);
    // 局部刷新时也要同步分页栏的页码/按钮状态。
    renderPaginationBar(next);
  } else {
    renderResultTable();
  }
  const summary = context.summary
    || (result.total !== null && result.total !== undefined
      ? `共 ${result.total} 条 · 第 ${result.page}/${result.pageCount} 页`
      : result.message || `${result.rows.length} 行`);
  $('#sql-summary').textContent = summary;

  // 可编辑时异步加载主键缓存（不阻塞首次渲染）；加载完成后无视觉变化，仅供编辑/删除定位行。
  if (editable && !state.mysql.result.primaryKeys.length) {
    getTablePrimaryKeys(database, table).then((keys) => {
      if (state.mysql.result && state.mysql.result.table === table && state.mysql.result.database === database) {
        state.mysql.result.primaryKeys = keys;
      }
    }).catch(() => {});
  }
}

// 渲染分页栏：总数未知时仍允许向前翻页，避免出现"越查越少"时无路可走。
function renderPaginationBar(result) {
  const container = $('#sql-pagination');
  if (!result || !result.paged) {
    container.innerHTML = '';
    return;
  }
  const { page, pageCount, total, pageSize, rows } = result;
  const hasTotal = typeof total === 'number';
  const info = hasTotal ? `共 ${total} 条 · 每页 ${pageSize} 条` : `每页 ${pageSize} 条`;
  const position = hasTotal ? `第 ${page} / ${pageCount} 页` : `第 ${page} 页`;
  const firstDisabled = page <= 1 ? ' disabled' : '';
  const prevDisabled = page <= 1 ? ' disabled' : '';
  // 总数统计失败时，用"本页不足一页"判断是否已到末页。
  const atEnd = hasTotal ? page >= pageCount : rows.length < pageSize;
  const nextDisabled = atEnd ? ' disabled' : '';
  const lastDisabled = atEnd ? ' disabled' : '';
  const sizes = RESULT_PAGE_SIZES.map((size) =>
    `<option value="${size}"${size === pageSize ? ' selected' : ''}>${size} 条/页</option>`
  ).join('');
  container.innerHTML = `
    <span class="pagination-info">${info}</span>
    <div class="pagination-actions">
      <button class="mini-btn" type="button" data-page-action="first"${firstDisabled}>首页</button>
      <button class="mini-btn" type="button" data-page-action="prev"${prevDisabled}>上一页</button>
      <span class="pagination-position">${position}</span>
      <button class="mini-btn" type="button" data-page-action="next"${nextDisabled}>下一页</button>
      <button class="mini-btn" type="button" data-page-action="last"${lastDisabled}>末页</button>
      <select class="pagination-size" data-page-size title="每页条数">${sizes}</select>
    </div>`;
}

// 根据 state.mysql.result 渲染结果表格（翻页/编辑后复用）。
function renderResultTable() {
  const result = state.mysql.result;
  if (!result) return;
  const { columns, sort, editable } = result;
  const head = columns.map((column, index) => {
    const active = sort?.colIndex === index;
    const arrow = active ? (sort.direction === 'asc' ? ' ▲' : ' ▼') : '';
    return `<th class="sortable${active ? ' sorted' : ''}" data-sort-col="${index}" title="点击重新执行 SQL 排序"><span class="col-label">${esc(column)}</span><span class="sort-arrow">${arrow}</span></th>`;
  }).join('') + (editable ? '<th class="row-actions-th">操作</th>' : '');
  $('#sql-result').innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${buildResultBodyHtml(result)}</tbody></table>`;
  renderPaginationBar(result);
}

// 表头点击排序：同列切换升/降，换列则升序；均回到第 1 页并重新执行 SQL。
async function handleSortClick(colIndex) {
  const result = state.mysql.result;
  if (!result || !result.paged || state.mysql.querying) return;
  const current = result.sort;
  const sort = current && current.colIndex === colIndex
    ? { colIndex, direction: current.direction === 'asc' ? 'desc' : 'asc' }
    : { colIndex, direction: 'asc' };
  await reloadCurrentResult({ sort, page: 1 });
}

// 沿用当前 SQL 与上下文重新查询（排序、翻页、编辑/删除后刷新共用）。
async function reloadCurrentResult(options = {}) {
  const result = state.mysql.result;
  if (!result || !result.sql) return;
  const sort = options.sort !== undefined ? options.sort : result.sort;
  const page = options.page !== undefined ? options.page : result.page;
  const pageSize = options.pageSize !== undefined ? options.pageSize : result.pageSize;
  const sortColumn = sort ? result.columns[sort.colIndex] : '';
  await runSqlQuery(result.sql, {
    database: result.database,
    table: result.table,
    sort,
    page,
    pageSize,
    sortColumn,
    summary: result.summary || undefined,
    reload: true
  });
}

// 编辑结果行：弹窗展示各列当前值，确认后生成 UPDATE 并执行。
function openEditRowModal(rowIndex) {
  const result = state.mysql.result;
  if (!result || !result.editable) return toast('当前结果不支持编辑', 'error');
  const row = result.rows[rowIndex];
  if (!row) return toast('未找到该行数据', 'error');
  const body = result.columns.map((col, i) => field(`col_${i}`, col, row[i] === null || row[i] === 'NULL' ? '' : String(row[i] ?? ''))).join('');
  showModal({
    title: `编辑行 · ${result.table}`,
    body,
    wide: true,
    submitText: '保存修改',
    onConfirm: async (form) => {
      const newValues = result.columns.map((_, i) => formValue(form, `col_${i}`));
      const { sql: where, usingPk } = buildRowWhere(result.columns, row, result.primaryKeys);
      if (!usingPk) {
        const ok = await confirmAction(
          '该表没有主键',
          '将使用当前行的全部字段值定位这一行，可能同时修改内容完全相同的其它行。确定继续吗？',
          '继续修改'
        );
        if (!ok) return false;
      }
      const sets = result.columns.map((col, i) => `\`${col}\` = ${sqlEscape(newValues[i])}`).join(', ');
      const sql = `UPDATE \`${result.table}\` SET ${sets} WHERE ${where} LIMIT 1`;
      await call('mysql:execute', { sql, database: result.database, config: readMysqlConfig() });
      toast('记录已更新');
      await refreshCurrentResult();
      return true;
    }
  });
}

// 删除结果行：确认后用主键定位，生成 DELETE 并执行。
async function deleteResultRow(rowIndex) {
  const result = state.mysql.result;
  if (!result || !result.editable) return toast('当前结果不支持删除', 'error');
  const row = result.rows[rowIndex];
  if (!row) return toast('未找到该行数据', 'error');
  const { sql: where, usingPk } = buildRowWhere(result.columns, row, result.primaryKeys);
  const summary = result.columns.slice(0, 3).map((c, i) => `${c}=${row[i] ?? 'NULL'}`).join('，');
  const ok = await confirmAction(
    '删除记录',
    `确定删除这条记录吗？${summary ? `（${summary}）` : ''}${usingPk ? '' : ' 注意：该表没有主键，将用全部字段值定位，可能同时删除内容相同的其它行。'}`,
    '确认删除'
  );
  if (!ok) return;
  const sql = `DELETE FROM \`${result.table}\` WHERE ${where} LIMIT 1`;
  await call('mysql:execute', { sql, database: result.database, config: readMysqlConfig() });
  toast('记录已删除');
  await refreshCurrentResult();
}

// 编辑/删除后重新执行当前查询，保持当前排序与页码。
async function refreshCurrentResult() {
  await reloadCurrentResult();
}

async function runDdl(sql, successMessage, database = state.mysql.selectedDb) {
  await call('mysql:execute', {
    sql,
    database,
    config: readMysqlConfig()
  });
  toast(successMessage);
  await loadMysqlMetadata();
}

function assertSqlIdentifier(value, label) {
  const name = String(value ?? '').trim();
  if (!/^[A-Za-z0-9_$]+$/.test(name)) {
    throw new Error(`${label}只能包含字母、数字、下划线和美元符号`);
  }
  return name;
}

function clearCurrentResult() {
  state.mysql.result = null;
  $('#sql-editor').value = '';
  $('#sql-result').innerHTML = '';
  $('#sql-pagination').innerHTML = '';
  $('#sql-summary').textContent = '';
}

function openCreateDatabaseModal() {
  showModal({
    title: '新建数据库',
    body: field('name', '数据库名称', '', 'text', 'placeholder="例如 app_db"'),
    onConfirm: async (form) => {
      const name = formValue(form, 'name');
      if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error('数据库名称只能包含字母、数字和下划线');
      await runDdl(`CREATE DATABASE IF NOT EXISTS \`${name}\` DEFAULT CHARACTER SET utf8mb4`, '数据库已创建');
      state.mysql.selectedDb = name;
      state.mysql.expandedDbs[name] = true;
      await loadTables(name);
      renderMysqlTree();
      renderCurrentDb();
      return true;
    }
  });
}

const TABLE_COLUMN_TYPES = [
  'INT', 'BIGINT', 'SMALLINT', 'TINYINT', 'VARCHAR', 'CHAR', 'TEXT',
  'LONGTEXT', 'MEDIUMTEXT', 'DECIMAL', 'FLOAT', 'DOUBLE', 'DATE',
  'DATETIME', 'TIMESTAMP', 'TIME', 'JSON', 'BOOLEAN'
];
const LENGTH_REQUIRED_TYPES = ['VARCHAR', 'CHAR'];
const PRECISION_TYPES = ['DECIMAL', 'NUMERIC', 'FLOAT', 'DOUBLE'];
const INTEGER_TYPES = ['INT', 'BIGINT', 'SMALLINT', 'TINYINT', 'MEDIUMINT'];

function formatColumnType(type, length) {
  const t = String(type || '').toUpperCase();
  const len = String(length || '').trim();
  if (LENGTH_REQUIRED_TYPES.includes(t)) return len ? `${t}(${len})` : t;
  if (PRECISION_TYPES.includes(t)) return len ? `${t}(${len})` : t;
  return t;
}

function formatColumnDefault(value) {
  const v = String(value == null ? '' : value).trim();
  if (!v) return '';
  if (/^CURRENT_TIMESTAMP(\(\))?$/i.test(v)) return v.toUpperCase();
  if (/^NULL$/i.test(v)) return 'NULL';
  return `'${v.replace(/'/g, "''")}'`;
}

// 由列定义生成 CREATE TABLE SQL。抽成纯函数便于测试与 SQL 预览复用。
function buildCreateTableSql(name, columns, opts = {}) {
  const BT = '`';
  const table = String(name || '').trim();
  if (!/^[A-Za-z0-9_]+$/.test(table)) throw new Error('表名只能包含字母、数字和下划线');
  if (!Array.isArray(columns) || !columns.length) throw new Error('至少需要一个字段');
  const seen = new Set();
  const defs = [];
  const pk = [];
  columns.forEach((c) => {
    const colName = String(c.name || '').trim();
    if (!/^[A-Za-z0-9_]+$/.test(colName)) throw new Error(`字段名「${colName || '(空)'}」只能包含字母、数字和下划线`);
    if (seen.has(colName.toLowerCase())) throw new Error(`字段名「${colName}」重复`);
    seen.add(colName.toLowerCase());
    const type = String(c.type || '').toUpperCase();
    const len = String(c.length || '').trim();
    if (LENGTH_REQUIRED_TYPES.includes(type) && !len) throw new Error(`字段「${colName}」的 ${type} 类型需要填写长度`);
    if (c.autoIncrement && !INTEGER_TYPES.includes(type)) throw new Error(`自增字段「${colName}」必须是整数类型`);
    if (c.autoIncrement && !c.primary) throw new Error(`自增字段「${colName}」必须同时勾选「主键」`);
    let def = `${BT}${colName}${BT} ${formatColumnType(type, len)}`;
    def += (c.primary || !c.nullable) ? ' NOT NULL' : ' NULL';
    if (c.autoIncrement) def += ' AUTO_INCREMENT';
    const dflt = formatColumnDefault(c.defaultValue);
    if (dflt) def += ` DEFAULT ${dflt}`;
    defs.push(def);
    if (c.primary) pk.push(`${BT}${colName}${BT}`);
  });
  if (pk.length) defs.push(`PRIMARY KEY (${pk.join(', ')})`);
  const engine = String(opts.engine || 'InnoDB').trim() || 'InnoDB';
  const charset = String(opts.charset || 'utf8mb4').trim() || 'utf8mb4';
  return `CREATE TABLE ${BT}${table}${BT} (\n  ${defs.join(',\n  ')}\n) ENGINE=${engine} DEFAULT CHARSET=${charset}`;
}

function createColumnRowHtml(data = {}) {
  const d = {
    name: '', type: 'INT', length: '', nullable: false,
    primary: false, autoIncrement: false, defaultValue: '', ...data
  };
  const options = TABLE_COLUMN_TYPES.map((t) =>
    `<option value="${t}" ${d.type === t ? 'selected' : ''}>${t}</option>`
  ).join('');
  const checked = (v) => (v ? 'checked' : '');
  return `
    <div class="col-row col-grid" data-col-row>
      <input class="col-name" type="text" placeholder="列名" value="${esc(d.name)}" />
      <select class="col-type">${options}</select>
      <input class="col-length" type="text" placeholder="长度" value="${esc(d.length)}" />
      <label class="col-flag"><input type="checkbox" class="col-null" ${checked(d.nullable)} /> 允许NULL</label>
      <label class="col-flag"><input type="checkbox" class="col-pk" ${checked(d.primary)} /> 主键</label>
      <label class="col-flag"><input type="checkbox" class="col-ai" ${checked(d.autoIncrement)} /> 自增</label>
      <input class="col-default" type="text" placeholder="默认值" value="${esc(d.defaultValue)}" />
      <button type="button" class="col-remove" title="删除该字段">×</button>
    </div>
  `;
}

function collectTableColumns(form) {
  return Array.from(form.querySelectorAll('[data-col-row]')).map((row) => ({
    name: row.querySelector('.col-name').value,
    type: row.querySelector('.col-type').value,
    length: row.querySelector('.col-length').value,
    nullable: row.querySelector('.col-null').checked,
    primary: row.querySelector('.col-pk').checked,
    autoIncrement: row.querySelector('.col-ai').checked,
    defaultValue: row.querySelector('.col-default').value
  }));
}

function openCreateTableModal() {
  if (!state.mysql.selectedDb) return toast('请先选择数据库', 'error');
  const initialRows = createColumnRowHtml({ name: 'id', type: 'INT', primary: true, autoIncrement: true });
  showModal({
    title: '新建数据表',
    wide: true,
    submitText: '创建表',
    body: `
      ${field('name', '表名', '', 'text', 'placeholder="例如 users"')}
      <div class="col-editor">
        <div class="col-editor-head">
          <span>字段定义</span>
          <button type="button" class="mini-btn col-add">+ 添加字段</button>
        </div>
        <div class="col-grid col-head">
          <span>列名</span><span>类型</span><span>长度</span><span>允许NULL</span>
          <span>主键</span><span>自增</span><span>默认值</span><span></span>
        </div>
        <div class="col-rows">${initialRows}</div>
      </div>
      <div class="col-options">
        <label class="field"><span>字符集</span><select name="charset">
          <option value="utf8mb4" selected>utf8mb4（推荐）</option>
          <option value="utf8">utf8</option>
          <option value="gbk">gbk</option>
        </select></label>
        <label class="field"><span>存储引擎</span><select name="engine">
          <option value="InnoDB" selected>InnoDB（推荐）</option>
          <option value="MyISAM">MyISAM</option>
        </select></label>
      </div>
      <pre class="sql-preview"></pre>
      <div class="hint">自增字段须为整数类型且同时勾选「主键」；VARCHAR/CHAR 需要填写长度。默认值留空表示不设置，CURRENT_TIMESTAMP / NULL 会作为表达式处理。</div>
    `,
    onReady: (form) => {
      const rowsEl = form.querySelector('.col-rows');
      const previewEl = form.querySelector('.sql-preview');
      const refresh = () => {
        try {
          const cols = collectTableColumns(form);
          previewEl.textContent = buildCreateTableSql(formValue(form, 'name'), cols, {
            charset: formValue(form, 'charset'), engine: formValue(form, 'engine')
          });
          previewEl.classList.remove('error');
        } catch (error) {
          previewEl.textContent = `SQL 预览：${error.message}`;
          previewEl.classList.add('error');
        }
      };
      form.querySelector('.col-add').addEventListener('click', () => {
        rowsEl.insertAdjacentHTML('beforeend', createColumnRowHtml());
        refresh();
      });
      rowsEl.addEventListener('click', (event) => {
        const btn = event.target.closest('.col-remove');
        if (!btn) return;
        if (rowsEl.querySelectorAll('[data-col-row]').length <= 1) return toast('至少保留一个字段', 'error');
        btn.closest('[data-col-row]').remove();
        refresh();
      });
      form.addEventListener('input', refresh);
      form.addEventListener('change', refresh);
      refresh();
    },
    onConfirm: async (form) => {
      const cols = collectTableColumns(form);
      const sql = buildCreateTableSql(formValue(form, 'name'), cols, {
        charset: formValue(form, 'charset'), engine: formValue(form, 'engine')
      });
      await runDdl(sql, '数据表已创建');
      return true;
    }
  });
}

async function handleTableAction(action) {
  const table = state.mysql.selectedTable;
  const database = state.mysql.selectedDb;
  if (!table || !database) return toast('请先选择数据表', 'error');
  if (action === 'data') return showTableData(database, table);
  if (action === 'structure') return showTableStructure(database, table);
  if (action === 'rename') return renameTable(database, table);
  if (action === 'truncate') return truncateTable(database, table);
  if (action === 'drop') return dropTable(database, table);
}

// 右键菜单动作统一入口：database/table 由菜单携带，不依赖当前选中状态。
async function handleMysqlContextAction({ action, database, table } = {}) {
  if (!database) throw new Error('缺少数据库名称');
  switch (action) {
    case 'import': return importDatabaseData(database);
    case 'export': return exportDatabaseData(database);
    case 'backup': return backupDatabaseData(database);
    case 'dropDatabase': return dropDatabase(database);
    case 'viewData':
      state.mysql.selectedDb = database;
      state.mysql.expandedDbs[database] = true;
      renderMysqlTree();
      renderCurrentDb();
      return selectTable(table, database);
    case 'rename': return renameTable(database, table);
    case 'copyStructure': return copyTable(database, table, false);
    case 'copyData': return copyTable(database, table, true);
    case 'truncate': return truncateTable(database, table);
    case 'dropTable': return dropTable(database, table);
    default: return undefined;
  }
}

async function importDatabaseData(database) {
  const file = await call('app:selectFile');
  if (!file) return;
  const result = await call('mysql:import', {
    filePath: file,
    database,
    config: readMysqlConfig()
  });
  toast(`导入完成：${database}（${(result.size / 1024).toFixed(1)} KB）`);
  state.mysql.selectedDb = database;
  state.mysql.expandedDbs[database] = true;
  await loadTables(database);
  renderMysqlTree();
  renderCurrentDb();
}

async function exportDatabaseData(database) {
  const file = await call('app:saveFile', { defaultPath: `${database}.sql` });
  if (!file) return;
  const result = await call('mysql:export', {
    outputPath: file,
    database,
    config: readMysqlConfig()
  });
  toast(`导出完成：${result.outputPath}`);
}

async function backupDatabaseData(database) {
  const result = await call('mysql:backup', {
    database,
    config: readMysqlConfig()
  });
  toast(`备份完成：${result.outputPath}（${(result.size / 1024).toFixed(1)} KB）`);
}

async function dropDatabase(database) {
  assertSqlIdentifier(database, '数据库名');
  const yes = await confirmAction(
    '删除数据库',
    `确定删除数据库 ${database} 吗？其中所有数据表都会被删除，此操作不可撤销。`,
    '删除'
  );
  if (!yes) return;
  delete state.mysql.tablesByDb[database];
  delete state.mysql.expandedDbs[database];
  if (state.mysql.selectedDb === database) {
    state.mysql.selectedDb = '';
    state.mysql.selectedTable = '';
    clearCurrentResult();
  }
  await runDdl(`DROP DATABASE \`${database}\``, '数据库已删除', '');
}

async function renameTable(database, table) {
  assertSqlIdentifier(database, '数据库名');
  assertSqlIdentifier(table, '表名');
  await showModal({
    title: '重命名数据表',
    body: field('name', '新表名', table),
    onConfirm: async (form) => {
      const next = assertSqlIdentifier(formValue(form, 'name'), '表名');
      if (next === table) return true;
      if ((state.mysql.tablesByDb[database] || []).includes(next)) throw new Error('目标表名已存在');
      const wasSelected = state.mysql.selectedDb === database && state.mysql.selectedTable === table;
      await runDdl(`RENAME TABLE \`${database}\`.\`${table}\` TO \`${database}\`.\`${next}\``, '数据表已重命名', '');
      if (wasSelected) state.mysql.selectedTable = next;
      await loadTables(database);
      if (wasSelected) {
        // 当前结果若来自被重命名的表，重新查询新表名，避免后续翻页仍用旧 SQL。
        if (state.mysql.result?.table === table) await showTableData(database, next);
        else renderTableInfo();
      }
      return true;
    }
  });
}

async function copyTable(database, source, withData) {
  assertSqlIdentifier(database, '数据库名');
  assertSqlIdentifier(source, '表名');
  await showModal({
    title: withData ? '复制表结构和数据' : '复制表结构',
    body: field('name', '新表名', `${source}_copy`),
    onConfirm: async (form) => {
      const next = assertSqlIdentifier(formValue(form, 'name'), '表名');
      if (next === source) throw new Error('新表名不能与源表相同');
      if ((state.mysql.tablesByDb[database] || []).includes(next)) throw new Error('目标表名已存在');
      const qualifiedSource = `\`${database}\`.\`${source}\``;
      const qualifiedNext = `\`${database}\`.\`${next}\``;
      const sql = `CREATE TABLE ${qualifiedNext} LIKE ${qualifiedSource}`
        + (withData ? `; INSERT INTO ${qualifiedNext} SELECT * FROM ${qualifiedSource}` : '');
      await call('mysql:execute', { sql, database: '', config: readMysqlConfig() });
      toast(withData ? '表结构和数据已复制' : '表结构已复制');
      await loadMysqlMetadata();
      await loadTables(database);
      return true;
    }
  });
}

async function truncateTable(database, table) {
  assertSqlIdentifier(database, '数据库名');
  assertSqlIdentifier(table, '表名');
  const yes = await confirmAction(
    '清空数据表',
    `确定清空 ${database}.${table} 的全部数据吗？此操作不可撤销。`,
    '清空'
  );
  if (!yes) return;
  await runDdl(`TRUNCATE TABLE \`${database}\`.\`${table}\``, '数据表已清空', '');
  if (state.mysql.result?.database === database && state.mysql.result?.table === table) {
    await refreshCurrentResult();
  }
}

async function dropTable(database, table) {
  assertSqlIdentifier(database, '数据库名');
  assertSqlIdentifier(table, '表名');
  const yes = await confirmAction(
    '删除数据表',
    `确定删除 ${database}.${table} 吗？此操作不可撤销。`,
    '删除'
  );
  if (!yes) return;
  if (state.mysql.selectedDb === database && state.mysql.selectedTable === table) {
    state.mysql.selectedTable = '';
    clearCurrentResult();
    renderTableInfo();
  }
  await runDdl(`DROP TABLE \`${database}\`.\`${table}\``, '数据表已删除', '');
  await loadTables(database);
}

/* ------------------------------ PHP ------------------------------ */

// 导入 PHP 压缩包时的进度窗口：选择文件后立即弹出，按后端分阶段进度更新。
const PHP_IMPORT_STEPS = [
  { key: 'verify', label: '校验压缩包' },
  { key: 'extract', label: '解压文件' },
  { key: 'detect', label: '识别 PHP 版本' },
  { key: 'install', label: '安装并生成配置' },
  { key: 'done', label: '完成' }
];

function showPhpImportDialog(archivePath) {
  closePhpImportDialog();
  const fileName = String(archivePath || '').split(/[\\/]/).pop() || 'PHP 压缩包';
  const overlay = document.createElement('div');
  overlay.id = 'php-import-overlay';
  overlay.className = 'php-import-overlay';
  overlay.innerHTML = `
    <div class="php-import-card">
      <div class="startup-spinner"></div>
      <h2>正在导入 PHP</h2>
      <p class="muted php-import-file" id="php-import-file">${esc(fileName)}</p>
      <div class="php-import-progress-row">
        <div class="php-import-track"><div class="php-import-fill" id="php-import-fill"></div></div>
        <span class="php-import-percent" id="php-import-percent">0%</span>
      </div>
      <p class="php-import-message" id="php-import-message">准备导入…</p>
      <div class="php-import-steps" id="php-import-steps">
        ${PHP_IMPORT_STEPS.map((step) => `
          <div class="php-import-step pending" data-step="${step.key}">
            <span class="php-import-step-dot"></span>
            <span class="php-import-step-label">${esc(step.label)}</span>
            <span class="php-import-step-state">等待</span>
          </div>`).join('')}
      </div>
      <div class="php-import-error hidden" id="php-import-error"></div>
      <div class="php-import-actions hidden" id="php-import-actions">
        <button class="btn btn-primary" id="php-import-close" type="button">关闭</button>
      </div>
      <p class="muted small php-import-tip">导入过程可能需要几十秒，请勿关闭软件</p>
    </div>`;
  document.body.appendChild(overlay);
}

function updatePhpImportDialog(payload = {}) {
  const overlay = $('#php-import-overlay');
  if (!overlay) return;
  const message = typeof payload === 'string' ? payload : (payload.message || '');
  const phase = payload.phase;
  const percent = Number.isFinite(payload.percent)
    ? Math.max(0, Math.min(100, payload.percent))
    : null;

  if (message) {
    const messageEl = $('#php-import-message');
    if (messageEl) messageEl.textContent = message;
  }
  if (percent !== null) {
    const fill = $('#php-import-fill');
    const label = $('#php-import-percent');
    if (fill) fill.style.width = `${percent}%`;
    if (label) label.textContent = `${percent}%`;
  }

  const activeIndex = PHP_IMPORT_STEPS.findIndex((step) => step.key === phase);
  if (activeIndex < 0) return;
  PHP_IMPORT_STEPS.forEach((step, index) => {
    const row = $(`#php-import-steps .php-import-step[data-step="${step.key}"]`);
    if (!row) return;
    const state = row.querySelector('.php-import-step-state');
    row.classList.remove('pending', 'active', 'done');
    if (index < activeIndex) {
      row.classList.add('done');
      if (state) state.textContent = '完成';
    } else if (index === activeIndex) {
      const finished = phase === 'done';
      row.classList.add(finished ? 'done' : 'active');
      if (state) state.textContent = finished ? '完成' : '进行中';
    } else {
      row.classList.add('pending');
      if (state) state.textContent = '等待';
    }
  });
}

function failPhpImportDialog(message) {
  const overlay = $('#php-import-overlay');
  if (!overlay) return;
  const spinner = overlay.querySelector('.startup-spinner');
  if (spinner) spinner.classList.add('failed');
  const messageEl = $('#php-import-message');
  if (messageEl) messageEl.textContent = '导入失败';
  const errorEl = $('#php-import-error');
  if (errorEl) {
    errorEl.textContent = message || '未知错误';
    errorEl.classList.remove('hidden');
  }
  const actions = $('#php-import-actions');
  if (actions) actions.classList.remove('hidden');
  const close = $('#php-import-close');
  if (close) close.addEventListener('click', () => closePhpImportDialog());
}

function finishPhpImportDialog() {
  const overlay = $('#php-import-overlay');
  if (!overlay) return Promise.resolve();
  updatePhpImportDialog({ phase: 'done', message: '导入完成', percent: 100 });
  const spinner = overlay.querySelector('.startup-spinner');
  if (spinner) spinner.classList.add('done');
  return new Promise((resolve) => {
    setTimeout(() => {
      closePhpImportDialog();
      resolve();
    }, 700);
  });
}

function closePhpImportDialog() {
  const overlay = $('#php-import-overlay');
  if (overlay) overlay.remove();
}

function bindPhpEvents() {
  const openOfficialDownload = async () => {
    try {
      await call('app:openUrl', { url: 'https://windows.php.net/download/' });
    } catch (error) {
      toast(error.message, 'error');
    }
  };
  $('#php-download').addEventListener('click', openOfficialDownload);
  $('#php-download-link').addEventListener('click', openOfficialDownload);

  window.stackdesk.onPhpImportProgress?.((payload) => {
    updatePhpImportDialog(payload);
    const message = typeof payload === 'string' ? payload : (payload?.message || '');
    setStatus('#php-import-status', message || '');
  });
  $('#php-import').addEventListener('click', async () => {
    const button = $('#php-import');
    try {
      const archivePath = await call('php:selectArchive');
      if (!archivePath) return;
      button.disabled = true;
      setStatus('#php-import-status', '准备导入…');
      showPhpImportDialog(archivePath);
      const result = await call('php:importArchive', { archivePath });
      await finishPhpImportDialog();
      setStatus('#php-import-status', '');
      toast(`已导入 ${result.version.name}，可在版本列表中切换`);
      await loadPhp();
    } catch (error) {
      failPhpImportDialog(error.message);
      setStatus('#php-import-status', '', false);
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  });

  $('#php-add').addEventListener('click', () => openPhpVersionModal());
  $('#php-terminal').addEventListener('click', async () => {
    try {
      const result = await call('php:openTerminal');
      toast(`已打开 CLI 终端，PATH 已加入 ${result.binDir}`);
    } catch (error) {
      toast(error.message, 'error');
    }
  });
  $('#php-ini-save').addEventListener('click', async () => {
    try {
      const result = await call('php:saveIni', { content: $('#php-ini-editor').value });
      $('#php-ini-path').textContent = result.path;
      toast('php.ini 已保存');
      await loadPhpExtensions().catch(() => {});
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $('#php-extensions-refresh').addEventListener('click', () => {
    loadPhpExtensions().catch((error) => toast(error.message, 'error'));
  });

  $('#php-extension-list').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-extension]');
    if (!button || button.disabled) return;
    const id = button.dataset.extension;
    const enabled = button.getAttribute('aria-checked') !== 'true';
    button.disabled = true;
    try {
      const result = await call('php:setExtension', { id, enabled });
      const extra = [];
      if (result.restarted) extra.push('PHP-CGI 已重启');
      if (result.restartError) extra.push(`重启失败：${result.restartError}`);
      toast(`${id} 已${enabled ? '启用' : '禁用'}${extra.length ? `，${extra.join('；')}` : ''}`,
        result.restartError ? 'error' : 'info');
      await loadPhp();
    } catch (error) {
      toast(error.message, 'error');
      button.disabled = false;
    }
  });

  $('#php-version-list').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const version = state.config.php.versions.find((item) => item.id === button.dataset.id);
    if (!version) return;
    try {
      if (button.dataset.action === 'active') {
        const result = await call('php:setVersion', { id: version.id });
        const extra = [];
        if (result.restarted) extra.push('PHP-CGI 已自动重启');
        if (result.skipped) extra.push('PHP-CGI 未运行，无需重启');
        if (result.restartError) extra.push(`重启失败：${result.restartError}`);
        toast(`已切换到 ${version.name}${extra.length ? `，${extra.join('；')}` : ''}`,
          result.restartError ? 'error' : 'info');
        await loadPhp();
      } else if (button.dataset.action === 'test') {
        const info = await call('php:test', { phpPath: version.phpPath });
        toast(info);
      } else if (button.dataset.action === 'delete') {
        const yes = await confirmAction('删除 PHP 版本', `确定从列表中移除 ${version.name} 吗？`, '删除');
        if (!yes) return;
        const result = await call('php:removeVersion', { id: version.id });
        const extra = [];
        if (result.restarted) extra.push('PHP-CGI 已自动重启');
        if (result.restartError) extra.push(`重启失败：${result.restartError}`);
        toast(`PHP 版本已移除${extra.length ? `，${extra.join('；')}` : ''}`,
          result.restartError ? 'error' : 'info');
        await loadPhp();
      }
    } catch (error) {
      toast(error.message, 'error');
    }
  });
}

async function loadPhp() {
  state.config = await call('app:getConfig');
  renderPhpVersions();

  const info = await call('php:cliInfo');
  if (info.version) {
    $('#php-active').innerHTML = `
      <div>
        <strong>${esc(info.version.name)}</strong>
        <p>可执行文件：${esc(info.version.phpPath)}</p>
        <p>CLI 启动器：${esc(info.executablePath)}</p>
      </div>
      <span class="badge">当前生效</span>
    `;
  } else {
    $('#php-active').innerHTML = '<div class="muted">尚未配置 PHP 版本，请点击「添加版本」。</div>';
  }

  const ini = await call('php:getIni');
  $('#php-ini-path').textContent = ini.path;
  $('#php-ini-editor').value = ini.content || '';
  await loadPhpExtensions();
}

async function loadPhpExtensions() {
  const host = $('#php-extension-list');
  host.innerHTML = '<div class="muted">正在读取扩展状态…</div>';
  const items = await call('php:listExtensions');
  renderPhpExtensions(items);
}

function renderPhpExtensions(items) {
  const host = $('#php-extension-list');
  if (!items.length) {
    host.innerHTML = '<div class="empty">暂无可用扩展</div>';
    return;
  }
  host.innerHTML = items.map((item) => {
    const state = item.available ? (item.enabled ? '已启用' : '未启用') : '内置未提供';
    return `
      <div class="extension-card ${item.enabled ? 'enabled' : ''} ${item.available ? '' : 'unavailable'}">
        <div class="extension-head">
          <strong>${esc(item.label)}</strong>
          <span class="extension-name">${esc(item.id)}</span>
        </div>
        <p>${esc(item.description)}</p>
        <div class="extension-foot">
          <span class="muted small">${esc(item.group || '常用')} · ${esc(state)}</span>
          <button class="switch" type="button" role="switch" aria-checked="${item.enabled}"
            aria-label="${item.enabled ? '禁用' : '启用'} ${esc(item.label)}"
            title="${item.available ? `${item.enabled ? '禁用' : '启用'} ${esc(item.label)}` : '当前 PHP 未提供该扩展'}"
            data-extension="${esc(item.id)}" ${item.available ? '' : 'disabled'}>
            <span class="switch-thumb"></span>
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function renderPhpVersions() {
  const versions = state.config.php.versions || [];
  if (!versions.length) {
    $('#php-version-list').innerHTML = '<div class="empty">暂无 PHP 版本配置</div>';
    return;
  }
  $('#php-version-list').innerHTML = versions.map((version) => {
    const active = version.id === state.config.php.activeVersionId;
    return `
      <div class="version-card ${active ? 'active' : ''}">
        <div class="version-title">
          <strong>${esc(version.name)}</strong>
          ${active ? '<span class="badge">使用中</span>' : ''}
        </div>
        <div class="version-path">php：${esc(version.phpPath)}<br />ini：${esc(version.iniPath || '默认 php.ini')}</div>
        <div class="version-actions">
          <button class="mini-btn" data-action="test" data-id="${esc(version.id)}">测试</button>
          ${active ? '' : `<button class="mini-btn" data-action="active" data-id="${esc(version.id)}">切换</button>`}
          <button class="mini-btn" data-action="delete" data-id="${esc(version.id)}">删除</button>
        </div>
      </div>
    `;
  }).join('');
}

function openPhpVersionModal() {
  showModal({
    title: '添加 PHP 版本',
    body: `
      ${field('name', '版本名称', '', 'text', 'placeholder="例如 PHP 8.2"')}
      ${field('phpPath', 'php.exe 路径', '', 'text', 'placeholder="C:/php/php-8.2/php.exe 或直接填写 php"')}
      ${field('iniPath', 'php.ini 路径（可选）', '', 'text', 'placeholder="C:/php/php-8.2/php.ini"')}
      <div class="hint">添加后可在版本卡片中点击「测试」验证路径，点击「切换」生成 CLI 启动器。</div>
    `,
    onConfirm: async (form) => {
      const input = {
        name: formValue(form, 'name'),
        phpPath: formValue(form, 'phpPath'),
        iniPath: formValue(form, 'iniPath')
      };
      await call('php:addVersion', input);
      toast('PHP 版本已添加');
      await loadPhp();
      return true;
    }
  });
}

/* ------------------------------ Redis ------------------------------ */

function bindRedisEvents() {
  $('#redis-save-config').addEventListener('click', async () => {
    try {
      state.config = await call('app:updateConfig', { section: 'redis', patch: readRedisConfig() });
      toast('Redis 配置已保存');
      renderRedisConfig();
    } catch (error) {
      toast(error.message, 'error');
    }
  });

  $('#redis-test').addEventListener('click', async () => {
    try {
      setStatus('#redis-connection-status', '正在连接...');
      await call('redis:stats', { config: readRedisConfig() });
      setStatus('#redis-connection-status', '连接成功');
      toast('Redis 连接成功');
      await refreshRedis();
    } catch (error) {
      setStatus('#redis-connection-status', error.message, true);
    }
  });

  $('#redis-refresh').addEventListener('click', () => refreshRedis().catch((error) => toast(error.message, 'error')));
  $('#redis-search').addEventListener('click', () => searchRedisKeys().catch((error) => toast(error.message, 'error')));
  $('#redis-pattern').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') searchRedisKeys().catch((error) => toast(error.message, 'error'));
  });

  $('#redis-key-list').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-key]');
    if (!button) return;
    await selectRedisKey(button.dataset.key);
  });

  $('#redis-add').addEventListener('click', () => openRedisSetModal());

  $('#redis-delete').addEventListener('click', async () => {
    if (!state.redis.selectedKey) return toast('请先选择键', 'error');
    const yes = await confirmAction('删除键', `确定删除 Redis 键「${state.redis.selectedKey}」吗？`, '删除');
    if (!yes) return;
    try {
      await call('redis:delete', { key: state.redis.selectedKey, config: readRedisConfig() });
      state.redis.selectedKey = '';
      $('#redis-detail').innerHTML = '<div class="empty">请选择左侧键查看内容</div>';
      await searchRedisKeys();
      toast('键已删除');
    } catch (error) {
      toast(error.message, 'error');
    }
  });
}

function readRedisConfig() {
  return {
    host: $('#redis-host').value.trim() || '127.0.0.1',
    port: Number($('#redis-port').value) || 6379,
    password: $('#redis-password').value,
    database: Number($('#redis-database').value) || 0,
    executable: $('#redis-executable').value.trim() || 'redis-cli'
  };
}

function renderRedisConfig() {
  const config = state.config?.redis;
  if (!config) return;
  $('#redis-host').value = config.host || '';
  $('#redis-port').value = config.port || 6379;
  $('#redis-password').value = config.password || '';
  $('#redis-database').value = config.database || 0;
  $('#redis-executable').value = config.executable || 'redis-cli';
}

async function refreshRedis() {
  await Promise.all([loadRedisStats(), searchRedisKeys()]);
}

async function loadRedisStats() {
  try {
    const stats = await call('redis:stats', { config: readRedisConfig() });
    setStatus('#redis-connection-status', `Redis ${stats.version} 已连接`);
    $('#redis-stats').innerHTML = `
      <div class="mini-stat"><span>键数量</span><strong>${esc(stats.keys)}</strong></div>
      <div class="mini-stat"><span>内存占用</span><strong>${esc(stats.memory)}</strong></div>
      <div class="mini-stat"><span>客户端连接</span><strong>${esc(stats.clients)}</strong></div>
      <div class="mini-stat"><span>运行时间</span><strong>${formatUptime(stats.uptime)}</strong></div>
    `;
  } catch (error) {
    setStatus('#redis-connection-status', error.message, true);
    $('#redis-stats').innerHTML = `
      <div class="mini-stat"><span>键数量</span><strong>—</strong></div>
      <div class="mini-stat"><span>内存占用</span><strong>—</strong></div>
      <div class="mini-stat"><span>客户端连接</span><strong>—</strong></div>
      <div class="mini-stat"><span>运行时间</span><strong>—</strong></div>
    `;
    throw error;
  }
}

function formatUptime(seconds) {
  const value = Number(seconds) || 0;
  if (value < 60) return `${value}s`;
  if (value < 3600) return `${Math.floor(value / 60)}m`;
  if (value < 86400) return `${Math.floor(value / 3600)}h`;
  return `${Math.floor(value / 86400)}d`;
}

async function searchRedisKeys() {
  state.redis.keys = await call('redis:keys', {
    pattern: $('#redis-pattern').value.trim() || '*',
    config: readRedisConfig()
  });
  $('#redis-key-count').textContent = `${state.redis.keys.length} 个键`;
  $('#redis-key-list').innerHTML = state.redis.keys.length
    ? state.redis.keys.map((key) => `
        <button class="list-item ${key === state.redis.selectedKey ? 'active' : ''}" data-key="${esc(key)}">
          <span>${esc(key)}</span>
        </button>
      `).join('')
    : '<div class="empty">没有匹配的键</div>';
}

async function selectRedisKey(key) {
  try {
    const detail = await call('redis:keyDetail', { key, config: readRedisConfig() });
    state.redis.selectedKey = key;
    await searchRedisKeys();
    const ttlText = detail.ttl === -1 ? '永久' : detail.ttl === -2 ? '已过期' : `${detail.ttl} 秒`;
    let body = '';
    if (detail.entries?.length) {
      body = `
        <table>
          <thead><tr><th>${detail.type === 'zset' ? '成员' : '字段'}</th><th>值 / 分数</th></tr></thead>
          <tbody>${detail.entries.map((entry) => `<tr><td>${esc(entry.field)}</td><td>${esc(entry.value)}</td></tr>`).join('')}</tbody>
        </table>
      `;
    } else {
      body = `<div class="detail-value">${esc(detail.value || '（空值）')}</div>`;
    }
    $('#redis-detail').innerHTML = `
      <div class="detail-meta">
        <span class="badge">${esc(key)}</span>
        <span class="badge">类型 ${esc(detail.type)}</span>
        <span class="badge">TTL ${esc(ttlText)}</span>
      </div>
      ${body}
    `;
  } catch (error) {
    toast(error.message, 'error');
  }
}

function openRedisSetModal() {
  showModal({
    title: '新增 / 修改键值',
    body: `
      ${field('key', '键名', '', 'text', 'placeholder="例如 cache:user:1"')}
      <label class="field" style="margin-top:14px">
        <span>类型</span>
        <select name="type">
          <option value="string">String</option>
          <option value="hash">Hash</option>
          <option value="list">List</option>
          <option value="set">Set</option>
        </select>
      </label>
      ${field('field', '字段名（仅 Hash 需要）', '')}
      <label class="field" style="margin-top:14px"><span>值</span><textarea name="value" class="code-editor" spellcheck="false" placeholder="输入内容"></textarea></label>
      <div class="hint">List 使用 RPUSH 追加，Set 使用 SADD 添加，Hash 使用 HSET 写入字段。</div>
    `,
    onConfirm: async (form) => {
      const input = {
        key: formValue(form, 'key'),
        type: formValue(form, 'type'),
        field: formValue(form, 'field'),
        value: form.elements.value.value,
        config: readRedisConfig()
      };
      await call('redis:set', input);
      state.redis.selectedKey = input.key;
      await refreshRedis();
      await selectRedisKey(input.key);
      toast('键值已写入');
      return true;
    }
  });
}

init();

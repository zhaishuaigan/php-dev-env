// Electron 启动窗口的渲染逻辑：接收主进程推送的进度并实时绘制。
const SERVICE_ORDER = [
  ['php', 'PHP-CGI'],
  ['nginx', 'Nginx'],
  ['mysql', 'MySQL'],
  ['redis', 'Redis']
];
const STATE_LABELS = {
  pending: '等待中',
  starting: '启动中',
  already: '已运行',
  started: '已启动',
  failed: '失败'
};

const $ = (id) => document.getElementById(id);

function render(payload = {}) {
  const percent = Math.max(0, Math.min(100, Number(payload.percent) || 0));
  $('fill').style.width = `${percent}%`;
  $('percent').textContent = `${percent}%`;
  if (payload.message) $('message').textContent = payload.message;
  $('detail').textContent = payload.detail || '';

  const box = $('services');
  if (payload.phase === 'services' && payload.services) {
    box.classList.remove('hidden');
    box.innerHTML = SERVICE_ORDER.map(([name, label]) => {
      const state = payload.services[name] || 'pending';
      return `<div class="service ${state}"><span class="dot"></span><span>${label}</span><span class="service-state">${STATE_LABELS[state] || state}</span></div>`;
    }).join('');
  } else {
    box.classList.add('hidden');
  }
}

window.splashApi?.onProgress(render);

const { contextBridge, ipcRenderer } = require('electron');

async function invoke(channel, payload) {
  try {
    const data = await ipcRenderer.invoke(channel, payload);
    return { ok: true, data };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

contextBridge.exposeInMainWorld('stackdesk', {
  call: (channel, payload) => invoke(channel, payload),
  onWindowMaximized: (callback) => {
    ipcRenderer.on('window:maximized', (event, value) => callback(value));
  },
  onPhpImportProgress: (callback) => {
    ipcRenderer.on('php:importProgress', (event, payload) => callback(payload));
  },
  onRuntimeProgress: (callback) => {
    ipcRenderer.on('app:runtimeProgress', (event, payload) => callback(payload));
  },
  onShutdown: (callback) => {
    ipcRenderer.on('app:shutdown', (event, payload) => callback(payload));
  },
  onMysqlContextAction: (callback) => {
    ipcRenderer.on('mysql:contextAction', (event, payload) => callback(payload));
  }
});

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('splashApi', {
  onProgress: (callback) => {
    ipcRenderer.on('splash:progress', (event, payload) => callback(payload));
  }
});

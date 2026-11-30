const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bar', {
  copy: (text) => ipcRenderer.send('pubbar', 'copy', String(text)),
  action: (name) => ipcRenderer.send('pubbar', name),
  onInit: (cb) => ipcRenderer.on('pubbar-init', (_e, d) => cb(d)),
  onState: (cb) => ipcRenderer.on('pubbar-state', (_e, s) => cb(s)),
});

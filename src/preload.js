const { contextBridge, ipcRenderer } = require('electron');

// Control window only (outputs get no preload). Output calls take the output's id.
contextBridge.exposeInMainWorld('webOutput', {
  get: () => ipcRenderer.invoke('get'),
  start: (id, opts) => ipcRenderer.invoke('start', id, opts),
  stop: (id) => ipcRenderer.invoke('stop', id),
  reload: (id) => ipcRenderer.invoke('reload', id),
  configure: (id, opts) => ipcRenderer.invoke('configure', id, opts),
  add: () => ipcRenderer.invoke('add'),
  remove: (id) => ipcRenderer.invoke('remove', id),
  startAll: () => ipcRenderer.invoke('start-all'),
  stopAll: () => ipcRenderer.invoke('stop-all'),
  identify: () => ipcRenderer.invoke('identify'),
  setOpenAtLogin: (on) => ipcRenderer.invoke('set-open-at-login', on),
  onState: (fn) => {
    const h = (_e, s) => fn(s);
    ipcRenderer.on('state', h);
    return () => ipcRenderer.removeListener('state', h);
  },
});

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('reviewDockDesktop', {
  isNative: true,
  getDesktopState: () => ipcRenderer.invoke('desktop:get-state'),
  setRole: (role) => ipcRenderer.invoke('desktop:set-role', role),
  chooseWorkspace: () => ipcRenderer.invoke('dialog:workspace'),
  chooseProjectFolder: () => ipcRenderer.invoke('dialog:project-folder'),
  chooseReviewFiles: () => ipcRenderer.invoke('dialog:review-files'),
  connectToCreator: (url) => ipcRenderer.invoke('desktop:connect-creator', url),
  returnHome: () => ipcRenderer.invoke('desktop:return-home'),
  receiveDelivery: (payload) => ipcRenderer.invoke('delivery:receive', payload),
  revealPath: (target) => ipcRenderer.invoke('shell:reveal', target),
  onDeliveryProgress: (listener) => {
    const wrapped = (_event, value) => listener(value);
    ipcRenderer.on('delivery:progress', wrapped);
    return () => ipcRenderer.removeListener('delivery:progress', wrapped);
  }
});

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bloom', {
  setExpanded: expanded => ipcRenderer.send('bloom:expanded', expanded),
  onShown: callback => {
    const onShown = () => callback();
    ipcRenderer.on('bloom:shown', onShown);
    return () => ipcRenderer.removeListener('bloom:shown', onShown);
  },
  ...(process.platform === 'linux' && { setShape: rects => ipcRenderer.send('bloom:shape', rects) }),
  moveCompactBy: (x, y) => ipcRenderer.send('bloom:move', x, y),
  close: () => ipcRenderer.send('bloom:close')
});

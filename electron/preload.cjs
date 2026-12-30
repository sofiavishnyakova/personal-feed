const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bloom', {
  setExpanded: expanded => ipcRenderer.send('bloom:expanded', expanded),
  onCollapse: callback => {
    const onCollapse = () => callback();
    ipcRenderer.on('bloom:collapse', onCollapse);
    return () => ipcRenderer.removeListener('bloom:collapse', onCollapse);
  },
  ...(process.platform === 'linux' && { setShape: rects => ipcRenderer.send('bloom:shape', rects) }),
  moveCompactBy: (x, y) => ipcRenderer.send('bloom:move', x, y),
  close: () => ipcRenderer.send('bloom:close')
});

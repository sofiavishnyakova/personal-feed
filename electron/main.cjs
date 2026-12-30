const { app, BrowserWindow, ipcMain, screen, shell } = require('electron');
const { readFileSync, writeFileSync, renameSync } = require('node:fs');
const path = require('node:path');

let server;
let window;
let compactBounds;
let savedBoundsTimer;
const root = path.join(__dirname, '..');
const appTitle = "sofia's catching up";

function clampBounds(bounds) {
  const { workArea } = screen.getDisplayMatching(bounds);
  const width = Math.min(bounds.width, workArea.width);
  const height = Math.min(bounds.height, workArea.height);
  return {
    width, height,
    x: Math.min(Math.max(bounds.x, workArea.x), workArea.x + workArea.width - width),
    y: Math.min(Math.max(bounds.y, workArea.y), workArea.y + workArea.height - height)
  };
}

function restoredBounds(boundsFile) {
  try {
    const saved = JSON.parse(readFileSync(boundsFile, 'utf8'));
    if ([saved.x, saved.y, saved.width, saved.height].every(Number.isSafeInteger) && saved.width > 0 && saved.height > 0) {
      return clampBounds(saved);
    }
  } catch {}
  const { workArea } = screen.getPrimaryDisplay();
  return clampBounds({ width: 580, height: 536, x: workArea.x + Math.max(0, workArea.width - 600), y: workArea.y + 25 });
}

app.whenReady().then(async () => {
  try { process.loadEnvFile(path.join(root, '.env')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  const { start } = await import('../server/index.js');
  server = await start({
    dev: process.argv.includes('--dev'),
    port: 0,
    storePath: process.env.BLOOM_STORE || path.join(app.getPath('userData'), 'store.json')
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const boundsFile = path.join(app.getPath('userData'), 'compact-bounds.json');
  compactBounds = restoredBounds(boundsFile);
  function saveBounds() {
    clearTimeout(savedBoundsTimer);
    try {
      writeFileSync(`${boundsFile}.tmp`, JSON.stringify(compactBounds), { mode: 0o600 });
      renameSync(`${boundsFile}.tmp`, boundsFile);
    } catch (error) {
      console.warn('Could not save compact window bounds:', error.code);
    }
  }
  function createWindow(options) {
    const view = new BrowserWindow({
      ...options,
      show: false,
      title: appTitle,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    view.webContents.setWindowOpenHandler(({ url }) => {
      const target = new URL(url);
      const isOriginal = target.origin === origin && /^\/api\/items\/[\w-]+\/original$/.test(target.pathname);
      if (isOriginal) {
        const original = new BrowserWindow({ parent: view, title: appTitle, width: 680, height: 570, webPreferences: { sandbox: true } });
        original.webContents.on('will-navigate', event => event.preventDefault());
        original.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        void original.loadURL(url);
      } else if (target.origin !== origin && ['http:', 'https:'].includes(target.protocol)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    view.webContents.on('will-navigate', event => event.preventDefault());
    return view;
  }
  window = createWindow({ ...compactBounds, frame: false, transparent: true, hasShadow: process.platform !== 'darwin',
    backgroundColor: '#00000000', resizable: false, fullscreenable: false });
  const reader = createWindow({ width: 1080, height: 760, minWidth: 620, minHeight: 440,
    backgroundColor: '#fcf8f2', autoHideMenuBar: true });
  let readerReady = false;
  let showReader = false;
  let quitting = false;
  app.on('before-quit', () => { quitting = true; });

  function showMode(target, previous) {
    if (quitting || target.isDestroyed() || previous.isDestroyed()) return;
    target.show();
    previous.hide();
    target.webContents.send('bloom:shown');
  }
  reader.once('ready-to-show', () => {
    readerReady = true;
    if (showReader) showMode(reader, window);
  });
  function collapseReader() {
    if (!showReader) return;
    showReader = false;
    if (reader.isFullScreen()) {
      reader.once('leave-full-screen', () => showMode(window, reader));
      reader.setFullScreen(false);
    } else showMode(window, reader);
  }
  reader.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    collapseReader();
  });
  function rememberBounds() {
    compactBounds = window.getBounds();
    clearTimeout(savedBoundsTimer);
    savedBoundsTimer = setTimeout(saveBounds, 180);
  }
  window.on('move', rememberBounds);
  window.on('resize', rememberBounds);
  window.on('close', saveBounds);
  const fitDisplay = () => { if (!window.isDestroyed()) window.setBounds(clampBounds(window.getBounds())); };
  screen.on('display-metrics-changed', fitDisplay);
  screen.on('display-removed', fitDisplay);
  window.on('closed', () => {
    screen.removeListener('display-metrics-changed', fitDisplay);
    screen.removeListener('display-removed', fitDisplay);
  });
  ipcMain.on('bloom:expanded', (event, next) => {
    if (next === true && event.sender === window.webContents && !showReader) {
      showReader = true;
      if (readerReady) showMode(reader, window);
    } else if (next === false && event.sender === reader.webContents) {
      collapseReader();
    }
  });
  ipcMain.on('bloom:move', (event, dx, dy) => {
    if (event.sender !== window.webContents || !window.isVisible() ||
        ![dx, dy].every(value => Number.isSafeInteger(value) && Math.abs(value) < 10000) || (!dx && !dy)) return;
    const bounds = window.getBounds();
    const next = clampBounds({ ...bounds, x: bounds.x + dx, y: bounds.y + dy });
    window.setPosition(next.x, next.y);
  });
  ipcMain.on('bloom:shape', (event, rects) => {
    if (process.platform !== 'linux' || event.sender !== window.webContents ||
      !Array.isArray(rects) || rects.length > 600) return;
    const [width, height] = window.getContentSize();
    if (rects.every(rect => rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isInteger) &&
      rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0 &&
      rect.x + rect.width <= width && rect.y + rect.height <= height)) window.setShape(rects);
  });
  ipcMain.on('bloom:close', event => { if (event.sender === window.webContents) app.quit(); });
  window.once('ready-to-show', () => window.show());
  await Promise.all([window.loadURL(origin), reader.loadURL(`${origin}/?reader=1`)]);
}).catch(error => {
  console.error('Could not open the reader:', error.message);
  app.exit(1);
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => server?.close());

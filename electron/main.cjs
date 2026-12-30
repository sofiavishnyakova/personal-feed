const { app, BrowserWindow, ipcMain, screen, shell } = require('electron');
const { readFileSync, writeFileSync, renameSync } = require('node:fs');
const path = require('node:path');

let server;
let window;
let compactBounds;
let expanded = false;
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
  window = new BrowserWindow({
    ...compactBounds,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    fullscreenable: true,
    show: false,
    title: appTitle,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    const target = new URL(url);
    const isOriginal = target.origin === origin && /^\/api\/items\/[\w-]+\/original$/.test(target.pathname);
    if (isOriginal || (target.origin !== origin && ['http:', 'https:'].includes(target.protocol))) {
      if (isOriginal) {
        const original = new BrowserWindow({ parent: window, title: appTitle, width: 680, height: 570, webPreferences: { sandbox: true } });
        original.webContents.on('will-navigate', event => event.preventDefault());
        original.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        void original.loadURL(url);
      } else void shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', event => event.preventDefault());
  function fillWindowShape() {
    if (process.platform !== 'linux' || !expanded) return;
    const [width, height] = window.getContentSize();
    window.setShape([{ x: 0, y: 0, width, height }]);
  }
  function rememberBounds() {
    if (expanded || window.isFullScreen()) return;
    compactBounds = window.getBounds();
    clearTimeout(savedBoundsTimer);
    savedBoundsTimer = setTimeout(saveBounds, 180);
  }
  window.on('move', rememberBounds);
  window.on('resize', () => { fillWindowShape(); rememberBounds(); });
  window.on('close', saveBounds);
  const fitDisplay = () => { if (!expanded && !window.isDestroyed()) window.setBounds(clampBounds(window.getBounds())); };
  screen.on('display-metrics-changed', fitDisplay);
  screen.on('display-removed', fitDisplay);
  window.on('closed', () => {
    screen.removeListener('display-metrics-changed', fitDisplay);
    screen.removeListener('display-removed', fitDisplay);
  });
  window.on('leave-full-screen', () => {
    expanded = false;
    window.setBounds(clampBounds(compactBounds));
    window.webContents.send('bloom:collapse');
  });
  ipcMain.on('bloom:expanded', (event, next) => {
    if (event.sender !== window.webContents || typeof next !== 'boolean' || next === expanded) return;
    if (next) {
      compactBounds = window.getBounds();
      saveBounds();
      expanded = true;
      fillWindowShape();
    }
    window.setFullScreen(next);
  });
  ipcMain.on('bloom:move', (event, dx, dy) => {
    if (event.sender !== window.webContents || expanded ||
        ![dx, dy].every(value => Number.isSafeInteger(value) && Math.abs(value) < 10000) || (!dx && !dy)) return;
    const bounds = window.getBounds();
    const next = clampBounds({ ...bounds, x: bounds.x + dx, y: bounds.y + dy });
    window.setPosition(next.x, next.y);
  });
  ipcMain.on('bloom:shape', (event, rects) => {
    if (process.platform !== 'linux' || expanded || event.sender !== window.webContents ||
      !Array.isArray(rects) || rects.length > 600) return;
    const [width, height] = window.getContentSize();
    if (rects.every(rect => rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isInteger) &&
      rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0 &&
      rect.x + rect.width <= width && rect.y + rect.height <= height)) window.setShape(rects);
  });
  ipcMain.on('bloom:close', event => { if (event.sender === window.webContents) app.quit(); });
  window.once('ready-to-show', () => window.show());
  await window.loadURL(origin);
}).catch(error => {
  console.error('Could not open the reader:', error.message);
  app.exit(1);
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => server?.close());

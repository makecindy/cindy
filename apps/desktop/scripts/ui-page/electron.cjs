const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const profile = process.env.CINDY_UI_PROFILE;
const bundleDir = process.env.CINDY_UI_BUNDLE_DIR;
const evidenceDir = process.env.CINDY_UI_EVIDENCE_DIR;
const preview = process.env.CINDY_UI_PREVIEW === '1';
if (![profile, bundleDir, evidenceDir].every((dir) => dir && path.isAbsolute(dir)))
  throw new Error('Missing isolated UI profile, bundle or evidence directory');
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob:; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setName('Cindy UI Check');
app.commandLine.appendSwitch('force-device-scale-factor', '2');
const origin = 'https://cindy-ui.test';
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};
if (!preview) app.dock?.hide();
const ownerPid = Number(process.env.CINDY_UI_OWNER_PID);
if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
  const parentPid = process.ppid;
  const ownerGone = () => {
    if (process.platform !== 'win32' && process.ppid !== parentPid) return true;
    try {
      process.kill(ownerPid, 0);
      return false;
    } catch (error) {
      return error.code === 'ESRCH';
    }
  };
  setInterval(() => {
    if (ownerGone()) app.exit(0);
  }, 1000);
}
let nextPartition = 0;
function createSession() {
  const ownSession = session.fromPartition(`ui-check-${++nextPartition}`);
  const allowsFullscreen = (wc, permission, requestingUrl) => {
    if (permission !== 'fullscreen' || !wc) return false;
    try {
      return new URL(requestingUrl).origin === origin && new URL(wc.getURL()).origin === origin;
    } catch {
      return false;
    }
  };
  ownSession.setPermissionRequestHandler((wc, permission, callback, details) =>
    callback(allowsFullscreen(wc, permission, details.requestingUrl)),
  );
  ownSession.setPermissionCheckHandler((wc, permission, requestingOrigin) =>
    Boolean(allowsFullscreen(wc, permission, requestingOrigin)),
  );
  ownSession.on('will-download', (event) => event.preventDefault());
  ownSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    callback({
      cancel: !['about:', 'data:', 'blob:'].includes(url.protocol) && url.origin !== origin,
    });
  });
  ownSession.protocol.handle('https', async (request) => {
    const url = new URL(request.url);
    const pathname = decodeURIComponent(url.pathname);
    const [base, relative] = pathname.startsWith('/__evidence/')
      ? [evidenceDir, pathname.slice('/__evidence/'.length)]
      : [bundleDir, pathname];
    const file = path.join(base, relative);
    if (url.origin !== origin || !file.startsWith(base + path.sep))
      return new Response(null, { status: 403 });
    try {
      const type = types[path.extname(file)] ?? 'application/octet-stream';
      return new Response(await fs.promises.readFile(file), {
        headers: {
          'content-type': type,
          ...(type === 'text/html' && base === bundleDir ? { 'content-security-policy': csp } : {}),
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  return ownSession;
}

app.whenReady().then(() => {
  const createWindow = (size) => {
    const ownSession = createSession();
    const win = new BrowserWindow({
      width: size.width,
      height: size.height,
      useContentSize: true,
      frame: preview,
      show: preview,
      title: 'Cindy UI Check',
      webPreferences: {
        offscreen: !preview && process.platform === 'win32',
        disableHtmlFullscreenWindowResize: !preview,
        session: ownSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        plugins: false,
        navigateOnDragDrop: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      if (new URL(url).origin !== origin) event.preventDefault();
    });
    void win.loadURL('about:blank');
    return win;
  };
  app.on('ui-check:replace-window', (size) => {
    const previous = BrowserWindow.getAllWindows();
    createWindow(size);
    for (const win of previous) if (!win.isDestroyed()) win.destroy();
  });
  createWindow({
    width: Number(process.env.CINDY_UI_WIDTH),
    height: Number(process.env.CINDY_UI_HEIGHT),
  });
});
app.on('window-all-closed', () => app.quit());

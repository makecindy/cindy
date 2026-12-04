/* eslint-disable @typescript-eslint/no-require-imports */
/* global require, process, __dirname, URL, Response, setInterval, clearInterval */
// Test-only three-process host. Never imports Cindy bootstrap, auth, stores or agent runtimes.
const { app, BrowserWindow, session } = require('electron');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const profile = process.env.CINDY_UI_PROFILE;
const bundleDir = process.env.CINDY_UI_BUNDLE_DIR;
const evidenceDir = process.env.CINDY_UI_EVIDENCE_DIR;
const preview = process.env.CINDY_UI_PREVIEW === '1';
if (![profile, bundleDir, evidenceDir].every((dir) => dir && path.isAbsolute(dir)))
  throw new Error('Missing isolated UI profile, bundle or evidence directory');
// Same policy the runner sends with the page document in Chromium mode.
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'";
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setName('Cindy UI Check');
// Fixed 2x density regardless of the attached display, matching a Retina Mac.
app.commandLine.appendSwitch('force-device-scale-factor', '2');
const origin = 'http://cindy-ui.test';
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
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
// Background checks must not take focus or add a Dock icon to the user's desktop.
if (!preview) app.dock?.hide();
app.whenReady().then(() => {
  const ownSession = session.fromPartition('ui-check');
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
  // Everything on the test origin is a file the runner wrote for this run: variant documents,
  // bundle files, and (for the overview) evidence screenshots. Other http requests are refused.
  ownSession.protocol.handle('http', async (request) => {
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
  const createWindow = (size) => {
    const win = new BrowserWindow({
      width: size.width,
      height: size.height,
      useContentSize: true,
      // Native decorations round at forced 2x DPI on Windows (400 CSS px became
      // 401). Background captures need only the content, not a platform frame.
      frame: preview,
      show: preview,
      title: 'Cindy UI Check',
      webPreferences: {
        // A hidden native Windows window can retain its old renderer size and
        // stop producing frames. Offscreen rendering keeps checks hidden while
        // allowing exact resizing and screenshots without showing a native window.
        offscreen: !preview && process.platform === 'win32',
        preload: path.join(__dirname, 'tool-output-memory-preload.cjs'),
        // Exercise the real DOM fullscreen/top layer without asking an invisible
        // offscreen native window to enter OS fullscreen.
        // Native fullscreen transitions remain a full-Desktop acceptance check.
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
  // Main-process test harness only; no renderer IPC or app bootstrap is exposed.
  app.on('ui-check:create-window', createWindow);
  const win = createWindow({
    width: Number(process.env.CINDY_UI_WIDTH),
    height: Number(process.env.CINDY_UI_HEIGHT),
  });
  const child = fork(path.join(__dirname, 'tool-output-memory-child.cjs'), [], {
    execPath: process.env.CINDY_H5_NODE_EXE,
    execArgv: ['--expose-gc'],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR)$/i.test(key))),
  });
  let lastChildRssBytes = null;
  let lastChildHeapUsedBytes = null;
  let pending = null;
  let pendingGc = null;
  let sampleTimer = null;
  let samples = [];
  const takeSample = () => {
    const atEpochMs = Date.now();
    const rendererPid = win.webContents.getOSProcessId();
    const processes = app.getAppMetrics()
      .filter((item) => item.pid === process.pid || item.pid === rendererPid)
      .map((item) => ({
        role: item.pid === process.pid ? 'main' : 'renderer',
        pid: item.pid,
        createdAt: item.creationTime,
        workingSetKB: item.memory?.workingSetSize ?? null,
      }));
    processes.push({
      role: 'tool-host', pid: child.pid, createdAt: null,
      workingSetKB: lastChildRssBytes === null ? null : lastChildRssBytes / 1024,
      heapUsedBytes: lastChildHeapUsedBytes,
    });
    samples.push({ atEpochMs, processes });
  };
  child.on('message', (message) => {
    if (message?.type === 'rss' && Number.isFinite(message.bytes)) {
      lastChildRssBytes = message.bytes;
      lastChildHeapUsedBytes = message.heapUsedBytes;
    }
    if (message?.type === 'result' && pending) {
      const resolve = pending;
      pending = null;
      win.webContents.send('h5:result', message.text);
      resolve({ bytes: message.bytes });
    }
    if (message?.type === 'gc' && pendingGc) {
      const resolve = pendingGc;
      pendingGc = null;
      lastChildRssBytes = message.rssBytes;
      lastChildHeapUsedBytes = message.heapUsedBytes;
      resolve({ rssBytes: message.rssBytes, heapUsedBytes: message.heapUsedBytes });
    }
  });
  child.on('exit', () => { lastChildRssBytes = null; });
  app.h5Memory = {
    ready: () => child.exitCode === null && lastChildRssBytes !== null && !win.webContents.isDestroyed(),
    startSamples: () => {
      samples = [];
      takeSample();
      sampleTimer = setInterval(takeSample, 100);
    },
    deliver: (bytes) => new Promise((resolve, reject) => {
      if (pending || ![65_536, 1_048_576, 4_194_304].includes(bytes) || child.exitCode !== null) {
        reject(new Error('invalid-tool-delivery'));
        return;
      }
      pending = resolve;
      child.send({ type: 'deliver', bytes });
    }),
    clear: () => {
      win.webContents.send('h5:result', null);
      child.send({ type: 'clear' });
    },
    toolHeap: () => ({ rssBytes: lastChildRssBytes, heapUsedBytes: lastChildHeapUsedBytes }),
    collectToolGc: () => new Promise((resolve, reject) => {
      if (pendingGc || child.exitCode !== null) {
        reject(new Error('tool-host-gc-unavailable'));
        return;
      }
      pendingGc = resolve;
      child.send({ type: 'gc' });
    }),
    stopSamples: () => {
      if (sampleTimer) clearInterval(sampleTimer);
      sampleTimer = null;
      takeSample();
      return { samples, childAlive: child.exitCode === null,
        hidden: !win.isVisible() && !win.isFocused(),
        offscreen: win.webContents.isOffscreen() };
    },
  };
  app.on('before-quit', () => { if (child.exitCode === null) child.kill(); });
});
app.on('window-all-closed', () => app.quit());

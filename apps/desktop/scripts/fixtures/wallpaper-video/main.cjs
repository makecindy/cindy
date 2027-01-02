const { app, BrowserWindow, screen } = require('electron');
const { join } = require('node:path');
const { windowVisible, energyNanojoules } = require(join(__dirname, 'metrics.node'));
const { setTimeout: wait } = require('node:timers/promises');
const { createSecureWebPreferences } = require('../../../src/main/security/secureWebPreferences');
const { setAwayCoverActive } = require('../../../src/main/remote-desktop/privacyScreenPresence');
const { watchMacWindowOcclusion } = require('../../../src/main/macosDesktopBlur');
const { installWallpaperOcclusion } = require('../../../src/main/wallpaperOcclusion');
const { installWindowHiddenBroadcast } = require('../../../src/main/windowHiddenBroadcast');
const { focus, uhd, rounds, seconds } = JSON.parse(
  require('node:fs').readFileSync(join(__dirname, 'options.json'), 'utf8'),
);

app.setPath('userData', __dirname);
app.setPath('sessionData', __dirname);
app.setActivationPolicy('accessory');
const emit = (row) => process.stdout.write(JSON.stringify(row) + '\n');
const round = (value) => Math.round(value * 100) / 100;
const metrics = () =>
  new Map(app.getAppMetrics().map((m) => [m.pid, { ...m, energy: energyNanojoules(m.pid) }]));
function resources(start, end, elapsed, renderer) {
  const cpu = {};
  const energyNj = {};
  for (const [pid, after] of end) {
    const before = start.get(pid);
    const key = pid === renderer ? 'renderer' : after.type;
    if (!before || (key !== 'renderer' && !['GPU', 'Browser'].includes(key))) continue;
    const delta = after.cpu.cumulativeCPUUsage - before.cpu.cumulativeCPUUsage;
    cpu[key] = round((delta * 100000) / elapsed);
    energyNj[key] =
      before.energy != null && after.energy != null && after.energy >= before.energy
        ? after.energy - before.energy
        : null;
  }
  return { cpu, energyNj };
}

async function checkObserverLifetime() {
  let stale = 0;
  for (let index = 0; index < 3; index++) {
    const window = new BrowserWindow({
      show: false,
      focusable: false,
      webPreferences: createSecureWebPreferences(),
    });
    const early = watchMacWindowOcclusion(window, () => stale++);
    if (!early) throw new Error('Native wallpaper observer unavailable');
    early();
    early();
    const initial = Promise.withResolvers();
    const stop = watchMacWindowOcclusion(window, initial.resolve);
    if (!stop) throw new Error('Could not register replacement observer');
    const timeout = setTimeout(
      () => initial.reject(new Error('Missing native initial state')),
      3000,
    );
    try {
      if ((await initial.promise) !== !windowVisible(window.getNativeWindowHandle()))
        throw new Error('Incorrect native initial state');
      const closing = watchMacWindowOcclusion(window, () => stale++);
      if (!closing) throw new Error('Could not register closing observer');
      window.destroy();
      closing();
    } finally {
      clearTimeout(timeout);
      stop();
      if (!window.isDestroyed()) window.destroy();
    }
  }
  await wait(50);
  if (stale) throw new Error('Received a stale callback after disposal');
}

async function benchmark() {
  await app.whenReady();
  const { workArea, scaleFactor } = screen.getPrimaryDisplay();
  const bounds = { x: workArea.x + 16, y: workArea.y + 16, width: 160, height: 100 };
  const common = {
    show: false,
    frame: false,
    hasShadow: false,
    roundedCorners: false,
    skipTaskbar: true,
  };
  const win = new BrowserWindow({
    ...bounds,
    ...common,
    focusable: false,
    webPreferences: createSecureWebPreferences({
      preload: join(__dirname, 'preload.cjs'),
      backgroundThrottling: true,
    }),
  });
  const cover = new BrowserWindow({
    ...common,
    x: bounds.x - 8,
    y: bounds.y - 8,
    width: bounds.width + 16,
    height: bounds.height + 16,
    backgroundColor: '#202020',
    focusable: false,
    webPreferences: createSecureWebPreferences(),
  });
  await checkObserverLifetime();
  const wc = win.webContents;
  for (const window of [win, cover]) {
    window.setIgnoreMouseEvents(true);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  }
  wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  installWindowHiddenBroadcast(win);
  const setProjection = installWallpaperOcclusion(win);
  await cover.loadURL('about:blank');
  await win.loadFile(join(__dirname, 'index.html'));
  const execute = (code) => wc.executeJavaScript(`window.wallpaper.${code}`);
  const snapshot = () => execute('snapshot()');
  const render = (motion, source) => execute(`render("${motion}", "${source}")`);
  const show = () => win.showInactive();
  const failures = [];
  const fullCover = cover.getBounds();
  show();
  emit({
    electron: process.versions.electron,
    arch: process.arch,
    scaleFactor,
    bounds: win.getBounds(),
    gpu: app.getGPUFeatureStatus(),
    rounds,
    seconds,
  });
  async function sample(name, action, run, source) {
    const initial = await snapshot();
    await action();
    await wait(1000);
    const start = await snapshot();
    const nativeAtStart = windowVisible(win.getNativeWindowHandle());
    const startTime = performance.now();
    const before = metrics();
    await wait(seconds * 1000);
    const after = metrics();
    const elapsed = performance.now() - startTime;
    const end = await snapshot();
    const nativeAtEnd = windowVisible(win.getNativeWindowHandle());
    const ms = end.time - start.time;
    const p99 = end.paints.sort((a, b) => a - b)[Math.ceil(end.paints.length * 0.99) - 1];
    const delta = (key) => (start[key] == null || end[key] == null ? null : end[key] - start[key]);
    const covered = [
      'covered',
      'coveredThenBusy',
      'busyCovered',
      'busyRecovered',
      'projected',
      'projectedAway',
      'projectedAgain',
      'projectionClosed',
      'coveredAfterBusy',
      'awayCoverControl',
    ].includes(name);
    const minimized = ['minimized', 'busyMinimized'].includes(name);
    const physicallyInvisible = covered || minimized || ['hidden', 'busyHidden'].includes(name);
    const hidden = physicallyInvisible && !['projected', 'projectedAgain'].includes(name);
    const still = ['static', 'released'].includes(name);
    const issues = [];
    if (name === 'focused' && !win.isFocused()) issues.push('focus-not-acquired');
    if (name === 'visible' && win.isFocused()) issues.push('unexpected-focus');
    if (minimized && !win.isMinimized()) issues.push('minimize-not-observed');
    if (covered && (!cover.isVisible() || !win.isVisible())) issues.push('no-cover');
    if (nativeAtStart === physicallyInvisible || nativeAtEnd === physicallyInvisible)
      issues.push('unexpected-native-visibility');
    if (name === 'busyPartial' && !cover.isVisible()) issues.push('no-partial-cover');
    if (
      ['busyCovered', 'busyRecovered', 'projected', 'projectedAgain', 'projectionClosed'].includes(
        name,
      ) &&
      end.gated
    )
      issues.push('unexpected-shared-gate');
    if (Math.max(start.highWater, end.highWater) > 1) issues.push('multiple-callbacks');
    if (name === 'remounts' && end.released !== initial.released + 5)
      issues.push('incomplete-source-resets');
    if (still) {
      if (end.videos || end.canvases || end.pending || end.paints.length)
        issues.push('not-released');
      if (name === 'released' && end.released !== initial.released + 1)
        issues.push('missing-source-reset');
    } else {
      if (end.videos !== 1 || end.canvases !== 1) issues.push('missing-or-extra-media');
      if (start.decoded == null || end.decoded == null) issues.push('no-decoder-counter');
      const expectedSize = source === '4k.mp4' ? '3840x2160' : '2304x1440';
      if (end.sourceSize?.join('x') !== expectedSize) issues.push('unexpected-source-size');
      if (hidden) {
        if (
          !(start.gated || start.wallpaperOccluded) ||
          !start.paused ||
          start.pending ||
          !(end.gated || end.wallpaperOccluded) ||
          !end.paused ||
          end.pending
        )
          issues.push('not-paused');
        if (end.lastDraw - initial.time > 1000 || end.paints.length || end.callbacks)
          issues.push('drawing-after-1s');
        if (delta('decoded') !== 0) issues.push('decoding-after-1s');
      } else if (
        end.gated ||
        end.wallpaperOccluded ||
        !end.visible ||
        end.paused ||
        !end.paints.length ||
        end.pending !== 1
      ) {
        issues.push('not-playing');
      }
    }
    if (
      ['busyPartial', 'busyRevealed', 'projected', 'projectedAgain'].includes(name) &&
      (end.callbacks * 1000) / ms < 24 * 0.9
    )
      issues.push('unexpected-frame-throttling');
    if (issues.length) failures.push({ run, source, name, issues });
    emit({
      run,
      source,
      name,
      issues,
      nativeAtStart,
      nativeAtEnd,
      focused: win.isFocused(),
      shown: win.isVisible(),
      minimized: win.isMinimized(),
      throttling: wc.getBackgroundThrottling(),
      visible: end.visible,
      gated: end.gated,
      wallpaperOccluded: end.wallpaperOccluded,
      paused: end.paused,
      videos: end.videos,
      canvases: end.canvases,
      size: end.sourceSize,
      ms: round(ms),
      draws: end.paints.length,
      callbacks: end.callbacks,
      fps: round((end.paints.length * 1000) / ms),
      p99Ms: p99 == null ? null : round(p99),
      decoded: delta('decoded'),
      dropped: delta('dropped'),
      pending: end.pending,
      peak: Math.max(start.highWater, end.highWater),
      released: end.released - initial.released,
      lastDrawMs: end.lastDraw > initial.time ? round(end.lastDraw - initial.time) : null,
      ...resources(before, after, elapsed, wc.getOSProcessId()),
    });
  }
  for (let run = 1; run <= rounds; run++) {
    for (const source of uhd ? ['cindy-studio.mp4', '4k.mp4'] : ['cindy-studio.mp4']) {
      const measure = (name, action) => sample(name, action, run, source);
      await measure('static', () => render('static', source));
      await measure('visible', () => render('dynamic', source));
      if (focus) {
        await measure('focused', () => {
          win.setFocusable(true);
          win.show();
        });
        win.setFocusable(false);
      }
      await measure('covered', () => cover.showInactive());
      await measure('coveredThenBusy', () => wc.setBackgroundThrottling(false));
      await measure('uncovered', () => cover.hide());
      wc.setBackgroundThrottling(true);
      await measure('minimized', () => win.minimize());
      await measure('restored', () => win.restore());
      await measure('hidden', () => win.hide());
      await measure('shown', show);
      wc.setBackgroundThrottling(false);
      await measure('busyCovered', () => cover.showInactive());
      await measure('busyPartial', () => cover.setBounds({ ...fullCover, x: bounds.x + 80 }));
      await measure('busyRevealed', () => cover.hide());
      await measure('busyRecovered', () => {
        cover.setBounds(fullCover);
        cover.showInactive();
      });
      await measure('projected', () => setProjection(true));
      await measure('projectedAway', () => setAwayCoverActive(cover, true));
      await measure('projectedAgain', () => setAwayCoverActive(cover, false));
      await measure('projectionClosed', () => setProjection(false));
      await measure('coveredAfterBusy', () => wc.setBackgroundThrottling(true));
      await measure('awayCoverControl', () => setAwayCoverActive(cover, true));
      await measure('uncoveredAfterBusy', () => {
        cover.hide();
        setAwayCoverActive(cover, false);
      });
      wc.setBackgroundThrottling(false);
      await measure('busyMinimized', () => win.minimize());
      await measure('busyRestored', () => win.restore());
      await measure('busyHidden', () => win.hide());
      await measure('busyShown', show);
      wc.setBackgroundThrottling(true);
      await measure('switches', async () => {
        for (let i = 0; i < 10; i++) {
          win.hide();
          await wait(70);
          show();
          await wait(70);
        }
      });
      await measure('remounts', async () => {
        for (let i = 0; i < 5; i++) {
          await render('static', source);
          await wait(400);
          await render('dynamic', source);
          await wait(400);
        }
      });
      await measure('released', () => render('static', source));
    }
  }
  win.destroy();
  cover.destroy();
  emit({ failures, observerLifetimes: 3 });
  return failures.length ? 2 : 0;
}
benchmark().then(
  (code) => app.exit(code),
  (error) => {
    process.stderr.write(String(error) + '\n');
    app.exit(1);
  },
);

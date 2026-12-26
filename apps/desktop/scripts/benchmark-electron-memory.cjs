const { app, BrowserWindow, powerMonitor } = require('electron');
const { appendFileSync } = require('node:fs');
const { Session } = require('node:inspector/promises');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const config = JSON.parse(process.env.MEMORY_CONFIG);
const file = path.join(process.env.CINDY_UI_EVIDENCE_DIR, 'samples.jsonl');
const write = (row) => appendFileSync(file, JSON.stringify(row) + '\n');
const mib = (bytes) => (bytes == null ? null : Number((bytes / (1024 * 1024)).toFixed(2)));
require('./ui-page/electron.cjs');

async function run() {
  await app.whenReady();
  const win = BrowserWindow.getAllWindows()[0];
  const wc = win.webContents;
  if (wc.isLoading()) await once(wc, 'did-finish-load');
  await wc.loadURL('https://cindy-ui.test/index.html');
  const evaluate = (script) => wc.executeJavaScript(script);
  const loading = performance.now();
  while (!(await evaluate('window.__uiPage?.ready'))) {
    if (performance.now() - loading > 20000) throw new Error('Fixture did not mount');
    const error = await evaluate('document.documentElement.dataset.uiPageError');
    if (error) throw new Error(error);
    await delay(100);
  }
  const open = (id) => evaluate('memoryBench.open(' + JSON.stringify(id) + ')');
  const inspector = new Session();
  inspector.connect();
  wc.debugger.attach();
  const cdp = (method) => wc.debugger.sendCommand(method);
  const rendererPid = wc.getOSProcessId();
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const stamp = () => ({ ms: elapsed(), wallMs: Date.now() });
  const suspends = [];
  powerMonitor.on('suspend', () => suspends.push(stamp()));
  async function listenerTargets() {
    const { result, exceptionDetails } = await wc.debugger.sendCommand('Runtime.evaluate', {
      includeCommandLineAPI: true,
      returnByValue: true,
      expression: `(() => {
        const signatures = target => Object.entries(getEventListeners(target))
          .flatMap(([type, list]) => list.map(event => [type, event.useCapture, event.passive].join('/'))).sort();
        const body = signatures(document.body);
        const root = signatures(document.getElementById('root'));
        return { body: body.length, root: root.length, sameTypesAndFlags: JSON.stringify(body) === JSON.stringify(root) };
      })()`,
    });
    if (exceptionDetails) throw new Error('Cannot sample document event listeners');
    return result.value;
  }
  async function sample(phase, kind = 'sample') {
    const [heap, dom] = await Promise.all([
      cdp('Runtime.getHeapUsage'),
      cdp('Memory.getDOMCounters'),
    ]);
    const metrics = app.getAppMetrics();
    const info = await process.getProcessMemoryInfo();
    const main = metrics.find((p) => p.pid === process.pid);
    const renderer = metrics.find((p) => p.pid === rendererPid);
    const gpu = metrics.find((p) => p.type === 'GPU');
    if (!main || !renderer || rendererPid !== wc.getOSProcessId())
      throw new Error('Missing or replaced process');
    const rss = (p) => (p ? mib(p.memory.workingSetSize * 1024) : null);
    const usage = process.memoryUsage();
    write({
      phase,
      kind,
      ...stamp(),
      main: rss(main),
      renderer: rss(renderer),
      gpu: rss(gpu),
      gpuPid: gpu?.pid ?? null,
      mainPrivate: mib(info.private == null ? null : info.private * 1024),
      mainShared: mib(info.shared == null ? null : info.shared * 1024),
      mainHeap: mib(usage.heapUsed),
      mainExternal: mib(usage.external),
      rendererHeap: mib(heap.usedSize),
      rendererBacking: mib(heap.backingStorageSize),
      embedderHeap: mib(heap.embedderHeapUsedSize),
      ...dom,
      ...(kind === 'afterGC' ? { listenerTargets: await listenerTargets() } : {}),
      load1: os.loadavg()[0],
    });
  }
  async function checkpoint(phase, gc = true) {
    await delay(1800);
    for (let i = 0; i < 5; i++) {
      await delay(250);
      await sample(phase, 'settled');
    }
    if (gc) {
      await cdp('HeapProfiler.collectGarbage');
      await inspector.post('HeapProfiler.collectGarbage');
      await delay(750);
      await sample(phase, 'afterGC');
    }
  }
  const home = 'reference';
  const switchTo = (n) => open('task-' + (n % config.taskCount));
  for (let i = 1; i <= config.taskCount; i++) await switchTo(i);
  await cdp('HeapProfiler.collectGarbage');
  await inspector.post('HeapProfiler.collectGarbage');
  await open(home);
  await checkpoint('baseline');
  const referenceViews = { baseline: await evaluate('memoryBench.checkReference()') };
  let switches = 0;
  for (let block = 1; block <= 4; block++) {
    const phase = 'switch-' + block * 25;
    for (let i = 0; i < 25; i++) {
      await open(i === 24 ? home : 'task-' + (1 + (i % (config.taskCount - 1))));
      switches++;
      await sample(phase);
    }
    await checkpoint(phase, block === 4);
  }
  referenceViews.switched = await evaluate('memoryBench.checkReference()');
  await open('text-only');
  await sample('text-only');
  await checkpoint('text-only', false);
  await open(home);
  await checkpoint('release-text');
  for (let i = 1; i <= config.batches; i++) {
    await open('images-' + i);
    await sample('images-' + i);
    await checkpoint('images-' + i, false);
    await open(home);
    await checkpoint('release-' + i);
  }
  async function timed(phase, seconds, action) {
    const startedAt = stamp();
    const start = performance.now();
    const ms = seconds * 1000;
    let ticks = 0;
    const interval = seconds >= 600 ? 15000 : 1000;
    let next = start;
    while (performance.now() - start < ms) {
      if (action) await action();
      ticks++;
      if (performance.now() >= next) {
        await sample(phase);
        next += interval;
      }
      await delay(Math.min(action ? 1000 : interval, Math.max(0, start + ms - performance.now())));
    }
    const endedAt = stamp();
    return {
      ticks,
      startedAt,
      endedAt,
      intervalMs: interval,
      durationMs: ms,
      elapsedMs: endedAt.ms - startedAt.ms,
    };
  }
  referenceViews.released = await evaluate('memoryBench.checkReference()');
  await open('task-0');
  const active = await timed('active', config.active, () => evaluate('memoryBench.update()'));
  await checkpoint('active');
  const paused = await timed('paused', config.paused);
  await checkpoint('paused');
  const pausedStreams = await evaluate('memoryBench.streamingCount()');
  await evaluate('memoryBench.finish()');
  await open(home);
  await checkpoint('finished');
  referenceViews.finished = await evaluate('memoryBench.checkReference()');
  const idle = await timed('idle', config.idle);
  await checkpoint('idle');
  referenceViews.idle = await evaluate('memoryBench.checkReference()');
  write({
    complete: true,
    electron: process.versions.electron,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    elapsedMs: elapsed(),
    switches,
    active,
    paused,
    pausedStreams,
    idle,
    referenceViews,
    suspends,
    rendererPid,
    mainPid: process.pid,
    gpuCompositing: app.getGPUFeatureStatus().gpu_compositing,
  });
  inspector.disconnect();
  wc.debugger.detach();
}

run().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);

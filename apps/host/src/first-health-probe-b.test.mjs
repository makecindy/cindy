import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSourceElectronTree } from './test-support/source-electron-tree.mjs';

const preload = "import http from 'node:http';\nimport { PerformanceObserver, performance } from 'node:perf_hooks';\nimport { Session } from 'node:inspector';\nimport { writeFileSync } from 'node:fs';\nimport v8 from 'node:v8';\nconst out = process.env.FH_DIAG_OUT;\nconst now = () => performance.timeOrigin + performance.now();\nconst rec = { marks: [], gaps: [], gc: [] };\nconst pool = { started: 0, done: 0, byKind: {}, series: [] };\nif (!process.env.FH_LIGHT) {\n  const { promises } = await import('node:fs');\n  for (const k of ['writeFile', 'rename', 'open', 'stat', 'access', 'readdir', 'unlink']) {\n    const orig = promises[k]; if (!orig) continue;\n    promises[k] = function (...a) { pool.started++; const p0 = String(a[0]); const kind = k + (/tsx-/.test(p0) ? ':tsx' : ''); pool.byKind[kind] = (pool.byKind[kind] ?? 0) + 1;\n      const p = orig.apply(this, a); const f = () => { pool.done++; }; Promise.resolve(p).then(f, f); return p; };\n  }\n  (await import('node:module')).syncBuiltinESMExports();\n}\nconst mark = (name, extra) => rec.marks.push([name, now(), extra]);\nconst obs = new PerformanceObserver(list => { for (const e of list.getEntries()) rec.gc.push([performance.timeOrigin + e.startTime, e.duration, e.detail?.kind]); });\nobs.observe({ entryTypes: ['gc'] });\nconst poolTick = process.env.FH_LIGHT ? setInterval(() => {}, 1e6) : setInterval(() => pool.series.push([now(), pool.started - pool.done]), 10); poolTick.unref();\nlet last = now();\nconst tick = setInterval(() => { const t = now(); if (t - last > 25) rec.gaps.push([last, t - last]); last = t; }, 5);\ntick.unref();\nlet profile = null;\nconst write = process.stdout.write;\nlet seen = false;\nprocess.stdout.write = function (chunk, ...rest) {\n  if (!seen && String(chunk).includes('cindy-host listening on')) {\n    seen = true;\n    rec.pool = pool; mark('listening', { pending: pool.started - pool.done, started: pool.started, kinds: { ...pool.byKind }, heapMb: Math.round(v8.getHeapStatistics().used_heap_size / 1e6) });\n    if (process.env.FH_DIAG_PROF) {\n      profile = new Session(); profile.connect();\n      profile.post('Profiler.enable'); profile.post('Profiler.setSamplingInterval', { interval: 500 }); profile.post('Profiler.start');\n      mark('profiler-started');\n    }\n    setTimeout(() => {\n      profile?.post('Profiler.stop', (e, r) => { if (r) writeFileSync(out + '.cpuprofile', JSON.stringify(r.profile)); });\n      writeFileSync(out, JSON.stringify(rec));\n      write.call(process.stdout, 'FH_DIAG_DONE\\n');\n    }, Number(process.env.FH_DIAG_MS ?? 2500));\n  }\n  return write.call(this, chunk, ...rest);\n};\nconst emit = http.Server.prototype.emit;\nhttp.Server.prototype.emit = function (event, ...args) {\n  if (event === 'connection') mark('connection');\n  if (event === 'request') { mark('request', args[0].url); args[1].once('finish', () => mark('finish')); }\n  return emit.call(this, event, ...args);\n};\n";
const now = () => performance.timeOrigin + performance.now();
const BUDGET_MS = 10 * 60_000;

async function sample(disableCache) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'first-health-'));
  const { host } = createSourceElectronTree(root);
  const profile = path.join(root, 'profile');
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(XDT_|CINDY_|TSX_)/i.test(key) || /^NODE_(OPTIONS|PATH)$/i.test(key)
      || /^(HOME|USERPROFILE|TMPDIR|TEMP|TMP|APPDATA|LOCALAPPDATA)$/i.test(key)) continue;
    env[key] = value;
  }
  const dir = name => { const full = path.join(root, name); mkdirSync(full, { recursive: true }); return full; };
  const out = path.join(root, 'diag.json');
  Object.assign(env, { HOME: dir('home'), USERPROFILE: dir('home'), TMPDIR: dir('temp'), TEMP: dir('temp'), TMP: dir('temp'),
    APPDATA: dir('app-data'), LOCALAPPDATA: dir('local-app-data'), XDG_CONFIG_HOME: dir('xdg-config'), XDG_DATA_HOME: dir('xdg-data'),
    XDG_CACHE_HOME: dir('xdg-cache'), XDG_STATE_HOME: dir('xdg-state'), CINDY_HOST_DATA_DIR: profile, CINDY_HOST_PORT: '0',
    XDT_DEVICE_ID_OVERRIDE: 'synthetic-host', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost', FH_DIAG_OUT: out, FH_DIAG_MS: '6000', ...(disableCache ? { TSX_DISABLE_CACHE: '1' } : {}) });
  writeFileSync(path.join(host, 'diag.mjs'), preload);
  const spawned = now();
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', '--import', './diag.mjs',
    'src/main.ts', 'serve'], { cwd: host, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  try {
    let done;
    const diag = new Promise(resolve => { done = resolve; });
    const url = await new Promise((resolve, reject) => {
      createInterface({ input: child.stdout }).on('line', line => {
        const match = /^cindy-host listening on (\S+)$/.exec(line);
        if (match) resolve(match[1]);
        if (line === 'FH_DIAG_DONE') done();
      });
      exited.then(() => reject(new Error(stderr.slice(-4000))));
    });
    const seen = now();
    const headers = { authorization: 'Bearer ' + readFileSync(path.join(profile, 'host-api-token'), 'utf8').trim() };
    const start = now();
    const response = await fetch(url + '/health', { headers });
    await response.json();
    const end = now();
    await diag;
    const rec = JSON.parse(readFileSync(out, 'utf8'));
    const at = Object.fromEntries(rec.marks.slice().reverse().map(mark => [mark[0], mark[1]]));
    const listening = at.listening;
    const info = rec.marks.find(mark => mark[0] === 'listening')[2];
    const drained = rec.pool.series.find(entry => entry[0] > listening && entry[1] <= 2);
    const round = value => Math.round(value - listening);
    const inside = (from, ms) => from + ms > listening && from < end;
    return { variant: disableCache ? 'nocache' : 'base', boot: round(listening) + Math.round(listening - spawned), pending: info.pending,
      drained: drained ? round(drained[0]) : null, seen: round(seen), connection: round(at.connection), request: round(at.request),
      finish: round(at.finish), total: Math.round(end - start),
      gaps: rec.gaps.filter(gap => inside(...gap)).map(gap => [round(Math.max(gap[0], listening)), Math.round(gap[0] + gap[1] - Math.max(gap[0], listening))]),
      gc: rec.gc.filter(gc => inside(gc[0], gc[1]) && gc[1] > 10).map(gc => [round(gc[0]), Math.round(gc[1])]) };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

test('first health timing samples', { skip: process.platform !== 'win32', timeout: 16 * 60_000 }, async t => {
  const started = now();
  for (let round = 0; round === 0 || now() - started < BUDGET_MS; round++) {
    for (const disableCache of round % 2 ? [true, false] : [false, true]) {
      t.diagnostic('FH_SAMPLE ' + JSON.stringify(await sample(disableCache)));
    }
  }
});

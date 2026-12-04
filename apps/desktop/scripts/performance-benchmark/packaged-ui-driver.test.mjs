import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { checkContract, checkOwner, drive, saveSource, localMode, restoredLocalMode, ensureLocalMode, dismissWelcome } from './packaged-ui-driver.mjs';
import { runInNewContext } from 'node:vm';
import { historyLoad, runPackageScene, observeHistoryRoute } from './packaged-ui-scenes.mjs';

const dir = path.resolve('test-package'),
  root = path.resolve('test-run', 'package-history');
const l = {
  schema: 'cindy-packaged-launch-v1',
  runId: 'a8c7a34c-34e2-42da-97ff-064706074582',
  sceneId: 'package-history',
  marker: 'suite-40d221d0-c86f-42f0-bf95-6356e1408a9c',
  packageDir: dir,
  exePath: path.join(dir, 'Cindy.exe'),
  profileDir: path.join(root, 'profile'),
  mainPid: 2345,
  cdpPort: 8433,
  mainCreatedUtc: '2026-11-24T05:07:05.1234567Z',
  launchUtc: '2026-11-24T05:07:05.000Z',
  buildInfoPath: path.join(dir, 'manifest.json'),
  sourceRevision: 'a'.repeat(40),
  buildSourceDigest: 'b'.repeat(64),
  exeSha256: 'c'.repeat(64),
  asarSha256: 'd'.repeat(64),
};
const build = {
  ...l,
  schema: 'cindy-candidate-build-v1',
  sourceFiles: 'source-files.json',
  officialBuildInfo: 'forge-build-info.json',
};
const check = (p) =>
  checkContract({ ...l, ...p }, build, path.join(root, 'launch.json'), path.join(root, 'ui'));
test('accepts distinct run and process marker UUIDs', () => check({}));
for (const [name, input] of Object.entries({
  foreignProfile: { profileDir: dir },
  wrongExe: { exePath: path.join(dir, 'other.exe') },
  wrongBuild: { asarSha256: 'e'.repeat(64) },
  malformedMarker: { marker: 'suite-foo' },
  otherScene: { sceneId: 'package-startup' },
})) {
  test('rejects ' + name, () => assert.throws(() => check(input)));
}
const os = {
  exe: l.exePath,
  createdUtc: l.mainCreatedUtc,
  switches: [
    '--no-protocol-registration',
    '--user-data-dir=' + l.profileDir,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    '--cindy-benchmark-marker=' + l.marker,
  ],
  listen: [{ OwningProcess: l.mainPid, LocalAddress: '127.0.0.1' }],
};
test('accepts exact owner and rejects PID reuse, duplicate argv and nonlocal listener', () => {
  checkOwner(l, os);
  for (const diff of [
    { createdUtc: l.mainCreatedUtc.replace('567Z', '568Z') },
    { switches: [...os.switches, '--user-data-dir=other'] },
    { listen: [{ OwningProcess: l.mainPid, LocalAddress: '0.0.0.0' }] },
    { listen: [{ OwningProcess: l.mainPid + 1, LocalAddress: '127.0.0.1' }] },
  ]) {
    assert.throws(() => checkOwner(l, { ...os, ...diff }));
  }
});
test('history fixture has the same 1800 numbered message bodies regardless of session', () => {
  const a = historyLoad();
  assert.equal(a.rows, 1800);
  assert.equal(a.bodies[0], 'History fixture row 1.');
  assert.equal(a.bodies.at(-1), 'History fixture row 1800.');
  assert.equal(a.bodyBytes, 43893);
  assert.equal(a.generatorSha256, historyLoad().generatorSha256);
});
test('invalid handoff refuses without connecting and retry preserves prior receipt', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'packaged-ui-test-'));
  const scene = path.join(temp, 'package-history'),
    out = path.join(scene, 'ui');
  await mkdir(scene);
  const launch = path.join(scene, 'launch.json');
  await writeFile(launch, JSON.stringify({ ...l, buildInfoPath: path.join(temp, 'absent') }));
  assert.equal((await drive(launch, out)).passed, false);
  const original = await readFile(path.join(out, 'receipt.json'));
  await assert.rejects(drive(launch, out), { code: 'EEXIST' });
  assert.deepEqual(await readFile(path.join(out, 'receipt.json')), original);
});

test('a fresh signed-out profile at the consent dialog is refused without clicking consent', async () => {
  const page = {
    evaluate: async () => ({ mode: 'signed-out', authenticated: false, canEnter: false }),
    locator: (sel) => ({
      count: async () => (sel.includes('consent') ? 1 : 0),
      click: async () => assert.fail('unexpected click'),
    }),
  };
  const result = await localMode(page);
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'privacy-consent-required');
});
test('explicit test-profile authorization uses the visible agreement then verifies local mode', async () => {
  let mode = 'signed-out';
  let clicks = 0;
  const page = {
    evaluate: async () => ({ mode, authenticated: false, canEnter: mode === 'local' }),
    locator: (sel) => ({
      count: async () => sel.includes('consent') && mode === 'signed-out' ? 1 : 0,
      click: async () => { clicks++; mode = 'local'; },
    }),
  };
  const auth = await ensureLocalMode(page, true);
  assert.equal(clicks, 1);
  assert.equal(auth.allowed, true);
  assert.equal(auth.after.mode, 'local');
  assert.equal(auth.consentAction, 'clicked-visible-test-profile-agree');
});
test('cloud state is rejected before consulting any UI elements', async () => {
  const result = await localMode({
    evaluate: async () => ({ mode: 'cloud', authenticated: true, canEnter: true }),
  });
  assert.equal(result.allowed, false);
});

test('fresh profile closes only the unique visible welcome guide through its close button', async () => {
  let open = true;
  let clicks = 0;
  const buttons = {
    count: async () => 2,
    first: () => ({ click: async () => { clicks++; open = false; } }),
    last: () => ({ innerText: async () => '开始' }),
  };
  const welcome = {
    count: async () => Number(open),
    locator: (selector) => { assert.equal(selector, 'button'); return buttons; },
    waitFor: async ({ state }) => { assert.equal(state, 'hidden'); assert.equal(open, false); },
  };
  const page = {
    getByRole: (role, options) => {
      if (role === 'heading') assert.deepEqual(options, { name: '欢迎使用 Cindy' });
      else assert.equal(role, 'dialog');
      return { filter: ({ has }) => { assert(has); return welcome; } };
    },
  };
  assert.deepEqual(await dismissWelcome(page), {
    present: true, dismissed: true, action: 'visible-welcome-skip',
  });
  assert.equal(clicks, 1);
  assert.deepEqual(await dismissWelcome(page), { present: false, dismissed: false });
  assert.equal(clicks, 1);
});

test('welcome setup refuses ambiguous or changed controls before clicking', async () => {
  for (const count of [2, 1]) {
    let clicked = false;
    const welcome = {
      count: async () => count,
      locator: () => ({
        count: async () => count === 1 ? 2 : 0,
        last: () => ({ innerText: async () => '继续' }),
        first: () => ({ click: async () => { clicked = true; } }),
      }),
    };
    const page = {
      getByRole: () => ({ filter: () => welcome }),
    };
    await assert.rejects(dismissWelcome(page));
    assert.equal(clicked, false);
  }
});

test('writes the real ownership and raw OTLP filenames exactly once with matching SHA', async () => {
  const out = await mkdtemp(path.join(tmpdir(), 'packaged-ui-evidence-'));
  const sources = [];
  await saveSource(out, sources, 'ownership', { runId: l.runId });
  await saveSource(out, sources, 'run1-otel', Buffer.from('{"resourceSpans":[]}'));
  for (const { file, sha256 } of sources) {
    assert.equal(
      createHash('sha256')
        .update(await readFile(path.join(out, file)))
        .digest('hex'),
      sha256,
    );
  }
  assert.deepEqual(
    sources.map((s) => s.file),
    ['ownership.json', 'run1-otel.json'],
  );
  await assert.rejects(saveSource(out, sources, 'ownership', {}), { code: 'EEXIST' });
  await assert.rejects(saveSource(out, sources, '../escape', {}));
});

test('history scene writes bound raw exports and distinguishes first offscreen mount from visibility', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'packaged-ui-f2-')),
    profile = path.join(temp, 'profile');
  const id = 'GLOBAL-AAAA-BBBB',
    dir = path.join(profile, 'owners', 'fixture-owner', 'diagnostics', 'performance-traces', id);
  await mkdir(dir, { recursive: true });
  const spans = [
    { name: 'local-db:messages:view', traceId: 't', spanId: 'a', status: { code: 1 } },
    { name: 'db.history.page', traceId: 't', parentSpanId: 'a', spanId: 'b', status: { code: 1 } },
  ];
  const otel = { resourceSpans: [{ scopeSpans: [{ spans }] }] };
  const traceBytes = Buffer.from(JSON.stringify({traceEvents: [
    {name:'History fixture layout', ph:'X', pid:11, tid:12, ts:10, dur:2},
  ]}));
  const report = {
    reportId: id,
    partial: false,
    droppedEvents: 0,
    chromium: {exportStatus:'published', artifactBytes:traceBytes.length},
    coverage: { otel: { status: 'complete' } },
    otel: { ...otel, droppedSpans: 0, incompleteSpans: 0 },
  };
  await writeFile(path.join(dir, 'report.json'), JSON.stringify(report));
  await writeFile(path.join(dir, 'otel-traces.json'), JSON.stringify(otel));
  await writeFile(path.join(dir, 'chromium-trace.json'), traceBytes);
  const api = {
    maker: { createCustomProvider: async () => ({ ok: true }) },
    localDb: {
      sessions: { create: async () => ({ id: 'session' }) },
      messages: { create: async (sid, m) => m },
    },
    performanceTrace: {
      command: async (op) => ({ phase: op === 'start' ? 'recording' : 'ready', reportId: id }),
    },
  };
  const evaluate = async (fn, arg) => {
    if (fn !== observeHistoryRoute)
      return runInNewContext('(' + fn.toString() + ')(arg)', { arg, window: { electronAPI: api } });
    let callback,
      tick = 0,
      list = [];
    const box = { width: 10, height: 10, top: 1, left: 1, bottom: 11, right: 11 };
    const row = () => ({
      dataset: { messageClientId: arg.tag + '-1800' },
      textContent: 'History fixture row 1800.',
      closest: (sel) =>
        sel === '[data-scroll-container]' ? { getBoundingClientRect: () => box } : null,
      getBoundingClientRect: () => (tick < 3 ? { ...box, top: 99, bottom: 109 } : box),
    });
    const location = {
      get hash() {
        return '#/cc-agent/session';
      },
      set hash(value) {
        assert.equal(value, '/cc-agent/session');
        list = [row()];
        tick = 2;
        callback();
        tick = 4;
        callback();
      },
    };
    return runInNewContext('(' + fn.toString() + ')(arg)', {
      arg,
      location,
      performance: { timeOrigin: 1, now: () => tick },
      document: { body: {}, visibilityState: 'visible', querySelectorAll: () => list },
      innerHeight: 30,
      innerWidth: 30,
      MutationObserver: class {
        constructor(fn) {
          callback = fn;
        }
        observe() {}
        disconnect() {}
      },
      setTimeout: () => 1,
      clearTimeout: () => {},
    });
  };
  const sources = [],
    save = (name, v) => saveSource(temp, sources, name, v);
  assert.equal(
    await runPackageScene({l:{...l,profileDir:profile}, page:{evaluate}, save, out:temp,
      addChromiumSource: artifact=>sources.push({...artifact, role:'chromium-trace'}), postVisibleSettleMs:0}),
    true,
  );
  const x = JSON.parse(await readFile(path.join(temp, 'index.json')));
  const [a] = x.attempts;
  assert.equal(x.count, 1800);
  assert.equal(x.revision, l.sourceRevision);
  assert.equal(a.status, 'passed');
  assert.equal(a.routeToFirstDomMs, 2);
  assert.equal(a.routeToFirstVisibleRowMs, 4);
  assert.equal(a.rendererInvokeMs, null);
  assert.deepEqual(await readFile(path.join(temp,a.chromiumArtifact.file)),traceBytes);
  assert.equal(sources.find(s=>s.role==='chromium-trace').sha256,a.chromiumArtifact.sha256);
  for (const [name, hash] of [
    ['run1-report', a.rawSha256],
    ['run1-otel', a.otelSha256],
  ]) {
    assert.equal(
      hash,
      createHash('sha256')
        .update(await readFile(path.join(temp, name + '.json')))
        .digest('hex'),
    );
  }
});

// Test value: restoredLocalMode must wait for the current shell generation before
// reading auth. §3.2: the former 25 ms delay raced the first filesystem read.
// Minimal boundary: stale app generation followed by a current splash; the
// production polling Promise is held until the fixture publishes current app.
// Tier: performance Node protocol test; real temporary log, no Electron/network.
test('restored auth waits for the current renderer generation and never uses login controls', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy-restored-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'logs'));
  const files = {};
  for (const [name, value] of Object.entries({
    'app-session.json': { activeMode: 'local' },
    'analytics-settings.json': { privacyConsentAccepted: true },
  })) {
    const bytes = JSON.stringify(value);
    await writeFile(path.join(dir, name), bytes);
    files[name] = createHash('sha256').update(bytes).digest('hex');
  }
  const file = path.join(dir, 'logs', 'main-2026-12-02.log');
  const log = (target, generation) => '[time] [INFO ] [r:app-shell-cover] startup target changed ' +
    JSON.stringify({ target, generation }) + '\n';
  let state = { mode: 'local', isAuthenticated: false, canEnterApp: true, ownerGeneration: 1 };
  let reads = 0;
  const page = { evaluate: fn => runInNewContext('(' + fn.toString() + ')()', {
    window: { electronAPI: { authInitialize: async () => { reads++; return state; } } },
  }) };
  await writeFile(file, log('app', 0) + log('splash', 1));
  assert.equal((await restoredLocalMode(page, dir, { files }, 0)).reason, 'restored-shell-not-ready');
  assert.equal(reads, 0);
  const polling = Promise.withResolvers(), resume = Promise.withResolvers();
  const pollTimer = t.mock.method(timers, 'setTimeout', () => {
    polling.resolve();
    return resume.promise;
  });
  // The production module statically imports this Node builtin named export.
  // Synchronize its binding, then restore it before any subsequent test work.
  syncBuiltinESMExports();
  try {
    const waiting = restoredLocalMode(page, dir, { files }, 1500);
    await polling.promise;
    assert.equal(reads, 0);
    await writeFile(file, log('splash', 1) + log('app', 1));
    resume.resolve();
    assert.equal((await waiting).allowed, true);
  } finally {
    resume.resolve();
    pollTimer.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(reads, 1);
  for (const invalid of [
    { mode: 'signed-out', canEnterApp: false }, { mode: 'cloud', isAuthenticated: true },
    { ownerGeneration: 2 }, { ownerBoundaryPending: true },
  ]) {
    const original = state;
    state = { ...original, ...invalid };
    assert.equal((await restoredLocalMode(page, dir, { files }, 0)).reason, 'restored-local-profile-required');
    state = original;
  }
  await writeFile(path.join(dir, 'analytics-settings.json'), '{}');
  assert.equal((await restoredLocalMode(page, dir, { files }, 0)).reason, 'restored-profile-files-changed');
  assert.equal(reads, 5);
});

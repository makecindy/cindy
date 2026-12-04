import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { defaultIsolatedUserDataDir } from '../../../../scripts/restart-desktop-remote.mjs';
import { collectDesktopWhoamiReport } from '../../../../scripts/desktop-whoami.mjs';
import { collectStartupSourceFingerprint } from './full-desktop-startup-source.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const [mode, sandbox, port, dest] = process.argv.slice(2);
assert(['smoke', 'formal'].includes(mode) && /^abgf1_[a-z0-9_]{1,30}$/.test(sandbox));
assert(/^\d+$/.test(port) && +port >= 1024 && +port <= 65535 && dest);
const profile = defaultIsolatedUserDataDir(sandbox, 'global');
const out = path.resolve(dest);
await mkdir(out);
const save = (file, value) => writeFile(path.join(out, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const index = { mode, status: 'running', runs: [] };
const duration = s => Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e6;
const sha = data => createHash('sha256').update(data).digest('hex');
let browser;

async function buildHashes() {
  const dir = path.join(root, 'apps/desktop/.vite/build');
  const files = (await readdir(dir)).filter(f => /^(bootstrap-electron-[\w-]+|index|main|preload|dbWorker)\.js$/.test(f)).sort();
  assert(files.includes('dbWorker.js') && files.some(f => f.startsWith('bootstrap-electron-')));
  return Object.fromEntries(await Promise.all(files.map(async f => [f, sha(await readFile(path.join(dir, f)))])));
}

async function rawReport(id) {
  assert(/^GLOBAL-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(id));
  const owners = path.join(profile, 'owners');
  const matches = [];
  for (const owner of await readdir(owners, { withFileTypes: true })) {
    if (!owner.isDirectory()) continue;
    const dir = path.join(owners, owner.name, 'diagnostics', 'performance-traces', id);
    try { matches.push(await readFile(path.join(dir, 'report.json'))); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  assert.equal(matches.length, 1, 'expected one report inside the verified sandbox');
  return matches[0];
}

function analyze(report) {
  assert.equal(report.partial, false);
  assert.equal(report.droppedEvents, 0);
  assert.equal(report.coverage.otel.status, 'complete');
  assert.equal(report.otel.droppedSpans, 0);
  assert.equal(report.otel.incompleteSpans, 0);
  const spans = report.otel.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans));
  const invokes = spans.filter(s => s.name === 'local-db:messages:create')
    .sort((a, b) => a.startTimeUnixNano.localeCompare(b.startTimeUnixNano));
  assert.equal(invokes.length, 2);
  const [append, replay] = invokes;
  assert.equal(append.status.code, 1);
  assert.equal(replay.status.code, 1);
  const children = parent => spans.filter(s => s.traceId === parent.traceId && s.parentSpanId === parent.spanId);
  const tx = children(append).filter(s => s.name === 'db.rpc.tx');
  assert.equal(tx.length, 1, 'one write transaction in measured create');
  assert.equal(children(replay).filter(s => s.name === 'db.rpc.tx').length, 0);
  assert.deepEqual(children(replay).map(s => [s.name, s.status.code]), [['db.rpc.rawAll', 1]], 'single successful idempotency read on replay');
  const attrs = Object.fromEntries(tx[0].attributes.map(a => [a.key, a.value.doubleValue]));
  for (const key of ['db.queue_ms','db.worker_wait_ms','db.execution_ms','db.delivery_ms']) {
    assert(Number.isFinite(attrs[key]) && attrs[key] >= 0, key);
  }
  assert.equal(tx[0].status.code, 1);
  return { mainHandlerMs: duration(append), mainQueueMs: attrs['db.queue_ms'],
    dispatchToWorkerStartMs: attrs['db.worker_wait_ms'], workerTransactionExecutionMs: attrs['db.execution_ms'],
    workerFinishToMainAckMs: attrs['db.delivery_ms'], txRpcMs: duration(tx[0]),
    sqlCommitOnlyMs: null, storageFsyncMs: null, countedAppends: 1, replayTransactions: 0,
    appendSpanId: append.spanId, transactionSpanId: tx[0].spanId, replaySpanId: replay.spanId };
}

try {
  const before = await collectStartupSourceFingerprint(root);
  index.beforeDigest = before.digest;
  index.builtFiles = await buildHashes();
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  const channel = await browser.newBrowserCDPSession();
  const processes = await channel.send('SystemInfo.getProcessInfo');
  const pid = processes.processInfo.find(p => p.type === 'browser')?.id;
  const who = collectDesktopWhoamiReport({ rootDir: root, userDataDir: profile });
  assert(who.processScan.ok && Number.isSafeInteger(pid));
  const instance = who.instances.find(i => i.pid === pid && i.ready && i.isolated &&
    i.profileKind === 'isolated-sandbox' && path.resolve(i.userDataDir) === path.resolve(profile));
  assert(instance && instance.commitVerified && instance.commit === who.expected.commit, 'isolated CDP PID/profile/HEAD mismatch');
  index.revision = instance.commit;
  const pages = browser.contexts().flatMap(c => c.pages()).filter(page => {
    const url = new URL(page.url());
    return url.protocol === 'http:' && ['localhost','127.0.0.1'].includes(url.hostname) &&
      !url.search && url.hash.startsWith('#/cc-agent/ui-mock-');
  });
  assert.equal(pages.length, 1, 'require one local main renderer');
  const page = pages[0];
  await page.waitForFunction(() => window.electronAPI?.localDb?.messages && document.querySelector('[contenteditable=true]'), null, { timeout: 90000 });
  for (const name of (mode === 'smoke' ? ['smoke'] : ['warmup','run1','run2','run3'])) {
    const clientId = randomUUID();
    const result = await page.evaluate(async ({ clientId, name }) => {
      const { localDb, performanceTrace } = window.electronAPI;
      const session = await localDb.sessions.get('ui-mock-showcase-plan-zh');
      if (session?.id !== 'ui-mock-showcase-plan-zh') throw Error('synthetic seed session unavailable');
      const prior = await localDb.messages.list(session.id, { limit: 100 });
      if (prior.length >= 99 || prior.some(r => r.clientId === clientId)) throw Error('invalid initial seed state');
      const body = { clientId, role: 'assistant', content: 'x'.repeat(512) };
      const state = await performanceTrace.command('start');
      if (state.phase !== 'recording') throw Error('trace unavailable');
      let measured, stopped;
      try {
        const began = performance.now();
        const first = await localDb.messages.create(session.id, body);
        const rendererInvokeMs = performance.now() - began;
        const replay = await localDb.messages.create(session.id, body);
        const rows = await localDb.messages.list(session.id, { limit: 100 });
        const matching = rows.filter(r => r.clientId === clientId);
        measured = { rendererInvokeMs, matchingRows: matching.length, priorRows: prior.length, totalRows: rows.length,
          sameRow: !!first.id && first.id === replay.id && matching[0]?.id === first.id &&
            first.clientId === clientId && matching[0].content === body.content };
      } finally { stopped = await performanceTrace.command('stop'); }
      return { ...measured, reportId: stopped.reportId };
    }, { clientId, name });
    await save(name + '-renderer.json', result);
    const raw = await rawReport(result.reportId);
    await writeFile(path.join(out, name + '-report.json'), raw, { flag: 'wx' });
    const report = JSON.parse(raw);
    assert.equal(report.reportId, result.reportId);
    assert.equal(result.sameRow, true);
    assert.equal(result.totalRows, result.priorRows + 1);
    assert.equal(result.matchingRows, 1);
    index.runs.push({ name, ...result, rawSha256: sha(raw), ...analyze(report) });
  }
  index.afterDigest = (await collectStartupSourceFingerprint(root)).digest;
  assert.equal(index.beforeDigest, index.afterDigest, 'source changed during recording');
  assert.deepEqual(await buildHashes(), index.builtFiles);
  index.status = 'passed';
} catch (e) {
  index.status = 'failed';
  index.error = String(e.message);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await save('index.json', index);
  console.log(index.status, index.error ?? '', out);
}

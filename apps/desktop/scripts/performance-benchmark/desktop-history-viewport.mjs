import assert from 'node:assert/strict';
import { instrumentHistoryCalls } from './history-call-observation.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { defaultIsolatedUserDataDir } from '../../../../scripts/restart-desktop-remote.mjs';
import { collectDesktopWhoamiReport } from '../../../../scripts/desktop-whoami.mjs';
import { collectStartupSourceFingerprint } from './full-desktop-startup-source.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const require = createRequire(new URL('../../../../package.json', import.meta.url));
const [mode, size, sandbox, port, dest] = process.argv.slice(2);
const count = Number(size);
assert(
  mode === 'smoke' ? [10, 1000].includes(count) : mode === 'formal' && [1000, 1800].includes(count),
);
assert(
  /^abgf2_[a-z0-9_]{1,30}$/.test(sandbox) &&
    /^\d+$/.test(port) &&
    +port >= 1024 &&
    +port <= 65535 &&
    dest,
);
const profile = defaultIsolatedUserDataDir(sandbox, 'global');
const out = path.resolve(dest);
await mkdir(out);
const save = (name, data) =>
  writeFile(path.join(out, name), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const sha = (b) => createHash('sha256').update(b).digest('hex');
const index = { mode, count, status: 'running', attempts: [] };
let browser, page, originalRoute, intercept;

async function buildHashes() {
  const dir = path.join(root, 'apps/desktop/.vite/build');
  const files = (await readdir(dir))
    .filter((f) => /^(bootstrap-electron-[\w-]+|index|preload|dbWorker)\.js$/.test(f))
    .sort();
  assert(files.length >= 4);
  return Object.fromEntries(
    await Promise.all(files.map(async (f) => [f, sha(await readFile(path.join(dir, f)))])),
  );
}

async function seed(sid) {
  const file = path.join(profile, 'cindy-local-v1.db');
  assert.equal(path.resolve(await realpath(file)).toLowerCase(), path.resolve(file).toLowerCase());
  const db = require('better-sqlite3')(file, { fileMustExist: true });
  try {
    db.transaction(() => {
      const seed = db.prepare('SELECT id FROM sessions WHERE id=?').get('ui-mock-showcase-plan-zh');
      assert(seed);
      const now = Date.now();
      const inserted = db
        .prepare(
          `INSERT INTO sessions
        (id,title,created_at,updated_at,agent_kind,source,workspace_kind,model,working_dir,list_message_count)
        SELECT ?,?,?,?,agent_kind,source,workspace_kind,model,working_dir,? FROM sessions WHERE id=?`,
        )
        .run(sid, 'F2 fixture', now, now, count, seed.id);
      assert.equal(inserted.changes, 1);
      const add = db.prepare(
        'INSERT INTO messages (id,client_id,session_id,role,content,created_at) VALUES (?,?,?,?,?,?)',
      );
      for (let n = 1; n <= count; n++) {
        const id = sid + '-' + n;
        add.run(
          id,
          id,
          sid,
          n % 2 ? 'user' : 'assistant',
          JSON.stringify('History fixture row ' + n + '.'),
          now - count + n,
        );
      }
      assert.equal(
        db.prepare('SELECT count(*) AS n FROM messages WHERE session_id=?').get(sid).n,
        count,
      );
    })();
  } finally {
    db.close();
  }
}

function arm({ sid, count }) {
  const state = {
    sid,
    timeOrigin: performance.timeOrigin,
    calls: [],
    firstDomAt: null,
    targetDomAt: null,
  };
  const inspect = () => {
    if (state.targetDomAt !== null) return;
    const container = document.querySelector('[data-scroll-container]');
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const mounted = new Set(),
      visible = new Set(),
      placeholders = new Set();
    for (const el of container.querySelectorAll('[data-message-client-id]')) {
      const id = el.dataset.messageClientId;
      if (!id.startsWith(sid + '-')) continue;
      if (el.closest('[data-message-placeholder]')) {
        placeholders.add(id);
        continue;
      }
      const n = Number(id.slice(sid.length + 1));
      if (!el.textContent.includes('History fixture row ' + n + '.')) continue;
      mounted.add(id);
      const r = el.getBoundingClientRect();
      if (
        !el.closest('[aria-hidden=true]') &&
        r.width > 0 &&
        r.height > 0 &&
        r.bottom > rect.top &&
        r.top < rect.bottom &&
        r.right > rect.left &&
        r.left < rect.right
      )
        visible.add(id);
    }
    const at = performance.now();
    if (mounted.size && state.firstDomAt === null) state.firstDomAt = at;
    if (visible.has(sid + '-' + count) && state.targetDomAt === null) state.targetDomAt = at;
    if (mounted.size)
      state.dom = { mounted: [...mounted], visible: [...visible], placeholders: [...placeholders] };
  };
  const observer = new MutationObserver(inspect);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  window.__f2Inspect = inspect;
  window.__f2Stop = () => observer.disconnect();
  window.__f2Call = async (id, opts, call, observed = false) => {
    if (id !== sid) return call();
    const entry = {
      start: performance.now(),
      before: opts?.before ?? null,
      lazy: opts?.lazyDetails,
    };
    state.calls.push(entry);
    const value = await call();
    entry.end = performance.now();
    const result = observed ? value.result : value;
    entry.api = observed ? 'historyViewObserved' : 'historyView';
    entry.operationId = observed ? value.operationId ?? null : null;
    entry.pageItems = result.items.length;
    entry.hasMore = result.hasMore;
    entry.returned = result.items.flatMap((item) => item.messages?.map((m) => m.clientId) ?? []);
    return value;
  };
  window.__f2 = state;
  state.routeAt = performance.now();
  location.hash = '/cc-agent/' + sid;
}

async function copyTrace(name, id) {
  assert(/^GLOBAL-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(id));
  const owners = path.join(profile, 'owners');
  const matches = [];
  for (const owner of await readdir(owners, { withFileTypes: true })) {
    if (!owner.isDirectory()) continue;
    const dir = path.join(owners, owner.name, 'diagnostics', 'performance-traces', id);
    try {
      matches.push({
        raw: await readFile(path.join(dir, 'report.json')),
        otel: await readFile(path.join(dir, 'otel-traces.json')),
      });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  assert.equal(matches.length, 1);
  const { raw, otel } = matches[0];
  await writeFile(path.join(out, name + '-report.json'), raw, { flag: 'wx' });
  await writeFile(path.join(out, name + '-otel.json'), otel, { flag: 'wx' });
  const report = JSON.parse(raw);
  assert.equal(report.reportId, id);
  assert.deepEqual(JSON.parse(otel).resourceSpans, report.otel.resourceSpans);
  return { report, rawSha256: sha(raw), otelSha256: sha(otel) };
}

function analyze(r, dom) {
  assert.equal(r.partial, false);
  assert.equal(r.coverage.otel.status, 'complete');
  assert.equal(r.droppedEvents + r.otel.droppedSpans + r.otel.incompleteSpans, 0);
  const initial = dom.calls.filter((call) => call.before === null);
  assert.equal(initial.length, 1);
  const [call] = initial;
  assert.equal(call, dom.calls[0]);
  assert.equal(call.before, null);
  assert.equal(call.lazy, true);
  const spans = r.otel.resourceSpans.flatMap((x) => x.scopeSpans.flatMap((y) => y.spans));
  const ipcs = spans.filter((s) => s.name === 'local-db:messages:view');
  const linked = dom.calls.map((c) => {
    assert(Number.isFinite(c.end));
    // Browser/Node epoch clocks have finite precision. Reject competing matches.
    const matches = ipcs.filter(
      (s) =>
        Number(BigInt(s.startTimeUnixNano)) / 1e6 >= dom.timeOrigin + c.start - 2 &&
        Number(BigInt(s.endTimeUnixNano)) / 1e6 <= dom.timeOrigin + c.end + 2,
    );
    assert.equal(matches.length, 1, 'one view IPC within each Renderer call');
    return matches[0];
  });
  assert.equal(new Set(linked.map((s) => s.spanId)).size, linked.length);
  const [ipc] = linked;
  const pages = spans.filter(
    (s) =>
      s.name === 'db.history.page' && s.traceId === ipc.traceId && s.parentSpanId === ipc.spanId,
  );
  assert.equal(pages.length, 1);
  const [reader] = pages;
  const attrs = (s) => Object.fromEntries(s.attributes.map((a) => [a.key, a.value.doubleValue]));
  const ms = (s) => Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e6;
  const io = spans.filter(
    (s) =>
      s.traceId === ipc.traceId &&
      [ipc.spanId, reader.spanId].includes(s.parentSpanId) &&
      s.name.startsWith('db.rpc.'),
  );
  assert(io.some((s) => s.parentSpanId === reader.spanId));
  for (const s of [ipc, reader, ...io]) assert.equal(s.status.code, 1);
  for (const s of io)
    for (const k of ['db.queue_ms', 'db.worker_wait_ms', 'db.execution_ms', 'db.delivery_ms'])
      assert(Number.isFinite(attrs(s)[k]));
  assert.equal(attrs(reader)['db.history.page_items'], call.pageItems);
  const ids = call.returned,
    mounted = dom.dom.mounted,
    visible = dom.dom.visible;
  assert(ids.length > 0 && new Set(ids).size === ids.length);
  assert.deepEqual(
    ids,
    Array.from({ length: ids.length }, (_, i) => dom.sid + '-' + (count - ids.length + 1 + i)),
  );
  assert.equal(call.hasMore, ids.length < count);
  if (count === 10) assert.equal(ids.length, 10);
  assert(ids.every((id) => id.startsWith(dom.sid + '-')) && ids.at(-1) === dom.sid + '-' + count);
  assert(
    mounted.length > 0 && mounted.every((id) => ids.includes(id)) && visible.includes(ids.at(-1)),
  );
  assert(
    dom.routeAt <= call.start &&
      call.start <= call.end &&
      call.end <= dom.firstDomAt &&
      dom.firstDomAt <= dom.targetDomAt,
  );
  return {
    routeToFirstDomMs: dom.firstDomAt - dom.routeAt,
    routeToLastRowInViewportMs: dom.targetDomAt - dom.routeAt,
    rendererInvokeMs: call.end - call.start,
    responseToFirstDomMs: dom.firstDomAt - call.end,
    mainIpcMs: ms(ipc),
    readerMs: ms(reader),
    readerAttributes: attrs(reader),
    traceId: ipc.traceId,
    ipcSpanId: ipc.spanId,
    readerSpanId: reader.spanId,
    worker: io.map((s) => ({
      name: s.name,
      parent: s.parentSpanId,
      span: s.spanId,
      ms: ms(s),
      ...attrs(s),
    })),
    otherViewIpcCount: ipcs.length - linked.length,
    pagination: dom.calls
      .slice(1)
      .map((c, i) => ({
        before: c.before,
        returned: c.returned.length,
        ipcSpanId: linked[i + 1].spanId,
        mainIpcMs: ms(linked[i + 1]),
      })),
    pageItems: call.pageItems,
    returned: ids.length,
    mounted: mounted.length,
    visible: visible.length,
    placeholders: dom.dom.placeholders.length,
    hasMore: call.hasMore,
  };
}

try {
  index.sourceBefore = (await collectStartupSourceFingerprint(root)).digest;
  index.built = await buildHashes();
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  const cdp = await browser.newBrowserCDPSession();
  const pid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find(
    (p) => p.type === 'browser',
  )?.id;
  const who = collectDesktopWhoamiReport({ rootDir: root, userDataDir: profile });
  assert(
    who.processScan.ok &&
      who.instances.some(
        (i) =>
          i.pid === pid &&
          i.ready &&
          i.isolated &&
          i.profileKind === 'isolated-sandbox' &&
          path.resolve(i.userDataDir) === path.resolve(profile) &&
          i.commitVerified &&
          i.commit === who.expected.commit,
      ),
  );
  index.revision = who.expected.commit;
  const pages = browser
    .contexts()
    .flatMap((c) => c.pages())
    .filter((p) => {
      const u = new URL(p.url());
      return (
        u.protocol === 'http:' &&
        ['127.0.0.1', 'localhost'].includes(u.hostname) &&
        !u.search &&
        u.hash.startsWith('#/cc-agent/ui-mock-')
      );
    });
  assert.equal(pages.length, 1, 'expected isolated mock main renderer');
  [page] = pages;
  originalRoute = new URL(page.url()).hash;
  const pattern = '**/lib/makerChatStore.ts*';
  const target = 'window.electronAPI.localDb.messages.historyView(sessionId, args[1])';
  intercept = async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    if (response.status() !== 200 || body.split(target).length !== 2) {
      await route.abort();
      return;
    }
    const observed = instrumentHistoryCalls(body);
    index.rendererModule = { original: sha(body), instrumented: sha(observed) };
    await route.fulfill({ response, body: observed });
  };
  await page.route(pattern, intercept);
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
  await page.locator('[contenteditable=true]').first().waitFor({ timeout: 90000 });
  assert(index.rendererModule, 'Vite call-site observation unavailable');
  const names = mode === 'smoke' ? ['smoke'] : ['warmup', 'run1', 'run2', 'run3'];
  for (const name of names) {
    const entry = { name, sid: 'abgf2-' + randomUUID() };
    index.attempts.push(entry);
    await seed(entry.sid);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    const start = await page.evaluate(() => window.electronAPI.performanceTrace.command('start'));
    assert.equal(start.phase, 'recording');
    let dom;
    try {
      await page.evaluate(arm, { sid: entry.sid, count });
      await page.waitForFunction(
        () => {
          window.__f2Inspect();
          return window.__f2.targetDomAt !== null;
        },
        null,
        { timeout: 12000, polling: 50 },
      );
    } finally {
      dom = await page.evaluate(() => {
        window.__f2Stop?.();
        return window.__f2;
      });
      // Keep the first viewport snapshot frozen; subsequent page reads are separate.
      // Let unrelated route-entry spans finish outside the measured DOM window.
      await page.waitForTimeout(1800);
      dom = await page.evaluate(() => window.__f2);
      if (dom) await save(name + '-renderer.json', dom);
      const stop = await page.evaluate(() => window.electronAPI.performanceTrace.command('stop'));
      entry.reportId = stop.reportId;
      const { report, rawSha256, otelSha256 } = await copyTrace(name, stop.reportId);
      Object.assign(entry, { rawSha256, otelSha256 }, analyze(report, dom));
    }
    entry.status = 'passed';
  }
  index.sourceAfter = (await collectStartupSourceFingerprint(root)).digest;
  assert.equal(index.sourceBefore, index.sourceAfter);
  assert.deepEqual(index.built, await buildHashes());
  index.status = 'passed';
} catch (e) {
  index.status = 'failed';
  index.error = String(e.stack);
  process.exitCode = 1;
} finally {
  if (page && originalRoute) {
    await page.unroute('**/lib/makerChatStore.ts*', intercept);
    await page
      .evaluate((hash) => {
        delete window.__f2Call;
        location.hash = hash;
      }, originalRoute)
      .catch(() => {});
  }
  if (browser) await browser.close();
  await save('index.json', index);
  console.log(index.status, index.error ?? '', out);
}

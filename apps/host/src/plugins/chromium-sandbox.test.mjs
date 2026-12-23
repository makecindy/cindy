import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createHeadlessPluginSandbox } from './chromium-sandbox.ts';

test('closing the sandbox while Playwright loads prevents a late browser launch', async t => {
  const launch = t.mock.method(chromium, 'launch', async () => { throw new Error('late launch'); });
  const sandbox = createHeadlessPluginSandbox({
    ownerKey: () => 'owner', isCurrent: () => true, bridgeSource: '',
    pageHandler: () => () => new Response(), send: async () => ({}),
  });
  const loading = sandbox.adapter.create({
    manifest: { id: 'cancelled', version: '1.0.0', entry: 'main.js' }, dir: 'cancelled',
    enabled: true, approval: { state: 'approved', revision: 'revision' },
  }).load();
  await Promise.all([assert.rejects(loading, /PLUGIN_RUNTIME_STOPPED/), sandbox.close()]);
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(sandbox.inFlightCount(), 0);
});

test('sandbox events identify a shared disconnect even when pages close first', async t => {
  const browsers = [];
  const contexts = [];
  const pages = [];
  t.mock.method(chromium, 'launch', async () => {
    const browser = Object.assign(new EventEmitter(), {
      connected: true,
      isConnected() { return this.connected; },
      async close() { this.connected = false; this.emit('disconnected'); },
      async newContext() {
        const context = Object.assign(new EventEmitter(), {
          browser: () => browser, route() {}, routeWebSocket() {},
          async close() { this.emit('close'); },
          async newPage() {
            const page = Object.assign(new EventEmitter(), {
              isClosed: () => false, exposeBinding() {}, route() {}, goto() {}, addScriptTag() {},
              evaluateHandle: async () => ({}), async close() { this.emit('close'); },
            });
            pages.push(page);
            return page;
          },
        });
        contexts.push(context);
        return context;
      },
    });
    browsers.push(browser);
    return browser;
  });
  const logs = [];
  const record = (message, fields) => logs.push({ message, fields });
  const events = name => logs.filter(row => row.message === name).map(row => row.fields);
  const sandbox = createHeadlessPluginSandbox({
    ownerKey: () => 'private-owner', isCurrent: () => true, bridgeSource: '',
    pageHandler: () => () => new Response(), send: async () => ({}), log: { info: record, warn: record },
  });
  const load = id => sandbox.adapter.create({
    manifest: { id, version: '1.0.0', entry: 'main.js' }, dir: `/private/${id}`,
    enabled: true, approval: { state: 'approved', revision: 'private-revision' },
  }).load();

  await Promise.all([load('first'), load('second')]);
  assert.equal(browsers.length, 1);
  for (const page of pages) await page.close();
  for (const context of contexts) await context.close();
  await browsers[0].close();
  const [first] = events('plugin sandbox browser launched');
  assert.ok(first?.browserId);
  const { browserId } = first;
  assert.deepEqual(events('plugin sandbox page gone'), [
    { id: 'first', reason: 'closed', browserId }, { id: 'second', reason: 'closed', browserId },
  ]);
  assert.deepEqual(events('plugin sandbox context closed'), [
    { id: 'first', closeRequested: false, browserId }, { id: 'second', closeRequested: false, browserId },
  ]);

  await load('first');
  const [, second] = events('plugin sandbox browser launched');
  assert.ok(second?.browserId && second.browserId !== browserId);
  pages[2].emit('crash');
  assert.deepEqual(events('plugin sandbox page gone').at(-1), {
    id: 'first', reason: 'crashed', browserId: second.browserId,
  });
  await sandbox.close();
  assert.deepEqual(events('plugin sandbox context closed').at(-1), {
    id: 'first', closeRequested: true, browserId: second.browserId,
  });
  assert.deepEqual(events('plugin sandbox browser disconnected'), [
    { browserId, hostClosing: false }, { browserId: second.browserId, hostClosing: true },
  ]);
  assert.doesNotMatch(JSON.stringify(logs), /private-owner|private-revision|\/private\//);
});

test('sandbox routes ping through ports.ping, fences post-await hold/close, and drains in-flight requests before closing', async t => {
  const events = [];
  let binding;
  let loadUrl = '';
  let pageClosed = false;
  let capturedPage;
  let pingCalls = 0;
  let held = null;
  let unblockSend;
  const sendBlocked = new Promise(resolve => { unblockSend = resolve; });
  let sendStarted;
  const waitSendStart = new Promise(resolve => { sendStarted = resolve; });
  let unblockPing;
  const pingBlocked = new Promise(resolve => { unblockPing = resolve; });
  let pingStarted;
  const waitPingStart = new Promise(resolve => { pingStarted = resolve; });
  t.mock.method(chromium, 'launch', async () => {
    const browser = Object.assign(new EventEmitter(), {
      connected: true,
      isConnected() { return this.connected; },
      async close() { this.connected = false; this.emit('disconnected'); },
      async newContext() {
        const context = Object.assign(new EventEmitter(), {
          browser: () => browser, route() {}, routeWebSocket() {},
          async close() { events.push('context-closed'); this.emit('close'); },
          async newPage() {
            const frame = { url: () => loadUrl };
            capturedPage = Object.assign(new EventEmitter(), {
              isClosed: () => pageClosed,
              mainFrame: () => frame,
              exposeBinding(_name, handler) { binding = handler; },
              route() {},
              async goto(url) { loadUrl = url; },
              addScriptTag() {},
              evaluateHandle: async () => ({}),
              async close() { pageClosed = true; events.push('page-closed'); this.emit('close'); },
            });
            return capturedPage;
          },
        });
        return context;
      },
    });
    return browser;
  });

  const sandbox = createHeadlessPluginSandbox({
    ownerKey: () => 'owner-a',
    isCurrent: () => true,
    profileHoldMessage: () => held,
    bridgeSource: '',
    pageHandler: () => () => new Response(),
    async ping(ghost) {
      pingCalls += 1;
      if (pingCalls === 2) {
        pingStarted();
        await pingBlocked;
      }
      return { ok: true, id: ghost.manifest.id, viaPort: true };
    },
    async send() {
      sendStarted();
      await sendBlocked;
      events.push('send-resolved');
      return { ok: true };
    },
  });
  const handle = sandbox.adapter.create({
    manifest: { id: 'pipe-box', version: '1.0.0', entry: 'main.js' },
    dir: '/tmp/pipe-box',
    enabled: true,
    approval: { state: 'approved', revision: 'r1' },
  });
  await handle.load();
  const invoke = (kind, payload) => binding({ page: capturedPage, frame: capturedPage.mainFrame() }, kind, payload);

  assert.deepEqual(await invoke('ping'), { ok: true, id: 'pipe-box', viaPort: true });
  const heldPing = invoke('ping');
  await waitPingStart;
  held = 'HOST_PROFILE_IN_USE_BY_DESKTOP: hold during ping';
  unblockPing();
  await assert.rejects(heldPing, { code: 'PRECONDITION_FAILED' });
  held = null;

  const inflightSend = invoke('send', { type: 'notify' });
  await waitSendStart;
  handle.destroy();
  const closing = sandbox.close();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, []);
  unblockSend();
  await assert.rejects(inflightSend, /PLUGIN_PAGE_UNAVAILABLE/);
  await closing;
  assert.equal(events[0], 'send-resolved');
  assert.ok(events.includes('page-closed'));
  assert.ok(events.includes('context-closed'));
});

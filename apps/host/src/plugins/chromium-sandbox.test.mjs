import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createHeadlessPluginSandbox } from './chromium-sandbox.ts';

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

// Browser tier: production observer on offline DOM and fake read-only IPC event
// source; no Cindy, account, external network, or benchmark-value assertion.
// Missing coverage: stream callback is not visible body; private runtime IDs are
// redacted. Minimum failure is one terminal arriving before its DOM commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { observeProductOwner } from './engine-workload-product.mjs';
import { waitForOwnedEngineView } from './engine-score-capture.mjs';
test('engine visible feedback requires exact current opaque owner, route and actual body; terminal precedes rendering safely', async (t) => {
  const edge = join(
    process.env['ProgramFiles(x86)'] ?? '',
    'Microsoft',
    'Edge',
    'Application',
    'msedge.exe',
  );
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CINDY_TEST_CHROMIUM
      ? { executablePath: process.env.CINDY_TEST_CHROMIUM }
      : process.platform === 'win32' && existsSync(edge)
        ? { channel: 'msedge' }
        : {}),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', (route) => route.abort());
  await page.setContent('<main data-scroll-container></main>');
  await page.evaluate(() => {
    window.probe = { owner: { sessionId: 'owned' }, events: [], armed: false, terminal: null };
    window.electronAPI = {
      maker: {
        onEvent: (fn) => {
          window.emit = fn;
          return () => {
            window.emit = null;
          };
        },
        abortSession: async () => {},
      },
    };
    location.hash = '/cc-agent/owned-other';
  });
  await observeProductOwner(page, { key: 'probe', sid: 'owned', engine: 'pi' });
  await page.evaluate(() => {
    const s = window.probe;
    s.armed = true;
    s.startScoreProbe();
    s.dispatchAt = performance.now();
    window.emit({
      sessionId: 'owned',
      persistId: 'new-message',
      performanceOwner: { turnToken: 'a'.repeat(64), boundary: 'native-runtime-turn-v1' },
      event: { type: 'text', source: 'pi', data: { text: 'Actual owned answer.' } },
    });
    document.querySelector('main').innerHTML =
      '<p data-message-client-id="old-message">Actual owned answer.</p><p data-message-client-id="new-message">12:00</p>';
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  assert.equal(await page.evaluate(() => window.probe.firstVisibleDomAt), null);
  assert.equal(
    await page.evaluate(() => window.probe.feedbackProbeDiagnostics.lastCheck),
    'different-owner-route',
  );
  await page.evaluate(() => {
    location.hash = '/cc-agent/owned';
    window.probe.checkScoreProbe();
  });
  assert.equal(await page.evaluate(() => window.probe.firstVisibleDomAt), null);
  assert.equal(
    await page.evaluate(() => window.probe.feedbackProbeDiagnostics.lastCheck),
    'owned-visible-body-mismatch',
    'timestamp wrapper is not visible answer text',
  );
  await page.evaluate(() => {
    location.hash = '/cc-agent/owned';
    document.querySelector('[data-message-client-id="new-message"]').textContent =
      'Actual owned answer.';
    document.querySelector('main').style.visibility = 'hidden';
  });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  assert.equal(await page.evaluate(() => window.probe.firstVisibleDomAt), null);
  assert.equal(
    await page.evaluate(() => window.probe.feedbackProbeDiagnostics.lastCheck),
    'owned-node-not-visible',
  );
  await page.evaluate(() =>
    window.emit({
      sessionId: 'owned',
      performanceOwner: { turnToken: 'a'.repeat(64), boundary: 'native-runtime-turn-v1' },
      event: { type: 'done', source: 'pi', data: {} },
    }),
  );
  const terminalAt = await page.evaluate(() => window.probe.terminalAt);
  assert.ok(terminalAt > 0);
  await page.evaluate(() => {
    document.querySelector('main').style.visibility = 'visible';
  });
  await page.waitForFunction(() => window.probe.firstVisibleDomAt !== null);
  const first = await page.evaluate(() => ({
    at: window.probe.firstVisibleDomAt,
    id: window.probe.visibleMessageId,
    token: window.probe.terminal.rendererOwnerToken,
  }));
  assert.equal(first.id, 'new-message');
  assert.equal(first.token, 'a'.repeat(64));
  assert.ok(first.at >= terminalAt);
  await page.evaluate(() => {
    const s = window.probe;
    s.startScoreProbe();
    s.dispatchAt = performance.now();
    s.terminal = null;
    window.emit({
      sessionId: 'owned',
      performanceOwner: { turnToken: 'a'.repeat(64), boundary: 'native-runtime-turn-v1' },
      event: { type: 'done', source: 'pi', data: {} },
    });
  });
  assert.equal(
    await page.evaluate(() => window.probe.terminal),
    null,
    'old native generation cannot terminate new round',
  );
  assert.equal(
    await page.evaluate(() => window.probe.firstVisibleDomAt),
    null,
    'old mounted text cannot provide new-round feedback',
  );
  await page.evaluate(() => {
    window.emit({
      sessionId: 'owned',
      persistId: 'unbound-message',
      event: { type: 'text', source: 'pi', data: { text: 'Unbound answer.' } },
    });
    window.probe.checkScoreProbe();
  });
  const unbound = await page.evaluate(() => window.probe.feedbackProbeDiagnostics);
  assert.equal(unbound.textEvents, 1);
  assert.equal(unbound.ownedTextEvents, 0);
  assert.equal(unbound.messageIdCount, 0);
  assert.equal(unbound.lastCheck, 'missing-owned-text-prefix');
  await page.evaluate(() => {
    window.emit({
      sessionId: 'owned',
      persistId: 'markdown-message',
      performanceOwner: { turnToken: 'b'.repeat(64), boundary: 'native-runtime-turn-v1' },
      event: {
        type: 'text',
        source: 'pi',
        data: {
          text: 'Synthetic project result.\n\nParagraph two.\n```js\nconst ok = true;\n```\n',
        },
      },
    });
    document.querySelector('main').innerHTML =
      '<article data-message-client-id="markdown-message"><p>Synthetic project result.</p><p>Paragraph two.</p><pre>const ok = true;</pre></article>';
    window.probe.checkScoreProbe();
  });
  assert.equal(
    await page.evaluate(() => window.probe.visibleMessageId),
    'markdown-message',
    'coalesced Markdown text must match its visible rendered first line without literal fences',
  );
  const markdown = await page.evaluate(() => window.probe.feedbackProbeDiagnostics);
  assert.equal(markdown.ownedTextEvents, 1);
  assert.equal(markdown.ownedTextWithPersistId, 1);
  assert.equal(markdown.prefixLength, 'Synthetic project result.'.length);
  assert.equal(markdown.lastCheck, 'visible-owned-body-matched');
  assert.equal(JSON.stringify(markdown).includes('Synthetic'), false);
  const readiness = () =>
    waitForOwnedEngineView(page, { key: 'probe', ownerId: 'owned', timeoutMs: 0 });
  assert.equal(
    (await readiness()).confirmed,
    false,
    'matching hash and answer alone do not establish a mounted composer',
  );
  await page.evaluate(() => {
    document.querySelector('main').innerHTML =
      '<section data-plugin-ui-task="other"><div data-scroll-container>Messages</div><div data-chat-input-root><div contenteditable="true">Draft</div></div></section>';
  });
  assert.equal(
    (await readiness()).confirmed,
    false,
    'another mounted session cannot establish this owner readiness',
  );
  await page.evaluate(() => {
    document.querySelector('section').dataset.pluginUiTask = 'owned';
    document.querySelector('section').style.visibility = 'hidden';
  });
  assert.equal((await readiness()).confirmed, false, 'hidden owned view is not interactive');
  await page.evaluate(() => {
    document.querySelector('section').style.visibility = 'visible';
  });
  const ready = await readiness();
  assert.equal(ready.confirmed, true);
  assert.equal(ready.diagnostics.visibleOwnerSectionCount, 1);
  assert.equal(ready.diagnostics.interactiveOwnedEditorCount, 1);
  assert.ok(ready.durationMs >= 0);
  assert.equal(
    JSON.stringify(ready).includes('Draft'),
    false,
    'readiness receipts do not retain composer content',
  );
  await page.evaluate(() => {
    const blocker = document.createElement('div');
    blocker.style.cssText = 'position:fixed;inset:0;background:white;z-index:9999';
    document.body.append(blocker);
  });
  assert.equal(
    (await readiness()).confirmed,
    false,
    'an overlay blocking the owned editor prevents readiness',
  );
  await page.evaluate(() => window.probe.off());
  assert.equal(await page.evaluate(() => window.emit), null);
});

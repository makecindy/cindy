import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserWindow, session, webContents, type WebContents } from 'electron';
import { RsbWebviewBackend } from '../../src/main/mcp-integrations/browser-backend/rsb-webview-backend.js';
import { TabRegistry } from '../../src/main/rsb-browser-bridge/registry.js';
import { runCdpCommands } from '../../../../packages/lizi-mcps/src/browser/cdp.js';

export async function run(root: string) {
  const results: unknown[] = [];
  const logger = { info() {}, warn() {} };
  const ses = session.fromPartition('anonymous-key-input');
  ses.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, done) => done({ cancel: !details.url.startsWith('file:') && !details.url.startsWith('data:') }));
  const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: {
    session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
    webSecurity: true, webviewTag: true, backgroundThrottling: false,
    nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
    allowRunningInsecureContent: false, experimentalFeatures: false, plugins: false,
    navigateOnDragDrop: false,
  } });
  const attached = new Promise<WebContents>(resolve => win.webContents.once('did-attach-webview', (_event, guest) => resolve(guest)));
  const url = pathToFileURL(path.join(root, 'bundle', 'editor.html')).href;
  await win.loadURL('data:text/html,' + encodeURIComponent('<webview style="width:760px;height:500px" src="' + url + '" partition="anonymous-key-input" webpreferences="sandbox=yes,contextIsolation=yes,nodeIntegration=no,webSecurity=yes,backgroundThrottling=no"></webview>'));
  const guest = await attached;
  if (guest.isLoading()) await new Promise<void>(resolve => guest.once('did-finish-load', () => resolve()));
  assert.equal(guest.getType(), 'webview');
  const registry = new TabRegistry({ lookupWebContents: id => webContents.fromId(id), logger });
  registry.report({ sessionId: 'anonymous-session', tabId: 'anonymous-tab', webContentsId: guest.id });
  const backend = new RsbWebviewBackend({ registry, getActiveSessionId: () => 'anonymous-session',
    bridge: { getHostWebContents: () => null, logger }, logger });
  const call = async (request: Parameters<typeof backend.call>[0]) => {
    const result = await backend.call({ targetId: 'anonymous-tab', ...request });
    results.push({ request, result });
    return result;
  };
  const act = (request: Parameters<typeof backend.call>[0]['request']) => call({ action: 'act', request });
  const read = async (label: string) => {
    const state = await guest.executeJavaScript('({input:document.querySelector("input")?.value,html:editor.innerHTML,text:editor.innerText,active:document.activeElement?.id,focused:document.hasFocus(),ul:document.querySelectorAll("ul>li").length,ol:document.querySelectorAll("ol>li").length,events})');
    results.push({ label, state }); return state;
  };
  const reset = async (suffix = '') => { await guest.loadURL(url + suffix); };
  const checkedAct = async (request: Parameters<typeof backend.call>[0]['request']) => {
    const result = await act(request);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
  };
  try {
    for (const key of ['Enter', 'Shift+Enter']) {
      await reset();
      const snapshot = await call({ action: 'snapshot' });
      assert.equal(snapshot.ok, true);
      const refs = (snapshot.data as { refs: Record<string, { role: string; name?: string }> }).refs;
      const ref = Object.entries(refs).find(([, value]) => value.role === 'textbox')?.[0];
      assert.ok(ref, 'real accessibility snapshot textbox ref');
      await checkedAct({ kind: 'type', ref, text: 'First' });
      await checkedAct({ kind: 'press', ref, key });
      await checkedAct({ kind: 'wait', fn: key === 'Enter'
        ? '() => Boolean(document.querySelector("#editor > div"))'
        : '() => Boolean(document.querySelector("#editor > br"))', timeoutMs: 3000 });
      await checkedAct({ kind: 'type', ref, text: 'Second', slowly: true });
      const state = await read(key);
      assert.equal(state.text.replace(/\n$/, ''), 'First\nSecond');
      assert.equal(state.html, key === 'Enter' ? 'First<div>Second<br></div>' : 'First<br>Second<br>');
      assert.ok(state.events.some((event: { type: string; inputType?: string; isTrusted: boolean }) =>
        event.type === 'input' && event.isTrusted && event.inputType === (key === 'Enter' ? 'insertParagraph' : 'insertLineBreak')));
      fs.writeFileSync(path.join(root, key + '.png'), (await guest.capturePage()).toPNG());
    }
    for (const [button, tag] of [['bullets', 'ul'], ['numbers', 'ol']]) {
      await reset();
      await checkedAct({ kind: 'type', selector: '#editor', text: 'First' });
      await checkedAct({ kind: 'click', selector: '#' + button });
      await checkedAct({ kind: 'press', selector: '#editor', key: 'End' });
      await checkedAct({ kind: 'press', selector: '#editor', key: 'Enter' });
      await checkedAct({ kind: 'wait', selector: '#editor > ' + tag + ' > li:nth-child(2)', timeoutMs: 3000 });
      await checkedAct({ kind: 'type', selector: '#editor', text: 'Second', slowly: true });
      const state = await read(tag + '-two-items');
      assert.equal(state.html, '<' + tag + '><li>First</li><li>Second<br></li></' + tag + '>');
      assert.equal(state[tag], 2);
    }
    await reset('?cancel-key=1');
    await checkedAct({ kind: 'type', selector: '#editor', text: 'First' });
    await checkedAct({ kind: 'press', selector: '#editor', key: 'Enter' });
    assert.equal((await read('cancelled-keydown')).html, 'First');
    await reset('?cancel-input=1');
    await checkedAct({ kind: 'press', selector: '#editor', key: 'Enter' });
    assert.equal((await read('cancelled-beforeinput')).html, '<p>Original</p>');
    await reset('?replace-key=1');
    const changedTarget = await act({ kind: 'press', selector: '#editor', key: 'Enter' });
    assert.equal(changedTarget.ok, false);
    assert.match(changedTarget.message ?? '', /changed the action target/);
    assert.equal((await read('replaced-key-target')).html, '<p>Original</p>');
    for (const [filter, field] of [['Anonymous editor', 'text'], ['Anonymous input', 'input']] as const) {
      await reset();
      const runtime = backend as unknown as Parameters<typeof runCdpCommands>[0];
      const target = { targetId: 'anonymous-tab' };
      const nodes = await runCdpCommands(runtime, target, [{ method: 'nodes', params: { filter } }]);
      assert.equal(nodes.ok, true, JSON.stringify(nodes));
      const listing = nodes.results[0]?.result as { nodes: string };
      const node = Number(listing.nodes.match(/\[(\d+)\] textbox /)?.[1]);
      assert.ok(node, 'public cdp nodes returned the anonymous textbox');
      const typed = await runCdpCommands(runtime, target, [{ method: 'type', params: { node, text: 'CDP compatible' } }]);
      results.push({ label: 'public-cdp-type-' + field, nodes, typed });
      assert.equal(typed.ok, true, JSON.stringify(typed));
      assert.equal((await read('cdp-readback-' + field))[field], 'CDP compatible');
    }
    assert.equal(win.isVisible(), false);
    assert.equal(win.isFocused(), false);
  } finally {
    fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify({ electron: process.versions.electron, guestType: guest.getType(), results }, null, 2));
    await backend.dispose(); win.destroy();
  }
}

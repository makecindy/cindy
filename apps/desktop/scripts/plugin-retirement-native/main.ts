import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BrowserWindow, ipcMain, session } from 'electron';
import { GhostRuntime } from '../../src/main/cindy-brain/runtime/GhostRuntime.js';
import { PluginRetirement } from '../../src/main/cindy-brain/pluginRetirement.js';
import { GhostConfirmDialogBridge } from '../../src/main/cindy-brain/ghostConfirmDialogBridge.js';
import { GhostConfirmSlot } from '../../src/main/cindy-brain/confirmSlot.js';
import { GhostFsSlot } from '../../src/main/cindy-brain/fsSlot.js';
import { GhostNodeRuntimeBroker, type NodeWorkerProcess } from '../../src/main/cindy-brain/nodeRuntimeBroker.js';
import type { InstalledGhost } from '../../src/shared/ghost.js';

export async function run(root: string) {
  const isolation = JSON.parse(await fs.readFile(path.join(root, 'isolation.json'), 'utf8'));
  const checks: string[] = [], requestIds: string[] = [];
  const partition = 'retirement-' + path.basename(root);
  const ses = session.fromPartition(partition);
  ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, cb) => cb({ cancel: !details.url.startsWith('file://') && !details.url.startsWith('data:') }));
  const win = new BrowserWindow({ show: false, width: 840, height: 650, webPreferences: {
    session: ses, preload: path.join(root, 'bundle', 'preload.cjs'), sandbox: true, contextIsolation: true,
    nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, backgroundThrottling: false,
  } });
  const trusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    assert.equal(event.sender, win.webContents); assert.equal(event.senderFrame, win.webContents.mainFrame);
  };
  const ready = new Promise<void>(resolve => ipcMain.once('fixture:ready', event => { trusted(event); resolve(); }));
  const bridge = new GhostConfirmDialogBridge({ sendToWindow: payload => {
    requestIds.push(payload.requestId); win.webContents.send('fixture:confirm', payload);
    return { windowId: win.webContents.id, dismiss: requestId => win.webContents.send('fixture:dismiss', { requestId }) };
  } });
  let revision = 'anonymous-revision-1';
  const ghost = { dir: root, enabled: true, approval: { state: 'approved', revision }, manifest: {
    schemaVersion: 3, id: 'anonymous', name: 'Anonymous fixture', version: '1', kind: 'chip', entry: 'main.js', fs: true, confirm: true,
    node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', entries: ['engine.cjs'] },
    harnesses: [{ id: 'fixture', name: 'Fixture', protocol: 'acp', entry: 'engine.cjs' }],
  }, approvedHarnesses: ['fixture'] } as unknown as InstalledGhost;
  const broker = new GhostNodeRuntimeBroker({ getGhost: () => ghost,
    spawnProcess: () => { throw Error('unexpected worker entry'); },
    spawnChildProcess: () => spawn(isolation.node, [path.join(root, 'engine.cjs')], {
      cwd: root, env: { PATH: '/usr/bin:/bin', HOME: path.join(root, 'profile') }, stdio: ['pipe', 'pipe', 'pipe'],
    }) as unknown as NodeWorkerProcess,
  });
  let logic: BrowserWindow | null = null;
  const senders = new Set<number>();
  const runtime = new GhostRuntime({ adapter: { create: () => {
    const guest = new BrowserWindow({ show: false, webPreferences: {
      session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    } });
    logic = guest;
    const senderId = guest.webContents.id;
    senders.add(senderId);
    return {
      load: () => guest.loadURL('data:text/html,<p>Anonymous isolated logic</p>'),
      destroy: () => { senders.delete(senderId); guest.destroy(); },
      crashForTest: () => guest.webContents.forcefullyCrashRenderer(),
      onGone: cb => { guest.webContents.on('render-process-gone', (_event, detail) => cb(detail)); },
    };
  } } });
  const gate = new PluginRetirement({ identity: () => ({ owner: 'anonymous-account', revision }),
    invalidate: id => bridge.invalidate(id), revoke: async id => { runtime.stop(id); await broker.stopAndWait(id); }, timeoutMs: 5000 });
  const slot = new GhostConfirmSlot({ getGhost: () => ghost, beginOperation: id => gate.begin(id),
    now: () => 100000 + requestIds.length * 5000, showConfirm: params => bridge.request(params) });
  const files = new GhostFsSlot({ getGhost: () => ghost, beginOperation: id => gate.begin(id), dataRootDir: () => path.join(root, 'data'),
    callInfo: () => null, inFlightCallInfo: () => null, getSessionSnapshot: async () => null,
    requestWriteConfirm: async () => ({ confirmed: false, reason: 'cancelled' }), writeSaveDeposit: async () => null });
  ipcMain.handle('fixture:resolve', (event, id, confirmed) => { trusted(event); return bridge.resolve(id, confirmed, event.sender.id); });
  ipcMain.handle('fixture:send', (event, payload) => {
    trusted(event);
    if (payload.type === 'host-request' && payload.kind === 'lifecycle') return gate.read('anonymous');
    throw Error('unsupported fixture request');
  });
  win.webContents.on('console-message', (_event, _level, message) => { void fs.appendFile(path.join(root, 'renderer.log'), message + '\n'); });
  try {
    await win.loadFile(path.join(root, 'bundle', 'index.html')); await ready;
    assert.deepEqual(await win.webContents.executeJavaScript('({sandboxed:fixture.sandboxed,contextIsolated:fixture.contextIsolated})'), { sandboxed: true, contextIsolated: true });
    const untouched = await win.webContents.executeJavaScript('cindy.host.lifecycle()');
    assert.equal(untouched.currentEpoch, null); assert.equal(untouched.retirement, null); checks.push('public-query-no-admission');
    const prior = await fs.readFile(path.join(root, 'results.json'), 'utf8').then(JSON.parse, () => null);
    if (prior) {
      assert.equal(untouched.previousBoot, 'unknown');
      assert.notEqual(untouched.bootId, prior.receipt.bootId);
      await gate.retire('anonymous');
      assert.equal(gate.read('anonymous').retirement, null);
      await fs.writeFile(path.join(root, 'restart-results.json'), JSON.stringify({
        priorBoot: prior.receipt.bootId, current: untouched, observedPriorExit: true, processId: process.pid,
        checks: ['new-process-new-boot', 'same-profile-no-fabricated-retirement', 'unknown-prior-confirm-outcome'],
      }, null, 2));
      return;
    }
    gate.admit('anonymous');
    assert.equal((await runtime.spawn(ghost)).ok, true);
    assert.ok(logic);
    const oldLogic = logic as BrowserWindow;
    const oldSenderId = oldLogic.webContents.id;
    await fs.writeFile(path.join(root, 'engine.cjs'), "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);\n");
    const child = await broker.spawnHarness('anonymous', 'fixture');
    assert.ok(child.pid); assert.equal(broker.getDiagnosticsSnapshot().byGhost.anonymous?.liveProcessCount, 1);
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const pending = slot.handleRequest('anonymous', { body: 'Anonymous pending action', confirmText: 'Approve', cancelText: 'Cancel' });
    const waitDom = (present: boolean) => win.webContents.executeJavaScript('new Promise((resolve,reject)=>{const done=()=>!!document.querySelector("[role=alertdialog]")===' + present + ';if(done())return resolve(true);const observer=new MutationObserver(()=>{if(done()){observer.disconnect();clearTimeout(timer);resolve(true)}});observer.observe(document.body,{childList:true,subtree:true});const timer=setTimeout(()=>{observer.disconnect();reject(Error("dialog timeout"))},4000)})');
    await waitDom(true);
    const painted = await win.webContents.executeJavaScript('new Promise((resolve,reject)=>{const start=performance.now();const check=()=>{let node=document.querySelector("[role=alertdialog]");let visible=!!node;while(node){const style=getComputedStyle(node);if(Number(style.opacity)<0.99||style.display==="none"||style.visibility==="hidden")visible=false;node=node.parentElement}if(visible)return requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)));if(performance.now()-start>3000)return reject(Error("dialog not painted"));requestAnimationFrame(check)};check()})');
    assert.equal(painted, true);
    await fs.writeFile(path.join(root, 'confirm-visible.png'), (await win.webContents.capturePage()).toPNG());
    const activeEpoch = gate.read('anonymous').currentEpoch;
    let releaseWrite!: () => void, reachedWrite!: () => void;
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
    const reached = new Promise<void>(resolve => { reachedWrite = resolve; });
    const writeFile = fs.writeFile;
    fs.writeFile = async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).endsWith('/old.txt')) { reachedWrite(); await writeGate; }
      return writeFile(...args);
    };
    const oldWrite = files.handleFsRequest('anonymous', { root: 'data', op: 'write', path: 'old.txt', content: 'accepted old write' });
    await reached;
    const retirement = gate.retire('anonymous');
    await exited;
    assert.equal(gate.read('anonymous').retirement?.state, 'retiring');
    assert.notEqual(gate.admit('anonymous'), null);
    releaseWrite();
    assert.equal((await oldWrite).ok, false);
    await retirement;
    fs.writeFile = writeFile;
    assert.equal(await fs.readFile(path.join(root, 'data', 'anonymous', 'old.txt'), 'utf8'), 'accepted old write');
    assert.equal(oldLogic.isDestroyed(), true);
    assert.equal(senders.has(oldSenderId), false);
    assert.equal(runtime.stateOf('anonymous'), 'off');
    checks.push('accepted-real-file-write-drained-not-rolled-back', 'real-logic-webcontents-destroyed');
    assert.deepEqual(await pending, { ok: false, errorCode: 'LIFECYCLE_INVALIDATED', message: 'PLUGIN_LIFECYCLE_INVALIDATED' });
    await waitDom(false);
    assert.equal(bridge.resolve(requestIds[0]!, true, win.webContents.id), false);
    assert.equal(await win.webContents.executeJavaScript('document.getElementById("draft").value'), 'anonymous draft unchanged');
    assert.equal(win.isFocused(), false);
    const receipt = await win.webContents.executeJavaScript('cindy.host.lifecycle()');
    assert.equal(receipt.retirement.epoch, activeEpoch); assert.equal(receipt.retirement.state, 'retired');
    assert.equal(broker.getDiagnosticsSnapshot().byGhost.anonymous?.liveProcessCount ?? 0, 0);
    checks.push('real-react-confirm-dismissed', 'late-answer-rejected', 'real-broker-child-exit', 'draft-and-focus-preserved', 'public-retirement-receipt');
    revision = 'anonymous-revision-2'; ghost.approval = { state: 'approved', revision };
    assert.equal(gate.admit('anonymous'), null);
    assert.notEqual(gate.read('anonymous').currentEpoch, activeEpoch);
    assert.equal((await files.handleFsRequest('anonymous', { root: 'data', op: 'write', path: 'new.txt', content: 'anonymous new generation' })).ok, true);
    assert.equal(await fs.readFile(path.join(root, 'data', 'anonymous', 'new.txt'), 'utf8'), 'anonymous new generation');
    checks.push('new-revision-real-fs-write');
    const normal = slot.handleRequest('anonymous', { body: 'Anonymous ordinary cancel', confirmText: 'Approve', cancelText: 'Cancel' });
    await waitDom(true);
    await win.webContents.executeJavaScript('Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="Cancel").click()');
    assert.deepEqual(await normal, { ok: true, confirmed: false }); checks.push('ordinary-user-cancel-distinct');
    await fs.writeFile(path.join(root, 'confirm-dismissed.png'), (await win.webContents.capturePage()).toPNG());
    await fs.writeFile(path.join(root, 'results.json'), JSON.stringify({ checks, receipt, native: { processId: process.pid, childProcessId: child.pid, logicWebContentsId: oldSenderId, childExited: true, logicDestroyed: oldLogic.isDestroyed() }, boundaries: {
      production: ['PluginRetirement', 'GhostConfirmDialogBridge', 'GhostConfirmSlot', 'GhostFsSlot', 'GhostNodeRuntimeBroker', 'GhostConfirmDialogHost', 'ConfirmDialogProvider', 'createGhostPageBridge', 'GhostRuntime'],
      fixture: ['IPC endpoint registration and identity roster', 'anonymous harness child entry', 'isolated preload IPC adapter', 'sandbox adapter and sender map (real BrowserWindow)'],
      notCovered: ['production bootstrap/update installer wiring and Electron sandbox owner mapping', 'previous boot or deployed historical request outcome'],
    } }, null, 2));
  } finally { runtime.destroyAll(); broker.destroyAll(); files.disposeAll(); if (!win.isDestroyed()) win.destroy(); }
}

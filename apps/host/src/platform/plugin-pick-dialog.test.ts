import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { getDirDepositVault } from '../../../desktop/src/main/cindy-brain/dirDeposit.js';
import { createHostPluginPickDialog } from '../../../desktop/src/main/host-window-adapters/hostPluginPickDialogCore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createHostPluginPickDialogs, type HostPluginPickCall } from '../agent/wave4/pluginPickDialogsCore.js';
import { createHostServer } from '../server.mjs';
import { createPlatformClientBridge } from './client-bridge.js';

const headers = { authorization: 'Bearer fixture', 'x-cindy-host-instance': 'fixture' };

type Win = { name: string; main: boolean };
type Dialog = { window: string; message: string; settle(pick?: string | null): void };

async function fixture(t: TestContext, opts: { desktopSupportsPick?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-pick-dialog-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'project');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'README.md'), 'project\n');
  const owner = { dataOwnerId: 'account-a', ownerGeneration: 4 };
  const state = {
    hostOwner: owner as typeof owner | null,
    desktopOwner: { ownerId: 'account-a', ownerGeneration: 4 },
    live: true,
    revision: 'rev-1',
    now: 10_000,
    ghost: { enabled: true, approval: { state: 'approved' }, manifest: { name: 'Folder Tool', pick: true } } as unknown as InstalledGhost,
    forgeReply: false,
  };
  const main: Win = { name: 'main', main: true };
  const desktopDocs = new Map([['doc-main', { window: main, controller: new AbortController() }]]);
  const dialogs: Dialog[] = [];
  const platformRequests: Array<Record<string, unknown>> = [];
  const desktop = createHostPluginPickDialog<Win>({
    readOwner: () => state.desktopOwner,
    isBoundaryPending: () => false,
    findDocumentWindow: id => {
      const doc = desktopDocs.get(id);
      return doc ? { window: doc.window, signal: doc.controller.signal } : undefined;
    },
    isMainWindow: win => win.main,
    dialogText: () => ({ title: 'Choose', message: 'Let {{name}} use a folder' }),
    showOpenDialog: (win, options) => new Promise(resolve => {
      dialogs.push({ window: win.name, message: options.message, settle: (pick = target) => resolve(pick === null
        ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [pick] }) });
    }),
  });
  const bridge = createPlatformClientBridge({ ownerId: 'account-a', assertCurrent() {} });
  const server = createHostServer({ instanceId: 'fixture', token: 'fixture', platformClient: () => bridge });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = new WebSocket('ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/control/platform/socket', { headers });
  const rpc = createHostPlatformRpc(socket, {
    assertCurrent() {},
    async execute(op: unknown, signal?: AbortSignal) {
      assert.ok(op && typeof op === 'object' && 'method' in op);
      if (op.method === 'identity') {
        return { pid: process.pid, id: 'desktop', protocol: 1, ...(opts.desktopSupportsPick === false ? {} : { pluginPickDialog: true }) };
      }
      if (op.method === 'ready') return true;
      assert.equal(op.method, 'plugin.pickDialog');
      platformRequests.push(op as Record<string, unknown>);
      const reply = await desktop(op, { ...state.desktopOwner }, signal ?? new AbortController().signal);
      return state.forgeReply ? { ...reply, nonce: '00000000-0000-0000-0000-000000000000' } : reply;
    },
  });
  t.after(() => { rpc.close(); bridge.close(); server.close(); });
  await bridge.call({ method: 'ready' });

  const registrationControl = new AbortController();
  const registration = { connection: Symbol('connection'), document: 'doc-main', owner, signal: registrationControl.signal };
  const windowState = { main: true as boolean };
  const dialogsCore = createHostPluginPickDialogs({
    selectMainDocument: () => (windowState.main && !registrationControl.signal.aborted
      ? { id: 1, registration, send: () => true } : null),
    readOwnerStamp: () => state.hostOwner,
    platform: () => bridge,
    now: () => state.now,
  });
  t.after(() => dialogsCore.close());

  const deposits: string[] = [];
  const recorded: string[] = [];
  const calls = new Map<string, AbortController>();
  const call: HostPluginPickCall = {
    signal: new AbortController().signal,
    isLive: () => state.live,
    getGhost: () => state.ghost,
    getMutationTarget: () => state.revision,
    getPendingCallSignal: (_id, callId) => calls.get(callId)?.signal ?? null,
    holdCall() {},
    releaseCall() {},
    depositDir: (id, dirAbs) => {
      deposits.push(dirAbs);
      return getDirDepositVault().deposit({ ghostId: id, dirAbs, workdirAbs: null, userGranted: true });
    },
    recordPickedDir: (_id, dirAbs) => { recorded.push(dirAbs); },
    issueDirectory: async () => 'directory-ref-1',
  };
  const pick = (payload: Record<string, unknown>) => {
    state.now += 5_000;
    return dialogsCore.handlePickRequest('folder-tool', { type: 'pick-request', mode: 'directory', ...payload }, call);
  };
  const opened = async (count: number) => {
    for (let i = 0; i < 200 && dialogs.length < count; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(dialogs.length, count);
    return dialogs[count - 1]!;
  };
  const settled = async (promise: Promise<unknown>) => {
    let done = false;
    void promise.finally(() => { done = true; });
    for (let i = 0; i < 200 && !done; i++) await new Promise(resolve => setImmediate(resolve));
    return done;
  };
  return {
    target, owner, state, main, desktopDocs, dialogs, platformRequests, dialogsCore, registrationControl, windowState,
    deposits, recorded, calls, pick, opened, settled,
  };
}

test('a plugin picks a folder once through the original main window and gets a deposit ticket it can redeem once', async t => {
  const f = await fixture(t);
  assert.equal(f.dialogsCore.available(), true);
  const pending = f.pick({ deposit: true, title: 'Choose the repo' });
  const dialog = await f.opened(1);
  assert.equal(dialog.window, 'main');
  assert.equal(dialog.message, 'Let Folder Tool use a folder\nChoose the repo');
  assert.deepEqual(
    { ...f.platformRequests[0], nonce: undefined },
    { method: 'plugin.pickDialog', nonce: undefined, documentId: 'doc-main', ownerId: 'account-a', ownerGeneration: 4,
      ghostName: 'Folder Tool', purpose: 'Choose the repo', fileAccess: false },
  );
  dialog.settle();
  const result = await pending;
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.name, 'project');
  assert.equal(result.path, undefined, 'a plugin without node never sees the absolute path');
  assert.ok(result.dir_deposit?.token);
  assert.deepEqual(f.deposits, [f.target]);
  assert.deepEqual(f.recorded, [f.target]);
  assert.ok(getDirDepositVault().take('folder-tool', result.dir_deposit.token));
  assert.equal(getDirDepositVault().take('folder-tool', result.dir_deposit.token), null);
  assert.equal(f.platformRequests.length, 1, 'the request reached the Desktop exactly once');

  f.state.ghost = { ...f.state.ghost, manifest: { ...f.state.ghost.manifest, node: { entry: 'node.js' }, agent: { hostTools: ['files'] } } } as InstalledGhost;
  const withPath = f.pick({ access: 'files' });
  (await f.opened(2)).settle();
  assert.deepEqual(await withPath, { ok: true, name: 'project', directoryRef: 'directory-ref-1', path: f.target });
});

test('a user cancel, a closed original window, an account switch or a forged reply deliver nothing to the plugin', async t => {
  const f = await fixture(t);
  const cancelled = f.pick({ deposit: true });
  (await f.opened(1)).settle(null);
  assert.deepEqual(await cancelled, { ok: false, errorCode: 'CANCELLED', message: '用户取消了选择' });

  const switching = f.pick({ deposit: true });
  const switchDialog = await f.opened(2);
  f.state.hostOwner = { dataOwnerId: 'account-b', ownerGeneration: 5 };
  switchDialog.settle();
  assert.equal((await switching).ok, false);
  f.state.hostOwner = f.owner;

  const desktopSwitch = f.pick({ deposit: true });
  const desktopDialog = await f.opened(3);
  f.state.desktopOwner = { ownerId: 'account-a', ownerGeneration: 5 };
  desktopDialog.settle();
  assert.equal((await desktopSwitch).ok, false);
  f.state.desktopOwner = { ownerId: 'account-a', ownerGeneration: 4 };

  const notMain = f.pick({ deposit: true });
  const notMainDialog = await f.opened(4);
  f.main.main = false;
  notMainDialog.settle();
  assert.equal((await notMain).ok, false);
  f.main.main = true;

  f.state.forgeReply = true;
  const forged = f.pick({ deposit: true });
  (await f.opened(5)).settle();
  assert.equal((await forged).ok, false);
  f.state.forgeReply = false;

  const closing = f.pick({ deposit: true });
  const closingDialog = await f.opened(6);
  f.registrationControl.abort();
  assert.equal(await f.settled(closing), true, 'closing the original window fails the request without waiting for the user');
  assert.equal((await closing).ok, false);
  closingDialog.settle();
  assert.equal(f.dialogsCore.available(), false);
  assert.deepEqual(await f.pick({ deposit: true }), { ok: false, errorCode: 'UNSUPPORTED', message: 'The original Cindy window is unavailable' });

  assert.deepEqual(f.deposits, [], 'no ticket was issued for any failed request');
  assert.deepEqual(f.recorded, []);
});

test('one request at a time: an ended plugin call frees the Host, and the late choice in the still-open dialog is dropped', async t => {
  const f = await fixture(t);
  const callA = new AbortController();
  f.calls.set('call-a', callA);
  const first = f.pick({ deposit: true, callId: 'call-a' });
  const lateDialog = await f.opened(1);
  assert.deepEqual(await f.pick({ deposit: true }), { ok: false, errorCode: 'BUSY', message: 'Another directory picker is waiting for the user' });
  callA.abort();
  assert.deepEqual(await first, { ok: false, errorCode: 'CANCELLED', message: '原页面或调用已结束' });
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));

  const whileOpen = await f.pick({ deposit: true });
  assert.equal(whileOpen.ok, false, 'the Desktop refuses a second dialog while the native one is still on screen');
  lateDialog.settle();
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.deposits, [], 'the late choice in the abandoned dialog is never delivered');

  const next = f.pick({ deposit: true });
  (await f.opened(2)).settle();
  assert.equal((await next).ok, true);
  assert.equal(f.deposits.length, 1);
  assert.equal(f.platformRequests.length, 3, 'each Host request reached the Desktop once and the late choice sent nothing');
});

test('without a Desktop that supports the dialog, phone pages or file imports, the Host stays unsupported', async t => {
  const f = await fixture(t, { desktopSupportsPick: false });
  assert.equal(f.dialogsCore.available(), false);
  const unsupported = { ok: false, errorCode: 'UNSUPPORTED', message: 'The original Cindy window is unavailable' };
  assert.deepEqual(await f.pick({ deposit: true }), unsupported);
  assert.deepEqual(await f.pick({ mode: 'file', into: 'media' }),
    { ok: false, errorCode: 'UNSUPPORTED', message: 'This Host cannot import picked files' });
  assert.deepEqual(await f.pick({ deposit: true, mobilePageId: 'page-1' }),
    { ok: false, errorCode: 'UNSUPPORTED', message: 'This Host cannot pick from a phone plugin page' });
  assert.equal(f.platformRequests.length, 0);
});

test('a plugin without the pick permission, a stopped runtime or a reinstall during the dialog gets nothing', async t => {
  const f = await fixture(t);
  const unpicked = { ...f.state.ghost.manifest };
  delete unpicked.pick;
  f.state.ghost = { ...f.state.ghost, manifest: unpicked } as InstalledGhost;
  assert.equal((await f.pick({ deposit: true })).ok, false);
  f.state.ghost = { ...f.state.ghost, manifest: { ...f.state.ghost.manifest, pick: true } } as InstalledGhost;
  assert.equal(f.platformRequests.length, 0);

  const reinstall = f.pick({ deposit: true });
  const reinstallDialog = await f.opened(1);
  f.state.revision = 'rev-2';
  reinstallDialog.settle();
  assert.deepEqual(await reinstall, { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件安装或账户状态已变化,请重新选择' });

  const stopping = f.pick({ deposit: true });
  const stoppingDialog = await f.opened(2);
  f.state.live = false;
  stoppingDialog.settle();
  assert.equal((await stopping).ok, false);
  assert.deepEqual(f.deposits, []);
});

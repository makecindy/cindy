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
import {
  createHostPluginPickDialogs,
  isProtectedHostDirectoryOverlap,
  isSameCanonicalHostPath,
  type HostPluginPickCall,
} from '../agent/wave4/pluginPickDialogsCore.js';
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
  const protectedRoot = path.join(root, 'host-profile');
  fs.mkdirSync(protectedRoot);
  const sibling = path.join(root, 'host-profile-sibling');
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'README.md'), 'sibling\n');
  const owner = { dataOwnerId: 'account-a', ownerGeneration: 4 };
  const state = {
    hostOwner: owner as typeof owner | null,
    desktopOwner: { ownerId: 'account-a', ownerGeneration: 4 },
    live: true,
    revision: 'rev-1',
    now: 10_000,
    ghost: { enabled: true, approval: { state: 'approved' }, manifest: { name: 'Folder Tool', pick: true } } as unknown as InstalledGhost,
    forgeReply: false,
    protectedRoot,
    onDesktopReply: null as null | ((directory: string | null) => void),
    onDepositDir: null as null | ((dirAbs: string, expectedRealPath?: string) => { ok: false; message: string; reason?: 'PATH_CHANGED' } | null),
    onMutationTarget: null as null | (() => void),
    onIssueDirectory: null as null | ((dirAbs: string, assertCurrent: () => void) => Promise<string>),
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
      if (!reply.cancelled) state.onDesktopReply?.(reply.directory ?? null);
      return state.forgeReply ? { ...reply, nonce: '00000000-0000-0000-0000-000000000000' } : reply;
    },
  });
  t.after(() => { rpc.close(); bridge.close(); server.close(); });
  await bridge.call({ method: 'ready' });

  const registrationControl = new AbortController();
  const registration = { connection: Symbol('connection'), document: 'doc-main', owner, signal: registrationControl.signal };
  const windowState = { main: true as boolean };
  const warnLogs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const infoLogs: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const dialogsCore = createHostPluginPickDialogs({
    selectMainDocument: () => (windowState.main && !registrationControl.signal.aborted
      ? { id: 1, registration, send: () => true } : null),
    readOwnerStamp: () => state.hostOwner,
    platform: () => bridge,
    now: () => state.now,
    log: {
      info: (message, meta) => { infoLogs.push({ message, meta }); },
      warn: (message, meta) => { warnLogs.push({ message, meta }); },
    },
  });
  t.after(() => dialogsCore.close());

  const deposits: string[] = [];
  const depositArgs: Array<{ dirAbs: string; expectedRealPath?: string }> = [];
  const depositTokens: string[] = [];
  const callLifecycle: string[] = [];
  const recorded: string[] = [];
  const issued: string[] = [];
  const calls = new Map<string, AbortController>();
  const call: HostPluginPickCall = {
    signal: new AbortController().signal,
    get protectedRoot() { return state.protectedRoot; },
    isLive: () => state.live,
    getGhost: () => state.ghost,
    getMutationTarget: () => {
      state.onMutationTarget?.();
      return state.revision;
    },
    getPendingCallSignal: (_id, callId) => calls.get(callId)?.signal ?? null,
    holdCall(_id, callId) { callLifecycle.push(`hold:${callId}`); },
    releaseCall(_id, callId) { callLifecycle.push(`release:${callId}`); },
    depositDir: (id, dirAbs, expectedRealPath) => {
      const override = state.onDepositDir?.(dirAbs, expectedRealPath);
      if (override) return override;
      deposits.push(dirAbs);
      depositArgs.push({ dirAbs, expectedRealPath });
      const res = getDirDepositVault().deposit({
        ghostId: id,
        dirAbs,
        workdirAbs: null,
        userGranted: true,
        ...(expectedRealPath ? { expectedRealPath } : {}),
      });
      if (res.ok) depositTokens.push(res.receipt.token);
      return res;
    },
    discardDeposit: (id, token) => { getDirDepositVault().take(id, token); },
    recordPickedDir: (_id, dirAbs) => { recorded.push(dirAbs); },
    issueDirectory: async (_id, dirAbs, assertCurrent) => {
      callLifecycle.push('issue');
      if (state.onIssueDirectory) return state.onIssueDirectory(dirAbs, assertCurrent);
      assertCurrent();
      issued.push(dirAbs);
      return 'directory-ref-1';
    },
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
    root, target, protectedRoot, sibling, owner, state, main, desktopDocs, dialogs, platformRequests, dialogsCore,
    registrationControl, windowState, deposits, depositArgs, depositTokens, callLifecycle, recorded, issued, calls,
    warnLogs, infoLogs, pick, opened, settled,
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

test('protected Host storage directories are rejected across deposit, plain pick, files access, symlinks, ancestors and subdirectories', async t => {
  const f = await fixture(t);
  const nestedProtected = path.join(f.protectedRoot, 'owners', 'account-a');
  fs.mkdirSync(nestedProtected, { recursive: true });
  fs.writeFileSync(path.join(nestedProtected, 'secret.txt'), 'secret\n');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const linkToProfile = path.join(f.root, 'link-to-profile');
  const linkToNested = path.join(f.root, 'link-to-nested');
  fs.symlinkSync(f.protectedRoot, linkToProfile, linkType);
  fs.symlinkSync(nestedProtected, linkToNested, linkType);

  f.state.ghost = {
    ...f.state.ghost,
    manifest: { ...f.state.ghost.manifest, node: { entry: 'node.js' }, agent: { hostTools: ['files'] } },
  } as InstalledGhost;

  const blockedPaths = [f.protectedRoot, f.root, nestedProtected, linkToProfile, linkToNested];
  const payloads: Array<Record<string, unknown>> = [
    { deposit: true },
    {},
    { access: 'files' },
    { access: 'files', deposit: true },
  ];
  let dialogIndex = 0;
  for (const selected of blockedPaths) {
    for (const payload of payloads) {
      dialogIndex += 1;
      const pending = f.pick(payload);
      (await f.opened(dialogIndex)).settle(selected);
      const result = await pending;
      assert.equal(result.ok, false);
      if (result.ok) continue;
      assert.equal(result.errorCode, 'PERMISSION_DENIED');
    }
  }
  assert.deepEqual(f.deposits, []);
  assert.deepEqual(f.recorded, []);
  assert.deepEqual(f.issued, []);

  const missingProtected = path.join(f.root, 'missing-profile');
  f.state.protectedRoot = missingProtected;
  dialogIndex += 1;
  const failClosed = f.pick({ deposit: true });
  (await f.opened(dialogIndex)).settle(f.target);
  const failClosedResult = await failClosed;
  assert.equal(failClosedResult.ok, false);
  if (!failClosedResult.ok) assert.equal(failClosedResult.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.deposits, []);
  assert.deepEqual(f.recorded, []);
  f.state.protectedRoot = f.protectedRoot;

  dialogIndex += 1;
  const siblingDeposit = f.pick({ deposit: true });
  (await f.opened(dialogIndex)).settle(f.sibling);
  const siblingDepositResult = await siblingDeposit;
  assert.equal(siblingDepositResult.ok, true);
  if (siblingDepositResult.ok) {
    assert.equal(siblingDepositResult.path, f.sibling);
    assert.ok(siblingDepositResult.dir_deposit?.token);
    assert.ok(getDirDepositVault().take('folder-tool', siblingDepositResult.dir_deposit.token));
  }
  assert.deepEqual(f.depositArgs, [{ dirAbs: f.sibling, expectedRealPath: f.sibling }]);

  dialogIndex += 1;
  const siblingPlain = f.pick({});
  (await f.opened(dialogIndex)).settle(f.sibling);
  assert.deepEqual(await siblingPlain, { ok: true, name: path.basename(f.sibling), path: f.sibling });

  dialogIndex += 1;
  const siblingFilesAndDeposit = f.pick({ access: 'files', deposit: true });
  (await f.opened(dialogIndex)).settle(f.sibling);
  const combinedResult = await siblingFilesAndDeposit;
  assert.equal(combinedResult.ok, true);
  if (combinedResult.ok) {
    assert.equal(combinedResult.directoryRef, 'directory-ref-1');
    assert.ok(combinedResult.dir_deposit?.token);
    assert.ok(getDirDepositVault().take('folder-tool', combinedResult.dir_deposit.token));
  }
});

test('protected overlap check folds case on darwin and win32 while preserving sibling and cross-drive boundaries', () => {
  assert.equal(isProtectedHostDirectoryOverlap('/Users/Cindy/Profile', '/users/cindy/profile', 'darwin'), true);
  assert.equal(isProtectedHostDirectoryOverlap('/users/cindy/profile/owners', '/Users/Cindy/Profile', 'darwin'), true);
  assert.equal(isProtectedHostDirectoryOverlap('/Users/Cindy', '/users/cindy/profile', 'darwin'), true);
  assert.equal(isProtectedHostDirectoryOverlap('/Users/Cindy/Profile-sibling', '/Users/Cindy/Profile', 'darwin'), false);
  assert.equal(isProtectedHostDirectoryOverlap('/Users/Cindy/Profile/..foo', '/Users/Cindy/Profile', 'darwin'), true);

  assert.equal(isProtectedHostDirectoryOverlap('C:\\Users\\Cindy\\Profile', 'c:\\users\\cindy\\profile\\owners', 'win32'), true);
  assert.equal(isProtectedHostDirectoryOverlap('C:\\Users\\Cindy', 'c:\\users\\cindy\\profile', 'win32'), true);
  assert.equal(isProtectedHostDirectoryOverlap('C:\\Users\\Cindy\\Profile-sibling', 'C:\\Users\\Cindy\\Profile', 'win32'), false);
  assert.equal(isProtectedHostDirectoryOverlap('D:\\Project', 'C:\\Users\\Cindy\\Profile', 'win32'), false);

  assert.equal(isProtectedHostDirectoryOverlap('/home/cindy/Profile', '/home/cindy/profile', 'linux'), false);

  assert.equal(isSameCanonicalHostPath('/Users/Cindy/Project', '/Users/Cindy/project', 'darwin'), false);
  assert.equal(isSameCanonicalHostPath('/Users/Cindy/Project', '/Users/Cindy/Project', 'darwin'), true);
  assert.equal(isSameCanonicalHostPath('C:\\Users\\Cindy\\Project', 'c:\\users\\cindy\\project', 'win32'), true);
  assert.equal(isSameCanonicalHostPath('/home/cindy/Project', '/home/cindy/project', 'linux'), false);
});

test('TOCTOU directory swap after dialog selection is blocked before recordPickedDir, issueDirectory and depositDir', async t => {
  const f = await fixture(t);
  f.state.ghost = {
    ...f.state.ghost,
    manifest: { ...f.state.ghost.manifest, node: { entry: 'node.js' }, agent: { hostTools: ['files'] } },
  } as InstalledGhost;

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const swapBeforeRecord = path.join(f.root, 'swap-before-record');
  fs.mkdirSync(swapBeforeRecord);
  let mutationReads = 0;
  f.state.onMutationTarget = () => {
    mutationReads += 1;
    if (mutationReads === 2) {
      fs.rmSync(swapBeforeRecord, { recursive: true, force: true });
      fs.symlinkSync(f.protectedRoot, swapBeforeRecord, linkType);
    }
  };
  const raceRecord = f.pick({ deposit: true });
  (await f.opened(1)).settle(swapBeforeRecord);
  const raceRecordResult = await raceRecord;
  f.state.onMutationTarget = null;
  assert.equal(raceRecordResult.ok, false);
  if (!raceRecordResult.ok) assert.equal(raceRecordResult.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.recorded, []);
  assert.deepEqual(f.deposits, []);

  const swapDuringIssue = path.join(f.root, 'swap-during-issue');
  fs.mkdirSync(swapDuringIssue);
  let reachedAfterAssert = false;
  f.state.onIssueDirectory = async (dirAbs, assertCurrent) => {
    fs.rmSync(dirAbs, { recursive: true, force: true });
    fs.symlinkSync(f.protectedRoot, dirAbs, linkType);
    assertCurrent();
    reachedAfterAssert = true;
    return 'should-never-issue';
  };
  const raceIssue = f.pick({ access: 'files' });
  (await f.opened(2)).settle(swapDuringIssue);
  const raceIssueResult = await raceIssue;
  f.state.onIssueDirectory = null;
  assert.equal(reachedAfterAssert, false);
  assert.equal(raceIssueResult.ok, false);
  if (!raceIssueResult.ok) assert.equal(raceIssueResult.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.deposits, []);
  assert.deepEqual(f.issued, []);

  const swapBeforeCombinedDeposit = path.join(f.root, 'swap-before-combined-deposit');
  fs.mkdirSync(swapBeforeCombinedDeposit);
  let combinedMutationReads = 0;
  f.state.onMutationTarget = () => {
    combinedMutationReads += 1;
    if (combinedMutationReads === 2) {
      fs.rmSync(swapBeforeCombinedDeposit, { recursive: true, force: true });
      fs.symlinkSync(f.protectedRoot, swapBeforeCombinedDeposit, linkType);
    }
  };
  const raceDeposit = f.pick({ access: 'files', deposit: true });
  (await f.opened(3)).settle(swapBeforeCombinedDeposit);
  const raceDepositResult = await raceDeposit;
  f.state.onMutationTarget = null;
  assert.equal(raceDepositResult.ok, false);
  if (!raceDepositResult.ok) assert.equal(raceDepositResult.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.deposits, []);
  assert.deepEqual(f.issued, []);

  const swapToOtherAllowed = path.join(f.root, 'swap-to-other-allowed');
  fs.mkdirSync(swapToOtherAllowed);
  f.state.onDesktopReply = dir => {
    if (!dir) return;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.symlinkSync(f.sibling, dir, linkType);
  };
  const redirected = f.pick({});
  (await f.opened(4)).settle(swapToOtherAllowed);
  const redirectedResult = await redirected;
  f.state.onDesktopReply = null;
  assert.equal(redirectedResult.ok, false);
  if (!redirectedResult.ok) assert.equal(redirectedResult.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.recorded, []);
  assert.deepEqual(f.deposits, []);

  f.state.onDepositDir = () => ({ ok: false, message: '路径在授权后发生变化，请重新确认', reason: 'PATH_CHANGED' });
  const vaultMismatch = f.pick({ deposit: true });
  (await f.opened(5)).settle(f.target);
  const vaultMismatchResult = await vaultMismatch;
  assert.equal(vaultMismatchResult.ok, false);
  if (!vaultMismatchResult.ok) assert.equal(vaultMismatchResult.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.recorded, []);

  const vaultMismatchCombined = f.pick({ access: 'files', deposit: true });
  (await f.opened(6)).settle(f.target);
  const vaultMismatchCombinedResult = await vaultMismatchCombined;
  assert.equal(vaultMismatchCombinedResult.ok, false);
  if (!vaultMismatchCombinedResult.ok) assert.equal(vaultMismatchCombinedResult.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.issued, []);

  f.state.onDepositDir = () => ({ ok: false, message: '目录为空' });
  const ordinaryDepositError = f.pick({ deposit: true });
  (await f.opened(7)).settle(f.target);
  const ordinaryDepositResult = await ordinaryDepositError;
  f.state.onDepositDir = null;
  assert.equal(ordinaryDepositResult.ok, false);
  if (!ordinaryDepositResult.ok) assert.equal(ordinaryDepositResult.errorCode, 'INTERNAL');
  assert.deepEqual(f.recorded, []);

  f.callLifecycle.length = 0;
  f.depositTokens.length = 0;
  const callCombined = new AbortController();
  f.calls.set('call-combined', callCombined);
  f.state.onIssueDirectory = async () => { throw new Error('ISSUE_FAILED'); };
  const combinedIssueFail = f.pick({ access: 'files', deposit: true, callId: 'call-combined' });
  (await f.opened(8)).settle(f.target);
  const combinedIssueFailResult = await combinedIssueFail;
  f.state.onIssueDirectory = null;
  assert.equal(combinedIssueFailResult.ok, false);
  if (!combinedIssueFailResult.ok) assert.equal(combinedIssueFailResult.errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(f.callLifecycle, ['hold:call-combined', 'issue', 'release:call-combined']);
  assert.equal(f.depositTokens.length, 1);
  assert.equal(getDirDepositVault().take('folder-tool', f.depositTokens[0]!), null);
});

test('directory validation failures log controlled diagnostics once without leaking raw paths', async t => {
  const f = await fixture(t);
  f.warnLogs.length = 0;

  const overlapPending = f.pick({ deposit: true });
  (await f.opened(1)).settle(f.protectedRoot);
  const overlapResult = await overlapPending;
  assert.equal(overlapResult.ok, false);
  assert.equal(f.warnLogs.length, 1);
  assert.deepEqual(f.warnLogs[0], {
    message: 'host plugin pick directory denied',
    meta: {
      ghostId: 'folder-tool',
      boundary: 'dialog_reply',
      stage: 'verify_protected_overlap',
      reasonCode: 'PROTECTED_OVERLAP',
    },
  });

  f.warnLogs.length = 0;
  f.state.protectedRoot = path.join(f.root, 'missing-protected-root');
  const missingProtected = f.pick({ deposit: true });
  (await f.opened(2)).settle(f.target);
  const missingResult = await missingProtected;
  f.state.protectedRoot = f.protectedRoot;
  assert.equal(missingResult.ok, false);
  assert.equal(f.warnLogs.length, 1);
  assert.deepEqual(f.warnLogs[0], {
    message: 'host plugin pick directory denied',
    meta: {
      ghostId: 'folder-tool',
      boundary: 'dialog_reply',
      stage: 'realpath_protected_root',
      reasonCode: 'ENOENT',
    },
  });
  assert.equal(JSON.stringify(f.warnLogs).includes(f.root), false);
});

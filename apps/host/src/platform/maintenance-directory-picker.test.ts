import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import type { MaintenanceDirectoryPickerPurpose } from '../../../desktop/src/main/localDb/maintenanceDirectoryPickerCore.js';
import { createMaintenanceWindowPickerBridge } from '../../../desktop/src/main/localDb/maintenanceWindowPickerAdapterCore.js';
import { createMaintenanceDirectoryGrantStore } from '../agent/wave4/maintenanceDirectoryGrantCore.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import { createHostServer } from '../server.mjs';
import { createPlatformClientBridge } from './client-bridge.js';

const headers = { authorization: 'Bearer fixture', 'x-cindy-host-instance': 'fixture' };
const SHELL = 'app://cindy/index.html';
const unavailable = /PRECONDITION_FAILED|unavailable|rejected|retired|replaced|changed|match|expired|used/i;

type Frame = { parent: null; detached?: boolean; url: string; destroyed: boolean; isDestroyed(): boolean };

function frame(url: string): Frame {
  return { parent: null, url, destroyed: false, isDestroyed() { return this.destroyed; } };
}

function window(id: number, url: string) {
  const mainFrame = frame(url);
  const webContents = { mainFrame, destroyed: false, isDestroyed() { return this.destroyed; } };
  return { id, webContents, destroyed: false, isDestroyed() { return this.destroyed; } };
}

async function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-picker-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const target = path.join(root, 'target');
  fs.mkdirSync(profile);
  fs.mkdirSync(target);
  const state = {
    owner: { ownerId: 'account-a', ownerGeneration: 4 },
    boundary: false,
    pick: target as string | null,
    picks: 0,
    gate: undefined as Promise<void> | undefined,
    entered: undefined as (() => void) | undefined,
  };
  const main = window(1, SHELL);
  const secondary = window(2, SHELL + '?secondaryWindow=1');
  const windows = [main, secondary];
  const desktop = createMaintenanceWindowPickerBridge<typeof main>({
    readOwner: () => state.owner,
    isBoundaryPending: () => state.boundary,
    resolveMainWindow: () => main,
    isSecondaryWindow: win => win === secondary,
    isTrustedWindow: () => true,
    isMainShellUrl: url => url === SHELL,
    windowFromSender: sender => windows.find(win => win.webContents === sender) ?? null,
    async showOpenDialog() {
      state.picks++;
      state.entered?.();
      await state.gate;
      return state.pick === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [state.pick] };
    },
    resolveTitle: () => 'Choose a folder',
  });
  const bridge = createPlatformClientBridge({ ownerId: state.owner.ownerId, assertCurrent() {} });
  const server = createHostServer({ instanceId: 'fixture', token: 'fixture', platformClient: () => bridge });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const socket = new WebSocket('ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/control/platform/socket', { headers });
  const platformOwner = { ...state.owner };
  const rpc = createHostPlatformRpc(socket, {
    assertCurrent() {},
    async execute(op: unknown, signal?: AbortSignal) {
      assert.ok(op && typeof op === 'object' && 'method' in op);
      if (op.method === 'identity') return { pid: process.pid, id: 'desktop', protocol: 1 };
      if (op.method === 'ready' || op.method === 'freeze' || op.method === 'resume') return true;
      assert.equal(op.method, 'maintenance.chooseDirectory');
      return desktop.handlePlatformRequest(op, platformOwner, signal ?? new AbortController().signal);
    },
  });
  t.after(() => { rpc.close(); bridge.close(); server.close(); });
  await bridge.call({ method: 'ready' });

  const store = createMaintenanceDirectoryGrantStore({
    profileDir: profile, ownerId: state.owner.ownerId, ownerGeneration: state.owner.ownerGeneration, scopeKey: 'scope-a',
  });
  const docs = createHostDocumentRegistry();
  const hostOwner = { dataOwnerId: state.owner.ownerId, ownerGeneration: state.owner.ownerGeneration };

  function open(win = main) {
    const documentId = randomUUID();
    const scope = { instance: 'host', document: documentId, owner: hostOwner };
    const ticket = docs.control(scope, 'open', Date.now(), undefined, undefined);
    const desktopDocument = new AbortController();
    const registrationSignal = new AbortController();
    const ctx = {
      owner: hostOwner, callerDocument: documentId, caller: 'local', signal: new AbortController().signal,
      platformClient: bridge,
      assertCallerAuthorized() { getHostDocumentLifetime(ctx); },
    } as unknown as HostIpcHandlerContext;
    docs.bind(ctx, scope, ticket, () => true, false, []);
    const registration = { connection: Symbol('connection'), document: documentId, owner: hostOwner, signal: registrationSignal.signal };
    const document = { registration, signal: registrationSignal.signal, assertCurrent() {} };
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const retire = () => docs.control(scope, 'retire', null, null, null);
    t.after(retire);
    return {
      ctx, registration, document, win, retire,
      retireRegistration: () => registrationSignal.abort(),
      closeWindowDocument: () => desktopDocument.abort(),
      choose(options: { botId?: string; expectedWindowRole?: 'main' | 'secondary' } = {}) {
        return desktop.withDocumentWindow(event, { id: documentId, signal: desktopDocument.signal }, () =>
          store.chooseViaPlatformBridge({
            purpose: 'workspace-migration', ctx, document, assertCurrent() {},
            ...(options.botId ? { botId: options.botId } : {}),
            ...(options.expectedWindowRole ? { expectedWindowRole: options.expectedWindowRole } : {}),
          }));
      },
      async grant(botId = 'buddy-1') {
        const picked = await this.choose({ botId, expectedWindowRole: win === main ? 'main' : 'secondary' });
        assert.equal(picked.cancelled, false);
        if (picked.cancelled) throw Error('unreachable');
        return store.issueGrant({
          purpose: 'workspace-migration', ctx, registration, windowId: picked.windowId, windowRole: picked.windowRole,
          platformPeerId: picked.platformPeerId, directory: picked.directory, botId, useDefault: false,
        });
      },
      consume(grantId: string, extra: { purpose?: string; botId?: string; registration?: typeof registration; ctx?: HostIpcHandlerContext } = {}) {
        return store.consumeGrant({
          grantId, expectedPurpose: (extra.purpose ?? 'workspace-migration') as MaintenanceDirectoryPickerPurpose,
          ctx: extra.ctx ?? ctx, registration: extra.registration ?? registration, expectedWindowRole: win === main ? 'main' : 'secondary',
          expectedBotId: extra.botId ?? 'buddy-1', assertCurrent() {},
        });
      },
    };
  }

  function latch() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    state.entered = entered.resolve;
    state.gate = release.promise;
    return { entered: entered.promise, release() { state.gate = undefined; state.entered = undefined; release.resolve(); } };
  }

  return { root, profile, target, state, main, secondary, store, open, latch };
}

test('the original main window picks a real directory over the platform socket and the grant is consumed once', async t => {
  const f = await fixture(t);
  const doc = f.open();
  const grant = await doc.grant();
  assert.equal(f.state.picks, 1);
  assert.equal(grant.windowRole, 'main');
  assert.equal(grant.windowId, '1');
  assert.equal(grant.directory.canonicalPath, f.target);
  assert.equal(grant.ownerGeneration, 4);
  assert.equal(f.store.activeGrantCount, 1);
  const verified = doc.consume(grant.grantId);
  assert.equal(verified.directory.canonicalPath, f.target);
  verified.verifyPhysicalDirectory();
  assert.equal(f.store.activeGrantCount, 0);
  assert.throws(() => doc.consume(grant.grantId), unavailable);

  f.state.pick = null;
  assert.deepEqual(await doc.choose({ botId: 'buddy-1' }), { cancelled: true });
  assert.equal(f.store.activeGrantCount, 0);
});

test('a grant refuses another purpose, buddy, document registration or window role and stays unusable after the refusal path', async t => {
  const f = await fixture(t);
  const doc = f.open();
  const other = f.open();
  for (const attempt of [
    { purpose: 'database-slimming' },
    { botId: 'buddy-2' },
    { registration: other.registration },
    { registration: { ...doc.registration } },
    { ctx: other.ctx },
  ]) {
    const grant = await doc.grant();
    assert.throws(() => doc.consume(grant.grantId, attempt), unavailable);
    assert.equal(f.store.activeGrantCount, 1);
    doc.consume(grant.grantId);
  }
  const secondaryDoc = f.open(f.secondary);
  await assert.rejects(secondaryDoc.choose({ botId: 'buddy-1', expectedWindowRole: 'main' }), unavailable);
  const fromSecondary = await secondaryDoc.grant();
  assert.equal(fromSecondary.windowRole, 'secondary');
  assert.throws(() => f.store.consumeGrant({
    grantId: fromSecondary.grantId, expectedPurpose: 'workspace-migration', ctx: secondaryDoc.ctx,
    registration: secondaryDoc.registration, expectedWindowRole: 'main', expectedBotId: 'buddy-1', assertCurrent() {},
  }), unavailable);
});

test('owner generation change, window retirement or document retirement during the dialog rejects without a grant', async t => {
  const f = await fixture(t);
  for (const boundary of ['generation', 'window', 'document', 'boundary'] as const) {
    const doc = f.open();
    const gate = f.latch();
    const choosing = doc.choose({ botId: 'buddy-1' });
    await gate.entered;
    if (boundary === 'generation') f.state.owner = { ...f.state.owner, ownerGeneration: 5 };
    if (boundary === 'window') doc.win.webContents.mainFrame.destroyed = true;
    if (boundary === 'document') doc.closeWindowDocument();
    if (boundary === 'boundary') f.state.boundary = true;
    gate.release();
    await assert.rejects(choosing, unavailable);
    assert.equal(f.store.activeGrantCount, 0);
    f.state.owner = { ...f.state.owner, ownerGeneration: 4 };
    f.state.boundary = false;
    doc.win.webContents.mainFrame.destroyed = false;
  }

  const doc = f.open();
  const grant = await doc.grant();
  doc.retireRegistration();
  assert.equal(f.store.activeGrantCount, 0);
  assert.throws(() => doc.consume(grant.grantId), unavailable);

  const nextGeneration = createMaintenanceDirectoryGrantStore({
    profileDir: f.profile, ownerId: 'account-a', ownerGeneration: 5, scopeKey: 'scope-a',
  });
  const fresh = f.open();
  const carried = await fresh.grant();
  assert.throws(() => nextGeneration.consumeGrant({
    grantId: carried.grantId, expectedPurpose: 'workspace-migration', ctx: fresh.ctx, registration: fresh.registration,
    expectedBotId: 'buddy-1', assertCurrent() {},
  }), unavailable);
});

test('a directory replaced or redirected after selection is refused at consumption and at the final physical check', async t => {
  const f = await fixture(t);
  const doc = f.open();
  const replaced = await doc.grant();
  fs.renameSync(f.target, f.target + '-moved');
  fs.mkdirSync(f.target);
  assert.throws(() => doc.consume(replaced.grantId), unavailable);

  const late = await doc.grant();
  const verified = doc.consume(late.grantId);
  fs.renameSync(f.target, f.target + '-late');
  fs.symlinkSync(f.target + '-late', f.target, 'dir');
  assert.throws(() => verified.verifyPhysicalDirectory(), unavailable);

  f.state.pick = path.join(f.root, 'link');
  fs.symlinkSync(f.target + '-late', f.state.pick, 'dir');
  await assert.rejects(doc.choose({ botId: 'buddy-1' }), unavailable);
  assert.equal(f.store.activeGrantCount, 0);
});

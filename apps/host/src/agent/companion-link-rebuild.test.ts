import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { ownedDeviceLink } from '../assembly/provider-share-cutover-production.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { runMainFunctions } from '../test-support/main-function-scope.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostCompanionAssembly } from './companion-assembly.js';
import { createCompanionAttachmentStage } from './companion-media.js';

const BOT = 'example';

class CompanionSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  terminated = false;
  send() {}
  ping() {}
  close() { this.terminate(); }
  terminate() {
    if (this.terminated) return;
    this.terminated = true;
    this.readyState = 3;
    this.emit('close');
  }
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'companion-link-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: root, ownerId: 'fixture' });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: root, ownerId: 'fixture', isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, 'fixture');
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  opened.db.prepare('INSERT INTO bot_profiles(id,display_name,current_version,created_at,updated_at) VALUES (?,?,1,1,1)').run(BOT, BOT);
  opened.db.prepare("INSERT INTO bot_profile_versions(id,bot_id,version,capabilities_json,created_at) VALUES ('v1',?,1,'{}',1)").run(BOT);
  const pinned = () => opened.db.prepare('SELECT pinned_at FROM bot_profiles WHERE id=?').pluck().get(BOT) as number | null;

  const unused = (): never => assert.fail('Unexpected credential or network operation');
  const facts = { owner: activeOwnerScopeKey(), realm: 'global', device: 'self', endpoint: 'https://example.invalid',
    snapshot: getCurrentDbClientSnapshot(), remoteIdentityReady: true, authenticated: true, authClosed: false,
    graphReady: true, runtimeReady: true, boundaryPending: false };
  const sockets: CompanionSocket[] = [];
  const opening = new EventEmitter();
  const assemblies: ReturnType<typeof createHostCompanionAssembly>[] = [];
  const stage = createCompanionAttachmentStage();
  t.after(() => stage.dispose());
  const createAssembly = (wired: { attachments?: typeof stage }) => {
    const attachments = assemblies.length ? wired.attachments : stage;
    const assembly = createHostCompanionAssembly({
      facts: () => facts,
      input: { profileHoldGeneration: () => 0, isHeldForDesktop: () => false, hasPendingQueuedWork: () => false },
      entry: { async readRegistry() {
        return { enabled: true, humanActorId: 'member', directRoomClaim: false, companionStore: false,
          actors: new Map(), registeredActors: [], assertCurrent() {}, ageMs: () => 0, isFresh: () => true };
      }, invalidate() {}, setIdentityBlocked() {} },
      request: async () => [],
      async openSocket() {
        const socket = new CompanionSocket();
        sockets.push(socket);
        queueMicrotask(() => opening.emit('opened'));
        return socket;
      },
      token: () => null, refreshToken: unused,
      local: () => ({ profileDir: root, readEffectiveBotModelChain: async () => [], validateTaskModel: async () => true,
        listMcpServers: async () => [], projectIo: {}, memory: () => null, remoteControlEnabled: () => false }),
      coordination: { listDevices: async () => [], receiveVersion: () => 0, uploadAvatar: unused },
      supportsProjectAutomation: () => false, changed() {}, accountPreferenceChanged() {}, peerInboxChanged() {}, accountChangesResumed() {},
      media: () => ({}), attachments, log: { warn() {}, info() {} },
    } as unknown as Parameters<typeof createHostCompanionAssembly>[0]);
    assemblies.push(assembly);
    return assembly;
  };
  t.after(() => { for (const assembly of assemblies) assembly.stop(); });

  let subscriptions = 0;
  const state: Record<string, unknown> = {
    deviceLink: null, companionAssembly: null, groupEntry: null,
    refreshCompanionRuntime: undefined, unsubscribeCompanionAuth: undefined,
    account: { authenticated: true, realm: 'global' },
    createHostCompanionAssembly: createAssembly,
    ownedDeviceLink,
    subscribeHostCompanionAuth() {
      subscriptions++;
      return () => { subscriptions--; };
    },
    createHostDeviceLink: () => ({
      settings: { onDeviceLinkSettingChanged: () => () => {} }, relay: { onChanged: () => () => {} }, async stop() {},
    }),
    hostSettingsObservation: { start: (build: (hook: unknown) => unknown) => build(() => {}), retire() {} },
  };
  const { startDeviceLink, stopCompanionRuntime } = runMainFunctions<{
    startDeviceLink(directory?: unknown): { stop(): Promise<void> };
    stopCompanionRuntime(): void;
  }>(['stopCompanionRuntime', 'startDeviceLink'], state);
  async function start(directory: unknown = null) {
    const socketsBefore = sockets.length;
    const connected = new Promise<void>(resolve => {
      const check = () => {
        if (sockets.length === socketsBefore) return;
        opening.off('opened', check);
        resolve();
      };
      opening.on('opened', check);
    });
    const link = startDeviceLink(directory);
    const assembly = assemblies.at(-1)!;
    await assembly.runtime()!.refresh();
    await connected;
    assert.ok(assembly.runtime()!.ready());
    return { link, assembly, local: assembly.local()!, socket: sockets.at(-1)! };
  }
  return { state, start, pinned, stage, signOut: stopCompanionRuntime, subscriptions: () => subscriptions,
    releaseHold: () => { (state.refreshCompanionRuntime as (() => void) | undefined)?.(); },
    changeProfile: () => { (state.companionAssembly as ReturnType<typeof createHostCompanionAssembly> | null)?.refresh(); } };
}

test('a companion from the previous device link cannot write after the link is rebuilt', async t => {
  const f = await fixture(t);
  const previous = await f.start();
  await previous.link.stop();
  const next = await f.start({});

  await assert.rejects(previous.local.setPinned(BOT, true, () => {}), /OWNER_CHANGED/);
  assert.equal(f.pinned(), null);
  assert.equal(previous.assembly.runtime(), null);
  assert.ok(previous.socket.terminated);

  assert.ok(next.assembly.runtime()?.ready());
  assert.equal(next.socket.terminated, false);
  assert.equal(f.subscriptions(), 1);
  assert.ok(await next.local.setPinned(BOT, true, () => {}));
  assert.ok(f.pinned());
});

test('a companion write already under way is refused once its device link stops', async t => {
  const f = await fixture(t);
  const previous = await f.start();
  const write = previous.local.setPinned(BOT, true, () => {});
  const stopped = previous.link.stop();
  await assert.rejects(write, /OWNER_CHANGED/);
  await stopped;
  assert.equal(f.pinned(), null);
});

test('a companion revived between two device links is retired by the next one', async t => {
  const f = await fixture(t);
  const previous = await f.start();
  await previous.link.stop();
  f.releaseHold();
  assert.equal(previous.assembly.runtime(), null);
  f.changeProfile();
  const revived = previous.assembly.local();
  const next = await f.start({});
  assert.equal(previous.assembly.runtime(), null);
  assert.ok(revived);
  await assert.rejects(revived.setPinned(BOT, true, () => {}), /OWNER_CHANGED/);
  assert.equal(f.pinned(), null);
  assert.ok(next.assembly.runtime()?.ready());
});

test('attachments waiting for a companion survive a rebuilt link and are removed at sign-out', async t => {
  const f = await fixture(t);
  const previous = await f.start();
  const { path: file } = f.stage.persistForegroundFile('room', 'media', 'notes.txt', 'text/plain', Buffer.from('notes'), () => {});
  await previous.link.stop();
  await f.start({});
  assert.equal(fs.readFileSync(file!, 'utf8'), 'notes');
  const { promise: removed, resolve } = Promise.withResolvers<void>();
  const rm = fs.promises.rm;
  t.mock.method(fs.promises, 'rm', async (...args: Parameters<typeof rm>) => {
    await rm(...args);
    if (args[0] === path.dirname(file!)) resolve();
  });
  f.signOut();
  await removed;
  assert.equal(fs.existsSync(file!), false);
});

test('stopping a superseded device link leaves the current companion running', async t => {
  const f = await fixture(t);
  const previous = await f.start();
  f.state.deviceLink = null;
  const next = await f.start({});
  await previous.link.stop();
  assert.ok(next.assembly.runtime()?.ready());
  assert.equal(next.socket.terminated, false);
  assert.ok(await next.local.setPinned(BOT, true, () => {}));
});

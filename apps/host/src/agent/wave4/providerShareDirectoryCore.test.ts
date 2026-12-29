import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  createProviderShareDirectoryCore,
  type ProviderShareDirectoryLink,
  type ProviderShareDirectorySessionFactoryInput,
} from './providerShareDirectoryCore.js';
import type { ProviderDirectoryServices, ReceivedShareHostSession } from './receivedCatalogCore.js';
import { createReceivedDirectoryShareSessionAdapter } from './receivedDirectoryShareSessionCore.js';

function makeSession(ownerId: string, ownerGeneration = 1, activeRef = { live: true }): ReceivedShareHostSession {
  return {
    access: {
      receivedShares: () => (activeRef.live ? { list: () => [], removed: () => false } : null),
    },
    authority: {
      current: () => activeRef.live,
    },
    ownerStamp: () => ({ dataOwnerId: ownerId, ownerGeneration }),
  };
}

function makeLink(id: string): ProviderShareDirectoryLink {
  return {
    adaptReceivedPeerCatalog: () => null,
    createReceivedCatalogInvoke: () => async () => ({ ok: true, result: {} }),
    getSelfDeviceId: () => id,
    state: () => ({ status: 'online' }) as ReturnType<ProviderShareDirectoryLink['state']>,
    invokeRemoteWorker: async () => ({ ok: true, result: { providers: [] } }),
  };
}

function makeCaller() {
  const controller = new AbortController();
  const replyChecks: Array<() => boolean> = [];
  const caller = {
    caller: 'local',
    signal: controller.signal,
    registerReplyCheck(check: () => boolean) {
      replyChecks.push(check);
    },
  } as unknown as HostIpcHandlerContext;
  return { caller, controller, replyChecks };
}

function makeHarness() {
  const state = {
    authenticated: true,
    realm: 'global' as 'cn' | 'global',
    userId: 'owner-1' as string | null,
    passportId: 'pass-1' as string | null,
    heldRefusal: null as string | null,
    holdGeneration: 0,
    remoteContext: false,
    missingDoc: false,
    serverApiSignals: [] as AbortSignal[],
    serverApiCalls: 0,
    createdSessions: [] as Array<{
      input: ProviderShareDirectorySessionFactoryInput;
      closed: boolean;
      directoryCalls: number;
      contextCalls: Array<{ link: unknown; deviceId: string }>;
      beforeDirectoryReply?: (signal: AbortSignal) => Promise<void>;
      beforeContextReply?: () => Promise<void>;
      directoryError?: Error;
    }>,
  };

  const services = {
    get account() { return { authenticated: state.authenticated, realm: state.realm }; },
    get accountUser() {
      return state.userId === null ? null : { id: state.userId, passportId: state.passportId };
    },
    currentDeviceId: 'host-1',
    profileDir: '/tmp/fixture-profile',
    sessionControlAdmission: null,
    taskWriteAdmission: { profileHoldGeneration: () => state.holdGeneration },
    hostWriteRefusal: () => state.heldRefusal,
    captureDocument(caller: HostIpcHandlerContext) {
      if (state.missingDoc) return null;
      return {
        signal: caller.signal ?? new AbortController().signal,
        assertCurrent() {},
      };
    },
    async serverApi(_route: string, options?: { signal?: AbortSignal; beforeDispatch?: () => void }) {
      state.serverApiCalls++;
      options?.beforeDispatch?.();
      if (options?.signal) state.serverApiSignals.push(options.signal);
      options?.signal?.throwIfAborted();
      return { status: 200, body: {} };
    },
  } as unknown as ProviderDirectoryServices;

  const core = createProviderShareDirectoryCore<{ ready: boolean; shares: unknown[] }, { ok: boolean; target: string }>({
    services,
    createSessionDirectory(input) {
      const adapter = createReceivedDirectoryShareSessionAdapter({
        session: input.session,
        ...(input.passportId ? { passportId: input.passportId } : {}),
        ...(input.isCurrent ? { isCurrent: input.isCurrent } : {}),
        ...(input.isHeld ? { isHeld: input.isHeld } : {}),
      });
      const rec: (typeof state.createdSessions)[number] = {
        input,
        closed: false,
        directoryCalls: 0,
        contextCalls: [],
      };
      state.createdSessions.push(rec);
      return {
        providerDirectory: {
          services: input.services,
          link: input.link,
          realm: input.realm,
          ...(input.peerSocket ? { peerSocket: input.peerSocket } : {}),
          shareSession: adapter.shareSession,
        },
        directory: {
          async providerDirectory(_args, caller) {
            rec.directoryCalls++;
            const scope = input.services.captureDocument(caller);
            if (!scope) throw new Error('PERMISSION_DENIED: missing doc');
            scope.assertCurrent();
            if (rec.beforeDirectoryReply) {
              await rec.beforeDirectoryReply(scope.signal);
            }
            scope.signal.throwIfAborted();
            scope.assertCurrent();
            if (rec.directoryError) throw rec.directoryError;
            return { ready: true, shares: [{ realm: input.realm }] };
          },
        },
        shareSession: adapter.shareSession,
        active: adapter.active,
        close() {
          rec.closed = true;
          adapter.close();
        },
        async readRemoteContextWindowCatalog(link, deviceId) {
          rec.contextCalls.push({ link, deviceId });
          if (rec.beforeContextReply) await rec.beforeContextReply();
          return { ok: true, target: deviceId };
        },
      };
    },
    assertLocalWindow() {
      if (state.remoteContext) throw new Error('PERMISSION_DENIED: local window required');
    },
    validateArgs(args) {
      if (args.length > 1 || (args.length === 1 && (!args[0] || typeof args[0] !== 'object' || 'bad' in (args[0] as object)))) {
        throw new Error('PERMISSION_DENIED: invalid catalog args');
      }
      return args;
    },
    isShareDevice: id => id.startsWith('share:'),
    emptyDirectoryResult: () => ({ ready: false, shares: [] }),
    unavailableError: () => new Error('SHARE_CATALOG_UNAVAILABLE'),
    permissionError: message => new Error(`PERMISSION_DENIED: ${message}`),
    closedError: () => new Error('PRECONDITION_FAILED: closed'),
  });

  return { state, services, core };
}

test('createProviderShareDirectoryCore stays lazy before openOwner, validates args pre-owner, and enforces fail-closed semantics', async () => {
  const { state, core } = makeHarness();
  assert.equal(core.active(), false);
  assert.equal(core.activeRealm(), null);
  assert.equal(core.shareSession(), null);

  state.remoteContext = true;
  await assert.rejects(core.directory.providerDirectory([], makeCaller().caller), /PERMISSION_DENIED/);
  state.remoteContext = false;

  state.missingDoc = true;
  await assert.rejects(core.directory.providerDirectory([], makeCaller().caller), /PERMISSION_DENIED/);
  state.missingDoc = false;

  await assert.rejects(core.directory.providerDirectory([{ bad: true }], makeCaller().caller), /PERMISSION_DENIED: invalid catalog args/);

  const preOwner = await core.directory.providerDirectory([], makeCaller().caller);
  assert.deepEqual(preOwner, { ready: false, shares: [] });
  await assert.rejects(core.readRemoteContextWindowCatalog('share:s1'), /SHARE_CATALOG_UNAVAILABLE/);
  await assert.rejects(core.readRemoteContextWindowCatalog('owned-dev-1'), /PERMISSION_DENIED/);
});

test('openOwner requires non-empty accountUser.id, pins outer and override passportId, and fences ownerServices/link on drift, hold, or throwing getters', async () => {
  const { state, core } = makeHarness();
  const session = makeSession('owner-1', 1);
  const link1 = makeLink('dev-1');

  state.userId = null;
  const noUserOwner = core.openOwner({
    realm: 'global',
    link: () => link1,
    domain: () => ({ session: () => session }),
  });
  assert.equal(noUserOwner.active(), false);
  assert.equal(noUserOwner.shareSession(), null);
  assert.equal(noUserOwner.providerDirectory.link(), null);
  assert.equal(noUserOwner.providerDirectory.services.hostWriteRefusal(), 'directory-unusable');

  state.userId = 'owner-1';
  state.passportId = '';
  let overridePassport: string | null = '';
  let throwDomain = false;
  let throwLink = false;
  let throwCurrent = false;
  let throwHeld = false;
  let throwPassport = false;
  let inputHeld = false;

  const owner = core.openOwner({
    realm: 'global',
    link: () => {
      if (throwLink) throw new Error('link boom');
      return link1;
    },
    domain: () => {
      if (throwDomain) throw new Error('domain boom');
      return { session: () => session };
    },
    isCurrent: () => {
      if (throwCurrent) throw new Error('current boom');
      return true;
    },
    isHeld: () => {
      if (throwHeld) throw new Error('held boom');
      return inputHeld;
    },
    passportId: () => {
      if (throwPassport) throw new Error('passport boom');
      return overridePassport;
    },
  });

  assert.equal(core.active(), true);
  assert.equal(core.activeRealm(), 'global');
  assert.equal(owner.active(), true);

  const view = owner.shareSession();
  assert.ok(view);
  assert.equal(view.authority.current(), true);
  assert.equal(view.passportId?.(), '');

  state.passportId = 'pass-late';
  overridePassport = 'pass-late';
  assert.equal(view.authority.current(), true);
  assert.equal(view.passportId?.(), 'pass-late');

  overridePassport = 'pass-conflict';
  assert.equal(view.authority.current(), false);
  assert.equal(owner.active(), false);
  assert.equal(owner.providerDirectory.link(), null);
  assert.equal(owner.providerDirectory.services.hostWriteRefusal(), 'directory-unusable');
  overridePassport = 'pass-late';
  assert.equal(view.authority.current(), true);

  throwPassport = true;
  assert.equal(view.authority.current(), false);
  assert.equal(owner.active(), false);
  assert.equal(owner.providerDirectory.link(), null);
  assert.throws(() => view.passportId?.(), /no longer current/);
  throwPassport = false;
  assert.equal(view.authority.current(), true);

  inputHeld = true;
  const rec = state.createdSessions.at(-1)!;
  const dirCallsBeforeHold = rec.directoryCalls;
  const apiCallsBeforeHold = state.serverApiCalls;
  assert.equal(owner.providerDirectory.services.hostWriteRefusal(), 'profile-hold');
  await assert.rejects(core.directory.providerDirectory([], makeCaller().caller), /PERMISSION_DENIED/);
  assert.equal(rec.directoryCalls, dirCallsBeforeHold, 'held local directory read must fail fast with zero inner calls');
  await assert.rejects(owner.providerDirectory.services.serverApi('/probe', { baseUrl: 'https://fixture.invalid' }), /PERMISSION_DENIED/);
  assert.equal(state.serverApiCalls, apiCallsBeforeHold, 'held serverApi must fail fast before dispatch');
  inputHeld = false;

  throwDomain = true;
  assert.equal(view.authority.current(), false);
  assert.equal(view.access.receivedShares(), null);
  throwDomain = false;

  throwCurrent = true;
  assert.equal(view.authority.current(), false);
  assert.equal(owner.providerDirectory.link(), null);
  throwCurrent = false;

  throwHeld = true;
  assert.equal(view.authority.current(), false);
  assert.equal(owner.providerDirectory.services.hostWriteRefusal(), 'profile-hold');
  throwHeld = false;

  throwLink = true;
  assert.equal(owner.providerDirectory.link(), null);
  throwLink = false;
  assert.equal(owner.providerDirectory.link(), link1);

  state.passportId = 'pass-drifted';
  overridePassport = 'pass-drifted';
  assert.equal(view.authority.current(), false);
  assert.equal(owner.providerDirectory.link(), null);
  assert.equal(owner.providerDirectory.services.hostWriteRefusal(), 'directory-unusable');
  assert.equal(view.access.receivedShares(), null);
  assert.throws(() => view.ownerStamp(), /no longer current/);
  assert.throws(() => view.passportId?.(), /no longer current/);
  assert.equal(owner.shareSession(), null);

  state.passportId = 'pass-late';
  overridePassport = 'pass-late';
  assert.equal(view.authority.current(), true);

  state.realm = 'cn';
  assert.equal(view.authority.current(), false);
  assert.equal(owner.providerDirectory.link(), null);
  state.realm = 'global';
  assert.equal(view.authority.current(), true);

  state.authenticated = false;
  assert.equal(view.authority.current(), false);
  assert.equal(owner.providerDirectory.link(), null);
  state.authenticated = true;
  assert.equal(view.authority.current(), true);

  state.userId = 'owner-2';
  assert.equal(view.authority.current(), false);
  assert.equal(owner.providerDirectory.link(), null);
  assert.equal(owner.providerDirectory.services.hostWriteRefusal(), 'directory-unusable');
  assert.equal(owner.shareSession(), null);
});

test('opening a replacement owner retires the prior owner cleanly and stale owner.retire() never affects the successor', async () => {
  const { state, core } = makeHarness();
  const link1 = makeLink('dev-1');
  const link2 = makeLink('dev-2');
  const s1 = makeSession('owner-1', 1);
  const s2 = makeSession('owner-2', 2);

  const owner1 = core.openOwner({
    realm: 'global',
    link: () => link1,
    domain: () => ({ session: () => s1 }),
  });
  const view1 = owner1.shareSession();
  assert.ok(view1);
  assert.equal(view1.authority.current(), true);

  const caller1 = makeCaller();
  const res1 = await core.directory.providerDirectory([], caller1.caller);
  assert.deepEqual(res1, { ready: true, shares: [{ realm: 'global' }] });
  assert.equal(caller1.replyChecks.every(check => check()), true);

  state.userId = 'owner-2';
  state.passportId = 'pass-2';
  state.realm = 'cn';
  const owner2 = core.openOwner({
    realm: 'cn',
    link: () => link2,
    domain: () => ({ session: () => s2 }),
  });

  assert.equal(state.createdSessions[0]!.closed, true);
  assert.equal(owner1.active(), false);
  assert.equal(owner1.providerDirectory.link(), null);
  assert.equal(owner1.providerDirectory.services.hostWriteRefusal(), 'directory-retired');
  assert.equal(view1.authority.current(), false);
  assert.equal(view1.access.receivedShares(), null);
  assert.throws(() => view1.ownerStamp(), /no longer current/);
  assert.equal(caller1.replyChecks.some(check => check()), false);

  owner1.retire();
  assert.equal(owner2.active(), true);
  assert.equal(core.activeRealm(), 'cn');
  assert.equal(owner2.providerDirectory.link(), link2);

  await assert.rejects(core.readRemoteContextWindowCatalog('share:s1', link1), /SHARE_CATALOG_UNAVAILABLE/);
  await assert.rejects(core.readRemoteContextWindowCatalog('owned-dev', link1), /PERMISSION_DENIED/);
  assert.deepEqual(await core.readRemoteContextWindowCatalog('share:s1', link2), { ok: true, target: 'share:s1' });
  assert.deepEqual(await core.readRemoteContextWindowCatalog('owned-dev', link2), { ok: true, target: 'owned-dev' });

  const caller2 = makeCaller();
  const res2 = await core.directory.providerDirectory([], caller2.caller);
  assert.deepEqual(res2, { ready: true, shares: [{ realm: 'cn' }] });
  assert.equal(caller2.replyChecks.every(check => check()), true);
});

test('retireOwner and close immediately race-abort in-flight reads, pin holdGeneration across transient holds, and seal future openOwner', async () => {
  const { state, core } = makeHarness();
  const link1 = makeLink('dev-1');
  const s1 = makeSession('owner-1', 1);
  const owner1 = core.openOwner({
    realm: 'global',
    link: () => link1,
    domain: () => ({ session: () => s1 }),
  });
  const rec1 = state.createdSessions[0]!;

  const dirEntered = Promise.withResolvers<AbortSignal>();
  const dirRelease = Promise.withResolvers<void>();
  rec1.beforeDirectoryReply = async signal => {
    dirEntered.resolve(signal);
    await dirRelease.promise;
  };
  const caller = makeCaller();
  const inFlightDir = core.directory.providerDirectory([], caller.caller);
  void inFlightDir.catch(() => undefined);
  const dirSignal = await dirEntered.promise;
  assert.equal(dirSignal.aborted, false);

  const apiController = new AbortController();
  await owner1.providerDirectory.services.serverApi('/probe', { baseUrl: 'https://fixture.invalid', signal: apiController.signal });
  const forwardedSignal = state.serverApiSignals[0]!;
  assert.equal(forwardedSignal.aborted, false);

  const ctxEntered = Promise.withResolvers<void>();
  const ctxRelease = Promise.withResolvers<void>();
  rec1.beforeContextReply = async () => {
    ctxEntered.resolve();
    await ctxRelease.promise;
  };
  const inFlightCtx = core.readRemoteContextWindowCatalog('share:s1');
  void inFlightCtx.catch(() => undefined);
  await ctxEntered.promise;

  await core.lifecycle.retire();
  assert.equal(dirSignal.aborted, true);
  assert.equal(forwardedSignal.aborted, true);
  assert.equal(caller.replyChecks.every(check => !check()), true);

  await assert.rejects(inFlightCtx, /SHARE_CATALOG_UNAVAILABLE/);
  ctxRelease.resolve();
  dirRelease.resolve();
  await assert.rejects(inFlightDir);
  await assert.rejects(owner1.providerDirectory.services.serverApi('/after-retire', { baseUrl: 'https://fixture.invalid' }), /PERMISSION_DENIED/);

  assert.deepEqual(await core.directory.providerDirectory([], makeCaller().caller), { ready: false, shares: [] });
  assert.equal(rec1.directoryCalls, 1);

  const owner2 = core.openOwner({
    realm: 'global',
    link: () => link1,
    domain: () => ({ session: () => s1 }),
  });
  const rec2 = state.createdSessions[1]!;

  const callerBeforeHold = makeCaller();
  await core.directory.providerDirectory([], callerBeforeHold.caller);
  assert.equal(callerBeforeHold.replyChecks.every(check => check()), true);

  const nonShareEntered = Promise.withResolvers<void>();
  const nonShareRelease = Promise.withResolvers<void>();
  rec2.beforeContextReply = async () => {
    nonShareEntered.resolve();
    await nonShareRelease.promise;
  };
  const nonShareAcrossHold = core.readRemoteContextWindowCatalog('owned-dev-1');
  void nonShareAcrossHold.catch(() => undefined);
  await nonShareEntered.promise;

  state.heldRefusal = 'profile-hold';
  state.holdGeneration++;
  assert.equal(owner2.active(), false);
  assert.equal(owner2.shareSession(), null);
  await assert.rejects(core.readRemoteContextWindowCatalog('share:s1'), /SHARE_CATALOG_UNAVAILABLE/);

  state.heldRefusal = null;
  state.holdGeneration++;
  assert.equal(owner2.active(), true);
  assert.equal(callerBeforeHold.replyChecks.every(check => !check()), true, 'transient hold cycle must permanently invalidate prior replyCheck');
  nonShareRelease.resolve();
  await assert.rejects(nonShareAcrossHold, /PERMISSION_DENIED/);

  rec2.beforeContextReply = undefined;
  assert.deepEqual(await core.readRemoteContextWindowCatalog('share:s1'), { ok: true, target: 'share:s1' });

  await core.lifecycle.close();
  core.close();
  assert.equal(core.active(), false);
  assert.equal(core.activeRealm(), null);
  await assert.rejects(core.directory.providerDirectory([{ bad: true }], makeCaller().caller), /PERMISSION_DENIED: invalid catalog args/);
  assert.deepEqual(await core.directory.providerDirectory([], makeCaller().caller), { ready: false, shares: [] });
  assert.throws(
    () => core.openOwner({ realm: 'global', link: () => link1, domain: () => ({ session: () => s1 }) }),
    /PRECONDITION_FAILED/,
  );
});

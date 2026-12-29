import test from 'node:test';
import assert from 'node:assert/strict';
import { BYOK_PLUGIN_ENGINES_CAPABILITY } from '@cindy/model-providers';
import { createByokCache } from '../../../desktop/src/main/model-access/byokCache.js';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { MODEL_ACCESS_BYOK_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/modelAccessByok.js';
import {
  PENDING_RETRY_DELAY_MS,
  PENDING_RETRY_LIMIT,
} from '../../../desktop/src/main/model-access/byokSync.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ByokStatus } from '../../../desktop/src/shared/modelAccess.js';
import { modelAccessByokFamily } from '../assembly/model-access-byok.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostByokCoordinator, type HostByokSnapshotSource } from './byokSyncCore.js';

const OWNER_ID = 'member-mem';
const ORG_A = 'org-mem-a';
const ORG_B = 'org-mem-b';
const REALM = 'cn';

const noopStore: HostByokSnapshotSource = {
  readSnapshot: async () => null,
  observeSnapshot: () => () => {},
};

function providersV3(orgId: string, revision: string, ids: readonly string[]) {
  return {
    schemaVersion: 3,
    revision,
    organizationId: orgId,
    capabilities: [BYOK_PLUGIN_ENGINES_CAPABILITY],
    providers: ids.map((id) => ({
      id,
      name: `Synthetic ${id}`,
      connectionRevision: 1,
      models: [
        {
          id: `byok/${id}/chat`,
          name: `Chat ${id}`,
          agents: ['pi'],
          mode: 'chat',
          currency: 'CNY',
          contextWindow: 128000,
          perAgent: { pi: { wireProtocol: 'openai-completions' } },
        },
      ],
    })),
  };
}

function providersV1(orgId: string, revision: string, ids: readonly string[]) {
  return {
    schemaVersion: 1,
    revision,
    organizationId: orgId,
    providers: ids.map((id) => ({
      id,
      name: `Synthetic ${id}`,
      connectionRevision: 1,
      models: [
        {
          id: `byok/${id}/chat`,
          name: `Chat ${id}`,
          agents: ['pi'],
          mode: 'chat',
          currency: 'CNY',
          contextWindow: 128000,
          perAgent: { pi: { wireProtocol: 'openai-completions' } },
        },
      ],
    })),
  };
}

function creds(
  orgId: string,
  entries: readonly { providerId: string; status: 'ready' | 'pending' | 'unavailable' }[],
) {
  return {
    schemaVersion: 1,
    organizationId: orgId,
    credentials: entries.map((e) =>
      e.status === 'ready'
        ? {
            providerId: e.providerId,
            connectionRevision: 1,
            status: 'ready',
            endpoint: 'https://synthetic.invalid',
            apiKey: `synthetic-mem-${e.providerId}`,
          }
        : {
            providerId: e.providerId,
            connectionRevision: 1,
            status: e.status,
          },
    ),
  };
}

function buildMemoryIpc(coordinator: ReturnType<typeof createHostByokCoordinator>, held = () => false) {
  let ownerGen = 1;
  const instanceId = 'host-byok-mem-1';
  const readOwnerStamp = () => ({ dataOwnerId: OWNER_ID, ownerGeneration: ownerGen });
  const assertWritable = () => {
    if (held()) throwIpcError('PRECONDITION_FAILED', 'Profile is currently held for desktop');
  };
  const ctx = {
    byok: () => coordinator,
    assertWritable,
    ownerIngress: {
      isOwnerCurrent: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) =>
        stamp.dataOwnerId === OWNER_ID && stamp.ownerGeneration === ownerGen,
      isOwnerBoundaryPending: () => false,
    },
  };
  const route = createHostIpcRoute({
    instanceId,
    entries: MODEL_ACCESS_BYOK_IPC,
    bindings: modelAccessByokFamily.bind(ctx as never),
    readOwnerStamp,
    assertWritable,
    captureReplyScope: () => modelAccessByokFamily.replyScope(ctx as never),
  });
  return {
    call(channel: 'model-access:byok-status' | 'model-access:byok-retry', signal?: AbortSignal) {
      const entry = MODEL_ACCESS_BYOK_IPC.find((e) => e.channel === channel)!;
      return route.handle({
        channel,
        caller: 'local-api:desktop',
        trustedNativeClient: true,
        signal,
        headers: {
          [HOST_INSTANCE_HEADER]: instanceId,
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        },
        body: { args: [], owner: readOwnerStamp() },
      });
    },
    bumpGen() {
      ownerGen += 1;
      return ownerGen;
    },
  };
}

test('BYOK-MEM-1: concurrent 0-arg retries coalesce into a single fetch pair and emit atomic secret-free status notifications', async (t) => {
  const gate = Promise.withResolvers<unknown>();
  const fetchPaths: string[] = [];
  const statuses: ByokStatus[] = [];

  const coordinator = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    onStatusChange: (s) => statuses.push(s),
    executor: {
      fetch: async (path) => {
        fetchPaths.push(path);
        if (path.includes('/providers')) return gate.promise;
        return creds(ORG_A, [{ providerId: 'byok-c', status: 'ready' }]);
      },
    },
  });
  t.after(() => coordinator.close());
  coordinator.setOwner(OWNER_ID, REALM, ORG_A, 1);

  const ipc = buildMemoryIpc(coordinator);
  const r1 = ipc.call('model-access:byok-retry');
  const r2 = ipc.call('model-access:byok-retry');
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(fetchPaths.length, 1);
  assert.equal((await coordinator.getStatus()).state, 'syncing');

  gate.resolve(providersV3(ORG_A, 'rev-1', ['byok-c']));
  const [res1, res2] = await Promise.all([r1, r2]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.deepEqual(res1.body, res2.body);
  assert.equal(fetchPaths.length, 2);
  assert.deepEqual(statuses, [
    { state: 'syncing', providers: [] },
    { state: 'ready', providers: [{ providerId: 'byok-c', state: 'ready' }] },
  ]);
  assert.ok(!JSON.stringify(statuses).includes('synthetic-mem'));
});

test('BYOK-MEM-2: cancellation handles single caller abort, partial coalesced abort, all-caller abort, direct cancel, and close without late publish', async (t) => {
  const gateSingle = Promise.withResolvers<unknown>();
  let singleSignal: AbortSignal | undefined;
  let singleReplaces = 0;
  const singleStatuses: ByokStatus[] = [];

  const c1 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    onStatusChange: (s) => singleStatuses.push(s),
    executor: {
      replace: (_owner, list) => {
        if (list.length > 0) singleReplaces += 1;
      },
      fetch: async (_path, options) => {
        singleSignal = options.signal;
        return gateSingle.promise;
      },
    },
  });
  t.after(() => c1.close());
  c1.setOwner(OWNER_ID, REALM, ORG_A, 1);

  const acSingle = new AbortController();
  const singleFlight = c1.sync(acSingle.signal);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(singleStatuses.at(-1)?.state, 'syncing');
  acSingle.abort(new Error('caller-cancelled'));
  await assert.rejects(singleFlight, /caller-cancelled/);
  assert.equal(singleSignal?.aborted, true);
  assert.equal((await c1.getStatus()).state, 'idle');

  gateSingle.resolve(providersV3(ORG_A, 'rev-late', ['byok-late']));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(singleReplaces, 0);
  assert.equal((await c1.getStatus()).state, 'idle');

  const gateCoalesced = Promise.withResolvers<unknown>();
  let coalescedSignal: AbortSignal | undefined;
  const c2 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    executor: {
      fetch: async (path, options) => {
        if (path.includes('/providers')) {
          coalescedSignal = options.signal;
          return gateCoalesced.promise;
        }
        return creds(ORG_A, [{ providerId: 'byok-survive', status: 'ready' }]);
      },
    },
  });
  t.after(() => c2.close());
  c2.setOwner(OWNER_ID, REALM, ORG_A, 1);

  const acA = new AbortController();
  const acB = new AbortController();
  const fA = c2.sync(acA.signal);
  const fB = c2.sync(acB.signal);
  await new Promise<void>((r) => setImmediate(r));
  acA.abort(new Error('abort-a-only'));
  await assert.rejects(fA, /abort-a-only/);
  assert.equal(coalescedSignal?.aborted, false);
  gateCoalesced.resolve(providersV3(ORG_A, 'rev-2', ['byok-survive']));
  assert.equal(await fB, true);
  assert.deepEqual(await c2.getStatus(), {
    state: 'ready',
    providers: [{ providerId: 'byok-survive', state: 'ready' }],
  });

  const gateBoth = Promise.withResolvers<unknown>();
  let bothSignal: AbortSignal | undefined;
  const c3 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    executor: {
      fetch: async (_path, options) => {
        bothSignal = options.signal;
        return gateBoth.promise;
      },
    },
  });
  t.after(() => c3.close());
  c3.setOwner(OWNER_ID, REALM, ORG_A, 1);

  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = c3.sync(ac1.signal);
  const p2 = c3.sync(ac2.signal);
  await new Promise<void>((r) => setImmediate(r));
  ac1.abort(new Error('abort-1'));
  await assert.rejects(p1, /abort-1/);
  assert.equal(bothSignal?.aborted, false);
  ac2.abort(new Error('abort-2'));
  await assert.rejects(p2, /abort-2/);
  assert.equal(bothSignal?.aborted, true);
  gateBoth.resolve(providersV3(ORG_A, 'rev-late-both', ['byok-late-both']));

  const gateDirect = Promise.withResolvers<unknown>();
  let directSignal: AbortSignal | undefined;
  const c4 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    executor: {
      fetch: async (_path, options) => {
        directSignal = options.signal;
        return gateDirect.promise;
      },
    },
  });
  t.after(() => c4.close());
  c4.setOwner(OWNER_ID, REALM, ORG_A, 1);
  const directFlight = c4.sync();
  await new Promise<void>((r) => setImmediate(r));
  c4.cancel();
  assert.equal(directSignal?.aborted, true);
  assert.equal(await directFlight, false);
  assert.equal((await c4.getStatus()).state, 'idle');
  gateDirect.resolve(providersV3(ORG_A, 'rev-late-cancel', ['byok-late-cancel']));

  const gateClose = Promise.withResolvers<unknown>();
  let closeSignal: AbortSignal | undefined;
  const closeStatuses: ByokStatus[] = [];
  const c5 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    onStatusChange: (s) => closeStatuses.push(s),
    executor: {
      fetch: async (_path, options) => {
        closeSignal = options.signal;
        return gateClose.promise;
      },
    },
  });
  c5.setOwner(OWNER_ID, REALM, ORG_A, 1);
  const closeFlight = c5.sync();
  await new Promise<void>((r) => setImmediate(r));
  const statusBeforeClose = closeStatuses.length;
  c5.close();
  assert.equal(closeSignal?.aborted, true);
  await assert.rejects(closeFlight, { code: 'OWNER_CHANGED' });
  gateClose.resolve(providersV3(ORG_A, 'rev-late-close', ['byok-late-close']));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(closeStatuses.length, statusBeforeClose);

  const gateIpcAbort = Promise.withResolvers<unknown>();
  let ipcAbortSignal: AbortSignal | undefined;
  let ipcAbortReplaces = 0;
  const c6 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    executor: {
      replace: (_owner, conns) => {
        if (conns.length > 0) ipcAbortReplaces += 1;
      },
      fetch: async (_path, options) => {
        ipcAbortSignal = options.signal;
        return gateIpcAbort.promise;
      },
    },
  });
  t.after(() => c6.close());
  c6.setOwner(OWNER_ID, REALM, ORG_A, 1);
  const ipc6 = buildMemoryIpc(c6);
  const ipcAc = new AbortController();
  const ipcCall = ipc6.call('model-access:byok-retry', ipcAc.signal);
  await new Promise<void>((r) => setImmediate(r));
  ipcAc.abort(new Error('ipc-client-aborted'));
  const ipcReply = await ipcCall;
  assert.equal(ipcReply.body.ok, false);
  assert.equal(ipcAbortSignal?.aborted, true);
  gateIpcAbort.resolve(providersV3(ORG_A, 'rev-late-ipc', ['byok-late-ipc']));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(ipcAbortReplaces, 0);
  assert.equal((await c6.getStatus()).state, 'idle');
});

test('BYOK-MEM-3: pending credentials-only retry converges, stops at limit, and is fenced against write-authority loss and owner switch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  let credCalls = 0;
  const statuses: ByokStatus[] = [];
  const c1 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    onStatusChange: (s) => statuses.push(s),
    executor: {
      fetch: async (path) => {
        if (path.includes('/providers')) return providersV3(ORG_A, 'rev-1', ['byok-a', 'byok-b']);
        credCalls += 1;
        return creds(ORG_A, [
          { providerId: 'byok-a', status: 'ready' },
          { providerId: 'byok-b', status: credCalls >= 2 ? 'ready' : 'pending' },
        ]);
      },
    },
  });
  t.after(() => c1.close());
  c1.setOwner(OWNER_ID, REALM, ORG_A, 1);
  assert.equal(await c1.sync(), true);
  assert.equal(credCalls, 1);
  assert.equal((await c1.getStatus()).providers[1]?.state, 'pending');

  t.mock.timers.tick(PENDING_RETRY_DELAY_MS);
  await new Promise<void>((r) => setImmediate(r));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(credCalls, 2);
  assert.deepEqual(await c1.getStatus(), {
    state: 'ready',
    providers: [
      { providerId: 'byok-a', state: 'ready' },
      { providerId: 'byok-b', state: 'ready' },
    ],
  });
  assert.deepEqual(statuses.at(-1), {
    state: 'ready',
    providers: [
      { providerId: 'byok-a', state: 'ready' },
      { providerId: 'byok-b', state: 'ready' },
    ],
  });

  let alwaysPendingCalls = 0;
  const c2 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    executor: {
      fetch: async (path) => {
        if (path.includes('/providers')) return providersV3(ORG_A, 'rev-1', ['byok-a', 'byok-b']);
        alwaysPendingCalls += 1;
        return creds(ORG_A, [
          { providerId: 'byok-a', status: 'ready' },
          { providerId: 'byok-b', status: 'pending' },
        ]);
      },
    },
  });
  t.after(() => c2.close());
  c2.setOwner(OWNER_ID, REALM, ORG_A, 1);
  assert.equal(await c2.sync(), true);
  for (let i = 0; i < PENDING_RETRY_LIMIT + 3; i += 1) {
    t.mock.timers.tick(PENDING_RETRY_DELAY_MS);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
  }
  assert.equal(alwaysPendingCalls, 1 + PENDING_RETRY_LIMIT);

  let held = false;
  let holdGen = 0;
  let fencedRetryCalls = 0;
  const fencedStatuses: ByokStatus[] = [];
  const c3 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGen,
    onStatusChange: (s) => fencedStatuses.push(s),
    executor: {
      fetch: async (path) => {
        if (path.includes('/providers')) return providersV3(ORG_A, 'rev-1', ['byok-a', 'byok-b']);
        fencedRetryCalls += 1;
        return creds(ORG_A, [
          { providerId: 'byok-a', status: 'ready' },
          { providerId: 'byok-b', status: fencedRetryCalls >= 2 ? 'ready' : 'pending' },
        ]);
      },
    },
  });
  t.after(() => c3.close());
  c3.setOwner(OWNER_ID, REALM, ORG_A, 1);
  assert.equal(await c3.sync(), true);
  assert.equal(fencedRetryCalls, 1);
  const statusesBeforeHold = fencedStatuses.length;
  held = true;
  holdGen += 1;
  t.mock.timers.tick(PENDING_RETRY_DELAY_MS * 4);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(fencedRetryCalls, 1);
  assert.equal(fencedStatuses.length, statusesBeforeHold);

  let switchCalls = 0;
  const c4 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    executor: {
      fetch: async (path) => {
        if (path.includes('/providers')) return providersV3(ORG_A, 'rev-1', ['byok-a', 'byok-b']);
        switchCalls += 1;
        return creds(ORG_A, [
          { providerId: 'byok-a', status: 'ready' },
          { providerId: 'byok-b', status: 'pending' },
        ]);
      },
    },
  });
  t.after(() => c4.close());
  c4.setOwner(OWNER_ID, REALM, ORG_A, 1);
  assert.equal(await c4.sync(), true);
  c4.setOwner(OWNER_ID, REALM, ORG_B, 2);
  t.mock.timers.tick(PENDING_RETRY_DELAY_MS * 4);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(switchCalls, 1);

  let midHeld = false;
  let midHoldGen = 0;
  let midCalls = 0;
  const midRetryGate = Promise.withResolvers<unknown>();
  const midRetryEntered = Promise.withResolvers<void>();
  let midRetrySignal: AbortSignal | undefined;
  const midStatuses: ByokStatus[] = [];
  let midLateReplace = 0;
  const c5 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    isProfileHeld: () => midHeld,
    profileHoldGeneration: () => midHoldGen,
    onStatusChange: (s) => midStatuses.push(s),
    executor: {
      replace: (_owner, conns) => {
        if (conns.some((c) => c.provider.id === 'byok-b')) midLateReplace += 1;
      },
      fetch: async (path, options) => {
        if (path.includes('/providers')) return providersV3(ORG_A, 'rev-1', ['byok-a', 'byok-b']);
        midCalls += 1;
        if (midCalls === 1) {
          return creds(ORG_A, [
            { providerId: 'byok-a', status: 'ready' },
            { providerId: 'byok-b', status: 'pending' },
          ]);
        }
        midRetrySignal = options.signal;
        midRetryEntered.resolve();
        return midRetryGate.promise;
      },
    },
  });
  t.after(() => c5.close());
  c5.setOwner(OWNER_ID, REALM, ORG_A, 1);
  assert.equal(await c5.sync(), true);
  const midStatusCountBeforeRetry = midStatuses.length;
  t.mock.timers.tick(PENDING_RETRY_DELAY_MS);
  await midRetryEntered.promise;
  midHeld = true;
  midHoldGen += 1;
  c5.notifyWriteAuthorityLost();
  assert.equal(midRetrySignal?.aborted, true);
  midRetryGate.resolve(
    creds(ORG_A, [
      { providerId: 'byok-a', status: 'ready' },
      { providerId: 'byok-b', status: 'ready' },
    ]),
  );
  await new Promise<void>((r) => setImmediate(r));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(midLateReplace, 0);
  assert.equal(midStatuses.length, midStatusCountBeforeRetry);
  assert.equal((await c5.getStatus()).providers[1]?.state, 'pending');
});

test('BYOK-MEM-4: stale-fence flight is never coalesced onto after hold release, and stepdown/failure preserve prior connections', async (t) => {
  let held = false;
  let holdGen = 0;
  const staleGate = Promise.withResolvers<unknown>();
  const staleEntered = Promise.withResolvers<void>();
  let callNum = 0;
  const replacedIds: string[][] = [];

  const c1 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGen,
    executor: {
      replace: (_owner, conns) => {
        if (conns.length > 0) replacedIds.push(conns.map((e) => e.provider.id));
      },
      fetch: async (path) => {
        callNum += 1;
        if (callNum === 1) {
          staleEntered.resolve();
          return staleGate.promise;
        }
        if (path.includes('/providers')) return providersV3(ORG_A, 'rev-fresh', ['byok-fresh']);
        return creds(ORG_A, [{ providerId: 'byok-fresh', status: 'ready' }]);
      },
    },
  });
  t.after(() => c1.close());
  c1.setOwner(OWNER_ID, REALM, ORG_A, 1);

  const staleFlight = c1.sync();
  await staleEntered.promise;
  held = true;
  holdGen += 1;
  held = false;

  const freshFlight = c1.sync();
  await assert.rejects(staleFlight, { code: 'PRECONDITION_FAILED' });
  assert.equal(await freshFlight, true);
  staleGate.resolve(providersV3(ORG_A, 'rev-stale', ['byok-stale']));
  await new Promise<void>((r) => setImmediate(r));
  assert.deepEqual(replacedIds, [['byok-fresh']]);
  assert.deepEqual(await c1.getStatus(), {
    state: 'ready',
    providers: [{ providerId: 'byok-fresh', state: 'ready' }],
  });

  let stepMode: 'stepdown' | 'fail' = 'stepdown';
  const c2 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store: noopStore,
    profileMode: 'exclusive',
    executor: {
      fetch: async (path) => {
        if (stepMode === 'fail') throw new Error('synthetic offline');
        if (path.includes('schemaVersion=3') || path.includes('schemaVersion=2')) {
          throw new ServerApiError('INVALID_PARAMS', 400, 'unsupported schema');
        }
        if (path.includes('/providers')) return providersV1(ORG_A, 'rev-v1', ['byok-v1']);
        return creds(ORG_A, [{ providerId: 'byok-v1', status: 'ready' }]);
      },
    },
  });
  t.after(() => c2.close());
  c2.setOwner(OWNER_ID, REALM, ORG_A, 1);

  assert.equal(await c2.sync(), false);
  assert.deepEqual(await c2.getStatus(), {
    state: 'ready',
    providers: [{ providerId: 'byok-v1', state: 'ready' }],
  });
  stepMode = 'fail';
  assert.equal(await c2.sync(), false);
  assert.deepEqual(await c2.getStatus(), {
    state: 'failed',
    providers: [{ providerId: 'byok-v1', state: 'ready' }],
  });
});

for (const stop of ['cancel', 'signal', 'lost', 'fence'] as const) {
  test(`BYOK: ${stop} after directory publication keeps the new catalog and retained connections`, async (t) => {
    const snapshots: string[] = [];
    const events: ByokStatus[] = [];
    const entered = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<unknown>();
    const profile = { held: false, generation: 0 };
    let revision = 0;
    const ids = () => ['byok-keep', revision === 1 ? 'byok-old' : 'byok-new'];
    const open = () => {
      const coordinator = createHostByokCoordinator({
        ownerId: OWNER_ID, store: noopStore, profileMode: 'exclusive',
        isProfileHeld: () => profile.held, profileHoldGeneration: () => profile.generation,
        onStatusChange: (s) => events.push(s),
        executor: {
          cache: createByokCache({
            read: () => snapshots.at(-1) ?? null,
            write(_key, value) {
              snapshots.push(value);
              return true;
            },
          }, Date.now),
          fetch: async (path) => {
            if (path.includes('/providers')) {
              revision++;
              return providersV3(ORG_A, 'rev-' + revision, ids());
            }
            if (revision === 2) {
              entered.resolve();
              return reply.promise;
            }
            return creds(ORG_A, ids().map(providerId => ({ providerId, status: 'ready' as const })));
          },
        },
      });
      coordinator.setOwner(OWNER_ID, REALM, ORG_A, 1);
      return coordinator;
    };
    const current = open();
    t.after(() => current.close());
    assert.equal(await current.sync(), true);
    assert.equal((await current.getStatus()).providers.find(p => p.providerId === 'byok-old')?.state, 'ready');
    const ac = new AbortController();
    const flight = current.sync(ac.signal);
    assert.equal(await Promise.race([entered.promise, flight]), undefined);
    const published = [...snapshots];
    assert.equal(published.length, 3);
    const offset = events.length;
    const providers = [{ providerId: 'byok-keep', state: 'ready' }, { providerId: 'byok-new', state: 'unavailable' }];
    const restored = { state: 'idle', providers };
    const waiting = await current.getStatus();
    if (stop === 'cancel') current.cancel();
    if (stop === 'signal') ac.abort(new Error('caller left'));
    if (stop === 'lost' || stop === 'fence') profile.generation++;
    if (stop === 'lost') {
      profile.held = true;
      current.notifyWriteAuthorityLost();
    }
    const late = creds(ORG_A, [{ providerId: 'byok-new', status: 'ready' }]);
    if (stop === 'fence') reply.resolve(late);
    if (stop === 'cancel') assert.equal(await flight, false);
    else if (stop === 'signal') await assert.rejects(flight, /caller left/);
    else await assert.rejects(flight, { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(await current.getStatus(), restored);
    assert.deepEqual(waiting, { state: 'syncing', providers });
    if (stop !== 'fence') reply.resolve(late);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(await current.getStatus(), restored);
    assert.deepEqual(events.slice(offset), stop === 'cancel' || stop === 'signal' ? [restored] : []);
    const views = (await current.getDisplayProviders()).map(p => [p.id, p.connected]);
    assert.deepEqual(views, [['byok-keep', true], ['byok-new', false]]);
    assert.deepEqual(snapshots, published);
    profile.held = false;
    current.close();
    const reopened = open();
    t.after(() => reopened.close());
    assert.deepEqual(await reopened.getStatus(), restored);
    assert.deepEqual((await reopened.getDisplayProviders()).map(p => [p.id, p.connected]), views);
    assert.equal(await reopened.sync(), true);
    const ready = providers.map(p => ({ ...p, state: 'ready' }));
    assert.deepEqual(await reopened.getStatus(), { state: 'ready', providers: ready });
    assert.deepEqual(events.at(-1), await reopened.getStatus());
    assert.equal(events.slice(offset).some(s => s.providers.some(p => p.providerId === 'byok-old')), false);
  });
}

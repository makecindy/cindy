import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { BYOK_MEDIA_PASSTHROUGH_CAPABILITY, BYOK_PLUGIN_ENGINES_CAPABILITY, BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY } from '@cindy/model-providers';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  checkHostIpcArgs,
  checkHostIpcValue,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { MODEL_ACCESS_BYOK_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/modelAccessByok.js';
import { createByokCache } from '../../../desktop/src/main/model-access/byokCache.js';
import { ownerStoragePrefix } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ByokStatus } from '../../../desktop/src/shared/modelAccess.js';
import { modelAccessByokFamily } from '../assembly/model-access-byok.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostByokCoordinator, HOST_BYOK_DIRECTORY_CAPABILITIES, type HostByokSyncExecutor } from './byokSyncCore.js';

const OWNER_ID = 'member-a';
const ORG_A = 'org-a';
const ORG_B = 'org-b';
const REALM = 'cn';
const VALID_PLUGIN_ID = 'c' + 'a'.repeat(24);
const V1_RETRY_FINGERPRINT = 'af808eeccea0892b';

function snapshotFileName(ownerId: string, orgId: string): string {
  const scopeKey = JSON.stringify([ownerId, REALM, orgId]);
  return (
    ownerStoragePrefix(ownerId) +
    'byok_cache_' +
    createHash('sha256').update(JSON.stringify([scopeKey, orgId])).digest('hex') +
    '.enc'
  );
}

function syntheticProvidersV3(orgId: string, revision: string, providerIds: readonly string[]) {
  return {
    schemaVersion: 3,
    revision,
    organizationId: orgId,
    capabilities: [BYOK_PLUGIN_ENGINES_CAPABILITY],
    providers: providerIds.map((id) => ({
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

function syntheticCredentials(
  orgId: string,
  entries: readonly { providerId: string; status: 'ready' | 'pending' | 'unavailable' }[],
) {
  return {
    schemaVersion: 1,
    organizationId: orgId,
    credentials: entries.map((entry) =>
      entry.status === 'ready'
        ? {
            providerId: entry.providerId,
            connectionRevision: 1,
            status: 'ready',
            endpoint: 'https://synthetic.invalid',
            apiKey: `synthetic-nonsecret-${entry.providerId}`,
          }
        : {
            providerId: entry.providerId,
            connectionRevision: 1,
            status: entry.status,
          },
    ),
  };
}

function createDiskCache(root: string, ownerId: string, now = Date.now) {
  const safeDir = join(root, 'safe-storage');
  const prefix = ownerStoragePrefix(ownerId);
  let writeCount = 0;
  let readCount = 0;
  const cache = createByokCache(
    {
      read(key) {
        readCount += 1;
        const file = join(safeDir, `${prefix}${key}.enc`);
        if (!fs.existsSync(file)) return null;
        const raw = fs.readFileSync(file, 'utf8');
        if (raw === 'corrupt-cipher') throw new Error('synthetic decrypt failure');
        return Buffer.from(raw, 'base64').toString('utf8');
      },
      write(key, value) {
        writeCount += 1;
        fs.mkdirSync(safeDir, { recursive: true });
        fs.writeFileSync(join(safeDir, `${prefix}${key}.enc`), Buffer.from(value, 'utf8').toString('base64'));
        return true;
      },
    },
    now,
  );
  return {
    cache,
    safeDir,
    get readCount() {
      return readCount;
    },
    get writeCount() {
      return writeCount;
    },
  };
}

async function createIsolatedRoot(prefix: string, t: test.TestContext): Promise<string> {
  const raw = await mkdtemp(join(fs.realpathSync.native(tmpdir()), prefix));
  const root = fs.realpathSync.native(raw);
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function buildIpcHarness(opts: {
  coordinator: ReturnType<typeof createHostByokCoordinator>;
  ownerGeneration?: number;
  held?: () => boolean;
}) {
  let ownerGen = opts.ownerGeneration ?? 1;
  const instanceId = 'host-byok-contract-1';
  const readOwnerStamp = () => ({ dataOwnerId: OWNER_ID, ownerGeneration: ownerGen });
  const assertWritable = () => {
    if (opts.held?.()) {
      throwIpcError('PRECONDITION_FAILED', 'Profile is currently held for desktop');
    }
  };
  const ctx = {
    byok: () => opts.coordinator,
    assertWritable,
    ownerIngress: {
      isOwnerCurrent: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) =>
        stamp.dataOwnerId === OWNER_ID && stamp.ownerGeneration === ownerGen,
      isOwnerBoundaryPending: () => false,
    },
  };
  const bindings = modelAccessByokFamily.bind(ctx as never);
  const route = createHostIpcRoute({
    instanceId,
    entries: MODEL_ACCESS_BYOK_IPC,
    bindings,
    readOwnerStamp,
    assertWritable,
    captureReplyScope: () => modelAccessByokFamily.replyScope(ctx as never),
  });
  const call = async (
    channel: 'model-access:byok-status' | 'model-access:byok-retry' | 'model-access:byok-group-quota',
    args: unknown[],
    signal?: AbortSignal,
  ) => {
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
      body: {
        args,
        owner: readOwnerStamp(),
      },
    });
  };
  return {
    call,
    bumpOwnerGen: () => {
      ownerGen += 1;
      return ownerGen;
    },
  };
}

test('BYOK-FS-1: shared profile, missing-executor exclusive profile, and held profile all reject retry with zero disk writes', async (t) => {
  const root = await createIsolatedRoot('cindy-byok-core-fs1-', t);
  const store = await createCredentialStore({
    userDataDir: root,
    codec: {
      decrypt: (v: string) => Buffer.from(v, 'base64').toString('utf8'),
      encrypt: () => assert.fail('read-only projection must never write'),
    },
  });

  const shared = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'shared',
    executor: {
      fetch: async () => assert.fail('shared profile must never invoke sync executor'),
    },
  });
  t.after(() => shared.close());
  shared.setOwner(OWNER_ID, REALM, ORG_A, 1);

  let isHeld = false;
  const sharedHost = buildIpcHarness({ coordinator: shared, held: () => isHeld });
  assert.deepEqual((await sharedHost.call('model-access:byok-status', [])).body, {
    ok: true,
    result: { state: 'idle', providers: [] },
  });
  const quota = await sharedHost.call('model-access:byok-group-quota', []);
  assert.equal(quota.status, 200);
  assert.deepEqual(quota.body, { ok: true, result: null });
  const sharedRetry = await sharedHost.call('model-access:byok-retry', []);
  assert.equal(sharedRetry.status, 409);
  assert.equal(sharedRetry.body.ok, false);
  assert.equal(sharedRetry.body.error.code, 'PRECONDITION_FAILED');
  assert.match(sharedRetry.body.error.message, /exclusive profile/);
  assert.deepEqual(await readdir(root), []);

  const exclusiveNoExecutor = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    executor: null,
    isProfileHeld: () => isHeld,
  });
  t.after(() => exclusiveNoExecutor.close());
  exclusiveNoExecutor.setOwner(OWNER_ID, REALM, ORG_A, 1);

  const noExecHost = buildIpcHarness({ coordinator: exclusiveNoExecutor, held: () => isHeld });
  const noExecRetry = await noExecHost.call('model-access:byok-retry', []);
  assert.equal(noExecRetry.status, 409);
  assert.equal(noExecRetry.body.ok, false);
  assert.equal(noExecRetry.body.error.code, 'PRECONDITION_FAILED');
  assert.match(noExecRetry.body.error.message, /executor is unavailable/);
  assert.deepEqual(await readdir(root), []);

  isHeld = true;
  const heldRetry = await noExecHost.call('model-access:byok-retry', []);
  assert.equal(heldRetry.status, 409);
  assert.equal(heldRetry.body.ok, false);
  assert.equal(heldRetry.body.error.code, 'PRECONDITION_FAILED');
  assert.match(heldRetry.body.error.message, /held for desktop/);
});

test('BYOK-FS-2: public v1 contract fingerprint and strict 0-arg / result schema remain unchanged', async (t) => {
  const root = await createIsolatedRoot('cindy-byok-core-fs2-', t);
  const store = await createCredentialStore({
    userDataDir: root,
    codec: {
      decrypt: (v: string) => Buffer.from(v, 'base64').toString('utf8'),
      encrypt: () => assert.fail('unexpected write'),
    },
  });
  const retryEntry = MODEL_ACCESS_BYOK_IPC.find((e) => e.channel === 'model-access:byok-retry')!;
  assert.equal(hostIpcFingerprint(retryEntry), V1_RETRY_FINGERPRINT);
  assert.equal(checkHostIpcArgs(retryEntry, [VALID_PLUGIN_ID]), 'expected 0 argument(s), got 1');
  const bindingProblem = checkHostIpcValue(
    retryEntry.result,
    { state: 'ready', providers: [], bindingRetry: 'unconfirmed' },
    'result',
  );
  assert.ok(bindingProblem !== null && bindingProblem.includes('bindingRetry'));

  const coordinator = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    executor: {
      fetch: async () => assert.fail('1-arg pluginId must be rejected before reaching executor'),
    },
  });
  t.after(() => coordinator.close());
  coordinator.setOwner(OWNER_ID, REALM, ORG_A, 1);

  const host = buildIpcHarness({ coordinator });
  const badArgs = await host.call('model-access:byok-retry', [VALID_PLUGIN_ID]);
  assert.equal(badArgs.status, 400);
  assert.equal(badArgs.body.ok, false);
  assert.equal(badArgs.body.error.code, 'INVALID_PARAMS');
});

test('BYOK-FS-3: zero-arg sync with injected test executor persists existing cache format readable by shared projection', async (t) => {
  const root = await createIsolatedRoot('cindy-byok-core-fs3-', t);
  const diskCache = createDiskCache(root, OWNER_ID);
  const statuses: ByokStatus[] = [];
  const store = await createCredentialStore({
    userDataDir: root,
    codec: {
      decrypt: (v: string) => Buffer.from(v, 'base64').toString('utf8'),
      encrypt: () => assert.fail('shared projection must never write'),
    },
  });

  const executor: HostByokSyncExecutor = {
    cache: diskCache.cache,
    fetch: async (path) => {
      if (path.includes('/providers')) {
        const catalog = syntheticProvidersV3(ORG_A, 'rev-1', ['byok-alpha']);
        return { ...catalog, capabilities: [...catalog.capabilities, BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY],
          providers: catalog.providers.map(provider => ({ ...provider,
            upstreamAccess: { state: 'requires_application', reason: 'not_listed' },
            upstreamGuide: { hint: 'Complete the application' },
          })),
        };
      }
      return syntheticCredentials(ORG_A, [{ providerId: 'byok-alpha', status: 'ready' }]);
    },
  };
  const exclusive = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    executor,
    onStatusChange: (next) => statuses.push(next),
  });
  t.after(() => exclusive.close());
  exclusive.setOwner(OWNER_ID, REALM, ORG_A, 1);

  const host = buildIpcHarness({ coordinator: exclusive });
  const retryReply = await host.call('model-access:byok-retry', []);
  assert.equal(retryReply.status, 200);
  assert.deepEqual(retryReply.body, {
    ok: true,
    result: {
      state: 'ready',
      providers: [{ providerId: 'byok-alpha', state: 'ready' }],
    },
  });
  assert.ok(diskCache.writeCount >= 1);
  assert.deepEqual(
    statuses.map((s) => s.state),
    ['syncing', 'ready'],
  );
  assert.ok(!JSON.stringify(statuses).includes('synthetic-nonsecret'));

  const shared = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'shared',
  });
  t.after(() => shared.close());
  shared.setOwner(OWNER_ID, REALM, ORG_A, 1);

  assert.deepEqual(await shared.getStatus(), {
    state: 'idle',
    providers: [{ providerId: 'byok-alpha', state: 'ready' }],
  });
  const sharedDisplay = await shared.getDisplayProviders();
  assert.equal(sharedDisplay.length, 1);
  assert.equal(sharedDisplay[0]?.id, 'byok-alpha');
  assert.equal(sharedDisplay[0]?.connected, false);
  const cacheScope = JSON.stringify([OWNER_ID, REALM, ORG_A]);
  assert.deepEqual(diskCache.cache.load({ scope: cacheScope, cacheScope, organizationId: ORG_A })?.catalog.providers[0]?.upstreamGuide,
    { hint: 'Complete the application' });
  assert.equal(Object.hasOwn(sharedDisplay[0]!, 'upstreamGuide'), false);
  await assert.rejects(shared.sync(), /exclusive profile/);
});

test('BYOK-FS-4: per-provider pending persists and recovers cleanly across reopen and corrupt/expired cache', async (t) => {
  const root = await createIsolatedRoot('cindy-byok-core-fs4-', t);
  let clock = 1_800_000_000_000;
  const store = await createCredentialStore({
    userDataDir: root,
    codec: {
      decrypt: (v: string) => {
        if (v === 'corrupt-cipher') throw new Error('synthetic decrypt failure');
        return Buffer.from(v, 'base64').toString('utf8');
      },
      encrypt: () => assert.fail('unexpected direct store write'),
    },
  });

  const cache1 = createDiskCache(root, OWNER_ID, () => clock);
  const statuses1: ByokStatus[] = [];
  const session1 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    now: () => clock,
    onStatusChange: (s) => statuses1.push(s),
    executor: {
      cache: cache1.cache,
      fetch: async (path) => {
        if (path.includes('/providers')) return syntheticProvidersV3(ORG_A, 'rev-1', ['byok-a', 'byok-b']);
        return syntheticCredentials(ORG_A, [
          { providerId: 'byok-a', status: 'ready' },
          { providerId: 'byok-b', status: 'pending' },
        ]);
      },
    },
  });
  session1.setOwner(OWNER_ID, REALM, ORG_A, 1);
  assert.equal(await session1.sync(), true);
  assert.deepEqual(await session1.getStatus(), {
    state: 'ready',
    providers: [
      { providerId: 'byok-a', state: 'ready' },
      { providerId: 'byok-b', state: 'pending' },
    ],
  });
  assert.deepEqual(statuses1, [
    { state: 'syncing', providers: [] },
    {
      state: 'ready',
      providers: [
        { providerId: 'byok-a', state: 'ready' },
        { providerId: 'byok-b', state: 'pending' },
      ],
    },
  ]);
  session1.close();

  const cache2 = createDiskCache(root, OWNER_ID, () => clock);
  const statuses2: ByokStatus[] = [];
  const reopened = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    now: () => clock,
    onStatusChange: (s) => statuses2.push(s),
    executor: {
      cache: cache2.cache,
      fetch: async (path) => {
        if (path.includes('/providers')) return syntheticProvidersV3(ORG_A, 'rev-1', ['byok-a', 'byok-b']);
        return syntheticCredentials(ORG_A, [
          { providerId: 'byok-a', status: 'ready' },
          { providerId: 'byok-b', status: 'ready' },
        ]);
      },
    },
  });
  t.after(() => reopened.close());
  reopened.setOwner(OWNER_ID, REALM, ORG_A, 2);
  assert.equal(cache2.readCount, 1);
  assert.deepEqual(await reopened.getStatus(), {
    state: 'idle',
    providers: [
      { providerId: 'byok-a', state: 'ready' },
      { providerId: 'byok-b', state: 'unavailable' },
    ],
  });
  assert.equal(await reopened.sync(), true);
  assert.deepEqual(await reopened.getStatus(), {
    state: 'ready',
    providers: [
      { providerId: 'byok-a', state: 'ready' },
      { providerId: 'byok-b', state: 'ready' },
    ],
  });
  assert.equal(statuses2.at(-1)?.state, 'ready');
  reopened.close();

  const snapshotFile = join(root, 'safe-storage', snapshotFileName(OWNER_ID, ORG_A));
  await writeFile(snapshotFile, 'corrupt-cipher');
  const sharedAfterCorrupt = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'shared',
    now: () => clock,
  });
  t.after(() => sharedAfterCorrupt.close());
  sharedAfterCorrupt.setOwner(OWNER_ID, REALM, ORG_A, 3);
  assert.deepEqual(await sharedAfterCorrupt.getStatus(), { state: 'failed', providers: [] });
  await assert.rejects(sharedAfterCorrupt.sync(), /exclusive profile/);
  assert.equal(await readFile(snapshotFile, 'utf8'), 'corrupt-cipher');

  clock += 86_400_001;
  const cache3 = createDiskCache(root, OWNER_ID, () => clock);
  const recoverFromCorrupt = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    now: () => clock,
    executor: {
      cache: cache3.cache,
      fetch: async (path) => {
        if (path.includes('/providers')) return syntheticProvidersV3(ORG_A, 'rev-2', ['byok-recovered']);
        return syntheticCredentials(ORG_A, [{ providerId: 'byok-recovered', status: 'ready' }]);
      },
    },
  });
  t.after(() => recoverFromCorrupt.close());
  recoverFromCorrupt.setOwner(OWNER_ID, REALM, ORG_A, 4);
  assert.deepEqual(await recoverFromCorrupt.getStatus(), { state: 'idle', providers: [] });
  assert.equal(await recoverFromCorrupt.sync(), true);
  assert.deepEqual(await recoverFromCorrupt.getStatus(), {
    state: 'ready',
    providers: [{ providerId: 'byok-recovered', state: 'ready' }],
  });
  assert.notEqual(await readFile(snapshotFile, 'utf8'), 'corrupt-cipher');

  await writeFile(
    snapshotFile,
    Buffer.from(
      JSON.stringify({
        scope: JSON.stringify([OWNER_ID, REALM, ORG_A]),
        organizationId: ORG_A,
        savedAt: clock + 60_000,
        catalog: syntheticProvidersV3(ORG_A, 'rev-future', ['byok-future']),
        credentials: syntheticCredentials(ORG_A, [{ providerId: 'byok-future', status: 'ready' }]),
      }),
    ).toString('base64'),
  );
  const sharedFuture = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'shared',
    now: () => clock,
  });
  t.after(() => sharedFuture.close());
  sharedFuture.setOwner(OWNER_ID, REALM, ORG_A, 5);
  assert.deepEqual(await sharedFuture.getStatus(), { state: 'failed', providers: [] });
  assert.deepEqual(await sharedFuture.getDisplayProviders(), []);

  const cache4 = createDiskCache(root, OWNER_ID, () => clock);
  const recoverFromFuture = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    now: () => clock,
    executor: {
      cache: cache4.cache,
      fetch: async (path) => {
        if (path.includes('/providers')) return syntheticProvidersV3(ORG_A, 'rev-clean', ['byok-clean']);
        return syntheticCredentials(ORG_A, [{ providerId: 'byok-clean', status: 'ready' }]);
      },
    },
  });
  t.after(() => recoverFromFuture.close());
  recoverFromFuture.setOwner(OWNER_ID, REALM, ORG_A, 6);
  assert.deepEqual(await recoverFromFuture.getStatus(), { state: 'idle', providers: [] });
  assert.equal(await recoverFromFuture.sync(), true);
  assert.deepEqual(await recoverFromFuture.getStatus(), {
    state: 'ready',
    providers: [{ providerId: 'byok-clean', state: 'ready' }],
  });
});

test('BYOK-FS-5: write-authority loss and account switch mid-sync never publish or persist late results', async (t) => {
  const root = await createIsolatedRoot('cindy-byok-core-fs5-', t);
  const safeDir = join(root, 'safe-storage');
  await mkdir(safeDir, { recursive: true });
  const snapshotFile = join(safeDir, snapshotFileName(OWNER_ID, ORG_A));
  const sentinelDisk = Buffer.from(
    JSON.stringify({
      scope: JSON.stringify([OWNER_ID, REALM, ORG_A]),
      organizationId: ORG_A,
      savedAt: Date.now(),
      catalog: syntheticProvidersV3(ORG_A, 'rev-0', ['byok-initial']),
      credentials: syntheticCredentials(ORG_A, [{ providerId: 'byok-initial', status: 'ready' }]),
    }),
  ).toString('base64');
  await writeFile(snapshotFile, sentinelDisk);

  const store = await createCredentialStore({
    userDataDir: root,
    codec: {
      decrypt: (v: string) => Buffer.from(v, 'base64').toString('utf8'),
      encrypt: () => assert.fail('unexpected store write'),
    },
  });

  let held = false;
  let holdGen = 0;
  const gate1 = Promise.withResolvers<unknown>();
  const gate1Entered = Promise.withResolvers<void>();
  let gate1Signal: AbortSignal | undefined;
  let fetchIndex = 0;
  let replaceCount = 0;
  const diskCache = createDiskCache(root, OWNER_ID);
  const statuses: ByokStatus[] = [];

  const coordinator = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGen,
    onStatusChange: (s) => statuses.push(s),
    executor: {
      cache: diskCache.cache,
      replace: (_owner, conns) => {
        if (conns.length > 0) replaceCount += 1;
      },
      fetch: async (path, options) => {
        fetchIndex += 1;
        if (fetchIndex === 1) {
          gate1Signal = options.signal;
          gate1Entered.resolve();
          return gate1.promise;
        }
        if (path.includes('/providers')) return syntheticProvidersV3(ORG_B, 'rev-b1', ['byok-org-b']);
        return syntheticCredentials(ORG_B, [{ providerId: 'byok-org-b', status: 'ready' }]);
      },
    },
  });
  t.after(() => coordinator.close());
  coordinator.setOwner(OWNER_ID, REALM, ORG_A, 1);
  const initialReplaceCount = replaceCount;
  const initialWriteCount = diskCache.writeCount;

  const host = buildIpcHarness({ coordinator, ownerGeneration: 1, held: () => held });
  const inFlightHold = host.call('model-access:byok-retry', []);
  await gate1Entered.promise;
  assert.equal(statuses.at(-1)?.state, 'syncing');
  const statusCountBeforeHold = statuses.length;

  held = true;
  holdGen += 1;
  coordinator.notifyWriteAuthorityLost();
  assert.equal(gate1Signal?.aborted, true);
  const holdResult = await inFlightHold;
  assert.equal(holdResult.status, 409);
  assert.equal(holdResult.body.ok, false);
  assert.equal(holdResult.body.error.code, 'PRECONDITION_FAILED');

  gate1.resolve(syntheticProvidersV3(ORG_A, 'rev-late-hold', ['byok-late-hold']));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(replaceCount, initialReplaceCount);
  assert.equal(diskCache.writeCount, initialWriteCount);
  assert.equal(statuses.length, statusCountBeforeHold);
  assert.equal(await readFile(snapshotFile, 'utf8'), sentinelDisk);
  assert.equal((await coordinator.getStatus()).state, 'idle');

  held = false;
  const gate2 = Promise.withResolvers<unknown>();
  const gate2Entered = Promise.withResolvers<void>();
  let gate2Signal: AbortSignal | undefined;
  let fetchIndex2 = 0;
  const diskCache2 = createDiskCache(root, OWNER_ID);
  const statuses2: ByokStatus[] = [];
  let replaceCount2 = 0;

  const coordinator2 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGen,
    onStatusChange: (s) => statuses2.push(s),
    executor: {
      cache: diskCache2.cache,
      replace: (owner, conns) => {
        if (owner?.organizationId === ORG_A && conns.some((c) => c.provider.id === 'byok-stale-org-a')) {
          replaceCount2 += 1;
        }
      },
      fetch: async (path, options) => {
        fetchIndex2 += 1;
        if (fetchIndex2 === 1) {
          gate2Signal = options.signal;
          gate2Entered.resolve();
          return gate2.promise;
        }
        if (path.includes('/providers')) return syntheticProvidersV3(ORG_B, 'rev-b1', ['byok-org-b']);
        return syntheticCredentials(ORG_B, [{ providerId: 'byok-org-b', status: 'ready' }]);
      },
    },
  });
  t.after(() => coordinator2.close());
  coordinator2.setOwner(OWNER_ID, REALM, ORG_A, 1);
  const host2 = buildIpcHarness({ coordinator: coordinator2, ownerGeneration: 1, held: () => held });

  const oldOwnerFlight = host2.call('model-access:byok-retry', []);
  await gate2Entered.promise;

  const gen2 = host2.bumpOwnerGen();
  coordinator2.setOwner(OWNER_ID, REALM, ORG_B, gen2);
  assert.equal(gate2Signal?.aborted, true);

  const oldOwnerReply = await oldOwnerFlight;
  assert.equal(oldOwnerReply.status, 409);
  assert.equal(oldOwnerReply.body.ok, false);
  assert.equal(oldOwnerReply.body.error.code, 'owner_scope_changed');

  gate2.resolve(syntheticProvidersV3(ORG_A, 'rev-stale-org-a', ['byok-stale-org-a']));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(replaceCount2, 0);
  assert.equal(await readFile(snapshotFile, 'utf8'), sentinelDisk);

  const newOwnerReply = await host2.call('model-access:byok-retry', []);
  assert.equal(newOwnerReply.status, 200);
  assert.deepEqual(newOwnerReply.body, {
    ok: true,
    result: {
      state: 'ready',
      providers: [{ providerId: 'byok-org-b', state: 'ready' }],
    },
  });

  const gate3 = Promise.withResolvers<unknown>();
  const gate3Entered = Promise.withResolvers<void>();
  let held3 = false;
  let holdGen3 = 10;
  const diskCache3 = createDiskCache(root, OWNER_ID);
  const statuses3: ByokStatus[] = [];
  let lateWriteReplaces = 0;

  const coordinator3 = createHostByokCoordinator({
    ownerId: OWNER_ID,
    store,
    profileMode: 'exclusive',
    isProfileHeld: () => held3,
    profileHoldGeneration: () => holdGen3,
    onStatusChange: (s) => statuses3.push(s),
    executor: {
      cache: diskCache3.cache,
      replace: (_owner, conns) => {
        if (conns.some((c) => c.provider.id === 'byok-silent-hold')) lateWriteReplaces += 1;
      },
      fetch: async () => {
        gate3Entered.resolve();
        return gate3.promise;
      },
    },
  });
  t.after(() => coordinator3.close());
  coordinator3.setOwner(OWNER_ID, REALM, ORG_A, 1);
  const host3 = buildIpcHarness({ coordinator: coordinator3, ownerGeneration: 1, held: () => held3 });
  const writesBeforeSilentHold = diskCache3.writeCount;

  const silentHoldFlight = host3.call('model-access:byok-retry', []);
  await gate3Entered.promise;
  const statusesBeforeSilentHold = statuses3.length;
  held3 = true;
  holdGen3 += 1;
  held3 = false;
  gate3.resolve(syntheticProvidersV3(ORG_A, 'rev-silent-hold', ['byok-silent-hold']));
  const silentHoldReply = await silentHoldFlight;
  assert.equal(silentHoldReply.status, 409);
  assert.equal(silentHoldReply.body.ok, false);
  assert.equal(silentHoldReply.body.error.code, 'PRECONDITION_FAILED');
  assert.equal(lateWriteReplaces, 0);
  assert.equal(diskCache3.writeCount, writesBeforeSilentHold);
  assert.equal(statuses3.length, statusesBeforeSilentHold);
  assert.equal(await readFile(snapshotFile, 'utf8'), sentinelDisk);
});

test('BYOK-FS-6: exclusive sync negotiates enterprise media and hands ready media connections to the Host media runtime', async (t) => {
  const root = await createIsolatedRoot('cindy-byok-core-fs6-', t);
  const diskCache = createDiskCache(root, OWNER_ID);
  const store = await createCredentialStore({
    userDataDir: root,
    codec: {
      decrypt: (v: string) => Buffer.from(v, 'base64').toString('utf8'),
      encrypt: () => assert.fail('shared projection must never write'),
    },
  });
  const requested: string[] = [];
  const media = { id: 'byok-alpha/tts', name: 'Speech', mode: 'audio_speech', agents: [], perAgent: {},
    nativeApi: 'tokenhub-minimax-tts', modalities: { input: ['text'], output: ['audio'] } };
  const executor: HostByokSyncExecutor = {
    cache: diskCache.cache,
    fetch: async (path, init) => {
      if (path.includes('/providers')) {
        requested.push(String((init?.headers as Record<string, string> | undefined)?.['X-Cindy-Model-Capabilities']));
        const catalog = syntheticProvidersV3(ORG_A, 'rev-media', ['byok-alpha']);
        return { ...catalog, capabilities: [...catalog.capabilities, BYOK_MEDIA_PASSTHROUGH_CAPABILITY],
          providers: catalog.providers.map(provider => ({ ...provider, models: [...provider.models, media] })) };
      }
      return syntheticCredentials(ORG_A, [{ providerId: 'byok-alpha', status: 'ready' }]);
    },
  };
  const exclusive = createHostByokCoordinator({ ownerId: OWNER_ID, store, profileMode: 'exclusive', executor });
  t.after(() => exclusive.close());
  assert.equal(exclusive.readMedia(), null);
  exclusive.setOwner(OWNER_ID, REALM, ORG_A, 1);
  assert.equal(await exclusive.sync(), true);
  assert.deepEqual(requested, [HOST_BYOK_DIRECTORY_CAPABILITIES.join(',')]);
  assert.deepEqual(exclusive.readMedia()?.connections.map(entry => entry.provider.mediaModels?.map(model => model.id)), [[media.id]]);
  assert.equal(exclusive.readMedia()?.organizationId, ORG_A);
  assert.deepEqual((await exclusive.getDisplayProviders())[0]?.byokMediaModels?.map(model => model.id), [media.id]);
  await exclusive.refreshMedia();
  assert.equal(requested.length, 2);

  const shared = createHostByokCoordinator({ ownerId: OWNER_ID, store, profileMode: 'shared' });
  t.after(() => shared.close());
  shared.setOwner(OWNER_ID, REALM, ORG_A, 1);
  await shared.getStatus();
  assert.deepEqual(shared.readMedia()?.connections.map(entry => entry.provider.id), ['byok-alpha']);
  exclusive.setOwner(OWNER_ID, REALM, ORG_B, 1);
  assert.equal(exclusive.readMedia(), null);
  shared.close();
  assert.equal(shared.readMedia(), null);
});

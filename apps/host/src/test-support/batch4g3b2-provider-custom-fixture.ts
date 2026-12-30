import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { isDeepStrictEqual } from 'node:util';

import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostIpcBindings } from '../ipc-bindings/index.ts';
import { createProviderSettingsQueues } from '../ipc-bindings/provider-custom.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { flushMainLogSync, initLogger } from '../../../desktop/src/main/logger.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { readProviderOrder, setProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.ts';
import {
  readProviderConnectionIcons, readProviderPresentation, setProviderConnectionIcon, setProviderPresentation,
} from '../../../desktop/src/main/maker-host/provider-presentation-store.ts';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.ts';
import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.ts';
import { createProviderGroupBindings } from '../../../desktop/src/main/provider-group/bindings.ts';
import { withProviderGroupMutation } from '../../../desktop/src/main/provider-group/managementScope.ts';
import { customProviderHeaderStorageKey, customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { lifoCleanup } from './cleanup.mjs';
import { testAssemblyContext } from './assembly-context.mjs';
import { createHostReplyScopes } from '../assembly/manifest.ts';

delete process.env.XDT_OFFICIAL_SHARED_PROFILE;

export const TEST_TIMEOUT_MS = 180_000;
export const TOKEN = 'batch4g3b2-provider-custom-token';
export const INSTANCE = 'host-batch4g3b2-provider-custom';
export const OWNER = 'owner-batch4g3b2-a';
export const OTHER_OWNER = 'owner-batch4g3b2-b';
export const KEY_1 = 'fixture-provider-key-first';
export const KEY_2 = 'fixture-provider-key-second';
export const KEY_3 = 'fixture-provider-key-desktop';
export const HEADER_1 = 'Bearer synthetic-header-one';
export const HEADER_2 = 'Bearer synthetic-header-two';
export const SECRETS = [KEY_1, KEY_2, KEY_3, HEADER_1, HEADER_2];
export const NOT_WRITTEN = '[PRECONDITION_FAILED] credentials-not-written';

const LOG_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch4g3b2-logs-')));
initLogger({ logDir: LOG_DIR, level: 'debug', isPackaged: true, version: 'batch4g3b2-fixture' });
after(() => fs.rmSync(LOG_DIR, { recursive: true, force: true }));
const logText = () => {
  flushMainLogSync();
  return fs.readdirSync(LOG_DIR, { recursive: true })
    .map(name => path.join(LOG_DIR, String(name)))
    .filter(file => fs.statSync(file).isFile())
    .map(file => fs.readFileSync(file, 'utf8')).join('\n');
};

export const connection = (overrides: object = {}) => ({
  id: 'fixture-a',
  name: 'Fixture A',
  auth: { method: 'apiKey' },
  runtimes: {
    codex: {
      baseUrl: 'https://provider.invalid/v1', wireProtocol: 'openai-responses',
      supportsImageGeneration: true,
      headers: { 'X-Fixture-Auth': HEADER_1 },
      models: [{ id: 'fixture-model', name: 'Fixture model', contextWindow: 8192, maxOutput: 1024 }],
    },
  },
  ...overrides,
});

export const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
};

export type FixtureState = {
  held: boolean; holdGeneration: number; gate: Promise<void> | null; onGate: (() => void) | null;
  onWrite: (() => void) | null; onAdmit: (() => void) | null; codexCalls: string[]; broadcasts: number;
  routeLog: Array<{ channel: string }>; writable: Array<() => unknown>;
};

export async function createFixture(t: TestContext) {
  t = lifoCleanup(t);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-batch4g3b2-')));
  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: (async () => opened.db.close()) as never });
  setCurrentDbClient(client, OWNER);
  t.after(async () => {
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    await client.dispose().catch(() => undefined);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 7)),
  } as Parameters<typeof createCredentialStore>[0]);
  const state: FixtureState = {
    held: false, holdGeneration: 0, gate: null, onGate: null, onWrite: null, onAdmit: null,
    codexCalls: [], broadcasts: 0, routeLog: [], writable: [],
  };
  const config = createHostProviderConfig({
    profileDir, ownerId: OWNER, credentials,
    openExternal: async () => { throw new Error('this fixture never opens a browser'); },
    isProfileHeld: () => state.held,
    profileHoldGeneration: () => state.holdGeneration,
  });
  t.after(async () => { await config.close().catch(() => undefined); });

  opened.db.function('batch4g3b2_hook', () => { state.onWrite?.(); return 0; });
  const failNext = (operation: string, hook: () => void = () => {}, { fail = true, id = null }: { fail?: boolean; id?: string | null } = {}) => {
    state.onWrite = hook;
    const when = id === null ? '' : ` WHEN OLD.id = '${id}'`;
    opened.db.exec(`CREATE TRIGGER batch4g3b2_fail BEFORE ${operation} ON custom_providers${when} BEGIN
      SELECT batch4g3b2_hook();${fail ? ` SELECT RAISE(ABORT, 'injected ${operation} failure');` : ''} END;`);
    return () => { opened.db.exec('DROP TRIGGER IF EXISTS batch4g3b2_fail'); state.onWrite = null; };
  };
  const hold = () => { state.held = true; state.holdGeneration += 1; };

  const assertWritable = () => { state.onAdmit?.(); if (state.held) throw holdError('desktop-handover'); };
  const groups = createProviderGroupStore({ withAvailabilityPolicyMutation: (_providerId, run) => run() });
  const groupBindings = createProviderGroupBindings(groups);
  const remoteAccess = createRemoteProviderAccessStore({ withAvailabilityPolicyMutation: (_providerId, run) => run() });
  const deps = {
    providerCustom: {
      getConfig: () => config,
      codexHostChange: () => ({
        prepare: async () => {
          state.codexCalls.push('prepare');
          return {
            finalize: async () => { state.codexCalls.push('finalize'); },
            cancel: () => { state.codexCalls.push('cancel'); },
          };
        },
        listBusyLocalSessionIds: () => [],
      }),
      hasProviderGroup: (providerId: string) => groups.readProviderGroup(providerId) !== null,
      withProviderGroupMutation: (run: Parameters<typeof withProviderGroupMutation>[0], options?: Parameters<typeof withProviderGroupMutation>[1]) =>
        withProviderGroupMutation(run, options),
      pruneProviderGroupBindings: (providerId: string, guard: () => void) =>
        groupBindings.pruneProviderGroupBindings(providerId, null, undefined, { assertWritable: guard }),
      onProfileWritable: (listener: () => unknown) => { state.writable.push(listener); },
    },
    withAvailabilityPolicyMutation: async <T>(_providerId: string, run: () => T | Promise<T>) => {
      if (state.gate) { state.onGate?.(); await state.gate; }
      return run();
    },
    stageClearRemoteProviderAccess: (providerId: string) => remoteAccess.stageRemoteProviderAccessClear(providerId),
    broadcastProviderChanged: () => { state.broadcasts += 1; },
    broadcastReferenceModelPricingChanged: () => {},
    isOwnerCurrent: (ingress: { dataOwnerId: string | null; ownerGeneration: number }) => {
      const now = getActiveDataOwnerPushStamp();
      return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
    },
    isOwnerBoundaryPending: () => false,
    assertWritable,
    profileHoldGeneration: () => state.holdGeneration,
    skillhub: {
      getMaker: () => { throw new Error('Unused SkillHub route'); },
      getManagedSkillRoots: () => [], isOwnerCurrent: () => true,
      isOwnerBoundaryPending: () => false, assertWritable: () => {}, profileHoldGeneration: () => 0,
      fetch: () => async () => { throw new Error('Unused SkillHub route'); },
    },
  };
  const createRoute = () => {
    state.writable = [];
    const assembly = testAssemblyContext({
      profileDir, assertWritable, providerCustom: { ...deps, providerSettingsQueues: createProviderSettingsQueues() },
    });
    return createHostIpcRoute({
      instanceId: INSTANCE,
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => false,
      assertWritable,
      bindings: createHostIpcBindings(deps as never, assembly),
      captureReplyScope: createHostReplyScopes(assembly),
      log: (event: { channel: string }) => state.routeLog.push(event),
    });
  };
  let route = createRoute();
  let afterRoute: ((channel: string) => void) | null = null;
  const requests: string[] = [];
  const server = createHostServer({
    token: TOKEN, instanceId: INSTANCE,
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: {
      manifest: () => route.manifest(),
      handle: async (request: Parameters<typeof route.handle>[0]) => {
        requests.push(request.channel);
        const answered = await route.handle(request);
        afterRoute?.(request.channel);
        return answered;
      },
    },
    getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    token: TOKEN, instanceId: INSTANCE,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState: () => undefined,
  });

  const ownerKey = (logical: string) => 'owner_' + dataOwnerStorageKey(OWNER) + '_' + logical;
  const safeStorage = path.join(profileDir, 'safe-storage');
  const readSecret = (logical: string) => credentials.read(ownerKey(logical));
  return {
    state, config, credentials, failNext, profileDir, groups, hold, requests, remoteAccess,
    setAfterRoute(fn: typeof afterRoute) { afterRoute = fn; },
    replaceDb: () => setCurrentDbClient(client, OWNER),
    invoke: (channel: string, ...args: unknown[]): Promise<any> => proxy.invoke(findHostIpcEntry(channel)!, args),
    restart: () => { route = createRoute(); },
    async release() {
      state.held = false;
      state.holdGeneration += 1;
      await Promise.all(state.writable.map(listener => listener()));
    },
    holdAtAdmission(n: number) {
      let count = 0;
      state.onAdmit = () => { if (++count === n) { state.onAdmit = null; hold(); } };
      return () => { const reached = state.onAdmit === null; state.onAdmit = null; return reached; };
    },
    connection(id: string) {
      const row = opened.db.prepare('SELECT name FROM custom_providers WHERE id = ?').get(id) as { name: string } | undefined;
      const header = readSecret(customProviderHeaderStorageKey(id, 'codex'));
      return {
        row: row?.name ?? null,
        key: readSecret(customProviderSecretStorageKey(id, 'codex')),
        header: header === null ? null : JSON.parse(header)['X-Fixture-Auth'],
        order: readProviderOrder().includes(id),
        name: readProviderPresentation(id, { allowSideEffects: false }).name ?? null,
        icon: Object.hasOwn(readProviderConnectionIcons(), id),
      };
    },
    key: (agent = 'codex', id = 'fixture-a') => readSecret(customProviderSecretStorageKey(id, agent)),
    header: (agent = 'codex', id = 'fixture-a') => {
      const value = readSecret(customProviderHeaderStorageKey(id, agent));
      return value === null ? null : JSON.parse(value);
    },
    legacyHeaders(id: string) {
      opened.db.prepare('UPDATE custom_providers SET runtimes = ? WHERE id = ?').run(JSON.stringify(connection().runtimes), id);
      config.mutationSecrets.writeHeaders(id, 'codex', { 'X-Fixture-Auth': HEADER_2 });
    },
    stored(id: string) {
      return {
        row: opened.db.prepare('SELECT runtimes, updated_at FROM custom_providers WHERE id = ?').get(id) as { runtimes: string; updated_at: string } | undefined,
        slot: fs.existsSync(safeStorage) ? fs.readdirSync(safeStorage).filter(name => name.includes(`_${id}_`))
          .sort().map(name => [name, fs.readFileSync(path.join(safeStorage, name), 'utf8')]) : [],
        header: readSecret(customProviderHeaderStorageKey(id, 'codex')),
      };
    },
    rows: () => JSON.stringify(opened.db.prepare('SELECT id, name, runtimes, auth, updated_at FROM custom_providers ORDER BY id').all()),
    files: () => (fs.existsSync(safeStorage)
      ? fs.readdirSync(safeStorage).sort().map(name => [name, fs.readFileSync(path.join(safeStorage, name), 'utf8')])
      : []),
    holdAtGate() {
      const gate = deferred();
      const reached = deferred();
      state.gate = gate.promise;
      state.onGate = () => reached.resolve();
      return { reached: reached.promise, release: () => { state.gate = null; gate.resolve(); } };
    },
    assertNoSecretIn(...values: unknown[]) {
      const logs = logText();
      assert.ok(logs.length > 0, 'the main-process log was written');
      for (const value of [...values, state.routeLog, logs]) {
        const text = JSON.stringify(value, (_key, item) => (item instanceof Error
          ? { code: (item as Error & { code?: string }).code, message: item.message } : item));
        for (const secret of SECRETS) assert.equal(text.includes(secret), false, 'a secret left the encrypted store');
      }
    },
  };
}

export type Fixture = Awaited<ReturnType<typeof createFixture>>;

export const captureErrors = async (promise: Promise<unknown>): Promise<any> => {
  try { await promise; } catch (error) { return error; }
  assert.fail('the call was expected to fail');
};

export function captureOutput(t: TestContext) {
  const output: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    t.mock.method(stream, 'write', (chunk: unknown) => { output.push(String(chunk)); return true; });
  }
  return output;
}

export const OLD = { row: 'Old', key: KEY_1, header: HEADER_1 };
export const NEW = { row: 'New', key: KEY_2, header: HEADER_2 };
export const GONE = { row: null, key: null, header: null, order: false, name: null, icon: false };

export const renamed = (id: string) => connection({
  id, name: 'New', runtimes: { codex: { ...connection().runtimes.codex, headers: { 'X-Fixture-Auth': HEADER_2 } } },
});

export const credentialsOf = ({ row, key, header }: { row: unknown; key: unknown; header: unknown }) => ({ row, key, header });

export function assertNoMismatch(state: { row: unknown; key: unknown; header: unknown }, label: string) {
  if (state.row === null) return;
  const version = state.row === 'Old' ? OLD : NEW;
  assert.ok(state.key === null || state.key === version.key, `${label}: key of another version`);
  assert.ok(state.header === null || state.header === version.header, `${label}: header of another version`);
}

export const settled = (result: any) => (result instanceof Error ? (result as Error & { code?: string }).code : 'ok');

export function assertStopped(result: any, during: unknown, untouched: unknown, label: string) {
  assert.equal(settled(result), 'PRECONDITION_FAILED', label);
  if (!isDeepStrictEqual(during, untouched)) assert.equal(result.message, NOT_WRITTEN, label);
}

export async function seedForDelete(f: Fixture, id: string) {
  await f.invoke('maker:provider:custom:create', connection({ id, name: 'Old' }), { codex: KEY_1 });
  setProviderOrder([...readProviderOrder(), id]);
  await setProviderPresentation(id, { name: 'Shown' });
  await setProviderConnectionIcon(id, 'work');
  return f.connection(id);
}

export async function runDeleteHoldSlice(t: TestContext, start: number, stride: number): Promise<void> {
  const f = await createFixture(t);
  let rounds = 0;
  let leftovers = 0;
  for (let n = start; ; n += stride) {
    const id = `fx-d${n}`;
    const full = await seedForDelete(f, id);
    assert.deepEqual(full, { ...OLD, order: true, name: 'Shown', icon: true });
    const reached = f.holdAtAdmission(n);
    const result = await f.invoke('maker:provider:custom:delete', id).catch(error => error);
    if (!reached()) {
      assert.equal(settled(result), 'ok');
      assert.deepEqual(f.connection(id), GONE);
      break;
    }
    rounds += 1;
    const label = `hold at check ${n}`;
    const during = f.connection(id);
    assertNoMismatch(during, label);
    if (during.row !== null) assertStopped(result, during, full, label);
    else assert.equal(settled(result), 'ok', `${label}: the deletion stands`);
    await f.release();
    const after = f.connection(id);
    if (during.row !== null) {
      assert.deepEqual(after, during, `released after ${label}`);
      continue;
    }
    assert.deepEqual({ ...after, name: null, icon: false }, GONE, label);
    if (after.name !== null || after.icon) leftovers += 1;
    await f.invoke('maker:provider:custom:create', connection({ id, name: 'Fresh', runtimes: {
      codex: { ...connection().runtimes.codex, headers: undefined },
    } }));
    assert.deepEqual(f.connection(id), { ...GONE, row: 'Fresh' }, label);
  }
  assert.ok(rounds >= 10, 'holds landed between every cleanup step');
  assert.ok(leftovers > 0, 'a hold stopped the cleanup after the row commit');
}

export async function runRestartSweep(
  subtest: TestContext,
  kind: 'create' | 'update' | 'delete',
  start = 1,
  stride = 1,
): Promise<void> {
  const f = await createFixture(subtest);
  await f.invoke('maker:provider:custom:create', connection({ id: 'fx-keep', name: 'Kept' }), { codex: KEY_1 });
  let orphans = 0;
  for (let n = start; ; n += stride) {
    const id = `fx-r${kind[0]}${n}`;
    if (kind === 'update') await f.invoke('maker:provider:custom:create', connection({ id, name: 'Old' }), { codex: KEY_1 });
    if (kind === 'delete') await seedForDelete(f, id);
    const reached = f.holdAtAdmission(n);
    const call = kind === 'create' ? f.invoke('maker:provider:custom:create', connection({ id, name: 'New' }), { codex: KEY_2 })
      : kind === 'update' ? f.invoke('maker:provider:custom:update', renamed(id), { codex: KEY_2 })
        : f.invoke('maker:provider:custom:delete', id);
    await call.catch(() => undefined);
    if (!reached()) break;
    f.restart();
    const label = `${kind} restarted after check ${n}`;
    const during = f.connection(id);
    assertNoMismatch(during, label);
    if (during.row === null && f.files().some(([name]) => name.includes(`_${id}_`))) orphans += 1;
    await f.release();
    const after = f.connection(id);
    assertNoMismatch(after, label);
    if (after.row !== null) {
      assert.deepEqual(after, during, `${label}: nothing follows`);
      continue;
    }
    assert.equal(f.files().some(([name]) => name.includes(`_${id}_`)), false, label);
    await f.invoke('maker:provider:custom:create', connection({ id, name: 'Fresh', runtimes: {
      codex: { ...connection().runtimes.codex, headers: undefined },
    } }));
    assert.deepEqual(f.connection(id), { ...GONE, row: 'Fresh' }, label);
  }
  if (kind === 'create') assert.ok(orphans > 0, 'a create stopped before its row left credentials for the sweep');
  assert.deepEqual(credentialsOf(f.connection('fx-keep')), { row: 'Kept', key: KEY_1, header: HEADER_1 });
}

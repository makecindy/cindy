/*
 * Production IPC proxy -> loopback server -> owner-scoped provider configuration
 * -> the real encrypted credential store. Controlled synchronous faults separate
 * admission from encryption, publication, and deletion. The fixture uses a
 * synthetic codec key and a temporary profile. Tier: integration, no UI.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { IpcHandler, IpcHandlerRegistry } from '../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import type { ProviderSecretId } from '../../../desktop/src/shared/providerSecrets.js';
import { findHostIpcEntry, HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { claimProxiedChannels } from '../../../desktop/src/main/host-delegation.ts';
import {
  registerBuiltinApiKeyCall, registerPrivateCloudManagementCall,
} from '../../../desktop/src/main/host-settings/managementCalls.ts';
import type { ManagementCaller, ManagementExecution } from '../../../desktop/src/main/host-settings/management.js';
import { listProviderManagement } from '../../../desktop/src/main/host-settings/managementProviders.ts';
import {
  builtinApiKeyHas, builtinApiKeyRemove, builtinApiKeyStore, type BuiltinApiKeyBridgeDeps,
} from '../../../desktop/src/main/secrets/builtinApiKeyBridge.ts';
import { beginAppSessionBoundary, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath, dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { providerSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createCredentialStore, createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostReplyScopes } from '../assembly/manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import {
  BUILTIN_API_KEY_SILENT_CHANNELS, builtinApiKeyIpcBindings, builtinApiKeyWriteBindings,
} from './builtin-api-key.ts';

const ownerA = 'fixture-a';
const ownerB = 'fixture-b';
const synthetic = 'invalid-fixture-only';
const has = 'builtin-api-key-has';
const store = 'builtin-api-key-store';
const remove = 'builtin-api-key-remove';
const slot = (owner: string, id: ProviderSecretId = 'gemini') => 'owner_' + dataOwnerStorageKey(owner) + '_' + providerSecretStorageKey(id);
const fingerprint = (profile: string) => fs.readdirSync(profile, { recursive: true }).map(String).sort().map(file => {
  const full = path.join(profile, file);
  const stat = fs.lstatSync(full);
  return [file, stat.isFile() ? createHash('sha256').update(fs.readFileSync(full)).digest('hex') : null];
});

function pausePoint() {
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    resume: () => resume.resolve(),
    pause: () => { reached.resolve(); return resume.promise; },
  };
}

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-api-key-write-'));
  cleanup.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: ownerA });
  const client = {} as DbClient;
  setCurrentDbClient(client, ownerA);
  cleanup.after(() => {
    clearCurrentDbClient();
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const key = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(Buffer.alloc(16, 3)) });
  let onEncrypt: (() => void) | undefined;
  let onRemove: (() => void) | undefined;
  const credentialOptions = {
    userDataDir: profile, platform: 'linux',
    codec: { encrypt(value: string) { onEncrypt?.(); return key.encrypt(value); }, decrypt: key.decrypt },
  };
  const credentials = await createCredentialStore(credentialOptions);
  const config = createHostProviderConfig({
    profileDir: profile, ownerId: ownerA,
    credentials: {
      ...credentials,
      remove(physical, guard) {
        return credentials.remove(physical, () => { onRemove?.(); guard?.(); });
      },
    },
    openExternal: async () => assert.fail('credential write opened a browser'),
  });
  cleanup.after(() => config.close());
  const events: unknown[] = [];
  let held = false;
  let generation = 0;
  const auth = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  let window = auth();
  const admission = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => generation,
    assertWritable() { if (held) throw holdError('Fixture hold'); },
  };
  const routeLogs: unknown[] = [];
  let pauseReply: (() => Promise<void>) | undefined;
  const instanceId = 'fixture-credential-write';
  const token = 'fixture-loopback-token';
  const route = createHostIpcRoute({
    ...admission, instanceId, entries: HOST_IPC_FAMILIES['builtin-api-key'],
    // The ctx main.ts builds also forwards the route's hold admission.
    captureReplyScope: createHostReplyScopes(testAssemblyContext({ assertWritable: admission.assertWritable })),
    bindings: {
      ...builtinApiKeyIpcBindings({ getBuiltinApiKeyPresence: () => config.hasBuiltinApiKey }),
      ...builtinApiKeyWriteBindings({
        ...admission, getBuiltinApiKeyWriter: id => config.builtinApiKeyWriter(id),
        onBuiltinApiKeyChanged: owner => events.push(owner),
      }),
    },
    silentChannels: BUILTIN_API_KEY_SILENT_CHANNELS,
    log: event => routeLogs.push(event),
  });
  const server = createHostServer({
    token, instanceId, isOwnerReady: () => true, probe: () => ({}),
    ipcRoute: {
      ...route,
      async handle(request: Parameters<typeof route.handle>[0]) {
        const result = await route.handle(request);
        const pause = pauseReply;
        pauseReply = undefined;
        if (pause) await pause();
        return result;
      },
    },
    webAuth: createWebAuth(), events: createEventHub(), getAuthState: auth,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.after(() => { server.close(); server.closeAllConnections(); });
  const replies: [number, { error: { code: string } }][] = [];
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, instanceId, token, readOwner: () => window,
    applyAuthState: value => { window = value as ReturnType<typeof auth>; },
    fetch: async (url, init) => {
      const reply = await fetch(url, init);
      if ((url as string).includes('builtin-api-key-')) replies.push([reply.status, await reply.clone().json()]);
      return reply;
    },
  });
  return {
    profile, events, routeLogs, replies, credentials, proxy,
    call: (channel: string, ...args: unknown[]) => proxy.invoke(findHostIpcEntry(channel)!, args),
    hold(value: boolean) { held = value; generation++; },
    switchOwner() { configureHostOwner({ userDataDir: profile, ownerId: ownerB }); setCurrentDbClient({} as DbClient, ownerB); },
    replaceDb() { setCurrentDbClient(client, ownerA); },
    beforeEncrypt(fn: () => void) { onEncrypt = fn; },
    beforeRemove(fn: () => void) { onRemove = fn; },
    pauseNextReply() {
      const point = pausePoint();
      pauseReply = point.pause;
      return point;
    },
  };
}

test('builtin credential writes are encrypted, owner scoped, and refresh only after the commit', async t => {
  const f = await fixture(t);
  const stamp = getActiveDataOwnerPushStamp();
  f.credentials.write(slot(ownerB), 'other-fake-value');
  await f.call(store, 'openai-images', ' ' + synthetic + ' ');
  assert.equal(f.credentials.read(slot(ownerA, 'openai-images')), synthetic);
  const file = path.join(f.profile, 'safe-storage', slot(ownerA, 'openai-images') + '.enc');
  assert.equal(fs.readFileSync(file, 'utf8').includes(synthetic), false);
  const presentation = JSON.parse(fs.readFileSync(ownerScopedPath(f.profile, ownerA, 'local-codex-provider-prefs.json'), 'utf8'));
  assert.equal(presentation.removed, false);
  await f.call(remove, 'openai-images', stamp);
  assert.equal(f.credentials.read(slot(ownerA, 'openai-images')), null);
  assert.equal(f.credentials.read(slot(ownerB)), 'other-fake-value');
  assert.deepEqual(f.events, [stamp, stamp]);
  assert.deepEqual(f.routeLogs, []);
  assert.equal(JSON.stringify(f.replies).includes(synthetic), false);
});

test('hold and illegal slots reject both channels without changing the profile', async t => {
  const f = await fixture(t);
  f.credentials.write(slot(ownerA), 'saved-fake-value');
  const before = fingerprint(f.profile);
  await assert.rejects(f.call(store, 'xd', synthetic), { code: 'INVALID_PARAMS' });
  await assert.rejects(f.call(remove, 'xd'), { code: 'INVALID_PARAMS' });
  await assert.rejects(f.call(remove, 'gemini', { dataOwnerId: ownerB, ownerGeneration: 1 }), { code: 'OWNER_CHANGED' });
  f.hold(true);
  await assert.rejects(f.call(store, 'gemini', synthetic));
  await assert.rejects(f.call(remove, 'gemini'));
  assert.deepEqual(fingerprint(f.profile), before);
  assert.deepEqual(f.events, []);
});

for (const boundary of ['hold', 'hold-cycle', 'owner', 'database']) {
  test('encrypted write refuses the ' + boundary + ' boundary before publishing', async t => {
    const f = await fixture(t);
    f.credentials.write(slot(ownerA), 'previous-fake-value');
    f.credentials.write(slot(ownerB), 'other-fake-value');
    const before = fingerprint(f.profile);
    // Exercise the guard after codec work and before the first profile mutation.
    f.beforeEncrypt(() => {
      if (boundary === 'hold') f.hold(true);
      if (boundary === 'hold-cycle') { f.hold(true); f.hold(false); }
      if (boundary === 'owner') f.switchOwner();
      if (boundary === 'database') f.replaceDb();
    });
    await assert.rejects(f.call(store, 'gemini', synthetic));
    assert.deepEqual(fingerprint(f.profile), before);
    assert.deepEqual(f.events, []);
    if (boundary === 'owner' || boundary === 'database') assert.equal(f.replies.at(-1)![0], 409);
  });
}

test('store verifies the captured scope once more before replacing the final file', async t => {
  const f = await fixture(t);
  f.credentials.write(slot(ownerA), 'previous-fake-value');
  const before = fingerprint(f.profile);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (...[file, ...args]: Parameters<typeof fs.writeFileSync>) => {
    const receipt = write(file, ...args);
    if (typeof file === 'string' && file.includes('.enc.tmp-')) f.replaceDb();
    return receipt;
  });
  await assert.rejects(f.call(store, 'gemini', synthetic), { code: 'OWNER_CHANGED' });
  assert.deepEqual(fingerprint(f.profile), before);
});

test('remove checks the DB before unlink', async t => {
  const f = await fixture(t);
  f.credentials.write(slot(ownerA), 'previous-fake-value');
  f.credentials.write(slot(ownerB), 'other-fake-value');
  f.beforeRemove(() => f.replaceDb());
  const before = fingerprint(f.profile);
  await assert.rejects(f.call(remove, 'gemini'), { code: 'OWNER_CHANGED' });
  assert.deepEqual(fingerprint(f.profile), before);
});

test('remove checks owner again after unlink before reporting a change', async t => {
  const f = await fixture(t);
  f.credentials.write(slot(ownerA), 'previous-fake-value');
  f.credentials.write(slot(ownerB), 'other-fake-value');
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file: Parameters<typeof fs.unlinkSync>[0]) => {
    unlink(file);
    if (typeof file === 'string' && file.endsWith(slot(ownerA) + '.enc')) f.switchOwner();
  });
  await assert.rejects(f.call(remove, 'gemini'), { code: 'OWNER_CHANGED' });
  assert.equal(f.credentials.read(slot(ownerA)), null);
  assert.equal(f.credentials.read(slot(ownerB)), 'other-fake-value');
  assert.deepEqual(f.events, []);
  assert.equal(fs.existsSync(ownerScopedPath(f.profile, ownerB, 'local-codex-provider-prefs.json')), false);
});

for (const channel of [store, remove]) {
  // The credential is committed before the presentation lock: a hold that begins (remove) or runs a
  // full cycle (store) while that lock waits only skips the best-effort presentation write.
  // Minimal failure: a hold check after the commit refuses the receipt (409) and drops the refresh.
  test(`${channel} delivers a committed write when hold changes during the presentation lock`, async t => {
    const f = await fixture(t);
    if (channel === remove) f.credentials.write(slot(ownerA), synthetic);
    const presentation = ownerScopedPath(f.profile, ownerA, 'local-codex-provider-prefs.json');
    const point = pausePoint();
    const open = fsp.open;
    t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
      if (args[0] === `${presentation}.lock` && args[1] === 'wx') await point.pause();
      return open(...args);
    });
    const input = channel === store ? ['gemini', synthetic] : ['gemini'];
    const settled = f.call(channel, ...input).then(() => 'delivered', error => (error as { code?: string }).code);
    try {
      await Promise.race([point.reached, settled.then(() => assert.fail('replied before reaching the presentation lock'))]);
      assert.equal(f.credentials.read(slot(ownerA)), channel === store ? synthetic : null);
      f.hold(true);
      if (channel === store) f.hold(false);
    } finally {
      point.resume();
    }
    assert.equal(await settled, 'delivered');
    assert.equal(f.replies.at(-1)?.[0], 200);
    assert.equal(f.credentials.read(slot(ownerA)), channel === store ? synthetic : null);
    assert.equal(f.events.length, 1, 'the change is published once');
    assert.equal(fs.existsSync(presentation), false, 'the presentation write keeps its own hold guard');
    assert.equal(fs.existsSync(`${presentation}.lock`), false);
    assert.deepEqual(f.routeLogs, []);
  });

  // The receipt still checks the owner: a same-owner generation change or a pending account
  // boundary while the presentation lock waits refuses the receipt and the refresh, though the
  // credential is already committed. Minimal failure: the receipt keeps only the database check.
  for (const boundary of ['owner generation', 'account boundary'] as const) {
    test(`${channel} refuses its receipt when the ${boundary} changes during the presentation lock`, async t => {
      const f = await fixture(t);
      if (channel === remove) f.credentials.write(slot(ownerA), synthetic);
      const presentation = ownerScopedPath(f.profile, ownerA, 'local-codex-provider-prefs.json');
      const point = pausePoint();
      const open = fsp.open;
      t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
        if (args[0] === `${presentation}.lock` && args[1] === 'wx') await point.pause();
        return open(...args);
      });
      const input = channel === store ? ['gemini', synthetic] : ['gemini'];
      const settled = f.call(channel, ...input).then(() => 'delivered', error => (error as { code?: string }).code);
      let release: unknown;
      try {
        await Promise.race([point.reached, settled.then(() => assert.fail('replied before reaching the presentation lock'))]);
        release = boundary === 'owner generation'
          ? configureHostOwner({ userDataDir: f.profile, ownerId: ownerA })
          : beginAppSessionBoundary();
      } finally {
        point.resume();
      }
      try {
        assert.equal(await settled, 'OWNER_CHANGED');
        assert.equal(f.credentials.read(slot(ownerA)), channel === store ? synthetic : null);
        assert.deepEqual(f.events, [], 'no refresh for an owner the window no longer has');
      } finally {
        if (typeof release === 'function') release();
      }
    });
  }

  // A full hold cycle after the temporary ciphertext is written but before it replaces the file (store),
  // or before the unlink (remove), still refuses the write: nothing changes and nothing is published.
  test(`${channel} refuses a hold cycle right before its commit`, async t => {
    const f = await fixture(t);
    f.credentials.write(slot(ownerA), 'existing-fixture');
    const before = fingerprint(f.profile);
    let cycled = false;
    const cycle = () => { cycled = true; f.hold(true); f.hold(false); };
    if (channel === remove) f.beforeRemove(cycle);
    else {
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', (...[file, ...args]: Parameters<typeof fs.writeFileSync>) => {
        const receipt = write(file, ...args);
        if (typeof file === 'string' && file.includes('.enc.tmp-')) cycle();
        return receipt;
      });
    }
    const input = channel === store ? ['gemini', synthetic] : ['gemini'];
    await assert.rejects(f.call(channel, ...input), { code: 'PRECONDITION_FAILED' });
    assert.equal(cycled, true);
    assert.deepEqual(fingerprint(f.profile), before);
    assert.deepEqual(f.events, []);
  });

  // The hold blocks new writes before their commit; it does not take back a committed receipt.
  // Minimal failure: the reply scope also captures the hold generation (the 409 this replaced).
  for (const boundary of ['hold', 'hold cycle', 'database'] as const) {
    test(`${channel} answers a ${boundary} that begins after the commit and before HTTP sends the reply`, async t => {
      const f = await fixture(t);
      if (channel === remove) f.credentials.write(slot(ownerA), synthetic);
      const point = f.pauseNextReply();
      const input = channel === store ? ['gemini', synthetic] : ['gemini'];
      const result = f.call(channel, ...input);
      const settled = result.then(() => 'delivered', error => (error as { code?: string }).code);
      try {
        await Promise.race([point.reached, settled.then(() => assert.fail('replied before reaching HTTP'))]);
        if (boundary === 'database') f.replaceDb(); else f.hold(true);
        if (boundary === 'hold cycle') f.hold(false);
      } finally {
        point.resume();
      }
      assert.equal(await settled, boundary === 'database' ? 'OWNER_CHANGED' : 'delivered');
      assert.equal(f.replies.at(-1)?.[0], boundary === 'database' ? 409 : 200);
      assert.equal(f.credentials.read(slot(ownerA)), channel === store ? synthetic : null);
      assert.equal(f.events.length, 1, 'the change is published once, at the commit');
      if (boundary === 'hold') await assert.rejects(f.call(channel, ...input));
      assert.equal(f.events.length, 1);
      assert.deepEqual(f.routeLogs, []);
    });
  }
}

test('credential storage failures never disclose their contents through IPC or route logs', async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  f.beforeEncrypt(() => { throw new Error('private synthetic diagnostic ' + synthetic); });
  await assert.rejects(f.call(store, 'gemini', synthetic), { code: 'INTERNAL' });
  assert.equal(JSON.stringify(f.replies).includes(synthetic), false);
  assert.deepEqual(f.routeLogs, []);
  assert.deepEqual(f.events, []);
  assert.deepEqual(fingerprint(f.profile), before);
});

test('hold during encryption leaves a previously absent safe-storage directory absent', async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  f.beforeEncrypt(() => f.hold(true));
  await assert.rejects(f.call(store, 'gemini', synthetic));
  assert.deepEqual(fingerprint(f.profile), before);
  assert.equal(fs.existsSync(path.join(f.profile, 'safe-storage')), false);
});


// A completed Host mutation must be confirmed by that same store, even if a
// stale local key would give the opposite answer. Exercise the real management
// action and registration rather than replacing its write/verification calls.
for (const mode of ['client', 'embedded']) {
  test(`management credential actions confirm the ${mode} store after writing`, async t => {
    const f = await fixture(t);
    const local = new Map();
    const localCalls = { has: 0, set: 0, remove: 0 };
    const localDeps: BuiltinApiKeyBridgeDeps = {
      store: {
        has(id) { localCalls.has++; return local.has(id); },
        set(id, value) { localCalls.set++; local.set(id, value); return true; },
        remove(id) { localCalls.remove++; local.delete(id); return { success: true }; },
      },
      onKeyChanged() {},
      logError: () => assert.fail('unexpected local storage error'),
    };
    const handlers = new Map<string, IpcHandler>();
    const ipcMain: IpcHandlerRegistry & { removeHandler(name: string): void } = {
      handle: (channel, handler) => handlers.set(channel, handler),
      removeHandler: channel => handlers.delete(channel),
    };
    const proxy = mode === 'client' ? f.proxy : undefined;
    const fromWindow = { sender: new EventEmitter() };
    if (proxy) {
      const routed = registerHostIpcProxies({
        ipcMain: ipcMain as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'], proxy, entries: HOST_IPC_FAMILIES['builtin-api-key'],
        admit: {
          'trusted-app-renderer': event => assert.equal(event, fromWindow),
          'trusted-main-shell-renderer': () => assert.fail('unexpected main shell IPC'),
        },
      });
      claimProxiedChannels(ipcMain, () => {}, routed);
    }
    registerBuiltinApiKeyCall(ipcMain, has, (_event, id) => builtinApiKeyHas(localDeps, id), proxy);
    registerBuiltinApiKeyCall(ipcMain, store, (_event, id, value) => builtinApiKeyStore(localDeps, id, value), proxy);
    registerBuiltinApiKeyCall(ipcMain, remove, (_event, id) => builtinApiKeyRemove(localDeps, id), proxy);
    registerPrivateCloudManagementCall('maker:provider:list', () => ({ providers: [] }));
    registerPrivateCloudManagementCall('maker:provider:presets', () => ({ presets: [] }));
    const execution = { signal: new AbortController().signal, assertCurrent() {} } as ManagementCaller & ManagementExecution;
    const gemini = async () => (await listProviderManagement(execution)).find(item => item.id === 'builtin-key:gemini')!;

    const disconnected = await gemini();
    assert.equal(disconnected.status, 'disconnected');
    await disconnected.actions.find(action => action.intent === 'connect')!.run({ apiKey: synthetic }, execution);
    if (proxy) {
      assert.equal(f.credentials.read(slot(ownerA)), synthetic);
      assert.equal(local.has('gemini'), false);
      // A stale local presence would also return the wrong answer after the deletion.
      local.set('gemini', 'stale-fixture-value');
    }

    const connected = await gemini();
    assert.equal(connected.status, 'connected');
    await connected.actions.find(action => action.intent === 'disconnect')!.run({}, execution);
    assert.equal((await gemini()).status, 'disconnected');
    assert.equal(await handlers.get(has)!(fromWindow, 'gemini'), false);
    if (proxy) {
      assert.equal(f.credentials.read(slot(ownerA)), null);
      assert.equal(local.get('gemini'), 'stale-fixture-value');
      assert.deepEqual(localCalls, { has: 0, set: 0, remove: 0 });
      assert.equal(f.events.length, 2);
      assert.ok(f.replies.every(([status]) => status === 200));
    } else {
      assert.equal(local.has('gemini'), false);
      assert.equal(localCalls.set, 1);
      assert.equal(localCalls.remove, 1);
      assert.ok(localCalls.has > 0);
      assert.deepEqual(f.replies, []);
    }
  });
}

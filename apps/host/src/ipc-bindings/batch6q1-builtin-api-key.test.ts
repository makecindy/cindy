/*
 * Production path: window IPC proxy -> loopback Host route -> credential binding
 * -> the owner-bound provider config and encrypted credential reader.
 * Minimal regression inputs: a builtin key, an unrelated secret slot, and a
 * retired DB snapshot. These distinguish read-through from a constant answer,
 * a broad secret oracle, and a stale owner's presence bit.
 * Tier: in-process integration with a temporary profile and a synthetic key.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { IpcHandler, IpcHandlerRegistry } from '../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import type { ProviderSecretId } from '../../../desktop/src/shared/providerSecrets.js';
import { findHostIpcEntry, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.ts';
import {
  callCloudManagement, isCloudManagementInvocation, registerBuiltinApiKeyCall,
} from '../../../desktop/src/main/host-settings/managementCalls.ts';
import { beginAppSessionBoundary, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { providerSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostProviderConfig } from '../agent/provider-config.ts';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { createHostReplyScopes } from '../assembly/manifest.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import {
  BUILTIN_API_KEY_SILENT_CHANNELS, builtinApiKeyIpcBindings,
} from './builtin-api-key.ts';

const channel = 'builtin-api-key-has';
const owner = 'synthetic-owner-a';
const syntheticSecret = 'opaque-fixture-value';
const physicalKey = (id: ProviderSecretId, userId = owner) => 'owner_' + dataOwnerStorageKey(userId) + '_' + providerSecretStorageKey(id);

function fingerprint(dir: string) {
  return fs.readdirSync(dir, { recursive: true }).map(String).sort().map(file => {
    const absolute = path.join(dir, file);
    const stat = fs.lstatSync(absolute);
    return [file, stat.mtimeMs, stat.isFile() ? createHash('sha256').update(fs.readFileSync(absolute)).digest('hex') : null];
  });
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-builtin-api-key-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  const client = {} as DbClient;
  setCurrentDbClient(client, owner);
  t.after(() => {
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile, keyPromise: Promise.resolve(Buffer.alloc(16, 7)),
  });
  // A non-builtin credential exists for A, and the absent builtin slot exists for B.
  credentials.write(physicalKey('gemini'), syntheticSecret);
  credentials.write(physicalKey('xd'), syntheticSecret);
  credentials.write(physicalKey('openai-images', 'synthetic-owner-b'), syntheticSecret);
  const reads: string[] = [];
  let onRead: (() => void) | undefined;
  let routeOwnerId: string | undefined;
  let pauseReply: (() => Promise<void>) | undefined;
  const readOwnerStamp = () => {
    const stamp = getActiveDataOwnerPushStamp();
    return routeOwnerId === undefined ? stamp : { ...stamp, dataOwnerId: routeOwnerId };
  };
  const config = createHostProviderConfig({
    profileDir: profile, ownerId: owner,
    credentials: {
      ...credentials,
      read(key) {
        reads.push(key);
        onRead?.();
        return credentials.read(key);
      },
      write: () => assert.fail('presence wrote a credential'),
      remove: () => assert.fail('presence removed a credential'),
    },
    openExternal: async () => assert.fail('presence opened a browser'),
    isProfileHeld: () => true,
  });
  t.after(() => config.close());

  const entry = findHostIpcEntry(channel)!;
  const instanceId = 'credential-presence-fixture';
  const logs: unknown[] = [];
  const route = createHostIpcRoute({
    instanceId, entries: [entry], silentChannels: BUILTIN_API_KEY_SILENT_CHANNELS,
    captureReplyScope: createHostReplyScopes(testAssemblyContext()),
    bindings: builtinApiKeyIpcBindings({ getBuiltinApiKeyPresence: () => config.hasBuiltinApiKey }),
    assertWritable: () => { throw holdError('Fixture profile is held'); },
    readOwnerStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    log: event => logs.push(event),
  });
  const token = 'synthetic-loopback-token';
  const auth = () => ({ ...readOwnerStamp(), canEnterApp: true });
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
  t.after(() => { server.close(); server.closeAllConnections(); });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const replies: [number, { error: { code: string } }][] = [];
  let windowOwner = auth();
  const proxy = createHostIpcProxy({
    baseUrl, instanceId, token, readOwner: () => windowOwner, applyAuthState: state => { windowOwner = state as ReturnType<typeof auth>; },
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (url === baseUrl + hostIpcPath(channel)) replies.push([response.status, await response.clone().json()]);
      return response;
    },
  });
  return {
    profile, reads, logs, replies, credentials, client, entry, proxy,
    read: (id: string) => proxy.invoke(entry, [id]),
    onCredentialRead: (fn?: () => void) => { onRead = fn; },
    pauseNextReply() {
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      pauseReply = () => { reached.resolve(); return resume.promise; };
      return { reached: reached.promise, resume: () => resume.resolve() };
    },
    changeRouteOwner: () => { routeOwnerId = 'synthetic-owner-b'; },
  };
}

test('held provider credential presence returns only an allowlisted owner boolean and never writes', async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  assert.equal(await f.read('gemini'), true);
  assert.equal(await f.read('openai-images'), false);
  assert.equal(await f.read('xd'), false);
  assert.deepEqual(f.reads, [physicalKey('gemini'), physicalKey('openai-images')]);
  assert.deepEqual(f.replies, [[200, { ok: true, result: true }], [200, { ok: true, result: false }], [200, { ok: true, result: false }]]);
  assert.deepEqual(f.logs, []);
  assert.deepEqual(fingerprint(f.profile), before);
});

test('an unreadable builtin credential fails closed without disclosing storage details', async t => {
  const f = await fixture(t);
  f.onCredentialRead(() => { throw new Error('private-storage-detail ' + syntheticSecret); });
  const before = fingerprint(f.profile);
  assert.equal(await f.read('gemini'), false);
  assert.deepEqual(f.replies, [[200, { ok: true, result: false }]]);
  assert.deepEqual(f.logs, []);
  assert.deepEqual(fingerprint(f.profile), before);
});

test('provider credential presence rejects a replaced DB or changed owner before replying', async t => {
  const f = await fixture(t);
  const before = fingerprint(f.profile);
  f.onCredentialRead(() => setCurrentDbClient(f.client, owner));
  await assert.rejects(f.read('gemini'), { code: 'OWNER_CHANGED' });
  assert.equal(f.replies.at(-1)![0], 409);
  assert.equal(f.replies.at(-1)![1].error.code, 'OWNER_CHANGED');
  f.onCredentialRead(undefined);
  // The config captured the old snapshot, so this lookup cannot read the slot again.
  await assert.rejects(f.read('gemini'), { code: 'OWNER_CHANGED' });
  assert.deepEqual(f.reads, [physicalKey('gemini')]);
  assert.equal(f.replies.at(-1)![1].error.code, 'OWNER_CHANGED');
  configureHostOwner({ userDataDir: f.profile, ownerId: 'synthetic-owner-b' });
  await assert.rejects(f.read('gemini'), { code: 'OWNER_CHANGED' });
  assert.equal(f.replies.at(-1)![0], 409);
  assert.equal(f.replies.at(-1)![1].error.code, 'owner_scope_changed');
  assert.deepEqual(fingerprint(f.profile), before);
});


const replyBoundaries: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => void | (() => void)> = {
  'owner only': (f) => f.changeRouteOwner(),
  'owner generation only': (f) => configureHostOwner({ userDataDir: f.profile, ownerId: owner }),
  'pending account boundary': () => beginAppSessionBoundary(),
  'same-owner DB swap': (f) => setCurrentDbClient(f.client, owner),
};

for (const [boundary, change] of Object.entries(replyBoundaries)) {
  test('credential presence discards the reply after a late ' + boundary, async t => {
    const f = await fixture(t);
    const before = fingerprint(f.profile);
    // Suspend the wrapper after the route accepted the result, before HTTP writes it.
    const reply = f.pauseNextReply();
    const rejected = assert.rejects(f.read('gemini'), { code: 'OWNER_CHANGED' });
    let release: void | (() => void) = undefined;
    try {
      await Promise.race([reply.reached, rejected]);
      release = change(f);
      reply.resume();
      await rejected;
      assert.deepEqual(f.replies.at(-1), [409, {
        ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' },
      }]);
      assert.deepEqual(f.reads, [physicalKey('gemini')]);
      assert.deepEqual(f.logs, []);
      assert.deepEqual(fingerprint(f.profile), before);
    } finally {
      reply.resume();
      if (typeof release === 'function') release();
    }
  });
}

function managementExecution() {
  const abort = new AbortController();
  let valid = true;
  return {
    abort,
    retire: () => { valid = false; },
    scope: {
      signal: abort.signal,
      assertCurrent() {
        if (!valid) throw new Error('management execution retired');
      },
      onCancel() {},
      prompt() {},
    },
  };
}

test('client window and authorized management both read Host credentials with no local lookup', async t => {
  const f = await fixture(t);
  const handlers = new Map<string, IpcHandler>();
  const ipcMain: IpcHandlerRegistry & { removeHandler(name: string): void } = {
    handle: (name, handler) => handlers.set(name, handler),
    removeHandler: name => handlers.delete(name),
  };
  const fromWindow = { sender: new EventEmitter() };
  let localReads = 0;
  registerHostIpcProxies({
    ipcMain: ipcMain as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'], proxy: f.proxy, entries: [f.entry],
    admit: {
      'trusted-app-renderer': event => assert.equal(event, fromWindow),
      'trusted-main-shell-renderer': () => assert.fail('unexpected main shell IPC'),
    },
  });
  registerBuiltinApiKeyCall(ipcMain, channel, () => { localReads++; return false; }, f.proxy);
  const management = managementExecution();
  assert.equal(await handlers.get(channel)!(fromWindow, 'gemini'), true);
  assert.equal(await callCloudManagement(channel, ['gemini'], management.scope), true);
  assert.equal(localReads, 0);
  assert.deepEqual(f.reads, [physicalKey('gemini'), physicalKey('gemini')]);

  const before = f.replies.length;
  management.abort.abort(new Error('management execution cancelled'));
  await assert.rejects(callCloudManagement(channel, ['gemini'], management.scope), /management execution cancelled/);
  assert.equal(f.replies.length, before);

  const next = managementExecution();
  f.onCredentialRead(next.retire);
  await assert.rejects(callCloudManagement(channel, ['gemini'], next.scope), /management execution retired/);
  assert.equal(f.replies.length, before + 1);
});

test('embedded window and authorized management retain the local credential lookup', async () => {
  const handlers = new Map<string, IpcHandler>();
  const fromWindow = {};
  let localReads = 0;
  registerBuiltinApiKeyCall({ handle: (name, handler) => handlers.set(name, handler) }, channel, event => {
    if (!isCloudManagementInvocation(event)) assert.equal(event, fromWindow);
    localReads++;
    return true;
  });
  assert.equal(await handlers.get(channel)!(fromWindow, 'gemini'), true);
  assert.equal(await callCloudManagement(channel, ['gemini'], managementExecution().scope), true);
  assert.equal(localReads, 2);
});

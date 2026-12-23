import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_FAMILIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { assembleHostFamilies, createHostNativeOwnerEvents, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { createEventHub } from '../events.mjs';
import { createHostServer } from '../server.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { CHAT_EMBEDDING_CHANGED, makerChatEmbeddingIpcBindings } from './maker-chat-embedding.js';
import type { HostIpcHandlerContext } from './index.js';

const OWNER = 'fixture-chat-embedding-owner';
const token = 'fixture-token';
const instanceId = 'fixture-host';
const GET = 'maker:chat-embedding:get';
const SET = 'maker:chat-embedding:set';
const RESET = 'maker:chat-embedding:reset';
const SETTINGS = 'chat-embedding-settings.json';

async function fixture(context: TestContext, holdAt?: 'lock' | 'changed') {
  const t: TestContext = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4f3-10-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => { commitVolatileAppSession('signed-out'); });
  let held = false;
  let holdGeneration = 0;
  const ownerFile = path.join(root, 'owners', dataOwnerStorageKey(OWNER), SETTINGS);
  const hold = () => { held = true; holdGeneration++; };
  const { assertWritable } = createHostWriteAdmission(() => {
    if (!held && holdAt === 'lock' && fs.existsSync(ownerFile + '.lock')) hold();
    return held ? 'fixture hold' : null;
  }, () => false);
  const events = createEventHub();
  const pushes: Array<Record<string, unknown>> = [];
  events.subscribe((event: Record<string, unknown>) => {
    if (event.channel !== CHAT_EMBEDDING_CHANGED) return;
    pushes.push(event);
    if (holdAt === 'changed') hold();
  });
  const assembly = testAssemblyContext({
    profileDir: root, assertWritable, profileHoldGeneration: () => holdGeneration, eventHub: events,
    localDbAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      profileHoldGeneration: () => holdGeneration, assertWritable,
    },
    chatEmbedding: {
      userDataDir: () => root,
      context: () => ({ mode: 'cloud', isAuthenticated: true, userId: OWNER, membershipKind: 'org' }),
      logPersistError: () => undefined,
    },
  });
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly)['maker-chat-embedding'];
  assert.ok(bindings);
  const route = createSkillhubHostIpcRoute({
    instanceId, entries: HOST_IPC_FAMILIES['maker-chat-embedding'], bindings,
    readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable, captureReplyScope: createHostReplyScopes(assembly),
  });
  const server = createHostServer({
    token, instanceId, events, isOwnerReady: () => true, profileHold: () => (held ? 'fixture hold' : null),
    readOwnerStamp: getActiveDataOwnerPushStamp, readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    requiresNativeOwnerEvent: createHostNativeOwnerEvents(), ipcRoute: route,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, token, instanceId,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }), applyAuthState() {},
  });
  return {
    root, ownerFile, pushes,
    stamp: () => getActiveDataOwnerPushStamp(),
    call: (channel: string, args: unknown[]) => proxy.invoke(findHostIpcEntry(channel)!, args),
    hold,
    readOwnerFile: () => (fs.existsSync(ownerFile) ? JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as Record<string, unknown> : null),
  };
}

test('turning it off and restoring the default each persist to the owner profile and push one stamped change', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call(GET, []), { enabled: false, isCustomized: false, defaultEnabled: false, configuredEnabled: true, available: false });
  assert.deepEqual(await f.call(SET, [false, f.stamp()]), { enabled: false, isCustomized: true, defaultEnabled: false, configuredEnabled: false, available: false });
  assert.equal(f.readOwnerFile()?.enabled, false);
  assert.deepEqual(await f.call(RESET, [f.stamp()]), { enabled: false, isCustomized: false, defaultEnabled: false, configuredEnabled: true, available: false });
  assert.equal(f.readOwnerFile()?.enabled, undefined);
  assert.deepEqual(f.pushes.map(({ payload, ownerStamp }) => ({ payload, ownerStamp })),
    [{ payload: null, ownerStamp: f.stamp() }, { payload: null, ownerStamp: f.stamp() }]);
});

test('an upgraded account can read its saved preference and explicitly turn it off while the runtime is unavailable', async t => {
  const f = await fixture(t);
  fs.mkdirSync(path.dirname(f.ownerFile), { recursive: true });
  const original = JSON.stringify({ enabled: true });
  fs.writeFileSync(f.ownerFile, original);
  const inspect = () => f.call(GET, []);
  const wire = (configuredEnabled: boolean) => ({ enabled: false, isCustomized: true, defaultEnabled: false, configuredEnabled, available: false });
  assert.deepEqual(await inspect(), wire(true));
  assert.equal(fs.readFileSync(f.ownerFile, 'utf8'), original);
  assert.deepEqual(f.pushes, []);
  assert.deepEqual(await f.call(SET, [false, f.stamp()]), wire(false));
  assert.equal(f.readOwnerFile()?.enabled, false);
  assert.deepEqual(await inspect(), wire(false));
  assert.equal(f.pushes.length, 1);
});

test('turning it on is refused as unsupported while the Host has no embedder, with nothing written or pushed', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.call(SET, [true, f.stamp()]), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(fs.existsSync(f.ownerFile), false);
  assert.deepEqual(f.pushes, []);
});

test('a stale renderer stamp or a held profile is refused before any write while reads keep answering', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.call(SET, [false, { ...f.stamp(), ownerGeneration: f.stamp().ownerGeneration - 1 }]), { code: 'PRECONDITION_FAILED' });
  f.hold();
  await assert.rejects(f.call(SET, [false, f.stamp()]));
  await assert.rejects(f.call(RESET, [f.stamp()]));
  assert.deepEqual(await f.call(GET, []), { enabled: false, isCustomized: false, defaultEnabled: false, configuredEnabled: true, available: false });
  assert.equal(fs.existsSync(f.ownerFile), false);
  assert.deepEqual(f.pushes, []);
});

test('a hold before the locked commit refuses both writes, and a hold after commit preserves its receipt', { timeout: 8000 }, async t => {
  for (const channel of [SET, RESET]) {
    await t.test(channel, async t => {
      const f = await fixture(t, 'lock');
      fs.mkdirSync(path.dirname(f.ownerFile), { recursive: true });
      const before = JSON.stringify({ enabled: true });
      fs.writeFileSync(f.ownerFile, before);
      const args = channel === SET ? [false, f.stamp()] : [f.stamp()];
      await assert.rejects(f.call(channel, args), { code: 'PRECONDITION_FAILED' });
      assert.equal(fs.readFileSync(f.ownerFile, 'utf8'), before);
      assert.deepEqual(f.pushes, []);
    });
  }
  const f = await fixture(t, 'changed');
  assert.deepEqual(await f.call(SET, [false, f.stamp()]), { enabled: false, isCustomized: true, defaultEnabled: false, configuredEnabled: false, available: false });
  assert.equal(f.readOwnerFile()?.enabled, false);
  assert.equal(f.pushes.length, 1);
});

test('reset identifies only an unclaimed legacy opt-out and preserves the profile on refusal', { timeout: 8000 }, async t => {
  for (const [name, original, code] of [
    ['unclaimed opt-out', '{ "enabled": false }\n', 'CHAT_EMBEDDING_LEGACY_OPT_OUT_UNCLAIMED'],
    ['unreadable legacy setting', '{broken', 'INTERNAL'],
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t);
      const file = path.join(f.root, SETTINGS);
      fs.writeFileSync(file, original);
      const before = fs.readdirSync(f.root).sort();
      const settings = { enabled: false, isCustomized: true, defaultEnabled: false, configuredEnabled: false, available: false };
      assert.deepEqual(await f.call(GET, []), settings);
      await assert.rejects(f.call(RESET, [f.stamp()]), { code });
      assert.deepEqual(await f.call(GET, []), settings);
      assert.deepEqual(fs.readFileSync(file), Buffer.from(original));
      assert.deepEqual(fs.readdirSync(f.root).sort(), before);
      assert.equal(fs.existsSync(f.ownerFile), false);
      assert.deepEqual(f.pushes, []);
    });
  }
});

test('writes run one at a time and a write queued across an account switch is refused before it starts', { timeout: 8000 }, async () => {
  let owner = { dataOwnerId: OWNER, ownerGeneration: 1 };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const changed: unknown[] = [];
  const wire = (isCustomized: boolean) => ({ enabled: false, isCustomized, defaultEnabled: false });
  const bindings = makerChatEmbeddingIpcBindings({
    control: {
      get: () => wire(false),
      set: async () => { started.push('set'); await gate; return wire(true); },
      reset: async () => { started.push('reset'); return wire(false); },
    },
    admission: {
      readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable: () => undefined,
    },
    changed: stamp => { changed.push(stamp); },
  });
  const ctx = (stamp: typeof owner) => ({ owner: stamp, signal: new AbortController().signal }) as unknown as HostIpcHandlerContext;
  const cancelled = { ...ctx(owner), signal: AbortSignal.abort() };
  assert.throws(() => bindings[GET]!([], cancelled), { name: 'AbortError' });
  const first = bindings[SET]!([false, owner], ctx(owner)) as Promise<unknown>;
  const second = bindings[RESET]!([owner], ctx(owner)) as Promise<unknown>;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['set']);
  owner = { ...owner, ownerGeneration: 2 };
  release();
  assert.deepEqual(await first, wire(true));
  await assert.rejects(second, { code: 'OWNER_CHANGED' });
  assert.deepEqual(started, ['set']);
  assert.deepEqual(changed, [{ dataOwnerId: OWNER, ownerGeneration: 1 }]);
});

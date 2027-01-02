import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { promiseHooks } from 'node:v8';
import type { CustomProviderConfig, ProviderView } from '@cindy/model-providers';
import { PROVIDER_USE_HEADER_KEY, providerUseColumnKey } from '@cindy/model-providers/provider-use';
import { AccountPreferenceError } from '../../../desktop/src/main/account-preferences/accountPreferencesCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { MODEL_GROUP_SYNC_INDEX_KEY, modelGroupUnitKey, modelGroupUnitRef } from '../../../desktop/src/main/model-groups/modelGroupSyncDoc.js';
import { readStoredModelGroupsConfig, writeModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.js';
import { configureOwnerContext } from '../../../desktop/src/main/ownerContext.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostAccountPreferenceRequest, createHostProviderSync, createHostProviderUse } from './provider-sync.js';

const SWITCH = 'CINDY_PROVIDER_SYNC';
const ENDPOINT = 'https://chat.invalid';
const LIST = 'providers.index.v1';
const HOST = 'host-device';
const MINUTE = 60_000;
const SOON = 20_000;

function relay(id: string): { view: ProviderView; config: CustomProviderConfig } {
  return {
    view: { id, name: id, source: 'user', agents: ['codex'], auth: { method: 'apiKey' }, routing: {}, models: {}, connected: true } as unknown as ProviderView,
    config: { id, name: id, runtimes: { codex: { baseUrl: `https://${id}.example/v1`, models: [{ id: 'm-1', name: 'M 1' }] } } } as CustomProviderConfig,
  };
}

function profile(t: TestContext, switchedOn = true, awaitRecordingRuns = false) {
  const flip = (value: string | undefined) => {
    if (value === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = value;
  };
  const inherited = process.env[SWITCH];
  flip(switchedOn ? '1' : undefined);
  t.after(() => flip(inherited));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-provider-sync-'));
  const settle = async () => {
    for (let quiet = 0; quiet < 3;) {
      await new Promise(resolve => setImmediate(resolve));
      quiet = process.getActiveResourcesInfo().some(kind => /^(FSReq|FileHandle)/.test(kind)) ? 0 : quiet + 1;
    }
  };
  const stops: Array<() => void> = [];
  t.after(async () => {
    state.signedIn = false;
    for (const stop of stops) stop();
    await settle();
    fs.rmSync(root, { recursive: true, force: true });
  });
  configureUserDataDir(root);
  configureOwnerContext({
    read: () => ({ dataOwnerId: 'owner-a', generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => path.join(root, 'no-owner'),
  });
  const rows = new Map<string, { value: unknown; revision: number }>();
  const calls: string[] = [];
  const asked: string[] = [];
  const state = { online: true, signedIn: true, held: false };
  const facts = () => ({
    owner: 'cloud:owner-a:1', realm: 'cn', endpoint: ENDPOINT, signedIn: state.signedIn, deviceId: HOST, appVersion: '9.9.9',
  });
  const assertWritable = () => {
    if (state.held) throw new Error('profile is held');
  };
  const request: Parameters<typeof createHostProviderSync>[0]['request'] = async (
    baseUrl, route, _signal, method = 'GET', body, _actorId, assertCurrent,
  ) => {
    assertCurrent?.();
    calls.push(`${method} ${baseUrl}${route.split('?')[0]}`);
    if (method === 'GET') {
      const key = decodeURIComponent(route.slice(route.indexOf('key=') + 4));
      asked.push(`GET ${key}`);
      if (!state.online) throw new TypeError('fetch failed');
      const row = rows.get(key);
      return row ? [{ key, ...row }] : [];
    }
    const write = body as { key: string; expectedRevision: number; value: unknown };
    asked.push(`POST ${write.key}`);
    if (!state.online) throw new TypeError('fetch failed');
    const revision = rows.get(write.key)?.revision ?? 0;
    if (write.expectedRevision !== revision) throw new ChatResponseError('REVISION_CONFLICT', 409);
    rows.set(write.key, { value: write.value, revision: revision + 1 });
    return { key: write.key, revision: revision + 1 };
  };
  const host = () => createHostProviderSync({
    facts,
    request,
    assertWritable,
    log: { info() {}, warn() {} },
  });
  const local = {
    providers: [relay('relay')],
    looked: 0,
    named: 0,
    whileLooking: undefined as (() => void) | undefined,
    listeners: new Set<() => void>(),
    changed() {
      for (const listener of [...local.listeners]) listener();
    },
  };
  const warnings: string[] = [];
  const viewed = { changes: 0 };
  const recording = (sync = host(), keys?: Parameters<typeof createHostProviderUse>[0]['keys']) => {
    const use = createHostProviderUse({
      sync,
      facts,
      request,
      assertWritable,
      deviceName: () => {
        local.named += 1;
        return ' Studio ';
      },
      localProviders: {
        ready: () => !state.held,
        providers: async () => {
          local.looked += 1;
          local.whileLooking?.();
          return local.providers.map(provider => provider.view);
        },
        customConfigs: () => local.providers.map(provider => provider.config),
        pluginEngines: () => [],
        runLocation: () => undefined,
        remoteAllowed: () => true,
      },
      ...(keys ? { keys } : {}),
      onLocalChange(listener) {
        local.listeners.add(listener);
        return () => { local.listeners.delete(listener); };
      },
      onViewChanged() {
        viewed.changes += 1;
        local.changed();
      },
      log: { info() {}, warn(message) { warnings.push(message); } },
    });
    stops.push(() => use.stop());
    return { sync, use };
  };
  const listed = () => Object.values((rows.get(LIST)?.value as { entries?: Record<string, { name: string }> } | undefined)?.entries ?? {})
    .map(entry => entry.name).sort();
  const pass = async (ms: number, step = 40, waitForRuns = awaitRecordingRuns) => {
    for (let left = ms; left > 0; left -= step) {
      const runs: Promise<unknown>[] = [];
      const stop = waitForRuns ? promiseHooks.onInit(promise => { runs.push(promise); }) : undefined;
      try {
        t.mock.timers.tick(Math.min(left, step));
      } finally {
        stop?.();
      }
      if (runs.length) await Promise.all(runs);
      await settle();
    }
  };
  const until = async (done: () => boolean, within = 10 * MINUTE, waitForRuns = awaitRecordingRuns) => {
    for (let passed = 0; !done(); passed += 40) {
      assert.ok(passed < within, 'it did not get there');
      await pass(40, undefined, waitForRuns);
    }
  };
  const files = () => {
    const owners = path.join(root, 'owners');
    if (!fs.existsSync(owners)) return [];
    return fs.readdirSync(owners).flatMap((owner) => {
      const dir = path.join(owners, owner, 'provider-sync');
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
    });
  };
  return { root, rows, calls, asked, state, host, files, local, recording, warnings, viewed, listed, pass, until };
}

const addApi = { type: 'entry.add', entryKey: 'api', entry: { kind: 'api', name: 'API' } } as const;
const register = { type: 'device.register', deviceId: HOST, name: 'Host', platform: 'linux' } as const;

test('stays off until started, then saves through the chat server and keeps a waiting change across a restart', async t => {
  const p = profile(t);
  const first = p.host();
  assert.equal(first.snapshot().phase, 'off');
  assert.deepEqual(await first.submit(register), { status: 'rejected', reason: 'signed-out' });
  first.notifyPreferenceChanged(LIST);
  assert.deepEqual(p.calls, []);
  assert.deepEqual(p.files(), []);

  first.start();
  assert.deepEqual(await first.submit(register), { status: 'saved' });
  assert.ok(p.calls.length > 0 && p.calls.every(call => call === `GET ${ENDPOINT}/preferences` || call === `POST ${ENDPOINT}/preferences`));
  p.state.online = false;
  assert.deepEqual(await first.submit(addApi), { status: 'queued' });
  assert.equal(p.files().length, 1);
  first.stop();

  const second = p.host();
  second.start();
  await second.sync();
  assert.equal(second.snapshot().phase, 'ready');
  assert.equal(second.snapshot().fresh, false);
  assert.equal(second.snapshot().pending, 1);
  assert.deepEqual(second.snapshot().index.order, ['api']);
  assert.equal(p.rows.has(LIST), false);
  p.state.online = true;
  await second.sync();
  assert.equal(second.snapshot().pending, 0);
  assert.equal(second.snapshot().fresh, true);
  assert.deepEqual(Object.keys((p.rows.get(LIST)?.value as { entries: object }).entries), ['api']);

  p.state.signedIn = false;
  assert.equal(second.snapshot().phase, 'off');
  assert.deepEqual(second.snapshot().index.order, []);
});

test('does not write its file while the profile is held for the desktop', async t => {
  const p = profile(t);
  p.state.online = false;
  p.state.held = true;
  const sync = p.host();
  sync.start();
  assert.deepEqual(await sync.submit(addApi), { status: 'rejected', reason: 'storage-failed' });
  assert.equal(sync.snapshot().pending, 0);
  assert.deepEqual(p.files(), []);
  p.state.held = false;
  assert.deepEqual(await sync.submit(register), { status: 'queued' });
  assert.equal(p.files().length, 1);
  assert.equal(sync.snapshot().pending, 1);
});

test('asks the chat server the way the shared core expects', async () => {
  const seen: unknown[][] = [];
  let endpoint: string | null = ENDPOINT;
  let failure: Error | undefined;
  const request = createHostAccountPreferenceRequest({
    endpoint: () => endpoint,
    async request(...args) {
      seen.push(args);
      if (failure) throw failure;
      return { revision: 3 };
    },
  });
  const assertCurrent = () => undefined;
  assert.deepEqual(await request('/preferences', { method: 'POST', body: { key: 'k' }, assertCurrent }), { revision: 3 });
  const [baseUrl, route, signal, method, body, actorId, guard] = seen[0] ?? [];
  assert.deepEqual([baseUrl, route, method, body, actorId], [ENDPOINT, '/preferences', 'POST', { key: 'k' }, undefined]);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(guard, assertCurrent);

  failure = new ChatResponseError('REVISION_CONFLICT', 409);
  await assert.rejects(request('/preferences', { method: 'POST', body: {} }),
    (error: unknown) => error instanceof AccountPreferenceError && error.code === 'REVISION_CONFLICT' && error.status === 409);
  failure = new Error('OWNER_CHANGED');
  await assert.rejects(request('/preferences?key=k', { method: 'GET' }), (error: unknown) => error === failure);

  endpoint = null;
  seen.length = 0;
  await assert.rejects(request('/preferences?key=k', { method: 'GET' }),
    (error: unknown) => error instanceof AccountPreferenceError && error.code === 'UNAVAILABLE');
  assert.deepEqual(seen, []);
});

test('records what this Host has once it is started, and again when something here changes', async t => {
  const p = profile(t, true, true);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { use, sync } = p.recording();
  p.local.changed();
  use.resumed(true);
  await p.pass(MINUTE);
  assert.deepEqual([p.local.looked, p.asked, p.files()], [0, [], []]);

  use.start();
  use.start();
  assert.equal(p.local.listeners.size, 1);
  await p.until(() => p.listed().length === 1 && p.rows.has(providerUseColumnKey(HOST)));
  assert.deepEqual(p.listed(), ['relay']);
  const devices = (p.rows.get(PROVIDER_USE_HEADER_KEY)?.value as { devices: Record<string, { name: string; platform: string }> }).devices;
  assert.deepEqual(Object.keys(devices), [HOST]);
  assert.deepEqual([devices[HOST]?.name, devices[HOST]?.platform], ['Studio', process.platform]);
  const cells = (p.rows.get(providerUseColumnKey(HOST))?.value as { cells: Record<string, { mode: string }> }).cells;
  assert.deepEqual(Object.values(cells).map(cell => cell.mode), ['direct']);

  await p.pass(2 * MINUTE);
  p.local.providers.push(relay('second'));
  await p.pass(2 * MINUTE);
  assert.deepEqual(p.listed(), ['relay']);
  p.local.changed();
  await p.until(() => p.listed().length === 2, SOON);
  assert.deepEqual(p.listed(), ['relay', 'second']);

  await p.pass(2 * MINUTE);
  use.stop();
  assert.equal(p.local.listeners.size, 0);
  assert.equal(sync.snapshot().phase, 'off');
  const before = [p.local.looked, p.local.named, p.asked.length];
  p.local.providers.push(relay('third'));
  use.resumed(true);
  await p.pass(2 * MINUTE);
  assert.deepEqual([p.local.looked, p.local.named, p.asked.length], before);
  assert.deepEqual(p.listed(), ['relay', 'second']);
});

test('takes no part while the account switch is off: only the switch is asked, nothing is read here, saved or listened to', async t => {
  const p = profile(t, false);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { use, sync } = p.recording();
  use.start();
  use.resumed(true);
  sync.notifyPreferenceChanged(LIST);
  p.local.changed();
  await p.pass(3 * 60 * MINUTE, 10_000);
  assert.deepEqual([p.local.looked, p.local.named, p.local.listeners.size], [0, 0, 0]);
  assert.deepEqual([...new Set(p.asked)], ['GET providers.sync.v1']);
  assert.deepEqual(p.files(), []);
  assert.equal(sync.snapshot().phase, 'off');
});

test('follows the account switch: turned on elsewhere it starts, turned off it stops and keeps what this Host had', async t => {
  const p = profile(t, false);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { use, sync } = p.recording();
  use.start();
  await p.pass(MINUTE);
  assert.equal(sync.snapshot().phase, 'off');

  p.rows.set('providers.sync.v1', { value: { v: 1, on: true, updatedAt: 1 }, revision: 1 });
  use.notifyPreferenceChanged('providers.sync.v1');
  await p.until(() => p.listed().length === 1 && p.rows.has(providerUseColumnKey(HOST)), SOON);
  assert.equal(p.local.listeners.size, 1);
  assert.deepEqual(p.files().filter(name => name.startsWith('switch-')).length, 1);

  p.rows.set('providers.sync.v1', { value: { v: 1, on: false, updatedAt: 2 }, revision: 2 });
  use.notifyPreferenceChanged('providers.sync.v1');
  await p.until(() => sync.snapshot().phase === 'off', SOON);
  assert.equal(p.local.listeners.size, 0);
  const before = p.asked.length;
  p.local.providers.push(relay('second'));
  p.local.changed();
  await p.pass(10 * MINUTE);
  assert.deepEqual(p.listed(), ['relay']);
  assert.deepEqual([...new Set(p.asked.slice(before))], []);
});

test('shows the table, changes it and flips the switch from this Host, saying so once each time', async t => {
  const p = profile(t, false, true);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { use } = p.recording();
  const off = use.view();
  assert.deepEqual([off.enabled, off.ready, off.entries.length], [false, false, 0]);
  use.start();
  await p.pass(MINUTE);
  assert.equal((await use.setEnabled(true)).enabled, true);
  await p.until(() => use.view().entries.length === 1 && use.view().devices.length === 1);
  const [entry] = use.view().entries;
  assert.equal(entry!.localProviderId, 'relay');
  assert.equal(entry!.cells[HOST]?.mode, 'direct');

  await p.pass(2 * MINUTE);
  const settled = p.viewed.changes;
  await p.pass(10 * MINUTE);
  assert.equal(p.viewed.changes, settled);

  const refused = () => { throw new Error('owner changed'); };
  await assert.rejects(use.setCell({ entryKey: entry!.key, deviceId: HOST, choice: { mode: 'off' } }, refused), /owner changed/);
  assert.equal(use.view().entries[0]!.cells[HOST]?.mode, 'direct');
  assert.deepEqual(await use.setCell({ entryKey: entry!.key, deviceId: HOST, choice: { mode: 'off' } }), { status: 'saved' });
  assert.equal(use.view().entries[0]!.cells[HOST]?.mode, 'off');
  await p.pass(MINUTE);
  assert.ok(p.viewed.changes > settled);

  await assert.rejects(use.setEnabled(false, refused));
  assert.equal(use.view().enabled, true);
  assert.equal((await use.setEnabled(false)).enabled, false);
  assert.deepEqual([use.view().ready, use.view().entries.length], [false, 0]);
  use.stop();
  const stopped = p.viewed.changes;
  await p.pass(2 * MINUTE);
  assert.equal(p.viewed.changes, stopped);
});

test('sends nothing that says where an API provider connects, what it offers or what it goes by on this Host', async t => {
  const p = profile(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const id = 'dash@example.com-relay';
  const name = 'Relay (dash@example.com)';
  p.local.providers = [{
    view: { id, name, source: 'user', agents: ['codex'], auth: { method: 'apiKey' }, routing: {}, models: {}, connected: true } as unknown as ProviderView,
    config: {
      id,
      name,
      runtimes: {
        codex: {
          baseUrl: 'https://user:hunter2@llm.corp.internal/v1?api_key=SECRET',
          modelsUrl: 'https://llm.corp.internal/models',
          requestPath: '/chat/completions',
          wireProtocol: 'openai-chat',
          headers: { authorization: 'Bearer SECRET' },
          headersState: 'configured',
          models: [{ id: 'corp-model-7', name: 'Corp Model 7' }],
        },
      },
    } as unknown as CustomProviderConfig,
  }];
  const { use } = p.recording();
  use.start();
  const definitions = () => [...p.rows].filter(([key]) => key.startsWith('providers.def.v1:'));
  await p.until(() => p.listed().length === 1 && p.rows.has(providerUseColumnKey(HOST)) && p.rows.has(`providers.status.v1:${HOST}`) && definitions().length === 1);
  assert.deepEqual(p.listed(), ['Relay']);

  const sent = JSON.stringify([p.asked, [...p.rows]]);
  for (const kept of [id, 'dash', 'example', 'llm', 'corp', 'internal', 'hunter2', 'SECRET', 'Bearer', 'completions', 'openai', 'Model', 'https']) {
    assert.ok(!sent.includes(kept), `${kept} left this Host`);
  }
  const [key, row] = definitions()[0]!;
  assert.match(key, /^providers\.def\.v1:[a-f0-9]{32}$/);
  const definition = row.value as Record<string, unknown>;
  assert.deepEqual(Object.keys(definition).sort(), ['fingerprint', 'updatedAt', 'updatedBy', 'v']);
  assert.match(String(definition.fingerprint), /^[a-f0-9]{64}$/);
  const entryKey = key.slice('providers.def.v1:'.length);
  assert.deepEqual(Object.keys((p.rows.get(LIST)?.value as { entries: object }).entries), [entryKey]);
  assert.deepEqual(Object.keys((p.rows.get(providerUseColumnKey(HOST))?.value as { cells: object }).cells), [entryKey]);
  assert.deepEqual((p.rows.get(`providers.status.v1:${HOST}`)?.value as { entries: object }).entries, { [entryKey]: 'ready' });
});

test('records nothing while the profile is held for the desktop, and catches up at once when it is handed back hours later', async t => {
  const p = profile(t, true, true);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  p.state.held = true;
  const { use } = p.recording();
  use.start();
  await p.pass(5 * MINUTE);
  await p.pass(3 * 60 * MINUTE, 10_000);
  assert.deepEqual([p.local.looked, p.files(), p.asked.filter(call => call.startsWith('POST'))], [0, [], []]);

  p.state.held = false;
  use.resumed(false);
  await p.until(() => p.listed().length === 1, SOON);
  assert.deepEqual(p.listed(), ['relay']);
  await p.pass(2 * MINUTE);
  assert.deepEqual(p.files().filter(name => /^(record|model-groups)-/.test(name)).map(name => name.split('-')[0]).sort(), ['model', 'record']);
  assert.equal(p.files().length, 3);
});

test('starts recording when the account signs in after the Host has started', async t => {
  const p = profile(t, true, true);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  p.state.signedIn = false;
  const { use } = p.recording();
  use.start();
  await p.pass(2 * MINUTE);
  assert.deepEqual([p.asked, p.files()], [[], []]);

  p.state.signedIn = true;
  use.resumed(false);
  await p.until(() => p.listed().length === 1, SOON);
  assert.deepEqual(p.listed(), ['relay']);
});

test('leaves its record alone when the desktop takes the profile while it is taking stock', async t => {
  const p = profile(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const first = p.recording();
  first.use.start();
  await p.until(() => p.listed().length === 1);
  await p.pass(2 * MINUTE);
  first.use.stop();
  const record = p.files().find(name => name.startsWith('record-'));
  assert.ok(record);
  const recordPath = path.join(p.root, 'owners', fs.readdirSync(path.join(p.root, 'owners'))[0]!, 'provider-sync', record);
  fs.rmSync(recordPath);

  p.local.whileLooking = () => { p.state.held = true; };
  const second = p.recording();
  second.use.start();
  await p.pass(5 * MINUTE);
  assert.ok(p.local.looked > 1);
  assert.equal(fs.existsSync(recordPath), false);

  p.local.whileLooking = undefined;
  p.state.held = false;
  second.use.resumed(false);
  await p.until(() => fs.existsSync(recordPath), SOON, true);
});

test('reads what other devices changed once it is told that notices were missed', async t => {
  const p = profile(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { use, sync } = p.recording();
  use.start();
  await p.until(() => p.listed().length === 1);
  await p.pass(2 * MINUTE);

  const list = p.rows.get(LIST)!;
  const value = list.value as { entries: Record<string, object>; order: string[] };
  p.rows.set(LIST, {
    value: { ...value, entries: { ...value.entries, elsewhere: { kind: 'api', name: 'Elsewhere', origin: { deviceId: 'laptop-2' }, updatedAt: Date.now() } }, order: [...value.order, 'elsewhere'] },
    revision: list.revision + 1,
  });
  const before = p.asked.length;
  use.resumed(false);
  await p.pass(2 * MINUTE);
  assert.equal(p.asked.length, before);
  assert.equal(sync.snapshot().index.order.includes('elsewhere'), false);

  use.resumed(true);
  await p.until(() => sync.snapshot().index.order.includes('elsewhere'), SOON);
});

test('keeps a failure to itself when it is told to look again', t => {
  const p = profile(t);
  const { use } = p.recording({ ...p.host(), resumed() { throw new Error('the account cannot be read'); } });
  use.start();
  use.resumed(false);
  assert.deepEqual(p.warnings, ['provider use could not resume']);
});

test('shares smart routing through the account in both directions, and leaves the file alone while the desktop holds the profile', async t => {
  const p = profile(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const route = (id: string, name: string) => ({
    id, name, strategy: 'order' as const, candidates: [{ agentKind: 'codex' as const, providerId: 'relay', model: 'm-1' }],
  });
  writeModelGroupsConfig({ routes: [route('here', 'Here')] });
  const names = () => readStoredModelGroupsConfig().routes.map(item => item.name);
  const unit = (id: string) => modelGroupUnitKey(modelGroupUnitRef('route', id));
  const index = () => p.rows.get(MODEL_GROUP_SYNC_INDEX_KEY) as { value: { units: Record<string, object>; order: object }; revision: number } | undefined;
  const { use } = p.recording();
  use.start();
  await p.until(() => Object.keys(index()?.value.units ?? {}).length === 1, 2 * MINUTE);
  assert.equal((p.rows.get(unit('here'))?.value as { value: { name: string } }).value.name, 'Here');

  const elsewhere = (id: string, name: string) => {
    const stamp = { at: Date.now() + 1, by: 'laptop-2' };
    const ref = modelGroupUnitRef('route', id);
    p.rows.set(unit(id), { value: { v: 1, ...stamp, kind: 'route', id, value: route(id, name) }, revision: (p.rows.get(unit(id))?.revision ?? 0) + 1 });
    const { value, revision } = index()!;
    p.rows.set(MODEL_GROUP_SYNC_INDEX_KEY, { value: { ...value, units: { ...value.units, [ref]: stamp } }, revision: revision + 1 });
    use.notifyPreferenceChanged(MODEL_GROUP_SYNC_INDEX_KEY);
  };
  await p.pass(MINUTE);
  const views = p.viewed.changes;
  elsewhere('there', 'There');
  await p.until(() => names().length === 2, SOON);
  assert.deepEqual(names(), ['Here', 'There']);
  await p.pass(MINUTE);
  assert.ok(p.viewed.changes > views);

  p.state.held = true;
  elsewhere('here', 'Renamed there');
  await p.pass(MINUTE);
  assert.deepEqual(names(), ['Here', 'There']);
  p.state.held = false;
  use.resumed(false);
  await p.until(() => names().includes('Renamed there'), SOON);

  elsewhere('late', 'Just before a task');
  await use.refreshBeforeTask();
  assert.deepEqual(names().sort(), ['Just before a task', 'Renamed there', 'There']);

  use.stop();
  const asked = p.asked.length;
  writeModelGroupsConfig({ routes: [route('off', 'While off')] });
  await p.pass(2 * MINUTE);
  assert.equal(p.asked.length, asked);
});

test('keeps key sync records encrypted in the owner folder, sends no keys to the server, and refuses computers nobody approved', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const p = profile(t);
  const sealed = (text: string) => Buffer.from([...Buffer.from(text)].map(byte => byte ^ 0x5a)).toString('base64');
  const opened = (text: string) => Buffer.from([...Buffer.from(text, 'base64')].map(byte => byte ^ 0x5a)).toString('utf8');
  const { sync, use } = p.recording(undefined, {
    codec: { available: () => true, encrypt: sealed, decrypt: opened },
    sources: {
      configs: async () => p.local.providers.map(provider => provider.config),
      eligible: () => true,
      hydrate: config => config,
      keys: () => ({ codex: 'sk-host-secret' }),
      create: async () => true,
      update: async () => true,
    },
    link: { isOnline: () => false, canBeAsked: () => true, invoke: async () => ({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } }) },
  });
  sync.start();
  use.start();
  await p.until(() => use.view().ready && use.view().keys?.known === true);
  assert.equal(use.view().keys?.enabled, false);
  assert.equal(p.files().some(name => name.startsWith('keys-')), false);

  const turning = use.keysAct({ type: 'set-enabled', enabled: true });
  await p.pass(MINUTE);
  assert.deepEqual((await turning).keys?.members, [HOST]);
  await p.until(() => Object.values(use.view().keys?.entries ?? {}).includes('synced'));
  const name = p.files().find(file => file.startsWith('keys-'));
  assert.ok(name);
  const folder = path.join(p.root, 'owners');
  const text = fs.readdirSync(folder).map(owner => path.join(folder, owner, 'provider-sync', name))
    .filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8')).join('');
  assert.ok(text.includes('"box"'));
  assert.equal(/privateKey|digest/.test(text), false);
  assert.equal(JSON.stringify([...p.rows]).includes('sk-host-secret'), false);
  await assert.rejects(
    async () => use.keys!.channel.handle('stranger', { v: 1, action: 'pull', id: '0'.repeat(36), box: 'x' }),
    /\[KEY_SYNC_NOT_APPROVED\]/,
  );

  use.stop();
  await assert.rejects(
    async () => use.keys!.channel.handle('stranger', { v: 1, action: 'pull', id: '0'.repeat(36), box: 'x' }),
    /\[KEY_SYNC_UNAVAILABLE\]/,
  );
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomProviderConfig } from '@cindy/model-providers';
import { AccountPreferenceError, createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import { generateDeviceSyncIdentity } from '../../device-sync-keys/crypto.js';
import { providerIdDigest } from '../../provider-sync/localProviderFacts.js';
import { createKeySync, type KeySync } from '../keySyncCore.js';
import { createKeySyncNonce, PROVIDER_KEY_SYNC_KEY, type KeySyncRequest } from '../keySyncDoc.js';
import { createKeySyncLocal } from '../keySyncLocal.js';

const entry = (id: string) => providerIdDigest('provider', id);
const settle = async (ms = 20_000) => { await vi.advanceTimersByTimeAsync(ms); };
const supplier = (id: string, extra: Record<string, unknown> = {}): CustomProviderConfig => ({
  id, name: id.toUpperCase(), auth: { method: 'apiKey' },
  runtimes: { 'claude-code': { baseUrl: `https://${id}.example.com`, models: [{ id: 'm1', name: 'M1' }], ...extra } },
} as unknown as CustomProviderConfig);

type Computer = ReturnType<typeof createComputer>;

interface AccountDoc {
  on: boolean;
  members: Record<string, { on: boolean; at: number }>;
  entries: Record<string, { at: number; by: string }>;
  excluded: string[];
}

function createWorld() {
  const rows = new Map<string, { value: unknown; revision: number }>();
  const computers = new Map<string, { keys: KeySync }>();
  const traffic: string[] = [];
  const world = {
    rows, computers, traffic,
    offline: new Set<string>(),
    remoteOff: new Set<string>(),
    beforeWrite: null as (() => void) | null,
    intercept: null as ((from: string, to: string, request: KeySyncRequest) => Promise<unknown> | undefined) | null,
    doc: () => rows.get(PROVIDER_KEY_SYNC_KEY)?.value as AccountDoc,
    setDoc(change: (doc: AccountDoc) => void) {
      const row = rows.get(PROVIDER_KEY_SYNC_KEY)!;
      change(row.value as AccountDoc);
      row.revision += 1;
    },
    tell() {
      for (const [id, item] of computers) if (!world.offline.has(id)) item.keys.notifyPreferenceChanged(PROVIDER_KEY_SYNC_KEY);
    },
    preferences: (device: string) => createAccountPreferences({
      operationPrefix: 'test',
      request: async (path, init) => {
        if (world.offline.has(device)) throw new AccountPreferenceError('OFFLINE');
        init.assertCurrent?.();
        if (init.method === 'GET') {
          const key = decodeURIComponent(path.split('key=')[1]!);
          const row = rows.get(key);
          return row ? [{ key, ...structuredClone(row) }] : [];
        }
        const body = init.body as { key: string; expectedRevision: number; value: unknown };
        const before = world.beforeWrite;
        world.beforeWrite = null;
        before?.();
        if ((rows.get(body.key)?.revision ?? 0) !== body.expectedRevision) throw new AccountPreferenceError('REVISION_CONFLICT', 409);
        rows.set(body.key, { value: structuredClone(body.value), revision: body.expectedRevision + 1 });
        world.tell();
        return { revision: body.expectedRevision + 1 };
      },
    }),
    async invoke(from: string, to: string, request: KeySyncRequest) {
      if (world.offline.has(from) || world.offline.has(to)) throw new Error('offline');
      if (world.remoteOff.has(to)) throw Object.assign(new Error('remote control disabled'), { code: 'REMOTE_DISABLED' });
      traffic.push(JSON.stringify(request));
      const replaced = world.intercept?.(from, to, request);
      const reply = structuredClone(await (replaced ?? computers.get(to)!.keys.serve(structuredClone(request), from)));
      traffic.push(JSON.stringify(reply));
      return reply;
    },
  };
  return world;
}

type World = ReturnType<typeof createWorld>;

function createComputer(world: World, device: string) {
  const suppliers = new Map<string, { config: CustomProviderConfig; keys: Record<string, string> }>();
  const cells = new Map<string, 'chosen' | 'no' | 'unknown'>();
  const files = new Map<string, unknown>();
  const logs: string[] = [];
  const writes: string[] = [];
  const notified = { count: 0 };
  const state = { account: 'dash' as string | null, secure: true, refuse: false, running: true };
  let ids = 0;
  const create = () => createKeySync({
    preferences: world.preferences(device),
    vault: {
      available: () => state.secure,
      load: async (account) => structuredClone(files.get(account) ?? null),
      save: async (account, value) => { files.set(account, structuredClone(value)); },
    },
    local: createKeySyncLocal({
      configs: async () => [...suppliers.values()].map((item) => structuredClone(item.config)),
      eligible: (config) => !config.id.startsWith('local-'),
      hydrate: (config) => config,
      keys: (id) => ({ ...suppliers.get(id)?.keys }),
      create: async (config, keys) => {
        if (state.refuse) throw Object.assign(new Error('busy'), { code: 'INTERNAL' });
        writes.push(`create ${config.id}`);
        suppliers.set(config.id, { config: structuredClone(config), keys: { ...keys } });
        api.keys.changed();
        return true;
      },
      update: async (config, keys) => {
        if (state.refuse) return false;
        writes.push(`update ${config.id}`);
        const mine = suppliers.get(config.id)!;
        suppliers.set(config.id, { config: structuredClone(config), keys: { ...mine.keys, ...keys } });
        api.keys.changed();
        return true;
      },
    }),
    running: () => state.running,
    account: () => state.account,
    deviceId: () => device,
    isOnline: (id) => world.computers.has(id) && !world.offline.has(id) && !world.offline.has(device),
    canBeAsked: () => !world.remoteOff.has(device),
    invoke: (to, request) => world.invoke(device, to, request),
    wanted: (entryKey) => cells.get(entryKey) ?? 'yes',
    newId: () => `${String((ids += 1)).padStart(8, '0')}-0000-4000-8000-${Buffer.from(device).toString('hex').padStart(12, '0').slice(0, 12)}`,
    now: () => Date.now(),
    onChanged: () => { notified.count += 1; },
    log: { info: (message, meta) => { logs.push(JSON.stringify([message, meta])); }, warn: (message, meta) => { logs.push(JSON.stringify([message, meta])); } },
  });
  const api = {
    keys: create(), suppliers, cells, files, logs, state, writes, notified,
    key: (id: string) => suppliers.get(id)?.keys['claude-code'],
    state1: (id: string) => api.keys.view().entries[entry(id)],
    put(id: string, key: string, extra: Record<string, unknown> = {}) {
      const mine = suppliers.get(id);
      const config = mine ? { ...mine.config, runtimes: { 'claude-code': { ...mine.config.runtimes['claude-code'], ...extra } } } : supplier(id, extra);
      suppliers.set(id, { config: config as CustomProviderConfig, keys: key ? { 'claude-code': key } : {} });
      api.keys.changed();
    },
    drop(id: string, cell = true) {
      suppliers.delete(id);
      if (cell) cells.set(entry(id), 'no');
      api.keys.changed();
    },
    choose(id: string, choice: 'chosen' | 'no') {
      cells.set(entry(id), choice);
      api.keys.changed();
    },
    restart() {
      api.keys.stop();
      api.keys = create();
      api.keys.start();
    },
    back() {
      world.offline.delete(device);
      for (const item of world.computers.values()) item.keys.resumed();
    },
  };
  world.computers.set(device, api);
  api.keys.start();
  return api;
}

async function approve(source: Computer, joining: Computer) {
  await joining.keys.act({ type: 'join' });
  await settle(100);
  const asked = source.keys.view().asking;
  const shown = joining.keys.view().join;
  expect(asked?.code).toMatch(/^\d{6}$/);
  expect(shown).toMatchObject({ phase: 'code', code: asked!.code });
  await source.keys.act({ type: 'answer', id: asked!.id, allow: true });
  await settle(100);
  await joining.keys.act({ type: 'join-answer', same: true });
  await settle();
}

describe('provider keys follow approved computers', () => {
  let world: World;
  let studio: Computer;
  let laptop: Computer;
  beforeEach(async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    world = createWorld();
    studio = createComputer(world, 'studio');
    laptop = createComputer(world, 'laptop');
    await settle();
  });
  afterEach(() => { vi.useRealTimers(); });

  const pair = async () => {
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    await approve(studio, laptop);
  };

  it('does nothing until it is switched on and the other computer is approved', async () => {
    studio.put('acme', 'sk-acme-1');
    await settle();
    expect(world.rows.size).toBe(0);
    expect(studio.keys.view()).toMatchObject({ known: true, enabled: false, approved: false });
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    expect(studio.keys.view()).toMatchObject({ enabled: true, approved: true, members: ['studio'] });
    expect(laptop.keys.view()).toMatchObject({ enabled: true, approved: false });
    expect(laptop.suppliers.size).toBe(0);
    expect(world.traffic).toEqual([]);
  });

  it('brings suppliers over after one approval, then follows new and replaced keys both ways', async () => {
    studio.put('acme', 'sk-acme-1', { headers: { 'x-team': 'secret-team' } });
    await pair();
    expect(laptop.key('acme')).toBe('sk-acme-1');
    expect(laptop.suppliers.get('acme')!.config.runtimes['claude-code']!.headers).toEqual({ 'x-team': 'secret-team' });
    expect(laptop.state1('acme')).toBe('synced');
    expect(laptop.keys.view().join).toBeUndefined();
    laptop.put('beta', 'sk-beta-1');
    studio.put('acme', 'sk-acme-2');
    await settle();
    expect(studio.key('beta')).toBe('sk-beta-1');
    expect(laptop.key('acme')).toBe('sk-acme-2');
    const revision = world.rows.get(PROVIDER_KEY_SYNC_KEY)!.revision;
    const sent = world.traffic.length;
    await settle(3_600_000);
    expect(world.rows.get(PROVIDER_KEY_SYNC_KEY)!.revision).toBe(revision);
    expect(world.traffic).toHaveLength(sent);
  });

  it('never shows a key, a header or an address to the account, the relay or the log', async () => {
    studio.put('acme', 'sk-acme-1', { headers: { 'x-team': 'secret-team' } });
    await pair();
    studio.put('acme', 'sk-acme-2');
    await settle();
    expect(laptop.key('acme')).toBe('sk-acme-2');
    const seen = JSON.stringify([...world.rows.values()]) + world.traffic.join() + studio.logs.join() + laptop.logs.join();
    for (const secret of ['sk-acme', 'secret-team', 'acme.example.com', 'ACME']) expect(seen).not.toContain(secret);
    expect(JSON.stringify([...studio.files.values(), ...laptop.files.values()])).not.toContain('sk-acme');
  });

  it('keeps local model settings when a key is replaced', async () => {
    studio.put('acme', 'sk-acme-1');
    await pair();
    laptop.put('acme', 'sk-acme-1', { models: [{ id: 'mine', name: 'Mine' }] });
    studio.put('acme', 'sk-acme-2', { baseUrl: 'https://new.example.com' });
    await settle();
    expect(laptop.suppliers.get('acme')!.config.runtimes['claude-code']).toMatchObject({
      baseUrl: 'https://new.example.com', models: [{ id: 'mine' }],
    });
    expect(laptop.key('acme')).toBe('sk-acme-2');
  });

  it('keeps a runtime this computer has when the other one drops it and replaces the key', async () => {
    studio.put('acme', 'sk-acme-1');
    (studio.suppliers.get('acme')!.config.runtimes as Record<string, unknown>).codex = { baseUrl: 'https://codex.example.com', models: [{ id: 'local-codex', name: 'Local Codex' }] };
    await pair();
    expect(laptop.suppliers.get('acme')!.config.runtimes).toHaveProperty('codex');
    studio.put('acme', 'sk-acme-2', { baseUrl: 'https://new.example.com' });
    expect(studio.suppliers.get('acme')!.config.runtimes).not.toHaveProperty('codex');
    await settle();
    const runtimes = laptop.suppliers.get('acme')!.config.runtimes as Record<string, unknown>;
    expect(runtimes['claude-code']).toMatchObject({ baseUrl: 'https://new.example.com' });
    expect(runtimes.codex).toMatchObject({ models: [{ id: 'local-codex' }] });
    expect(laptop.key('acme')).toBe('sk-acme-2');
  });

  it('a computer that cannot be asked hands its keys over itself', async () => {
    studio.put('acme', 'sk-acme-1');
    world.remoteOff.add('laptop');
    await pair();
    expect(laptop.key('acme')).toBe('sk-acme-1');
    for (let n = 1; n <= 10; n += 1) laptop.put(`beta${n}`, `sk-beta-${n}`);
    laptop.put('acme', 'sk-acme-2');
    await settle(5_000);
    expect(studio.key('acme')).toBe('sk-acme-2');
    for (let n = 1; n <= 10; n += 1) expect(studio.key(`beta${n}`)).toBe(`sk-beta-${n}`);
    expect(studio.state1('beta1')).toBe('synced');
    expect(world.traffic.join('')).not.toMatch(/sk-(acme|beta)/);

    const before = world.traffic.length;
    studio.drop('beta1');
    laptop.put('gamma', 'sk-gamma-1');
    await settle();
    expect(studio.key('gamma')).toBe('sk-gamma-1');
    expect(studio.key('beta1')).toBeUndefined();
    expect(world.traffic.slice(before).filter((line) => line.includes('"give"'))).toHaveLength(1);

    world.offline.add('studio');
    laptop.put('beta2', 'sk-beta-2b');
    await settle();
    expect(studio.key('beta2')).toBe('sk-beta-2');
    studio.back();
    laptop.keys.peerOnline();
    await settle();
    expect(studio.key('beta2')).toBe('sk-beta-2b');
  });

  it('says so when neither computer can be asked, and goes on once one can', async () => {
    await pair();
    world.remoteOff.add('studio').add('laptop');
    studio.put('acme', 'sk-acme-1');
    await settle();
    expect(laptop.key('acme')).toBeUndefined();
    expect(laptop.state1('acme')).toBe('remote-off');
    world.remoteOff.delete('laptop');
    studio.keys.resumed();
    await settle();
    expect(laptop.key('acme')).toBe('sk-acme-1');
    expect(laptop.state1('acme')).toBe('synced');
  });

  it('keeps a handed-over key until it can be saved, and takes none without asking for it', async () => {
    await pair();
    world.remoteOff.add('laptop');
    studio.state.refuse = true;
    laptop.put('acme', 'sk-acme-1');
    await settle(3_000);
    expect(studio.key('acme')).toBeUndefined();
    studio.state.refuse = false;
    await settle(60_000);
    expect(studio.key('acme')).toBe('sk-acme-1');

    let replayed: KeySyncRequest | undefined;
    world.intercept = (_from, _to, request) => {
      if (request.action === 'give') replayed = structuredClone(request);
      return undefined;
    };
    laptop.put('acme', 'sk-acme-2');
    await settle();
    expect(studio.key('acme')).toBe('sk-acme-2');
    world.intercept = null;
    await settle(3 * 60_000);
    await expect(studio.keys.serve(replayed, 'laptop')).rejects.toMatchObject({ code: 'KEY_SYNC_EXPIRED' });
    await expect(studio.keys.serve({ ...replayed!, action: 'pull' }, 'laptop')).rejects.toMatchObject({ code: 'KEY_SYNC_INVALID' });
    await expect(studio.keys.serve(replayed, 'stranger')).rejects.toMatchObject({ code: 'KEY_SYNC_NOT_APPROVED' });
  });

  it('a third computer approved once is known to all', async () => {
    studio.put('acme', 'sk-acme-1');
    await pair();
    const mini = createComputer(world, 'mini');
    await settle();
    await approve(studio, mini);
    expect(mini.key('acme')).toBe('sk-acme-1');
    world.offline.add('studio');
    mini.put('gamma', 'sk-gamma-1');
    await settle(60_000);
    expect(laptop.key('gamma')).toBe('sk-gamma-1');
    laptop.put('gamma', 'sk-gamma-2');
    await settle(60_000);
    expect(mini.key('gamma')).toBe('sk-gamma-2');
  });

  it('catches up after being offline', async () => {
    studio.put('acme', 'sk-acme-1');
    await pair();
    world.offline.add('laptop');
    studio.put('acme', 'sk-acme-2');
    laptop.put('beta', 'sk-beta-1');
    await settle(60_000);
    laptop.back();
    await settle();
    expect(laptop.key('acme')).toBe('sk-acme-2');
    expect(studio.key('beta')).toBe('sk-beta-1');
  });

  it('keeps both keys when each computer already had its own, until the user picks the synced one', async () => {
    studio.put('acme', 'sk-studio');
    laptop.put('acme', 'sk-laptop');
    laptop.put('same', 'sk-same');
    studio.put('same', 'sk-same');
    await pair();
    expect([studio.key('acme'), laptop.key('acme')]).toEqual(['sk-studio', 'sk-laptop']);
    expect(laptop.state1('acme')).toBe('own');
    expect(laptop.state1('same')).toBe('synced');
    studio.put('acme', 'sk-studio-2');
    await settle();
    expect(laptop.key('acme')).toBe('sk-laptop');
    await laptop.keys.act({ type: 'use-synced', entryKey: entry('acme') });
    await settle();
    expect(laptop.key('acme')).toBe('sk-studio-2');
    expect(laptop.state1('acme')).toBe('synced');
  });

  it('does not overwrite either key when both were replaced while apart', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    world.offline.add('laptop');
    laptop.put('acme', 'sk-laptop');
    studio.put('acme', 'sk-studio');
    await settle(60_000);
    laptop.back();
    await settle();
    expect([studio.key('acme'), laptop.key('acme')]).toEqual(['sk-studio', 'sk-laptop']);
    expect(laptop.state1('acme')).toBe('own');
  });

  it('looks again when the account changed between reading and writing', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    world.beforeWrite = () => world.setDoc((doc) => { doc.entries[entry('acme')] = { at: Date.now() + 5, by: 'laptop' }; });
    studio.put('acme', 'sk-2');
    await settle();
    expect(studio.key('acme')).toBe('sk-2');
    expect(world.doc().entries[entry('acme')]!.by).toBe('laptop');
  });

  it('deleting here stays here, and choosing it again brings it back', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    laptop.drop('acme', false);
    await settle();
    expect(laptop.key('acme')).toBeUndefined();
    laptop.choose('acme', 'no');
    await settle(60_000);
    studio.put('acme', 'sk-2');
    await settle(60_000);
    expect(laptop.key('acme')).toBeUndefined();
    expect(studio.key('acme')).toBe('sk-2');
    laptop.choose('acme', 'chosen');
    await settle();
    expect(laptop.key('acme')).toBe('sk-2');
  });

  it('does not bring over what this computer uses another way', async () => {
    laptop.choose('acme', 'no');
    studio.put('acme', 'sk-1');
    await pair();
    expect(laptop.key('acme')).toBeUndefined();
    expect(laptop.keys.canReceive(entry('acme'), 'laptop')).toBe(true);
    expect(studio.keys.canReceive(entry('acme'), 'laptop')).toBe(true);
    expect(studio.keys.canReceive(entry('other'), 'laptop')).toBe(false);
    expect(studio.keys.canReceive(entry('acme'), 'mini')).toBe(false);
  });

  it('an excluded supplier is left alone everywhere', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    await laptop.keys.act({ type: 'set-excluded', entryKey: entry('acme'), excluded: true });
    await settle();
    studio.put('acme', 'sk-2');
    await settle();
    expect(laptop.key('acme')).toBe('sk-1');
    expect(studio.state1('acme')).toBe('excluded');
    expect(studio.keys.canReceive(entry('acme'), 'laptop')).toBe(false);
    await studio.keys.act({ type: 'set-excluded', entryKey: entry('acme'), excluded: false });
    await settle();
    expect(laptop.key('acme')).toBe('sk-2');
  });

  it('a removed computer gets nothing more and keeps what it has', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    await studio.keys.act({ type: 'remove-member', deviceId: 'laptop' });
    await settle();
    studio.put('acme', 'sk-2');
    studio.put('beta', 'sk-b');
    await settle(60_000);
    expect(laptop.key('acme')).toBe('sk-1');
    expect(laptop.key('beta')).toBeUndefined();
    expect(laptop.keys.view().approved).toBe(false);
    await approve(studio, laptop);
    expect(laptop.key('beta')).toBe('sk-b');
  });

  it('a computer put back on the list by the account alone is still refused', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    await studio.keys.act({ type: 'remove-member', deviceId: 'laptop' });
    await settle();
    world.setDoc((doc) => { doc.members.laptop = { on: true, at: Date.now() + 1 }; });
    studio.put('acme', 'sk-2');
    world.tell();
    await settle(60_000);
    expect(laptop.key('acme')).toBe('sk-1');
  });

  it('switching off keeps every key and stops sending', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    await laptop.keys.act({ type: 'set-enabled', enabled: false });
    await settle();
    studio.put('acme', 'sk-2');
    await settle(60_000);
    expect(laptop.key('acme')).toBe('sk-1');
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    expect(laptop.key('acme')).toBe('sk-2');
  });

  it('declining, a wrong code, or nobody online ends the request without a key', async () => {
    studio.put('acme', 'sk-1');
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    await laptop.keys.act({ type: 'join' });
    await settle(100);
    await studio.keys.act({ type: 'answer', id: studio.keys.view().asking!.id, allow: false });
    await settle();
    expect(laptop.keys.view().join).toEqual({ phase: 'failed', reason: 'declined' });
    expect(studio.keys.view().asking).toBeUndefined();

    await laptop.keys.act({ type: 'join' });
    await settle(100);
    await studio.keys.act({ type: 'answer', id: studio.keys.view().asking!.id, allow: true });
    await settle(100);
    await laptop.keys.act({ type: 'join-answer', same: false });
    await settle();
    expect(laptop.keys.view().join).toEqual({ phase: 'failed', reason: 'mismatch' });
    expect(world.doc().members.laptop!.on).toBe(false);

    world.offline.add('studio');
    await laptop.keys.act({ type: 'join' });
    await settle();
    expect(laptop.keys.view().join).toEqual({ phase: 'failed', reason: 'no-computer' });
    expect(laptop.suppliers.size).toBe(0);
  });

  it('an unanswered request runs out', async () => {
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    await laptop.keys.act({ type: 'join' });
    await settle(100);
    expect(studio.keys.view().asking).toBeDefined();
    await settle(3 * 60_000);
    expect(studio.keys.view().asking).toBeUndefined();
    expect(laptop.keys.view().join).toEqual({ phase: 'failed', reason: 'declined' });
  });

  it('someone in the middle cannot make both codes match', async () => {
    studio.put('acme', 'sk-1');
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    const fake = generateDeviceSyncIdentity();
    world.intercept = (from, to, request) => (request.action === 'hello' && from === 'laptop'
      ? world.computers.get(to)!.keys.serve(request, from).then((reply) => ({
        ...(reply as object), publicKey: fake.publicKey, nonce: createKeySyncNonce(),
      }))
      : undefined);
    await laptop.keys.act({ type: 'join' });
    await settle(100);
    const shown = laptop.keys.view().join;
    expect(shown).toMatchObject({ phase: 'code' });
    expect((shown as { code: string }).code).not.toBe(studio.keys.view().asking!.code);
    await studio.keys.act({ type: 'answer', id: studio.keys.view().asking!.id, allow: true });
    await settle();
    await laptop.keys.act({ type: 'join-answer', same: true });
    await settle();
    expect(laptop.keys.view().approved).toBe(false);
    expect(laptop.suppliers.size).toBe(0);
  });

  it('refuses a nonce that was not committed to', async () => {
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    world.intercept = (from, to, request) => (request.action === 'reveal'
      ? world.computers.get(to)!.keys.serve({ ...request, nonce: createKeySyncNonce() }, from)
      : undefined);
    await laptop.keys.act({ type: 'join' });
    await settle(100);
    expect(studio.keys.view().asking).toBeUndefined();
    expect(laptop.keys.view().join).toMatchObject({ phase: 'failed' });
  });

  it('works again after a restart and keeps accounts apart', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    laptop.restart();
    await settle();
    studio.put('acme', 'sk-2');
    await settle();
    expect(laptop.key('acme')).toBe('sk-2');
    laptop.state.account = null;
    laptop.keys.changed();
    studio.put('acme', 'sk-3');
    await settle();
    expect(laptop.key('acme')).toBe('sk-2');
    expect(laptop.keys.view()).toMatchObject({ known: false, enabled: false, approved: false });
  });

  it('a lost identity needs a new approval', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    laptop.files.clear();
    laptop.restart();
    await settle();
    expect(laptop.keys.view().approved).toBe(false);
    studio.put('acme', 'sk-2');
    await settle();
    expect(laptop.key('acme')).toBe('sk-1');
    await approve(studio, laptop);
    expect(laptop.keys.view().approved).toBe(true);
    expect(laptop.state1('acme')).toBe('own');
  });

  it('starts over from any computer when the approved ones are gone for good', async () => {
    studio.put('acme', 'sk-acme-1');
    studio.put('beta', 'sk-beta-1');
    await pair();
    const tablet = createComputer(world, 'tablet');
    tablet.put('gamma', 'sk-gamma-1');
    await settle();
    world.offline.add('studio');
    laptop.files.clear();
    laptop.restart();
    await settle();
    await laptop.keys.act({ type: 'join' });
    await settle();
    expect(laptop.keys.view().join).toEqual({ phase: 'failed', reason: 'no-computer' });
    await laptop.keys.act({ type: 'start-over' });
    await settle();
    expect(laptop.keys.view()).toMatchObject({ approved: true, members: ['laptop'] });
    expect(laptop.state1('acme')).toBe('synced');
    await expect(laptop.keys.act({ type: 'start-over' })).rejects.toMatchObject({ code: 'KEY_SYNC_UNAVAILABLE' });

    studio.back();
    await settle();
    expect(studio.keys.view().approved).toBe(false);
    expect(studio.key('beta')).toBe('sk-beta-1');
    await approve(laptop, tablet);
    expect(tablet.key('acme')).toBe('sk-acme-1');
    expect(laptop.key('gamma')).toBe('sk-gamma-1');
    laptop.put('acme', 'sk-acme-2');
    await settle();
    expect(studio.key('acme')).toBe('sk-acme-1');
  });

  it('the last computer left starts over without waiting for anyone', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    await laptop.keys.act({ type: 'remove-member', deviceId: 'studio' });
    await settle();
    laptop.files.clear();
    laptop.restart();
    await settle();
    await laptop.keys.act({ type: 'join' });
    await settle();
    expect(laptop.keys.view()).toMatchObject({ approved: true, members: ['laptop'] });
    expect(laptop.state1('acme')).toBe('synced');
  });

  it('does not treat a supplier whose headers cannot be read right now as missing', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    laptop.put('acme', 'sk-local', { headersState: 'unknown' });
    await settle(120_000);
    studio.put('acme', 'sk-2');
    studio.put('beta', 'sk-beta');
    await settle(120_000);
    expect(laptop.key('acme')).toBe('sk-local');
    expect(laptop.key('beta')).toBe('sk-beta');
    expect(laptop.writes.filter((line) => line === 'update acme')).toHaveLength(0);
  });

  it('does not replace an identity that could not be read when switching on', async () => {
    const load = studio.files.get.bind(studio.files);
    studio.files.get = () => { throw new Error('locked'); };
    studio.restart();
    await settle();
    await expect(studio.keys.act({ type: 'set-enabled', enabled: true })).rejects.toThrow('KEY_SYNC_UNAVAILABLE');
    studio.files.get = load;
  });

  it('looks again by itself once a supplier whose headers could not be read is readable', async () => {
    laptop.put('acme', '', { headersState: 'unknown' });
    studio.put('acme', 'sk-1');
    await pair();
    await settle(120_000);
    expect(laptop.key('acme')).toBeUndefined();
    laptop.suppliers.set('acme', { config: supplier('acme'), keys: {} });
    await settle(120_000);
    expect(laptop.key('acme')).toBe('sk-1');
  });

  it('switches off from a computer without secure storage', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    laptop.state.secure = false;
    await laptop.keys.act({ type: 'set-enabled', enabled: false });
    await settle();
    expect(world.doc().on).toBe(false);
    await expect(laptop.keys.act({ type: 'set-enabled', enabled: true })).rejects.toThrow('KEY_SYNC_NO_SECURE_STORAGE');
  });

  it('announces a listed key this computer is not fetching, so direct use can follow it', async () => {
    await pair();
    laptop.cells.set(entry('acme'), 'no');
    await settle(120_000);
    const before = laptop.notified.count;
    studio.put('acme', 'sk-1');
    await settle(120_000);
    expect(laptop.notified.count).toBeGreaterThan(before);
  });

  it('does not announce a change when a round changes nothing visible', async () => {
    studio.put('acme', 'sk-1');
    await pair();
    await settle(120_000);
    const before = studio.notified.count;
    for (let index = 0; index < 5; index += 1) await studio.keys.sync();
    await settle(120_000);
    expect(studio.notified.count).toBe(before);
  });

  it('never updates a local supplier whose headers cannot be read', async () => {
    const mine = supplier('acme', { headersState: 'unknown' });
    const update = vi.fn(async () => true);
    const local = createKeySyncLocal({
      configs: async () => [mine], eligible: () => true, hydrate: (config) => config, keys: () => ({}),
      create: async () => true, update,
    });
    const item = { entryKey: entry('acme'), at: 1, by: 'studio', config: supplier('acme'), keys: { 'claude-code': 'sk-1' } };
    expect(await local.apply(item, () => {})).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('needs secure storage and says so', async () => {
    studio.state.secure = false;
    await expect(studio.keys.act({ type: 'set-enabled', enabled: true })).rejects.toThrow('KEY_SYNC_NO_SECURE_STORAGE');
    expect(studio.keys.view().secure).toBe(false);
    expect(world.rows.size).toBe(0);
  });

  it('retries when a supplier could not be saved, and leaves logins and local models out', async () => {
    studio.put('acme', 'sk-1');
    studio.put('local-ollama', 'sk-local');
    studio.suppliers.set('login', { config: { ...supplier('login'), auth: { method: 'oauth' } } as never, keys: {} });
    laptop.state.refuse = true;
    await pair();
    expect(laptop.key('acme')).toBeUndefined();
    expect(laptop.state1('acme')).toBe('waiting');
    laptop.state.refuse = false;
    await settle(120_000);
    expect(laptop.key('acme')).toBe('sk-1');
    expect([...laptop.suppliers.keys()]).toEqual(['acme']);
  });
});

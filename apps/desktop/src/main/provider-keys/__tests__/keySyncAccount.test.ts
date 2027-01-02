import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvokeResultPayload } from '@cindy/device-link';
import type { CustomProviderConfig, ProviderView } from '@cindy/model-providers';
import { createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import { createLocalProviderReader, providerIdDigest } from '../../provider-sync/localProviderFacts.js';
import { createProviderSync } from '../../provider-sync/providerSyncCore.js';
import { createProviderUse } from '../../provider-sync/providerUseCore.js';
import { createProviderUseRecorder } from '../../provider-sync/providerUseRecorderCore.js';
import { buildProviderUseView, setProviderUseCell } from '../../provider-sync/providerUseViewCore.js';
import { chatServer, disk, type Session } from '../../provider-sync/__tests__/providerSyncFixtures.js';
import { createProviderKeySync, type ProviderKeySync } from '../keySyncAccount.js';
import { PROVIDER_KEY_SYNC_KEY } from '../keySyncDoc.js';
import { isSharedByKeySync, readKeySyncKeys } from '../keySyncLocal.js';

const ACME = providerIdDigest('provider', 'acme');
const settle = async (ms = 60_000) => { await vi.advanceTimersByTimeAsync(ms); };
const config = (id: string, baseUrl = `https://${id}.example.com`): CustomProviderConfig => ({
  id, name: id, auth: { method: 'apiKey' }, runtimes: { codex: { baseUrl, models: [{ id: 'm1', name: 'M1' }] } },
} as unknown as CustomProviderConfig);

function createNetwork() {
  const server = chatServer();
  const peers = new Map<string, { keys: ProviderKeySync; told(key: string): void }>();
  return {
    server, peers,
    remoteOff: new Set<string>(),
    replies: [] as InvokeResultPayload[],
    async invoke(from: string, to: string, channel: string, args: unknown[]): Promise<InvokeResultPayload> {
      const peer = peers.get(to)!;
      if (this.remoteOff.has(to)) return { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } };
      expect(channel).toBe(peer.keys.channel.channel);
      let reply: InvokeResultPayload;
      try {
        reply = { ok: true, result: await peer.keys.channel.handle(from, structuredClone(args[0])) };
      } catch (error) {
        reply = { ok: false, error: { code: 'IPC_ERROR', message: (error as Error).message } };
      }
      this.replies.push(reply);
      return structuredClone(reply);
    },
  };
}

function computer(network: ReturnType<typeof createNetwork>, id: string) {
  const session: Session = { account: 'alice', online: true, deviceId: id };
  const log = { info() {}, warn() {} };
  const preferences = (operationPrefix: string) => createAccountPreferences({
    operationPrefix,
    request: async (path, init) => {
      const result = await network.server.client(session)(path, init);
      if (init.method === 'POST') for (const peer of network.peers.values()) peer.told((init.body as { key: string }).key);
      return result;
    },
  });
  const store = new Map<string, { config: CustomProviderConfig; key: string }>();
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };
  const onLocalChange = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const common = { account: () => session.account, deviceId: () => session.deviceId, now: () => Date.now(), log };
  const sync = createProviderSync({ ...common, preferences: preferences('providers'), storage: disk().open(session), appVersion: () => '1.0.0' });
  const recorder = createProviderUseRecorder({
    ...common, sync, storage: disk().open(session), device: () => ({ name: id, platform: 'darwin' }),
    readLocalProviders: createLocalProviderReader({
      ready: () => true,
      providers: async () => [...store.values()].map((item) => ({
        id: item.config.id, name: item.config.name, source: 'user', agents: ['codex'], auth: { method: 'apiKey' }, routing: {}, models: {},
        connected: Boolean(item.key),
      }) as unknown as ProviderView),
      customConfigs: () => [...store.values()].map((item) => item.config),
      pluginEngines: () => [],
      runLocation: () => undefined,
      remoteAllowed: () => true,
    }, log),
    applyLocal: async () => {},
    remoteAccess: { allowed: () => true, set: async () => {} },
  });
  const state = { on: true };
  const switchListeners = new Set<() => void>();
  const control = {
    start() {}, stop() {}, check() {},
    state: () => ({ signedIn: true, on: state.on, known: true, forced: null }),
    subscribe: (listener: () => void) => { switchListeners.add(listener); return () => { switchListeners.delete(listener); }; },
  };
  const use = createProviderUse({ sync, recorder, switch: control, onLocalChange });
  const keys = createProviderKeySync({
    ...common, use, sync, recorder, onLocalChange,
    preferences: preferences('provider-keys'),
    storage: disk().open(session),
    codec: {
      available: () => true,
      encrypt: (plain) => Buffer.from(plain).toString('base64'),
      decrypt: (box) => Buffer.from(box, 'base64').toString('utf8'),
    },
    sources: {
      configs: async () => [...store.values()].map((item) => structuredClone(item.config)),
      eligible: (item) => isSharedByKeySync(item, []),
      hydrate: (item) => item,
      keys: (providerId) => readKeySyncKeys((agent) => (agent === 'codex' ? store.get(providerId)?.key ?? null : null)),
      async create(item, next) { store.set(item.id, { config: structuredClone(item), key: next.codex ?? '' }); changed(); return true; },
      async update(item, next) { store.set(item.id, { config: structuredClone(item), key: next.codex ?? store.get(item.id)!.key }); changed(); return true; },
    },
    link: {
      isOnline: (deviceId) => network.peers.has(deviceId),
      canBeAsked: () => !network.remoteOff.has(id),
      invoke: (deviceId, channel, args) => network.invoke(id, deviceId, channel, args),
    },
    onChanged() {},
  });
  network.peers.set(id, {
    keys,
    told: (key) => { sync.notifyPreferenceChanged(key); keys.notifyPreferenceChanged(key); },
  });
  const ports = { sync, recorder, switch: control, use, keys, deviceId: () => session.deviceId };
  keys.start();
  use.start();
  return {
    keys, store,
    key: (providerId: string) => store.get(providerId)?.key,
    put(providerId: string, key: string, baseUrl?: string) { store.set(providerId, { config: config(providerId, baseUrl), key }); changed(); },
    drop(providerId: string) { store.delete(providerId); changed(); },
    view: () => buildProviderUseView(ports),
    cell: (entryKey: string) => buildProviderUseView(ports).entries.find((entry) => entry.key === entryKey)?.cells[id],
    choose: (entryKey: string, deviceId: string, mode: 'direct' | 'off') => setProviderUseCell(ports, { entryKey, deviceId, choice: { mode } }),
    turn(on: boolean) { state.on = on; for (const listener of [...switchListeners]) listener(); },
  };
}

describe('provider keys and the table of computers', () => {
  let network: ReturnType<typeof createNetwork>;
  let studio: ReturnType<typeof computer>;
  let laptop: ReturnType<typeof computer>;
  beforeEach(async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    network = createNetwork();
    studio = computer(network, 'studio');
    laptop = computer(network, 'laptop');
    studio.put('acme', 'sk-1');
    await settle();
  });
  afterEach(() => { vi.useRealTimers(); });

  const pair = async () => {
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    await laptop.keys.act({ type: 'join' });
    await settle(1_000);
    await laptop.keys.act({ type: 'join-answer', same: true });
    await studio.keys.act({ type: 'answer', id: studio.view().keys!.asking!.id, allow: true });
    await settle();
  };

  it('turns "through the other computer" into "direct" once the key is here', async () => {
    expect(laptop.cell(ACME)).toMatchObject({ mode: 'via', via: ['studio'], canDirect: false });
    await pair();
    expect(laptop.key('acme')).toBe('sk-1');
    expect(laptop.cell(ACME)).toMatchObject({ mode: 'direct', status: 'ready', canDirect: true });
    expect(laptop.view().entries).toHaveLength(1);
    expect(laptop.view().keys).toMatchObject({ enabled: true, approved: true, entries: { [ACME]: 'synced' } });
  });

  it('leaves it off after deleting here, and brings it back when this computer is set to direct from elsewhere', async () => {
    await pair();
    laptop.drop('acme');
    await settle(300_000);
    expect(laptop.key('acme')).toBeUndefined();
    expect(laptop.cell(ACME)).toMatchObject({ mode: 'off', canDirect: true });
    expect(studio.key('acme')).toBe('sk-1');
    expect(await studio.choose(ACME, 'laptop', 'direct')).toEqual({ status: 'saved' });
    await settle();
    expect(laptop.key('acme')).toBe('sk-1');
    expect(laptop.cell(ACME)).toMatchObject({ mode: 'direct', status: 'ready' });
  });

  it('never replaces a different supplier that happens to share the name', async () => {
    laptop.put('acme', 'sk-other', 'https://somewhere-else.example.com');
    await settle();
    await pair();
    studio.put('acme', 'sk-2');
    await settle(300_000);
    expect(laptop.key('acme')).toBe('sk-other');
    expect(studio.key('acme')).toBe('sk-2');
  });

  it('keeps suppliers that point at the computer itself out', async () => {
    studio.put('lmstudio', 'sk-local', 'http://localhost:1234');
    await settle();
    await pair();
    expect([...laptop.store.keys()]).toEqual(['acme']);
    expect(JSON.stringify(network.server.value(PROVIDER_KEY_SYNC_KEY))).not.toContain(providerIdDigest('provider', 'lmstudio'));
  });

  it('stops with the table switch and carries on when it is back', async () => {
    await pair();
    laptop.turn(false);
    await settle();
    expect(laptop.view().keys).toBeUndefined();
    studio.put('acme', 'sk-2');
    await settle();
    expect(laptop.key('acme')).toBe('sk-1');
    laptop.turn(true);
    await settle();
    expect(laptop.key('acme')).toBe('sk-2');
  });

  it('says why the other computer could not be asked, and refuses strangers without details', async () => {
    await studio.keys.act({ type: 'set-enabled', enabled: true });
    await settle();
    network.remoteOff.add('studio');
    await laptop.keys.act({ type: 'join' });
    await settle(1_000);
    expect(laptop.view().keys!.join).toEqual({ phase: 'failed', reason: 'remote-off' });
    await expect(studio.keys.channel.handle('laptop', { v: 1, action: 'pull', id: '0'.repeat(36), box: 'x' }))
      .rejects.toThrow('[KEY_SYNC_NOT_APPROVED]');
    await expect(studio.keys.channel.handle('laptop', { action: 'dump' })).rejects.toThrow('[KEY_SYNC_INVALID]');
    await expect(laptop.keys.channel.handle('studio', { v: 1, action: 'pull', id: '0'.repeat(36), box: 'x' }))
      .rejects.toThrow('[KEY_SYNC_UNAVAILABLE]');
  });
});

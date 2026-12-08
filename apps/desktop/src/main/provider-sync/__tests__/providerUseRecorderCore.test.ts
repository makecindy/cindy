import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_LIST_INDEX_KEY,
  PROVIDER_USE_HEADER_KEY,
  providerDefinitionKey,
  providerDeviceStatusKey,
  providerUseColumnKey,
} from '@cindy/model-providers/provider-use';
import { AccountPreferenceError, createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import { providerIdDigest, type LocalProviderFact, type ProviderIdScope } from '../localProviderFacts.js';
import { createProviderSync } from '../providerSyncCore.js';
import { PROVIDER_USE_RECORD_DELAY_MS, PROVIDER_USE_RECORD_MAX_DELAY_MS, createProviderUseRecorder } from '../providerUseRecorderCore.js';
import { chatServer, disk, type Session } from './providerSyncFixtures.js';

const STUDIO = 'studio-1';
const LAPTOP = 'laptop-2';
const START = 1_800_000_000_000;
const LIST = PROVIDER_LIST_INDEX_KEY;
const HEADER = PROVIDER_USE_HEADER_KEY;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Server = ReturnType<typeof chatServer>;
type Disk = ReturnType<typeof disk>;

function computer(server: Server, options: { id: string; name?: string; files?: Disk; record?: Disk; clockAhead?: number }) {
  const session: Session = { account: 'alice', online: true, deviceId: options.id };
  const now = () => Date.now() + (options.clockAhead ?? 0);
  const files = options.files ?? disk();
  const record = options.record ?? disk();
  const messages: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const log = {
    info: (message: string, meta?: Record<string, unknown>) => { messages.push({ message, ...(meta ? { meta } : {}) }); },
    warn: (message: string, meta?: Record<string, unknown>) => { messages.push({ message, ...(meta ? { meta } : {}) }); },
  };
  const sync = createProviderSync({
    preferences: createAccountPreferences({ request: server.client(session), operationPrefix: 'providers' }),
    storage: files.open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    appVersion: () => '1.0.0',
    now,
    log,
  });
  const local = {
    name: options.name ?? options.id,
    platform: 'darwin',
    providers: [] as LocalProviderFact[] | null,
    looked: 0,
    hold: undefined as Promise<void> | undefined,
    recordBroken: undefined as Error | undefined,
  };
  const storage = record.open(session);
  const recorder = createProviderUseRecorder({
    sync,
    storage: {
      async load(account) {
        if (local.recordBroken) throw local.recordBroken;
        return storage.load(account);
      },
      update: (account, change) => storage.update(account, change),
    },
    account: () => session.account,
    deviceId: () => session.deviceId,
    device: () => ({ name: local.name, platform: local.platform }),
    readLocalProviders: async () => {
      local.looked += 1;
      const found = local.providers;
      await local.hold;
      return found;
    },
    now,
    log,
  });
  return {
    sync,
    recorder,
    session,
    files,
    record,
    local,
    messages,
    start() {
      sync.start();
      recorder.start();
    },
    async changed(providers?: LocalProviderFact[]) {
      if (providers) local.providers = providers;
      recorder.schedule();
      await vi.advanceTimersByTimeAsync(MINUTE);
    },
    async told(...keys: string[]) {
      for (const key of keys) sync.notifyPreferenceChanged(key);
      await vi.advanceTimersByTimeAsync(MINUTE);
    },
  };
}

type Computer = ReturnType<typeof computer>;

const idsByDigest = new Map<string, string>();

function digest(scope: ProviderIdScope, id: string): string {
  const made = providerIdDigest(scope, id);
  idsByDigest.set(made, id);
  return made;
}

function keyOf(readable: string): string {
  const plugin = /^plugin:([^:]+):([^:]+)$/.exec(readable);
  if (plugin) return `plugin:${digest('plugin', plugin[1]!)}:${digest('engine', plugin[2]!)}`;
  const subscription = /^sub:([^:]+):(.+)$/.exec(readable);
  if (subscription) return `sub:${subscription[1]}:${digest('provider', subscription[2]!)}`;
  const carried = /^(.+)([~@])([^~@]+)$/.exec(readable);
  if (carried) return `${digest('provider', carried[1]!)}${carried[2]}${carried[3]}`;
  return digest('provider', readable);
}

function readable(key: string): string {
  const id = (made: string) => {
    const known = idsByDigest.get(made);
    if (known === undefined) throw new Error(`${key} is not made from an id this test uses`);
    return known;
  };
  const plugin = /^plugin:([a-f0-9]{32}):([a-f0-9]{32})$/.exec(key);
  if (plugin) return `plugin:${id(plugin[1]!)}:${id(plugin[2]!)}`;
  const subscription = /^sub:([^:]+):([a-f0-9]{32})$/.exec(key);
  if (subscription) return `sub:${subscription[1]}:${id(subscription[2]!)}`;
  const carried = /^([a-f0-9]{32})([~@])([^~@]+)$/.exec(key);
  if (carried) return `${id(carried[1]!)}${carried[2]}${carried[3]}`;
  if (/^[a-f0-9]{32}$/.test(key)) return id(key);
  throw new Error(`${key} is not the digest of an id`);
}

const readableKeys = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [readable(key), value]));

function fact(kind: LocalProviderFact['kind'], localId: string, over: Partial<LocalProviderFact> = {}): LocalProviderFact {
  digest('provider', localId);
  if (over.plugin) {
    digest('plugin', over.plugin.ghostId);
    digest('engine', over.plugin.harnessId);
  }
  return { localId, kind, name: localId, presence: 'here', use: { mode: 'direct' }, status: 'ready', ...over };
}

const builtin = (id: string, over: Partial<LocalProviderFact> = {}) => fact('builtin', id, { family: id, ...over });

const place = (address: string) => createHash('sha256').update(address).digest('hex');

const placed = (address: string, by?: string) =>
  ({ v: 1, fingerprint: place(address), updatedAt: expect.any(Number), updatedBy: by ?? expect.any(String) });

function api(id: string, over: Partial<LocalProviderFact> & { baseUrl?: string } = {}): LocalProviderFact {
  const { baseUrl, ...rest } = over;
  return fact('api', id, { fingerprint: place(baseUrl ?? `https://${id}.example/v1`), ...rest });
}

const engine = (harnessId: string, instance: string, over: Partial<LocalProviderFact> = {}) =>
  fact('plugin-engine', `acp-plugin:${instance}:${harnessId}`, { name: harnessId, plugin: { ghostId: 'acme', harnessId }, ...over });

function entries(server: Server, account = 'alice'): Record<string, Record<string, unknown>> {
  const stored = (server.value(LIST, account) as { entries?: Record<string, Record<string, unknown>> } | undefined)?.entries ?? {};
  const live: Record<string, Record<string, unknown>> = {};
  for (const [key, listed] of Object.entries(stored)) {
    const entry = { ...listed };
    delete entry.updatedAt;
    if (entry.deleted) continue;
    if (typeof entry.conflictWith === 'string') entry.conflictWith = readable(entry.conflictWith);
    live[readable(key)] = entry;
  }
  return live;
}

const names = (server: Server) => Object.fromEntries(Object.entries(entries(server)).map(([key, entry]) => [key, entry.name]));

const devices = (server: Server, account = 'alice') =>
  (server.value(HEADER, account) as { devices?: Record<string, Record<string, unknown>> } | undefined)?.devices ?? {};

function uses(server: Server, deviceId: string, account = 'alice'): Record<string, string> {
  const cells = (server.value(providerUseColumnKey(deviceId), account) as
    { cells?: Record<string, { mode: string; via?: string[] }> } | undefined)?.cells ?? {};
  return Object.fromEntries(Object.entries(cells).map(([key, cell]) => [readable(key), cell.mode === 'via' ? `via ${(cell.via ?? []).join(',')}` : cell.mode]));
}

function statuses(server: Server, deviceId: string, account = 'alice'): Record<string, string> | undefined {
  const reported = (server.value(providerDeviceStatusKey(deviceId), account) as { entries?: Record<string, string> } | undefined)?.entries;
  return reported ? readableKeys(reported) : undefined;
}

const defined = (server: Server, entryKey: string, account = 'alice') =>
  server.value(providerDefinitionKey(keyOf(entryKey)), account) as Record<string, unknown> | undefined;

const posts = (server: Server) => server.log.filter((line) => line.startsWith('POST'));
const asked = (server: Server, line: string) => server.log.filter((entry) => entry === line).length;
const column = (deviceId: string) => `POST column:${deviceId}`;
const definitionOf = (entryKey: string) => providerDefinitionKey(keyOf(entryKey));
const settle = () => vi.advanceTimersByTimeAsync(0);

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

function push(server: Server, ...targets: Computer[]) {
  server.intercept((call) => {
    if (call.method !== 'POST') return;
    setTimeout(() => {
      for (const target of targets) target.sync.notifyPreferenceChanged(call.key);
    }, 0);
  });
}

async function recorded(server: Server, options: Parameters<typeof computer>[1], providers: LocalProviderFact[]) {
  const target = computer(server, options);
  target.local.providers = providers;
  target.start();
  await vi.advanceTimersByTimeAsync(MINUTE);
  server.log.length = 0;
  target.local.looked = 0;
  return target;
}

describe('recording this computer in the account\'s provider list', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('the first time', () => {
    it('records the computer, what it has, how it uses each of them and their status, one write per record', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO, name: 'Studio' });
      studio.local.providers = [
        builtin('anthropic', { name: 'Anthropic' }),
        builtin('openai', { presence: 'known', status: 'needs-login' }),
        api('deepseek', { use: { mode: 'off' }, status: 'needs-key' }),
        fact('subscription', 'claude-2', { name: 'Claude Max', family: 'anthropic', status: 'needs-login' }),
        fact('local-model', 'ollama', { status: 'serving-closed' }),
        engine('codex', 'acme-1', { use: { mode: 'via', via: [LAPTOP] } }),
      ];
      studio.start();
      await vi.advanceTimersByTimeAsync(MINUTE);

      const origin = { deviceId: STUDIO, migrated: true };
      expect(entries(server)).toEqual({
        anthropic: { kind: 'builtin', name: 'Anthropic', family: 'anthropic', origin },
        deepseek: { kind: 'api', name: 'deepseek', origin },
        [`sub:${STUDIO}:claude-2`]: { kind: 'subscription', name: 'Claude Max', family: 'anthropic', origin },
        [`ollama@${STUDIO}`]: { kind: 'local-model', name: 'ollama', homeDeviceId: STUDIO, origin },
        'plugin:acme:codex': { kind: 'plugin-engine', name: 'codex', origin },
      });
      const registered = devices(server)[STUDIO]!;
      expect(registered).toEqual({ name: 'Studio', platform: 'darwin', addedAt: registered.addedAt, legacy: true, migratedAt: registered.addedAt });
      expect(registered.addedAt).toBeGreaterThan(START);
      expect(uses(server, STUDIO)).toEqual({
        anthropic: 'direct',
        deepseek: 'off',
        [`sub:${STUDIO}:claude-2`]: 'direct',
        [`ollama@${STUDIO}`]: 'direct',
        'plugin:acme:codex': `via ${LAPTOP}`,
      });
      expect(defined(server, 'deepseek')).toEqual(placed('https://deepseek.example/v1', STUDIO));
      expect(statuses(server, STUDIO)).toEqual({
        anthropic: 'ready',
        deepseek: 'needs-key',
        [`sub:${STUDIO}:claude-2`]: 'needs-login',
        [`ollama@${STUDIO}`]: 'serving-closed',
        'plugin:acme:codex': 'ready',
      });
      expect(posts(server).sort()).toEqual([
        column(STUDIO),
        'POST header',
        'POST list',
        `POST ${definitionOf('deepseek')}`,
        `POST ${providerDeviceStatusKey(STUDIO)}`,
      ].sort());
      expect(server.log.filter((line) => line.includes(providerDefinitionKey('')) && !line.includes(keyOf('deepseek')))).toEqual([]);
    });

    it('says nowhere what a provider goes by on this computer', async () => {
      const server = chatServer();
      const ids = ['me@example.com-relay', 'claude-of-dash', 'ollama of dash', 'acp-plugin:dash-instance:private-engine', 'dash-private-plugin', 'private-engine'];
      await recorded(server, { id: STUDIO }, [
        api(ids[0]!, { name: 'Relay' }),
        fact('subscription', ids[1]!, { name: 'Claude', family: 'anthropic' }),
        fact('local-model', ids[2]!, { name: 'Ollama' }),
        fact('plugin-engine', ids[3]!, { name: 'Engine', plugin: { ghostId: ids[4]!, harnessId: ids[5]! } }),
      ]);
      await recorded(server, { id: LAPTOP }, [api(ids[0]!, { name: 'Relay', baseUrl: 'https://elsewhere.example/v1' })]);

      expect(Object.keys(entries(server)).sort()).toEqual([
        ids[0], `${ids[0]}~${LAPTOP}`, `${ids[2]}@${STUDIO}`, `plugin:${ids[4]}:${ids[5]}`, `sub:${STUDIO}:${ids[1]}`,
      ].sort());
      const sent = JSON.stringify([...server.rows()]);
      for (const id of [...ids, 'dash', 'example']) expect(sent).not.toContain(id);
      for (const key of server.rows().keys()) expect(key).toMatch(/^providers\.[a-z]+\.v1(:[a-f0-9~@:]*(studio-1|laptop-2)?[a-f0-9~@:]*)?$/);
    });

    it('then stays quiet, and looks again without writing when it is told something may have changed', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), api('deepseek')]);
      await vi.advanceTimersByTimeAsync(24 * HOUR);
      expect(server.log).toEqual([]);
      expect(studio.local.looked).toBe(0);

      const touched = studio.record.touched();
      await studio.changed();
      expect(studio.local.looked).toBe(1);
      expect(server.log).toEqual([]);
      expect(studio.record.touched() - touched).toBe(1);
    });

    it('does not write an address into a name, and records a computer that points at itself as using it directly', async () => {
      const server = chatServer();
      await recorded(server, { id: STUDIO, name: 'dash@example.com' }, [
        builtin('anthropic', { use: { mode: 'via', via: [STUDIO] } }),
        builtin('openai', { use: { mode: 'via', via: [STUDIO, LAPTOP, LAPTOP] } }),
      ]);
      expect(devices(server)[STUDIO]).toMatchObject({ name: 'Computer' });
      expect(JSON.stringify([...server.rows().values()])).not.toContain('@example');
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', openai: `via ${LAPTOP}` });
    });

    it('waits until the list and the table have been read', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = [builtin('anthropic')];
      studio.session.online = false;
      studio.start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(studio.local.looked).toBe(0);
      expect(posts(server)).toEqual([]);
      expect(studio.sync.snapshot().pending).toBe(0);

      studio.session.online = true;
      await studio.sync.sync();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
    });

    it.each([
      ['the list', LIST],
      ['the table', HEADER],
      ['its own column', providerUseColumnKey(STUDIO)],
    ])('writes nothing while %s is from a newer version', async (_what, key) => {
      const server = chatServer();
      server.put(HEADER, { v: 1, devices: { [STUDIO]: { name: STUDIO, platform: 'darwin', addedAt: START } }, deviceDefaults: {} });
      server.put(key, { v: 2, future: true });
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = [builtin('anthropic'), api('deepseek')];
      studio.start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(posts(server)).toEqual([]);
      expect(studio.local.looked).toBe(0);
      expect(server.value(key)).toEqual({ v: 2, future: true });
    });

    it('waits for this computer to know what it has, trying again less and less often', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = null;
      studio.start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(studio.local.looked).toBe(13);
      expect(posts(server)).toEqual([]);

      studio.local.providers = [builtin('anthropic')];
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
      expect(Object.keys(devices(server))).toEqual([STUDIO]);
    });

    it('records what changed here two seconds after this computer is ready again, however long it was not', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), builtin('openai')]);
      studio.local.providers = null;
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(3 * HOUR);
      expect(server.log).toEqual([]);

      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } }), builtin('openai')];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', openai: 'direct' });
      await vi.advanceTimersByTimeAsync(1);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: 'direct' });

      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } }), builtin('openai', { use: { mode: 'off' } })];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: 'off' });
    });

    it('starts over with short waits each time this computer stops being ready, and after it was stopped', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      const looksInHalfAMinute = async () => {
        studio.local.looked = 0;
        studio.local.providers = null;
        studio.recorder.schedule();
        await vi.advanceTimersByTimeAsync(30_000);
        return studio.local.looked;
      };
      expect(await looksInHalfAMinute()).toBe(4);
      await vi.advanceTimersByTimeAsync(HOUR);

      await studio.changed([builtin('anthropic')]);
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(await looksInHalfAMinute()).toBe(4);
      await vi.advanceTimersByTimeAsync(HOUR);

      studio.recorder.stop();
      studio.recorder.start();
      expect(await looksInHalfAMinute()).toBe(4);
    });
  });

  describe('afterwards', () => {
    it('writes a switch that was changed on this computer, two seconds later and in one go', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), builtin('openai'), api('deepseek')]);

      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } }), builtin('openai'), api('deepseek')];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(1_000);
      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } }), builtin('openai', { use: { mode: 'via', via: [LAPTOP] } }), api('deepseek')];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(999);
      expect(server.log).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: `via ${LAPTOP}`, deepseek: 'direct' });
      expect(server.log).toEqual([column(STUDIO)]);
      expect(studio.local.looked).toBe(1);

      await vi.advanceTimersByTimeAsync(24 * HOUR);
      expect(server.log).toEqual([column(STUDIO)]);
    });

    it('leaves a cell alone that was changed from another computer, until the switch changes here', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), builtin('openai')]);
      const laptop = await recorded(server, { id: LAPTOP }, []);
      await laptop.sync.submit({ type: 'cell.set', entryKey: keyOf('anthropic'), deviceId: STUDIO, choice: { mode: 'off' } });
      server.log.length = 0;

      await studio.told(providerUseColumnKey(STUDIO));
      expect(studio.local.looked).toBeGreaterThan(0);
      await studio.changed();
      expect(posts(server)).toEqual([]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: 'direct' });

      studio.recorder.stop();
      studio.sync.stop();
      const restarted = await recorded(server, { id: STUDIO, files: studio.files, record: studio.record }, [builtin('anthropic'), builtin('openai')]);
      await restarted.changed();
      expect(posts(server)).toEqual([]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: 'direct' });

      await restarted.changed([builtin('anthropic', { use: { mode: 'via', via: [LAPTOP] } }), builtin('openai')]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: `via ${LAPTOP}`, openai: 'direct' });
    });

    it('puts back a cell, or the whole computer, that is missing from the table', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO, name: 'Studio' }, [builtin('anthropic'), api('deepseek', { use: { mode: 'off' } })]);
      server.put(providerUseColumnKey(STUDIO), { v: 1, cells: { [keyOf('deepseek')]: { mode: 'off', updatedAt: START, updatedBy: STUDIO } } });
      await studio.told(providerUseColumnKey(STUDIO));
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', deepseek: 'off' });
      expect(posts(server)).toEqual([column(STUDIO)]);

      server.log.length = 0;
      server.put(HEADER, { v: 1, devices: {}, deviceDefaults: {} });
      await studio.told(HEADER);
      expect(devices(server)[STUDIO]).toMatchObject({ name: 'Studio', legacy: true });
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', deepseek: 'off' });
      expect(posts(server).sort()).toEqual([column(STUDIO), 'POST header']);
    });

    it('finds its bearings again from the table when its own record is lost, without writing anything', async () => {
      const server = chatServer();
      const first = await recorded(server, { id: STUDIO }, [builtin('anthropic'), api('deepseek', { use: { mode: 'off' } }), engine('codex', 'acme-1')]);
      const kept = first.record.peek();
      first.recorder.stop();
      first.sync.stop();

      const again = await recorded(server, { id: STUDIO, files: first.files }, [builtin('anthropic'), api('deepseek', { use: { mode: 'off' } }), engine('codex', 'acme-1')]);
      expect(again.record.peek()).toEqual(kept);
      const before = { list: server.value(LIST), header: server.value(HEADER), column: server.value(providerUseColumnKey(STUDIO)), definition: defined(server, 'deepseek') };
      await again.changed();
      expect(posts(server)).toEqual([]);
      expect({ list: server.value(LIST), header: server.value(HEADER), column: server.value(providerUseColumnKey(STUDIO)), definition: defined(server, 'deepseek') }).toEqual(before);
    });

    it('follows this computer where its own record is lost and the switch is no longer what the table says', async () => {
      const server = chatServer();
      const first = await recorded(server, { id: STUDIO }, [builtin('anthropic'), builtin('openai')]);
      first.recorder.stop();
      first.sync.stop();

      await recorded(server, { id: STUDIO, files: first.files }, [builtin('anthropic', { use: { mode: 'off' } }), builtin('openai')]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: 'direct' });
    });

    it('writes a change in which computers a provider is used through, their order included', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic', { use: { mode: 'via', via: [LAPTOP, 'tablet-3'] } })]);
      await studio.changed([builtin('anthropic', { use: { mode: 'via', via: ['tablet-3', LAPTOP] } })]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: `via tablet-3,${LAPTOP}` });
      expect(posts(server)).toEqual([column(STUDIO)]);
    });

    it('records a provider that was removed from this computer as not used, and leaves it in the list', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), api('deepseek'), fact('local-model', 'ollama')]);
      await studio.changed([builtin('anthropic')]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', deepseek: 'off', [`ollama@${STUDIO}`]: 'off' });
      expect(Object.keys(entries(server)).sort()).toEqual(['anthropic', 'deepseek', `ollama@${STUDIO}`]);
      expect(statuses(server, STUDIO)).toEqual({ anthropic: 'ready' });
      expect(posts(server).sort()).toEqual([column(STUDIO), `POST ${providerDeviceStatusKey(STUDIO)}`]);

      server.log.length = 0;
      await studio.changed();
      expect(server.log).toEqual([]);

      await studio.changed([builtin('anthropic'), api('deepseek')]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', deepseek: 'direct', [`ollama@${STUDIO}`]: 'off' });
      expect(posts(server)).not.toContain('POST list');

      await studio.changed([builtin('anthropic')]);
      expect(uses(server, STUDIO)).toMatchObject({ deepseek: 'off' });
      const laptop = await recorded(server, { id: LAPTOP }, []);
      await laptop.sync.submit({ type: 'cell.set', entryKey: keyOf('deepseek'), deviceId: STUDIO, choice: { mode: 'direct' } });
      server.log.length = 0;
      await studio.told(providerUseColumnKey(STUDIO));
      await studio.changed();
      expect(posts(server)).toEqual([]);
      expect(uses(server, STUDIO)).toMatchObject({ deepseek: 'direct' });
    });

    it('keeps the cell of a plugin engine that is not there right now, and reports it as not installed', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), engine('codex', 'acme-1', { use: { mode: 'via', via: [LAPTOP] } })]);
      await studio.changed([builtin('anthropic')]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', 'plugin:acme:codex': `via ${LAPTOP}` });
      expect(statuses(server, STUDIO)).toEqual({ anthropic: 'ready', 'plugin:acme:codex': 'not-installed' });
      expect(posts(server)).toEqual([`POST ${providerDeviceStatusKey(STUDIO)}`]);

      server.log.length = 0;
      await studio.changed([builtin('anthropic'), engine('codex', 'acme-2', { use: { mode: 'via', via: [LAPTOP] } })]);
      expect(statuses(server, STUDIO)).toEqual({ anthropic: 'ready', 'plugin:acme:codex': 'ready' });
      expect(posts(server)).toEqual([`POST ${providerDeviceStatusKey(STUDIO)}`]);
      expect(Object.keys(entries(server)).sort()).toEqual(['anthropic', 'plugin:acme:codex']);
    });

    it('records a plugin engine once when two copies of the plugin are installed', async () => {
      const server = chatServer();
      await recorded(server, { id: STUDIO }, [
        engine('codex', 'acme-1', { use: { mode: 'off' }, status: 'serving-closed' }),
        engine('codex', 'acme-dev', { name: 'codex (dev)' }),
      ]);
      expect(entries(server)).toMatchObject({ 'plugin:acme:codex': { name: 'codex' } });
      expect(uses(server, STUDIO)).toEqual({ 'plugin:acme:codex': 'off' });
      expect(statuses(server, STUDIO)).toEqual({ 'plugin:acme:codex': 'serving-closed' });
    });

    it('does not record a provider under an entry of another kind', async () => {
      const server = chatServer();
      const laptop = await recorded(server, { id: LAPTOP }, []);
      await laptop.sync.submit({ type: 'entry.add', entryKey: keyOf('anthropic'), entry: { kind: 'api', name: 'Not the built-in one' } });
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), builtin('openai')]);
      expect(entries(server)).toMatchObject({ anthropic: { kind: 'api', name: 'Not the built-in one' }, openai: { kind: 'builtin' } });
      expect(uses(server, STUDIO)).toEqual({ openai: 'direct' });
      expect(statuses(server, STUDIO)).toEqual({ openai: 'ready' });
      expect(studio.messages).toContainEqual({ message: 'provider not recorded in the account list', meta: { kind: 'builtin', reason: 'kind' } });
    });

    it('records a provider whose kind changed as another provider', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [fact('local-model', 'lmstudio')]);
      await studio.changed([api('lmstudio')]);
      expect(entries(server)).toMatchObject({ [`lmstudio@${STUDIO}`]: { kind: 'local-model' }, lmstudio: { kind: 'api' } });
      expect(uses(server, STUDIO)).toEqual({ [`lmstudio@${STUDIO}`]: 'off', lmstudio: 'direct' });
      expect(statuses(server, STUDIO)).toEqual({ lmstudio: 'ready' });
    });

    it('does not bring back a provider that was removed from the list', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), api('deepseek')]);
      const laptop = await recorded(server, { id: LAPTOP }, []);
      await laptop.sync.submit({ type: 'entry.remove', entryKey: keyOf('deepseek') });
      await laptop.sync.submit({ type: 'entry.remove', entryKey: keyOf('anthropic') });
      server.log.length = 0;

      await studio.told(LIST);
      expect(posts(server)).toEqual([`POST ${providerDeviceStatusKey(STUDIO)}`]);
      expect(statuses(server, STUDIO)).toEqual({});
      const definitionBefore = defined(server, 'deepseek');
      server.log.length = 0;
      await studio.changed([builtin('anthropic', { use: { mode: 'off' } }), api('deepseek', { baseUrl: 'https://other.example' })]);
      expect(entries(server)).toEqual({});
      expect(server.log).toEqual([]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', deepseek: 'direct' });
      expect(defined(server, 'deepseek')).toEqual(definitionBefore);
      await studio.changed([]);
      expect(server.log).toEqual([]);

      const fresh = computer(server, { id: 'fresh-3' });
      fresh.local.providers = [api('deepseek'), builtin('anthropic')];
      fresh.start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      await fresh.changed();
      expect(entries(server)).toEqual({});
      expect(uses(server, 'fresh-3')).toEqual({});
      expect(server.log.filter((line) => line.includes(providerDefinitionKey('')))).toEqual([]);
      expect(fresh.messages.filter((entry) => entry.message === 'provider not recorded in the account list')).toEqual([
        { message: 'provider not recorded in the account list', meta: { kind: 'api', reason: 'removed' } },
        { message: 'provider not recorded in the account list', meta: { kind: 'builtin', reason: 'removed' } },
      ]);
    });

    it('does nothing once it is stopped', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      const waiting = vi.getTimerCount();
      studio.recorder.schedule();
      expect(vi.getTimerCount()).toBe(waiting + 1);
      studio.recorder.stop();
      expect(vi.getTimerCount()).toBe(waiting);
      studio.recorder.schedule();
      expect(vi.getTimerCount()).toBe(waiting);
      await studio.changed([builtin('anthropic', { use: { mode: 'off' } })]);
      await studio.told(LIST);
      expect(studio.local.looked).toBe(0);
      expect(posts(server)).toEqual([]);

      studio.recorder.start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
    });
  });

  describe('names', () => {
    it('publishes a provider name only when it was changed on this computer', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic', { name: 'Claude' })]);
      const laptop = await recorded(server, { id: LAPTOP }, [builtin('anthropic', { name: 'Anthropic (work)' })]);
      expect(names(server)).toEqual({ anthropic: 'Claude' });
      expect(posts(server)).not.toContain('POST list');

      await laptop.changed([builtin('anthropic', { name: 'Team Claude' })]);
      expect(names(server)).toEqual({ anthropic: 'Team Claude' });
      expect(posts(server)).toEqual(['POST list']);

      server.log.length = 0;
      await studio.told(LIST);
      await studio.changed();
      expect(names(server)).toEqual({ anthropic: 'Team Claude' });
      expect(posts(server)).toEqual([]);

      server.log.length = 0;
      await studio.changed([builtin('anthropic', { name: 'Team Claude' })]);
      expect(server.log).toEqual([]);
    });

    it('publishes a rename that is made right after the provider was first recorded', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = [builtin('anthropic', { name: 'Claude' })];
      studio.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(names(server)).toEqual({ anthropic: 'Claude' });

      await studio.changed([builtin('anthropic', { name: 'Team Claude' })]);
      expect(names(server)).toEqual({ anthropic: 'Team Claude' });
    });

    it('publishes the name of this computer when it changes here, and keeps what it was registered with', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO, name: 'Studio' }, [builtin('anthropic')]);
      const registered = devices(server)[STUDIO]!;
      studio.local.name = 'Studio Pro';
      await studio.changed();
      expect(devices(server)[STUDIO]).toMatchObject({ name: 'Studio Pro', addedAt: registered.addedAt, legacy: true, migratedAt: registered.migratedAt });
      expect(posts(server)).toEqual(['POST header']);

      const laptop = await recorded(server, { id: LAPTOP }, []);
      await laptop.sync.submit({ type: 'device.register', deviceId: STUDIO, name: 'Desk', platform: 'darwin' });
      server.log.length = 0;
      await studio.told(HEADER);
      await studio.changed();
      expect(devices(server)[STUDIO]).toMatchObject({ name: 'Desk' });
      expect(posts(server)).toEqual([]);
    });
  });

  describe('an API provider that two computers added', () => {
    it('is one entry when both connect to the same place, and the second computer does not overwrite it', async () => {
      const server = chatServer();
      await recorded(server, { id: STUDIO }, [api('deepseek', { name: 'DeepSeek', baseUrl: 'https://api.deepseek.example/v1' })]);
      const first = defined(server, 'deepseek');

      const laptop = await recorded(server, { id: LAPTOP }, [
        api('deepseek', { name: 'DS', baseUrl: 'https://api.deepseek.example/v1', use: { mode: 'off' } }),
      ]);
      expect(entries(server)).toEqual({ deepseek: { kind: 'api', name: 'DeepSeek', origin: { deviceId: STUDIO, migrated: true } } });
      expect(defined(server, 'deepseek')).toEqual(first);
      expect(uses(server, LAPTOP)).toEqual({ deepseek: 'off' });
      expect(statuses(server, LAPTOP)).toEqual({ deepseek: 'ready' });

      await laptop.changed([api('deepseek', { name: 'DS', baseUrl: 'https://api.deepseek.example/v1' })]);
      expect(uses(server, LAPTOP)).toEqual({ deepseek: 'direct' });
      expect(server.log).toEqual([column(LAPTOP)]);
    });

    it('is two entries when the id is the same and the place is not', async () => {
      const server = chatServer();
      await recorded(server, { id: STUDIO }, [api('relay', { baseUrl: 'https://one.example/v1' })]);
      const first = defined(server, 'relay');
      await recorded(server, { id: LAPTOP }, [api('relay', { name: 'Relay 2', baseUrl: 'https://two.example/v1', use: { mode: 'off' } })]);

      const other = `relay~${LAPTOP}`;
      expect(entries(server)).toEqual({
        relay: { kind: 'api', name: 'relay', origin: { deviceId: STUDIO, migrated: true } },
        [other]: { kind: 'api', name: 'Relay 2', conflictWith: 'relay', origin: { deviceId: LAPTOP, migrated: true } },
      });
      expect(defined(server, 'relay')).toEqual(first);
      expect(defined(server, other)).toEqual(placed('https://two.example/v1', LAPTOP));
      expect(uses(server, LAPTOP)).toEqual({ [other]: 'off' });
      expect(uses(server, STUDIO)).toEqual({ relay: 'direct' });
      expect(statuses(server, LAPTOP)).toEqual({ [other]: 'ready' });
    });

    it('gets its own entry when that id already stands for something else in the list', async () => {
      const server = chatServer();
      const laptop = await recorded(server, { id: LAPTOP }, []);
      await laptop.sync.submit({ type: 'entry.add', entryKey: keyOf('relay'), entry: { kind: 'builtin', name: 'Relay' } });
      server.log.length = 0;

      await recorded(server, { id: STUDIO }, [api('relay')]);
      expect(entries(server)).toMatchObject({ relay: { kind: 'builtin' }, [`relay~${STUDIO}`]: { kind: 'api', conflictWith: 'relay' } });
      expect(defined(server, 'relay')).toBeUndefined();
      expect(uses(server, STUDIO)).toEqual({ [`relay~${STUDIO}`]: 'direct' });
    });

    it('does not take a read that failed for a different provider', async () => {
      const server = chatServer();
      await recorded(server, { id: STUDIO }, [api('relay')]);
      const laptop = computer(server, { id: LAPTOP });
      laptop.local.providers = [api('relay', { use: { mode: 'off' } })];
      server.intercept((call) => {
        if (call.method === 'GET' && call.key === definitionOf('relay') && Date.now() < START + 2 * MINUTE) {
          throw new AccountPreferenceError('INTERNAL', 500);
        }
      });
      laptop.start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(uses(server, LAPTOP)).toEqual({});
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(Object.keys(entries(server))).toEqual(['relay']);
      expect(uses(server, LAPTOP)).toEqual({ relay: 'off' });
    });

    it('ends up as two entries when both add it at the same moment and it is not the same place', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      const laptop = await recorded(server, { id: LAPTOP, clockAhead: 5_000 }, [builtin('anthropic')]);
      studio.local.providers = [builtin('anthropic'), api('relay', { baseUrl: 'https://one.example/v1' })];
      laptop.local.providers = [builtin('anthropic'), api('relay', { baseUrl: 'https://two.example/v1' })];
      const shared = definitionOf('relay');
      const looked = gate();
      let looks = 0;
      let foundByTheSecond: unknown = 'not asked';
      server.intercept(async (call) => {
        if (call.key === shared && call.method === 'GET' && (looks += 1) === 3) {
          foundByTheSecond = server.value(shared);
          looked.open();
        }
        if (call.key === shared && call.method === 'POST' && looks < 3) await looked.wait;
      });
      studio.recorder.schedule();
      laptop.recorder.schedule();
      await vi.advanceTimersByTimeAsync(10 * MINUTE);

      expect(foundByTheSecond).toBeUndefined();
      expect(Object.keys(entries(server)).sort()).toEqual(['anthropic', 'relay', `relay~${LAPTOP}`]);
      expect(defined(server, 'relay')).toEqual(placed('https://one.example/v1', STUDIO));
      expect(defined(server, `relay~${LAPTOP}`)).toEqual(placed('https://two.example/v1', LAPTOP));
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', relay: 'direct' });
      expect(uses(server, LAPTOP)).toEqual({ anthropic: 'direct', [`relay~${LAPTOP}`]: 'direct' });

      server.log.length = 0;
      await vi.advanceTimersByTimeAsync(24 * HOUR);
      expect(server.log).toEqual([]);
    });

    it('puts the second entry back with its link to the first when it is missing from the list', async () => {
      const server = chatServer();
      await recorded(server, { id: STUDIO }, [api('relay', { baseUrl: 'https://one.example/v1' })]);
      const laptop = await recorded(server, { id: LAPTOP }, [api('relay', { baseUrl: 'https://two.example/v1' })]);
      const list = server.value(LIST) as { entries: Record<string, unknown> };
      const second = keyOf(`relay~${LAPTOP}`);
      server.put(LIST, { ...list, entries: Object.fromEntries(Object.entries(list.entries).filter(([key]) => key !== second)) });
      expect(Object.keys(entries(server))).toEqual(['relay']);

      await laptop.told(LIST);
      expect(entries(server)).toMatchObject({ relay: { kind: 'api' }, [`relay~${LAPTOP}`]: { kind: 'api', conflictWith: 'relay' } });
      expect(defined(server, `relay~${LAPTOP}`)).toEqual(placed('https://two.example/v1', LAPTOP));
      expect(uses(server, LAPTOP)).toEqual({ [`relay~${LAPTOP}`]: 'direct' });
      expect(posts(server)).toEqual(['POST list']);
    });

    it('says under its own second entry where this computer connects now, whatever it said there before its record was lost', async () => {
      const server = chatServer();
      await recorded(server, { id: STUDIO }, [api('relay', { baseUrl: 'https://one.example/v1' })]);
      const laptop = await recorded(server, { id: LAPTOP }, [api('relay', { baseUrl: 'https://two.example/v1' })]);
      expect(defined(server, `relay~${LAPTOP}`)).toEqual(placed('https://two.example/v1', LAPTOP));
      laptop.recorder.stop();
      laptop.sync.stop();

      await recorded(server, { id: LAPTOP, files: laptop.files }, [api('relay', { baseUrl: 'https://three.example/v1' })]);
      expect(defined(server, `relay~${LAPTOP}`)).toEqual(placed('https://three.example/v1', LAPTOP));
      expect(defined(server, 'relay')).toEqual(placed('https://one.example/v1', STUDIO));
      expect(Object.keys(entries(server)).sort()).toEqual(['relay', `relay~${LAPTOP}`]);
      expect(uses(server, LAPTOP)).toEqual({ [`relay~${LAPTOP}`]: 'direct' });
    });

    it('does not bring back the second entry once it was removed from the list', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [api('relay', { baseUrl: 'https://one.example/v1' })]);
      const laptop = await recorded(server, { id: LAPTOP }, [api('relay', { baseUrl: 'https://two.example/v1' })]);
      await studio.sync.submit({ type: 'entry.remove', entryKey: keyOf(`relay~${LAPTOP}`) });
      laptop.recorder.stop();
      laptop.sync.stop();
      server.log.length = 0;

      const again = computer(server, { id: LAPTOP });
      again.local.providers = [api('relay', { baseUrl: 'https://two.example/v1' })];
      again.start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      await again.changed();
      expect(Object.keys(entries(server))).toEqual(['relay']);
      expect(server.log.filter((line) => line.includes(definitionOf(`relay~${LAPTOP}`)))).toEqual([]);
      expect(asked(server, `GET ${definitionOf('relay')}`)).toBe(1);
      expect(posts(server).filter((line) => line !== `POST ${providerDeviceStatusKey(LAPTOP)}`)).toEqual([]);
    });

    it('ends up as one entry when both computers record it at the same moment', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      const laptop = computer(server, { id: LAPTOP });
      push(server, studio, laptop);
      studio.local.providers = [builtin('anthropic'), api('deepseek'), fact('local-model', 'ollama')];
      laptop.local.providers = [builtin('anthropic', { use: { mode: 'via', via: [STUDIO] } }), api('deepseek', { name: 'DS' }), builtin('openai')];
      studio.start();
      laptop.start();
      await vi.advanceTimersByTimeAsync(10 * MINUTE);

      expect(Object.keys(entries(server)).sort()).toEqual(['anthropic', 'deepseek', `ollama@${STUDIO}`, 'openai']);
      expect(Object.keys(devices(server)).sort()).toEqual([LAPTOP, STUDIO]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', deepseek: 'direct', [`ollama@${STUDIO}`]: 'direct' });
      expect(uses(server, LAPTOP)).toEqual({ anthropic: `via ${STUDIO}`, deepseek: 'direct', openai: 'direct' });
      expect(statuses(server, STUDIO)).toEqual({ anthropic: 'ready', deepseek: 'ready', [`ollama@${STUDIO}`]: 'ready' });
      expect(statuses(server, LAPTOP)).toEqual({ anthropic: 'ready', deepseek: 'ready', openai: 'ready' });
      expect(asked(server, `POST ${definitionOf('deepseek')}`)).toBe(1);
      expect(posts(server).length).toBeLessThanOrEqual(12);

      server.log.length = 0;
      await vi.advanceTimersByTimeAsync(24 * HOUR);
      expect(server.log).toEqual([]);
    });
  });

  describe('the definition of an API provider', () => {
    it('is written again when the provider is edited here, and not otherwise', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [api('deepseek')]);
      await studio.changed([api('deepseek', { use: { mode: 'off' } })]);
      expect(server.log).toEqual([column(STUDIO)]);

      server.log.length = 0;
      const before = defined(server, 'deepseek');
      await studio.changed([api('deepseek', { use: { mode: 'off' }, baseUrl: 'https://deepseek.example/v2' })]);
      expect(defined(server, 'deepseek')).toEqual(placed('https://deepseek.example/v2', STUDIO));
      expect(defined(server, 'deepseek')!.updatedAt).toBeGreaterThan(before!.updatedAt as number);
      expect(posts(server)).toEqual([`POST ${definitionOf('deepseek')}`]);
      expect(Object.keys(entries(server))).toEqual(['deepseek']);

      server.log.length = 0;
      await studio.changed([api('deepseek', { use: { mode: 'off' }, baseUrl: 'https://deepseek.example/v2', name: 'DeepSeek', status: 'needs-key' })]);
      expect(posts(server).sort()).toEqual(['POST list', `POST ${providerDeviceStatusKey(STUDIO)}`]);

      server.log.length = 0;
      await studio.changed();
      expect(server.log).toEqual([]);
    });

    it('is written for an edit made here on top of what another computer wrote with its clock ahead', async () => {
      const server = chatServer();
      await recorded(server, { id: STUDIO, clockAhead: HOUR }, [api('deepseek')]);
      const laptop = await recorded(server, { id: LAPTOP }, [api('deepseek')]);
      const before = defined(server, 'deepseek')!.updatedAt as number;
      expect(before).toBeGreaterThan(Date.now() + 30 * MINUTE);

      await laptop.changed([api('deepseek', { baseUrl: 'https://deepseek.example/v2' })]);
      expect(defined(server, 'deepseek')).toEqual(placed('https://deepseek.example/v2', LAPTOP));
      expect(defined(server, 'deepseek')!.updatedAt).toBeGreaterThan(before);
    });

    it('is left unwritten when its record has no room for it, and that is not tried again', async () => {
      const server = chatServer();
      const full = { v: 1, futureField: 'x'.repeat(70_000) };
      server.put(definitionOf('huge'), full);
      const studio = await recorded(server, { id: STUDIO }, [api('huge')]);
      expect(entries(server)).toMatchObject({ huge: { kind: 'api' } });
      expect(uses(server, STUDIO)).toEqual({ huge: 'direct' });
      expect(defined(server, 'huge')).toEqual(full);
      expect(studio.messages).toContainEqual({ message: 'provider definition not written', meta: { reason: 'too-large' } });

      await vi.advanceTimersByTimeAsync(HOUR);
      await studio.changed();
      expect(server.log).toEqual([]);
    });

    it('is written once the server can be reached again when it was edited here meanwhile', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [api('deepseek')]);
      studio.session.online = false;
      await studio.changed([api('deepseek', { baseUrl: 'https://deepseek.example/v2' })]);
      expect(defined(server, 'deepseek')).toEqual(placed('https://deepseek.example/v1'));

      studio.session.online = true;
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(defined(server, 'deepseek')).toEqual(placed('https://deepseek.example/v2'));
    });

    it('writes the original fingerprint again when the intervening edit was saved but its reply was lost', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [api('deepseek')]);
      server.loseNextReply();
      studio.local.providers = [api('deepseek', { baseUrl: 'https://deepseek.example/v2' })];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_DELAY_MS);
      expect(defined(server, 'deepseek')).toEqual(placed('https://deepseek.example/v2', STUDIO));
      const interveningStamp = defined(server, 'deepseek')!.updatedAt as number;

      server.log.length = 0;
      await studio.changed([api('deepseek')]);
      expect(defined(server, 'deepseek')).toEqual(placed('https://deepseek.example/v1', STUDIO));
      expect(defined(server, 'deepseek')!.updatedAt).toBeGreaterThan(interveningStamp);
      expect(posts(server)).toEqual([`POST ${definitionOf('deepseek')}`]);

      server.log.length = 0;
      await studio.changed();
      expect(server.log).toEqual([]);
    });

    it('does not undo a later edit from another computer with one made earlier that could not be sent', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [api('deepseek')]);
      const laptop = await recorded(server, { id: LAPTOP }, [api('deepseek')]);
      studio.session.online = false;
      await studio.changed([api('deepseek', { baseUrl: 'https://earlier.example/v1' })]);
      await laptop.changed([api('deepseek', { baseUrl: 'https://later.example/v1' })]);
      expect(defined(server, 'deepseek')).toEqual(placed('https://later.example/v1'));

      studio.session.online = true;
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(defined(server, 'deepseek')).toEqual(placed('https://later.example/v1', LAPTOP));
      server.log.length = 0;
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(server.log).toEqual([]);
    });

    it('counts a second edit made here from when it was made, not from an earlier one that could not be sent', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [api('deepseek')]);
      const laptop = await recorded(server, { id: LAPTOP }, [api('deepseek')]);
      studio.session.online = false;
      await studio.changed([api('deepseek', { baseUrl: 'https://first.example/v1' })]);
      await laptop.changed([api('deepseek', { baseUrl: 'https://between.example/v1' })]);
      expect(defined(server, 'deepseek')).toEqual(placed('https://between.example/v1'));
      await studio.changed([api('deepseek', { baseUrl: 'https://second.example/v1' })]);

      studio.session.online = true;
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(defined(server, 'deepseek')).toEqual(placed('https://second.example/v1', STUDIO));
      server.log.length = 0;
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(server.log).toEqual([]);
    });

    it('counts an edit that goes back to what could not be sent earlier from when it was made, once that was sent', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [api('deepseek')]);
      const laptop = await recorded(server, { id: LAPTOP }, [api('deepseek')]);
      studio.session.online = false;
      await studio.changed([api('deepseek', { baseUrl: 'https://first.example/v1' })]);
      studio.session.online = true;
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(defined(server, 'deepseek')).toEqual(placed('https://first.example/v1'));

      await studio.changed([api('deepseek', { baseUrl: 'https://other.example/v1' })]);
      await laptop.changed([api('deepseek', { baseUrl: 'https://between.example/v1' })]);
      expect(defined(server, 'deepseek')).toEqual(placed('https://between.example/v1'));
      await studio.changed([api('deepseek', { baseUrl: 'https://first.example/v1' })]);
      expect(defined(server, 'deepseek')).toEqual(placed('https://first.example/v1', STUDIO));
    });

    it('is not there for a provider this computer cannot say the address of, and the provider is left out', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), fact('api', 'unfinished')]);
      expect(Object.keys(entries(server))).toEqual(['anthropic']);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
      expect(statuses(server, STUDIO)).toEqual({ anthropic: 'ready' });
      expect(studio.messages).toContainEqual({ message: 'provider not recorded in the account list', meta: { kind: 'api', reason: 'no-definition' } });
    });

    it('is asked about once when it was written by a newer version, and the provider is left out', async () => {
      const server = chatServer();
      server.put(definitionOf('deepseek'), { v: 2, future: true });
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = [builtin('anthropic'), api('deepseek')];
      studio.start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      await studio.changed();
      await studio.changed([builtin('anthropic', { use: { mode: 'off' } }), api('deepseek')]);
      expect(Object.keys(entries(server))).toEqual(['anthropic']);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
      expect(server.value(definitionOf('deepseek'))).toEqual({ v: 2, future: true });
      expect(asked(server, `GET ${definitionOf('deepseek')}`)).toBe(1);
    });

    it('is tried again, less and less often, while the server cannot be reached', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      studio.sync.start();
      await settle();
      studio.session.online = false;
      studio.local.providers = [builtin('anthropic'), api('deepseek')];
      studio.recorder.start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(studio.sync.snapshot().pending).toBeGreaterThan(0);
      expect(entries(server)).toEqual({});
      expect(asked(server, `GET ${definitionOf('deepseek')}`)).toBe(13);
      expect(studio.local.looked).toBe(13);

      studio.session.online = true;
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(Object.keys(entries(server)).sort()).toEqual(['anthropic', 'deepseek']);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', deepseek: 'direct' });
      expect(defined(server, 'deepseek')).toEqual(placed('https://deepseek.example/v1'));
      expect(studio.sync.snapshot().pending).toBe(0);
    });
  });

  describe('when everything recorded for the account is thrown away', () => {
    it('records it all again as if for the first time, the fingerprints included', async () => {
      const server = chatServer();
      const here = [builtin('anthropic', { use: { mode: 'off' } }), api('relay', { baseUrl: 'https://one.example/v1' })];
      const there = [api('relay', { baseUrl: 'https://two.example/v1' })];
      const studio = await recorded(server, { id: STUDIO }, here);
      const laptop = await recorded(server, { id: LAPTOP }, there);
      expect(Object.keys(entries(server)).sort()).toEqual(['anthropic', 'relay', `relay~${LAPTOP}`]);
      for (const running of [studio, laptop]) {
        running.recorder.stop();
        running.sync.stop();
      }

      server.rows().clear();
      await recorded(server, { id: LAPTOP, files: laptop.files, record: laptop.record }, there);
      expect(entries(server)).toEqual({ relay: { kind: 'api', name: 'relay', origin: { deviceId: LAPTOP, migrated: true } } });
      expect(defined(server, 'relay')).toEqual(placed('https://two.example/v1', LAPTOP));
      expect(devices(server)[LAPTOP]).toMatchObject({ legacy: true });
      expect(uses(server, LAPTOP)).toEqual({ relay: 'direct' });
      expect(statuses(server, LAPTOP)).toEqual({ relay: 'ready' });

      await recorded(server, { id: STUDIO, files: studio.files, record: studio.record }, here);
      expect(entries(server)).toMatchObject({
        anthropic: { kind: 'builtin' },
        relay: { origin: { deviceId: LAPTOP, migrated: true } },
        [`relay~${STUDIO}`]: { kind: 'api', conflictWith: 'relay', origin: { deviceId: STUDIO, migrated: true } },
      });
      expect(defined(server, 'relay')).toEqual(placed('https://two.example/v1', LAPTOP));
      expect(defined(server, `relay~${STUDIO}`)).toEqual(placed('https://one.example/v1', STUDIO));
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', [`relay~${STUDIO}`]: 'direct' });
      expect(statuses(server, STUDIO)).toEqual({ anthropic: 'ready', [`relay~${STUDIO}`]: 'ready' });

      const fresh = await recorded(server, { id: 'fresh-3' }, [api('relay', { baseUrl: 'https://three.example/v1' })]);
      expect(uses(server, 'fresh-3')).toEqual({ 'relay~fresh-3': 'direct' });
      expect(fresh.messages).toEqual([]);
    });

    it('keeps what it knows as long as the table still has this computer, whatever else is gone', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), api('relay')]);
      const laptop = await recorded(server, { id: LAPTOP }, []);
      await laptop.sync.submit({ type: 'cell.set', entryKey: keyOf('relay'), deviceId: STUDIO, choice: { mode: 'off' } });
      studio.recorder.stop();
      studio.sync.stop();
      server.rows().delete(LIST);
      server.log.length = 0;

      await recorded(server, { id: STUDIO, files: studio.files, record: studio.record }, [builtin('anthropic'), api('relay')]);
      expect(Object.keys(entries(server)).sort()).toEqual(['anthropic', 'relay']);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', relay: 'off' });
      expect(asked(server, `GET ${definitionOf('relay')}`)).toBe(0);
    });
  });

  describe('how often it works', () => {
    it('records a change on this computer after two seconds even right after it wrote something', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic'), builtin('openai')]);
      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } }), builtin('openai')];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: 'direct' });

      await vi.advanceTimersByTimeAsync(1_000);
      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } }), builtin('openai', { use: { mode: 'off' } })];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: 'direct' });
      await vi.advanceTimersByTimeAsync(1);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off', openai: 'off' });
    });

    it('keeps to the time it set for itself while the table keeps changing', async () => {
      const server = chatServer();
      const laptop = await recorded(server, { id: LAPTOP }, [builtin('anthropic')]);
      laptop.recorder.stop();
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = null;
      studio.start();
      await vi.advanceTimersByTimeAsync(HOUR);
      const looked = studio.local.looked;

      for (let round = 0; round < 90; round += 1) {
        await laptop.sync.submit({ type: 'cell.set', entryKey: keyOf('anthropic'), deviceId: LAPTOP, choice: { mode: round % 2 ? 'direct' : 'off' } });
        studio.sync.notifyPreferenceChanged(providerUseColumnKey(LAPTOP));
        await vi.advanceTimersByTimeAsync(20_000);
      }
      expect(studio.local.looked - looked).toBe(3);
    });

    it('does not make a change on this computer wait when it arrives while a late attempt is under way', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      studio.local.providers = null;
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(studio.local.looked).toBe(4);
      const held = gate();
      studio.local.hold = held.wait;
      await vi.advanceTimersByTimeAsync(32_000);
      expect(studio.local.looked).toBe(5);

      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } })];
      studio.recorder.schedule();
      studio.local.hold = undefined;
      held.open();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
      await vi.advanceTimersByTimeAsync(1);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
    });

    it('does not keep trying, or slow down, over a provider the list has no room for', async () => {
      const server = chatServer();
      const full = Object.fromEntries(Array.from({ length: 600 }, (_, at) => [keyOf(`filler-${at}`), { kind: 'api', name: 'x'.repeat(100), updatedAt: START }]));
      server.put(LIST, { v: 1, entries: full });
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      expect(entries(server).anthropic).toBeUndefined();
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
      expect(studio.messages.filter((entry) => entry.message === 'provider use change not written')).toEqual([
        { message: 'provider use change not written', meta: { reason: 'too-large' } },
      ]);

      await vi.advanceTimersByTimeAsync(HOUR);
      expect(studio.local.looked).toBe(0);
      expect(server.log).toEqual([]);

      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } })];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
    });

    it('slows down as well when this computer itself keeps changing', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      let off = false;
      Object.defineProperty(studio.local, 'providers', {
        get: () => {
          off = !off;
          return [builtin('anthropic', { use: { mode: off ? 'off' : 'direct' } })];
        },
      });
      const telling = setInterval(() => studio.recorder.schedule(), 1_000);
      await vi.advanceTimersByTimeAsync(HOUR);
      clearInterval(telling);
      const writes = asked(server, column(STUDIO));
      expect(writes).toBeGreaterThan(6);
      expect(writes).toBeLessThanOrEqual(20);
    });

    it('does not forget that it kept writing because this computer was not ready for a moment', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      const flip = (off: boolean) => {
        studio.local.providers = [builtin('anthropic', { use: { mode: off ? 'off' : 'direct' } })];
        studio.recorder.schedule();
      };
      for (let round = 0; round < 7; round += 1) {
        flip(round % 2 === 0);
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(asked(server, column(STUDIO))).toBe(7);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });

      studio.local.providers = null;
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(4_000);
      flip(false);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
      await vi.advanceTimersByTimeAsync(1);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
    });

    it('slows down when what it writes keeps being undone', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      const own = providerUseColumnKey(STUDIO);
      server.intercept((call) => {
        if (call.method !== 'POST' || call.key !== own) return;
        setTimeout(() => {
          server.put(own, { v: 1, cells: {} });
          studio.sync.notifyPreferenceChanged(own);
        }, 0);
      });
      server.put(own, { v: 1, cells: {} });
      studio.sync.notifyPreferenceChanged(own);
      await vi.advanceTimersByTimeAsync(HOUR);
      const writes = asked(server, column(STUDIO));
      expect(writes).toBeGreaterThan(3);
      expect(writes).toBeLessThanOrEqual(14);

      server.intercept(undefined);
      await vi.advanceTimersByTimeAsync(HOUR);
      server.log.length = 0;
      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } })];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
    });
  });

  describe('what must not get lost', () => {
    it('a change that arrives while it is taking stock', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      const held = gate();
      studio.local.hold = held.wait;
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(studio.local.looked).toBe(1);

      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } })];
      studio.recorder.schedule();
      studio.local.hold = undefined;
      held.open();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
      await vi.advanceTimersByTimeAsync(1);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
      expect(studio.local.looked).toBe(2);
    });

    it('a change that could neither be sent nor kept for later', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      studio.session.online = false;
      studio.files.breakWrites();
      await studio.changed([builtin('anthropic', { use: { mode: 'off' } })]);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
      expect(studio.sync.snapshot().pending).toBe(0);
      await vi.advanceTimersByTimeAsync(HOUR - MINUTE);
      expect(studio.local.looked).toBe(13);

      studio.session.online = true;
      studio.files.breakWrites(false);
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
    });

    it('a change made here after one from another computer that this one had not heard of', async () => {
      const server = chatServer();
      const studio = await recorded(server, { id: STUDIO }, [builtin('anthropic')]);
      const laptop = await recorded(server, { id: LAPTOP, clockAhead: 30_000 }, []);
      await laptop.sync.submit({ type: 'cell.set', entryKey: keyOf('anthropic'), deviceId: STUDIO, choice: { mode: 'via', via: [LAPTOP] } });
      expect(uses(server, STUDIO)).toEqual({ anthropic: `via ${LAPTOP}` });

      studio.local.providers = [builtin('anthropic', { use: { mode: 'off' } })];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(uses(server, STUDIO)).toEqual({ anthropic: `via ${LAPTOP}` });

      await vi.advanceTimersByTimeAsync(8_000);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'off' });
      expect(studio.messages.filter((entry) => entry.message === 'provider use change not written')).toEqual([]);
    });
  });

  describe('its own record on this computer', () => {
    it('is kept per account, and a run that was under way when the account changed writes nothing', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = [builtin('anthropic'), api('deepseek')];
      const held = gate();
      studio.local.hold = held.wait;
      studio.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(studio.local.looked).toBe(1);

      studio.session.account = 'bob';
      studio.local.hold = undefined;
      held.open();
      await settle();
      expect(posts(server)).toEqual([]);
      expect(studio.record.peek('alice')).toEqual({ queue: [] });
      expect(studio.record.peek('bob')).toEqual({ queue: [] });
      expect(studio.messages).toEqual([]);

      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(server.value(LIST, 'alice')).toBeUndefined();
      expect(Object.keys(entries(server, 'bob')).sort()).toEqual(['anthropic', 'deepseek']);
      expect(uses(server, STUDIO, 'bob')).toEqual({ anthropic: 'direct', deepseek: 'direct' });
      expect(studio.record.peek('alice')).toEqual({ queue: [] });
      expect(studio.record.peek('bob')).toMatchObject({ v: 1, devices: { [STUDIO]: { entries: { 'builtin:anthropic': { key: keyOf('anthropic') } } } } });
    });

    it('stops where it is when the account changes while it is asking the server', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = [api('deepseek')];
      const held = gate();
      server.intercept((call) => (call.key === definitionOf('deepseek') && call.account === 'alice' ? held.wait : undefined));
      studio.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(asked(server, `GET ${definitionOf('deepseek')}`)).toBe(1);

      studio.session.account = 'bob';
      held.open();
      await settle();
      expect(posts(server)).toEqual([]);
      expect(studio.record.peek('alice')).toEqual({ queue: [] });
      expect(server.value(definitionOf('deepseek'), 'alice')).toBeUndefined();
    });

    it('does not carry what it knows about one account into another that is signed in to meanwhile', async () => {
      const server = chatServer();
      await recorded(server, { id: LAPTOP }, [api('relay', { baseUrl: 'https://one.example/v1' })]);
      const studio = await recorded(server, { id: STUDIO }, [api('deepseek'), api('relay', { baseUrl: 'https://two.example/v1' })]);
      expect(Object.keys(entries(server)).sort()).toEqual(['deepseek', 'relay', `relay~${STUDIO}`]);

      const held = gate();
      server.intercept((call) => (call.account === 'alice' && call.key === definitionOf('deepseek') ? held.wait : undefined));
      studio.local.providers = [api('deepseek', { baseUrl: 'https://deepseek.example/v2' }), api('relay', { baseUrl: 'https://two.example/v1' })];
      studio.recorder.schedule();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(asked(server, `GET ${definitionOf('deepseek')}`)).toBe(1);

      studio.session.account = 'bob';
      await studio.sync.sync();
      held.open();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(Object.keys(entries(server, 'bob')).sort()).toEqual(['deepseek', 'relay']);
      expect(server.value(definitionOf(`relay~${STUDIO}`), 'bob')).toBeUndefined();
      expect(defined(server, 'deepseek', 'bob')).toEqual(placed('https://deepseek.example/v2'));
    });

    it('keeps one section per computer and leaves the others in the file alone', async () => {
      const server = chatServer();
      const shared = disk();
      shared.seed({ v: 1, devices: { 'other-9': { entries: { 'builtin:xai': { key: 'xai', kind: 'builtin' } } } }, note: 'kept' });
      await recorded(server, { id: STUDIO, record: shared }, [builtin('anthropic', { use: { mode: 'off' } })]);
      expect(shared.peek()).toEqual({
        queue: [],
        v: 1,
        devices: {
          'other-9': { entries: { 'builtin:xai': { key: 'xai', kind: 'builtin' } } },
          [STUDIO]: {
            device: { name: STUDIO, platform: 'darwin' },
            entries: { 'builtin:anthropic': { key: keyOf('anthropic'), kind: 'builtin', name: 'anthropic', choice: { mode: 'off' } } },
          },
        },
      });
    });

    it('is not read or rewritten when a newer version wrote it', async () => {
      const server = chatServer();
      const record = disk();
      record.seed({ v: 2, devices: { [STUDIO]: { anything: true } } });
      const studio = computer(server, { id: STUDIO, record });
      studio.local.providers = [builtin('anthropic')];
      studio.start();
      await vi.advanceTimersByTimeAsync(MINUTE);
      await studio.changed();
      expect(posts(server)).toEqual([]);
      expect(record.peek()).toEqual({ queue: [], v: 2, devices: { [STUDIO]: { anything: true } } });
      expect(studio.messages.filter((entry) => entry.message === 'provider use record was written by a newer version')).toHaveLength(1);
    });

    it('writes nothing to the server while it cannot be read, and says so once without the path', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = [builtin('anthropic')];
      studio.local.recordBroken = Object.assign(new Error('EACCES: permission denied, open /Users/alice/record.json'), { code: 'EACCES' });
      studio.start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(posts(server)).toEqual([]);
      expect(studio.local.looked).toBe(13);
      expect(studio.messages).toEqual([{ message: 'provider use record failed', meta: { code: 'EACCES' } }]);

      studio.local.recordBroken = undefined;
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct' });
    });

    it('does not write the table twice when the record could not be saved the first time', async () => {
      const server = chatServer();
      const studio = computer(server, { id: STUDIO });
      studio.local.providers = [builtin('anthropic'), api('deepseek')];
      studio.record.breakWrites();
      studio.start();
      await vi.advanceTimersByTimeAsync(HOUR);
      expect(uses(server, STUDIO)).toEqual({ anthropic: 'direct', deepseek: 'direct' });
      expect(posts(server).sort()).toEqual([
        column(STUDIO),
        'POST header',
        'POST list',
        `POST ${definitionOf('deepseek')}`,
        `POST ${providerDeviceStatusKey(STUDIO)}`,
      ].sort());
      expect(studio.record.peek()).toEqual({ queue: [] });

      studio.record.breakWrites(false);
      server.log.length = 0;
      await vi.advanceTimersByTimeAsync(PROVIDER_USE_RECORD_MAX_DELAY_MS);
      expect(posts(server)).toEqual([]);
      expect(studio.record.peek()).toMatchObject({
        devices: { [STUDIO]: { entries: { 'api:deepseek': { key: keyOf('deepseek'), def: { hash: place('https://deepseek.example/v1') } } } } },
      });
    });
  });
});

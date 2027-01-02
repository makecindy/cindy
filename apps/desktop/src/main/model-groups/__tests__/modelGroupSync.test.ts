import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeModelGroupsConfig, type ModelGroupsConfig } from '../../../shared/modelGroups.js';
import { AccountPreferenceError, createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import { MODEL_GROUP_SYNC_INDEX_KEY, modelGroupUnitKey, modelGroupUnitRef } from '../modelGroupSyncDoc.js';
import { MODEL_GROUP_SYNC_DEBOUNCE_MS, createModelGroupSync } from '../modelGroupSyncCore.js';

const STUDIO = 'studio';
const LAPTOP = 'laptop';

const candidate = (providerId: string, extra: Record<string, unknown> = {}) => ({ agentKind: 'cc', providerId, model: 'opus', ...extra });
const route = (id: string, name: string, candidates: unknown[] = [candidate('anthropic')], extra: Record<string, unknown> = {}) =>
  ({ id, name, strategy: 'order', candidates, ...extra });
const config = (raw: Record<string, unknown>): ModelGroupsConfig => normalizeModelGroupsConfig(raw);

function createServer() {
  const rows = new Map<string, { value: unknown; revision: number }>();
  const listeners = new Set<(key: string) => void>();
  const log: string[] = [];
  const server = {
    rows, log,
    offline: new Set<string>(),
    beforeWrite: null as ((key: string, device: string) => void | Promise<void>) | null,
    subscribe: (listener: (key: string) => void) => { listeners.add(listener); },
    value: (key: string) => rows.get(key)?.value as Record<string, never> | undefined,
    unit: (kind: 'route' | 'source' | 'auto', id: string) => server.value(modelGroupUnitKey(modelGroupUnitRef(kind, id))) as
      { deleted?: true; value: Record<string, unknown> } | undefined,
    preferences: (device: string) => createAccountPreferences({
      operationPrefix: 'test',
      request: async (path, init) => {
        if (server.offline.has(device)) throw new AccountPreferenceError('OFFLINE');
        init.assertCurrent?.();
        if (init.method === 'GET') {
          const key = decodeURIComponent(path.split('key=')[1]!);
          log.push(`${device} read ${key}`);
          const row = rows.get(key);
          return row ? [{ key, ...structuredClone(row) }] : [];
        }
        const body = init.body as { key: string; expectedRevision: number; value: unknown };
        await server.beforeWrite?.(body.key, device);
        if ((rows.get(body.key)?.revision ?? 0) !== body.expectedRevision) throw new AccountPreferenceError('REVISION_CONFLICT', 409);
        rows.set(body.key, { value: structuredClone(body.value), revision: body.expectedRevision + 1 });
        log.push(`${device} write ${body.key}`);
        for (const listener of listeners) listener(body.key);
        return { revision: body.expectedRevision + 1 };
      },
    }),
  };
  return server;
}

type Server = ReturnType<typeof createServer>;

function createComputer(server: Server, device: string, initial: Record<string, unknown> = {}, bound: string[] = []) {
  let stored = config({ routes: [], ...initial });
  let revision = 1;
  let missing = false;
  let file: unknown = null;
  let account: string | null = 'dash';
  let ids = 0;
  let facts: string[] | null = bound;
  const listeners = new Set<() => void>();
  const applied = vi.fn();
  const warnings: string[] = [];
  const beforeStoreWrite: { run: (() => void) | null } = { run: null };
  const create = () => createModelGroupSync({
    preferences: server.preferences(device),
    storage: {
      load: async () => structuredClone(file),
      update: async (_account, change) => { file = structuredClone(change(file)); },
    },
    store: {
      read: () => ({ revision: String(revision), config: structuredClone(stored), missing }),
      write: async (next, options) => {
        beforeStoreWrite.run?.();
        options.assertCurrent();
        if (options.expectedRevision !== String(revision)) return 'conflict';
        stored = config(structuredClone(next) as never);
        missing = false;
        revision += 1;
        for (const listener of listeners) listener();
        return 'saved';
      },
      onChanged: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
    account: () => account,
    deviceId: () => device,
    deviceName: () => (device === STUDIO ? 'Mac Studio' : 'MacBook Pro'),
    boundProviders: async () => (facts ? (id) => facts!.includes(id) : null),
    newId: () => `${device}-new-${(ids += 1)}`,
    now: () => Date.now(),
    onApplied: applied,
    log: { info: () => {}, warn: (message) => { warnings.push(message); } },
  });
  let sync = create();
  server.subscribe((key) => { if (!server.offline.has(device)) sync.notifyPreferenceChanged(key); });
  return {
    applied, warnings, beforeStoreWrite,
    config: () => stored,
    names: () => stored.routes.map((item) => item.name),
    edit(change: (current: ModelGroupsConfig) => Record<string, unknown>) {
      stored = config(change(structuredClone(stored)));
      missing = false;
      revision += 1;
      for (const listener of listeners) listener();
    },
    loseFile() {
      stored = config({ routes: [] });
      missing = true;
      revision += 1;
    },
    start: () => sync.start(),
    stop: () => sync.stop(),
    restart() { sync.stop(); sync = create(); sync.start(); },
    back(missed = true) { server.offline.delete(device); sync.resumed(missed); },
    signIn(next: string | null) { account = next; },
    setFacts(next: string[] | null) { facts = next; },
    sync: () => sync.sync(),
    file: () => file as { joined: boolean; before?: ModelGroupsConfig } | null,
  };
}

const settle = async (ms = 20_000) => { await vi.advanceTimersByTimeAsync(ms); };

describe('smart routing follows the account', () => {
  let server: Server;
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    server = createServer();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('brings routes, smart providers and automatic settings to the other computer, in order', async () => {
    const studio = createComputer(server, STUDIO, {
      routes: [route('b', 'Second'), route('a', 'First', [candidate('openai', { weight: 3 }), candidate('anthropic', { off: true })])],
      sourceRoutes: [{ id: 's', name: 'Mine', strategy: 'expiring', sources: [{ providerId: 'anthropic', tier: 'fallback' }] }],
      hiddenAuto: ['auto:xai'], autoName: { 'auto:anthropic': 'Claude' }, autoReservePercent: { 'auto:anthropic': 20 },
    });
    const laptop = createComputer(server, LAPTOP);
    studio.start();
    await settle();
    laptop.start();
    await settle();
    expect(laptop.config()).toEqual(studio.config());
    expect(laptop.names()).toEqual(['Second', 'First']);
    expect(laptop.applied).toHaveBeenCalledTimes(1);
    expect(studio.applied).not.toHaveBeenCalled();
  });

  it('passes on edits, new routes, a new order and deletions in both directions, then goes quiet', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One'), route('b', 'Two')], autoName: { 'auto:anthropic': 'Claude' } });
    const laptop = createComputer(server, LAPTOP);
    studio.start(); laptop.start();
    await settle();
    laptop.edit((now) => ({ ...now, routes: [route('c', 'Three'), now.routes[1], { ...now.routes[0], name: 'One again' }] }));
    await settle();
    expect(studio.names()).toEqual(['Three', 'Two', 'One again']);
    studio.edit((now) => ({ ...now, routes: now.routes.filter((item) => item.id !== 'b'), autoName: {} }));
    await settle();
    expect(laptop.names()).toEqual(['Three', 'One again']);
    expect(laptop.config().autoName).toBeUndefined();
    expect(server.unit('route', 'b')).toMatchObject({ deleted: true });
    expect(server.unit('route', 'b')).not.toHaveProperty('value');
    server.log.length = 0;
    await settle(3_600_000);
    expect(server.log).toEqual([]);
  });

  it('keeps a source that only lives on one computer on that computer', async () => {
    const studio = createComputer(server, STUDIO, {
      routes: [route('a', 'Code', [candidate('second-login', { weight: 2 }), candidate('anthropic', { accountId: 'acct-1', allowCredits: true }), candidate('openai')])],
    }, ['second-login']);
    const laptop = createComputer(server, LAPTOP, {}, ['laptop-model']);
    studio.start();
    await settle();
    laptop.start();
    await settle();
    expect(laptop.config().routes[0]!.candidates).toEqual([
      candidate('second-login', { agentDeviceId: STUDIO, weight: 2 }), candidate('anthropic', { agentDeviceId: STUDIO }), candidate('openai'),
    ]);
    laptop.edit((now) => ({ routes: [{ ...now.routes[0], candidates: [candidate('laptop-model'), { ...now.routes[0]!.candidates[1], weight: 5 }, now.routes[0]!.candidates[0]] }] }));
    await settle();
    expect(studio.config().routes[0]!.candidates).toEqual([
      candidate('laptop-model', { agentDeviceId: LAPTOP }), candidate('anthropic', { accountId: 'acct-1', allowCredits: true, weight: 5 }), candidate('second-login', { weight: 2 }),
    ]);
  });

  it('does not reshuffle accounts of another computer when only the name changes here', async () => {
    const accounts = [candidate('anthropic', { accountId: 'x' }), candidate('openai'), candidate('anthropic', { accountId: 'y', weight: 4 })];
    const studio = createComputer(server, STUDIO, {
      routes: [route('a', 'Code', accounts)],
      sourceRoutes: [{ id: 's', name: 'Mine', strategy: 'order', sources: [{ providerId: 'anthropic' }], accountSettings: [{ providerId: 'anthropic', accountId: 'x', weight: 7 }], sourceOrder: ['\u0000anthropic\u0000y', '\u0000anthropic\u0000x'] }],
    });
    const laptop = createComputer(server, LAPTOP);
    studio.start(); laptop.start();
    await settle();
    expect(laptop.config().routes[0]!.candidates).toHaveLength(2);
    expect(laptop.config().sourceRoutes![0]!.accountSettings).toBeUndefined();
    laptop.edit((now) => ({ routes: [{ ...now.routes[0], name: 'Coding' }], sourceRoutes: [{ ...now.sourceRoutes![0], effort: 'high' }] }));
    await settle();
    expect(studio.config().routes[0]).toMatchObject({ name: 'Coding', candidates: accounts });
    expect(studio.config().sourceRoutes![0]).toMatchObject({
      effort: 'high', accountSettings: [{ providerId: 'anthropic', accountId: 'x', weight: 7 }], sourceOrder: ['\u0000anthropic\u0000y', '\u0000anthropic\u0000x'],
    });
  });

  it('joins a computer that already has its own setup without losing either side', async () => {
    const studio = createComputer(server, STUDIO, {
      routes: [route('a', 'Code'), route('copied', 'Writing')], autoName: { 'auto:anthropic': 'Claude' },
      autoSources: { 'auto:anthropic': [{ providerId: 'anthropic', weight: 2 }] },
    });
    const laptop = createComputer(server, LAPTOP, {
      routes: [route('z', 'Code', [candidate('xai')]), route('copied', 'Writing', [candidate('openai')]), route('own', 'Only here')],
      autoName: { 'auto:anthropic': 'Mine' }, autoStrategy: { 'auto:anthropic': 'order' },
      autoSources: { 'auto:anthropic': [{ providerId: 'anthropic', weight: 9 }, { providerId: 'relay' }] },
    });
    studio.start();
    await settle();
    laptop.start();
    await settle();
    expect(laptop.names()).toEqual(['Code', 'Writing', 'Code · MacBook Pro', 'Only here', 'Writing · MacBook Pro']);
    expect(laptop.config().routes.find((item) => item.id === 'z')!.name).toBe('Code · MacBook Pro');
    expect(laptop.config().routes.find((item) => item.id === 'copied')!.candidates[0]!.providerId).toBe('anthropic');
    expect(laptop.config()).toMatchObject({
      autoName: { 'auto:anthropic': 'Claude' }, autoStrategy: { 'auto:anthropic': 'order' },
      autoSources: { 'auto:anthropic': [{ providerId: 'anthropic', weight: 2 }, { providerId: 'relay' }] },
    });
    expect(studio.config()).toEqual(laptop.config());
    expect(laptop.file()!.before!.routes.map((item) => item.name)).toEqual(['Code', 'Writing', 'Only here']);
  });

  it('keeps this computer as it is when both setups together do not fit in the route limit', async () => {
    const many = (prefix: string) => Array.from({ length: 20 }, (_, index) => route(`${prefix}${index}`, `${prefix} ${index}`));
    const studio = createComputer(server, STUDIO, { routes: many('s') });
    const laptop = createComputer(server, LAPTOP, { routes: many('l') });
    studio.start();
    await settle();
    laptop.start();
    await settle();
    expect(laptop.names()).toEqual(many('l').map((item) => item.name));
    expect(laptop.warnings).toContain('model groups do not fit together, so this computer keeps its own');
    expect(laptop.file()?.joined ?? false).toBe(false);
    expect(studio.names()).toEqual(many('s').map((item) => item.name));
  });

  it('points a kept route at the renamed copy when an id clashes with a different route on the account', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('b', 'Night')] });
    const laptop = createComputer(server, LAPTOP, {
      routes: [
        route('a', 'Day', undefined, { exceptions: [{ when: { type: 'hours', from: 1, to: 5 }, use: { type: 'route', routeId: 'b' } }] }),
        route('b', 'Night', [candidate('openai')]),
      ],
    });
    studio.start();
    await settle();
    laptop.start();
    await settle();
    const day = laptop.config().routes.find((item) => item.name === 'Day')!;
    const mine = laptop.config().routes.find((item) => item.candidates[0]?.providerId === 'openai')!;
    expect(mine.id).not.toBe('b');
    expect(day.exceptions).toEqual([{ when: { type: 'hours', from: 1, to: 5 }, use: { type: 'route', routeId: mine.id } }]);
    expect(laptop.config().routes.find((item) => item.id === 'b')!.candidates[0]!.providerId).toBe('anthropic');
    expect(studio.config()).toEqual(laptop.config());
  });

  it('points an automatic route exception at the renamed copy too', async () => {
    const exception = (routeId: string) => ({ when: { type: 'hours', from: 1, to: 5 }, use: { type: 'route', routeId } });
    const studio = createComputer(server, STUDIO, { routes: [route('b', 'Night')] });
    const laptop = createComputer(server, LAPTOP, {
      routes: [route('b', 'Night', [candidate('openai')])],
      autoExceptions: { 'auto:anthropic': [exception('b')] },
    });
    studio.start();
    await settle();
    laptop.start();
    await settle();
    const mine = laptop.config().routes.find((item) => item.candidates[0]?.providerId === 'openai')!;
    expect(mine.id).not.toBe('b');
    expect(laptop.config().autoExceptions).toEqual({ 'auto:anthropic': [exception(mine.id)] });
    expect(studio.config()).toEqual(laptop.config());
  });

  it('does not duplicate routes that are identical on both computers', async () => {
    const same = { routes: [route('a', 'Code', undefined, { exceptions: [{ when: { type: 'hours', from: 1, to: 5 }, use: { type: 'route', routeId: 'b' } }] }), route('b', 'Night')] };
    const studio = createComputer(server, STUDIO, same);
    const laptop = createComputer(server, LAPTOP, same);
    studio.start();
    await settle();
    laptop.start();
    await settle();
    expect(laptop.config()).toEqual(studio.config());
    expect(laptop.names()).toEqual(['Code', 'Night']);
    expect(laptop.applied).not.toHaveBeenCalled();
  });

  it('keeps both sides when every computer joins in the same moment', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'Code'), route('copied', 'Same', [candidate('openai')])], autoName: { 'auto:anthropic': 'Claude' } });
    const laptop = createComputer(server, LAPTOP, { routes: [route('b', 'Write'), route('copied', 'Same')], autoStrategy: { 'auto:anthropic': 'order' } });
    studio.start(); laptop.start();
    await settle(120_000);
    expect(laptop.config()).toEqual(studio.config());
    expect(laptop.config()).toMatchObject({ autoName: { 'auto:anthropic': 'Claude' }, autoStrategy: { 'auto:anthropic': 'order' } });
    expect(laptop.names()).toHaveLength(4);
    const same = laptop.config().routes.filter((item) => item.name.startsWith('Same'));
    expect(same.map((item) => item.candidates[0]!.providerId).sort()).toEqual(['anthropic', 'openai']);
  });

  it('lets the later edit win and does not bring a deleted route back from an offline computer', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One'), route('b', 'Two'), route('c', 'Three')] });
    const laptop = createComputer(server, LAPTOP);
    studio.start(); laptop.start();
    await settle();
    server.offline.add(LAPTOP);
    laptop.edit((now) => ({ routes: now.routes.map((item) => (item.id === 'a' ? { ...item, name: 'Laptop first' } : item)) }));
    await settle(60_000);
    studio.edit((now) => ({ routes: now.routes.filter((item) => item.id !== 'b').map((item) => (item.id === 'a' ? { ...item, name: 'Studio later' } : item)) }));
    await settle(60_000);
    laptop.restart();
    laptop.back();
    await settle(60_000);
    expect(laptop.names()).toEqual(['Studio later', 'Three']);
    expect(studio.names()).toEqual(['Studio later', 'Three']);
  });

  it('sends what was changed offline once the connection is back', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One')] });
    const laptop = createComputer(server, LAPTOP);
    studio.start(); laptop.start();
    await settle();
    server.offline.add(LAPTOP);
    laptop.edit((now) => ({ routes: [...now.routes, route('n', 'New')] }));
    await settle(5_000);
    expect(studio.names()).toEqual(['One']);
    laptop.back();
    await settle();
    expect(studio.names()).toEqual(['One', 'New']);
  });

  it('does not lose a route when the connection drops between its two writes', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One')] });
    const laptop = createComputer(server, LAPTOP);
    studio.start(); laptop.start();
    await settle();
    let failed = 0;
    server.beforeWrite = (key) => {
      if (key !== MODEL_GROUP_SYNC_INDEX_KEY || failed >= 3) return;
      failed += 1;
      throw new AccountPreferenceError('OFFLINE');
    };
    studio.edit((now) => ({ routes: [...now.routes, route('n', 'New')] }));
    await settle(120_000);
    expect(failed).toBe(3);
    expect(studio.names()).toEqual(['One', 'New']);
    expect(laptop.names()).toEqual(['One', 'New']);
  });

  it('keeps an edit made while an update from the account is being saved here', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One'), route('b', 'Two')] });
    const laptop = createComputer(server, LAPTOP);
    studio.start(); laptop.start();
    await settle();
    laptop.beforeStoreWrite.run = () => {
      laptop.beforeStoreWrite.run = null;
      laptop.edit((now) => ({ routes: now.routes.map((item) => (item.id === 'b' ? { ...item, name: 'Two here' } : item)) }));
    };
    studio.edit((now) => ({ routes: now.routes.map((item) => (item.id === 'a' ? { ...item, name: 'One there' } : item)) }));
    await settle();
    expect(laptop.names()).toEqual(['One there', 'Two here']);
    expect(studio.names()).toEqual(['One there', 'Two here']);
  });

  it('restores the setup from the account instead of deleting everything when the local file is lost', async () => {
    for (const names of [['One', 'Two'], ['One']]) {
      const account = createServer();
      const studio = createComputer(account, STUDIO, { routes: names.map((name) => route(name.toLowerCase(), name)) });
      studio.start();
      await settle();
      studio.loseFile();
      studio.restart();
      await settle();
      expect(studio.names()).toEqual(names);
      expect(account.unit('route', 'one')).not.toHaveProperty('deleted');
    }
  });

  it('deletes everything on the other computer too when the last routes are removed together', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One'), route('b', 'Two')], autoStrategy: { 'auto:anthropic': 'order' } });
    const laptop = createComputer(server, LAPTOP);
    studio.start(); laptop.start();
    await settle();
    expect(laptop.names()).toEqual(['One', 'Two']);
    studio.edit(() => ({ routes: [] }));
    await settle();
    expect(studio.names()).toEqual([]);
    expect(laptop.names()).toEqual([]);
    expect(laptop.config().autoStrategy).toBeUndefined();
    studio.restart(); laptop.restart();
    await settle();
    expect(studio.names()).toEqual([]);
    expect(laptop.names()).toEqual([]);
  });

  it('reads and writes nothing while off, and picks up changes made meanwhile when turned on again', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One')] });
    const laptop = createComputer(server, LAPTOP);
    studio.edit((now) => ({ routes: [...now.routes] }));
    await settle();
    expect(server.log).toEqual([]);
    studio.start(); laptop.start();
    await settle();
    studio.stop(); laptop.stop();
    server.log.length = 0;
    laptop.edit((now) => ({ routes: [{ ...now.routes[0], name: 'While off' }] }));
    await settle(60_000);
    expect(server.log).toEqual([]);
    expect(laptop.names()).toEqual(['While off']);
    laptop.start(); studio.start();
    await settle();
    expect(studio.names()).toEqual(['While off']);
  });

  it('looks only at this computer when it wakes without having missed a notice', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One')] });
    studio.start();
    await settle();
    server.log.length = 0;
    studio.back(false);
    await settle();
    expect(server.log).toEqual([]);
    studio.back(true);
    await settle();
    expect(server.log).toEqual([`${STUDIO} read ${MODEL_GROUP_SYNC_INDEX_KEY}`]);
  });

  it('waits until the providers on this computer are known', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One')] });
    studio.setFacts(null);
    studio.start();
    await settle(4_000);
    expect(server.log).toEqual([]);
    studio.setFacts([]);
    await settle();
    expect(server.unit('route', 'a')).toBeDefined();
  });

  it('never carries one account into another when the account changes midway', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One'), route('b', 'Two')] });
    server.beforeWrite = () => { studio.signIn(null); };
    studio.start();
    await settle(MODEL_GROUP_SYNC_DEBOUNCE_MS);
    server.beforeWrite = null;
    const writes = server.log.filter((line) => line.includes(' write ')).length;
    await settle(60_000);
    expect(server.log.filter((line) => line.includes(' write '))).toHaveLength(writes);
    expect(writes).toBeLessThanOrEqual(1);
  });

  it('leaves a route from a newer version alone, and reads it once this computer understands it', async () => {
    const studio = createComputer(server, STUDIO, { routes: [route('a', 'One'), route('b', 'Two')] });
    const laptop = createComputer(server, LAPTOP);
    studio.start(); laptop.start();
    await settle();
    const ref = modelGroupUnitRef('route', 'a');
    const newer = { v: 2, at: Date.now() + 5, by: STUDIO, shape: 'new' };
    server.rows.set(modelGroupUnitKey(ref), { value: newer, revision: 9 });
    const index = structuredClone(server.rows.get(MODEL_GROUP_SYNC_INDEX_KEY)!);
    (index.value as { units: Record<string, unknown> }).units[ref] = { at: newer.at, by: STUDIO };
    server.rows.set(MODEL_GROUP_SYNC_INDEX_KEY, { value: index.value, revision: index.revision + 1 });
    laptop.edit((now) => ({ routes: now.routes.map((item) => ({ ...item, name: `${item.name}!` })) }));
    await settle();
    expect(server.value(modelGroupUnitKey(ref))).toEqual(newer);
    expect(server.unit('route', 'b')!.value.name).toBe('Two!');

    const understood = { v: 1, at: newer.at, by: STUDIO, kind: 'route', id: 'a', value: route('a', 'Readable now') };
    server.rows.set(modelGroupUnitKey(ref), { value: understood, revision: 10 });
    laptop.restart();
    await settle();
    expect(laptop.names()).toEqual(['Readable now', 'Two!']);
  });
});

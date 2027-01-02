import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_LIST_INDEX_KEY,
  PROVIDER_SYNC_VALUE_MAX_BYTES,
  PROVIDER_USE_HEADER_KEY,
  effectiveProviderUse,
  liveProviderEntryKeys,
  parseProviderListIndex,
  providerDefinitionKey,
  providerDeviceStatusKey,
  providerSyncIntentKey,
  providerSyncValueBytes,
  providerUseColumnKey,
  type ProviderSyncChange,
} from '@cindy/model-providers/provider-use';
import {
  AccountPreferenceError,
  createAccountPreferences,
} from '../../account-preferences/accountPreferencesCore.js';
import {
  PROVIDER_SYNC_CHANGE_DEBOUNCE_MS,
  PROVIDER_SYNC_MAX_QUEUED_CHANGES,
  PROVIDER_SYNC_RESUME_BACKOFF_MS,
  PROVIDER_SYNC_RESUME_MAX_BACKOFF_MS,
  PROVIDER_SYNC_RETRY_MAX_BACKOFF_MS,
  PROVIDER_SYNC_STATUS_DEBOUNCE_MS,
  createProviderSync,
} from '../providerSyncCore.js';
import { chatServer, disk, type Session } from './providerSyncFixtures.js';

const STUDIO = 'studio-1';
const LAPTOP = 'laptop-2';
const START = 1_800_000_000_000;
const LIST = PROVIDER_LIST_INDEX_KEY;
const HEADER = PROVIDER_USE_HEADER_KEY;

type Server = ReturnType<typeof chatServer>;

function device(server: Server, options: { id: string; disk?: ReturnType<typeof disk> }) {
  const session: Session = { account: 'alice', online: true, deviceId: options.id };
  const files = options.disk ?? disk();
  const warnings: string[] = [];
  const sync = createProviderSync({
    preferences: createAccountPreferences({ request: server.client(session), operationPrefix: 'providers' }),
    storage: files.open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    appVersion: () => session.appVersion ?? '1.0.0',
    now: () => Date.now(),
    log: { info: () => undefined, warn: (message) => { warnings.push(message); } },
  });
  return { sync, session, files, warnings };
}

type Device = ReturnType<typeof device>;

const register = (deviceId: string): ProviderSyncChange => ({ type: 'device.register', deviceId, name: deviceId, platform: 'darwin' });
const addApi = (entryKey: string, migrated?: true): ProviderSyncChange => ({
  type: 'entry.add', entryKey, entry: { kind: 'api', name: entryKey }, ...(migrated ? { migrated } : {}),
});
const setCell = (entryKey: string, deviceId: string, mode: 'direct' | 'off'): ProviderSyncChange => ({
  type: 'cell.set', entryKey, deviceId, choice: { mode },
});

const SAVED = { status: 'saved' };
const QUEUED = { status: 'queued' };
const rejected = (reason: string) => ({ status: 'rejected', reason });

const settle = () => vi.advanceTimersByTimeAsync(0);
const liveKeys = (target: Device) => liveProviderEntryKeys(target.sync.snapshot().index);
const shownCell = (target: Device, entryKey: string, deviceId: string) => target.sync.snapshot().table.cells[entryKey]?.[deviceId];
const savedCells = (server: Server, deviceId: string) =>
  (server.value(providerUseColumnKey(deviceId)) as { cells?: Record<string, { mode?: string; updatedBy?: string }> } | undefined)?.cells ?? {};
const posts = (server: Server) => server.log.filter((line) => line.startsWith('POST'));
const parsedList = (server: Server) => {
  const list = parseProviderListIndex(server.value(LIST));
  if (list.status !== 'ok') throw new Error('the list on the server cannot be read');
  return list.value;
};

const reordered = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reordered);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, part]) => [key, reordered(part)]));
};

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

function nearlyFullColumn(free: number) {
  const cell = { mode: 'off', updatedAt: START, updatedBy: STUDIO };
  const cells: Record<string, unknown> = {};
  const left = () => PROVIDER_SYNC_VALUE_MAX_BYTES - providerSyncValueBytes({ v: 1, cells });
  for (let i = 0; i < 760; i += 1) cells[`filler-${i}`] = cell;
  for (let i = 760; left() - free > 187; i += 1) cells[`filler-${i}`] = cell;
  cells['p'.repeat(left() - free - 67)] = cell;
  expect(left()).toBe(free);
  return { v: 1, cells };
}

async function pair() {
  const server = chatServer();
  const studio = device(server, { id: STUDIO });
  const laptop = device(server, { id: LAPTOP });
  studio.sync.start();
  laptop.sync.start();
  await studio.sync.submit(register(STUDIO));
  await laptop.sync.submit(register(LAPTOP));
  await studio.sync.submit(addApi('api'));
  await studio.sync.sync();
  await laptop.sync.sync();
  await settle();
  server.log.length = 0;
  return { server, studio, laptop };
}

describe('provider sync', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does nothing until it is started, and nothing while nobody is signed in', async () => {
    const server = chatServer();
    const laptop = device(server, { id: LAPTOP });
    const quiet = async () => {
      const before = { requests: server.log.length, files: laptop.files.touched() };
      expect(laptop.sync.snapshot()).toMatchObject({ phase: 'off', fresh: false, pending: 0 });
      expect(liveKeys(laptop)).toEqual([]);
      laptop.sync.notifyPreferenceChanged(LIST);
      await expect(laptop.sync.submit(register(LAPTOP))).resolves.toEqual(rejected('signed-out'));
      await laptop.sync.sync();
      laptop.sync.resumed(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect({ requests: server.log.length, files: laptop.files.touched() }).toEqual(before);
    };
    await quiet();
    expect(server.log).toEqual([]);
    laptop.session.account = null;
    laptop.sync.start();
    await quiet();
    expect(server.log).toEqual([]);
    laptop.session.account = 'alice';
    expect(laptop.sync.snapshot().phase).toBe('waiting');
    await laptop.sync.submit(addApi('api'));
    await settle();
    expect(laptop.sync.snapshot()).toMatchObject({ phase: 'ready', fresh: true });
    expect(liveKeys(laptop)).toEqual(['api']);
    laptop.sync.stop();
    await quiet();
  });

  it('reads the list, the table header, each registered computer and its status once, then stays quiet', async () => {
    const { server, studio } = await pair();
    await studio.sync.submit(setCell('api', STUDIO, 'off'));
    await settle();
    server.log.length = 0;

    const fresh = device(server, { id: LAPTOP });
    fresh.sync.start();
    expect(fresh.sync.snapshot().phase).toBe('waiting');
    await settle();
    expect(server.log).toEqual([
      'GET list', 'GET header', `GET column:${LAPTOP}`, `GET column:${STUDIO}`,
      `GET ${providerDeviceStatusKey(STUDIO)}`, `GET ${providerDeviceStatusKey(LAPTOP)}`,
    ]);
    const snapshot = fresh.sync.snapshot();
    expect(snapshot).toMatchObject({ phase: 'ready', fresh: true, unsupported: false, pending: 0, unsupportedDevices: [] });
    expect(liveProviderEntryKeys(snapshot.index)).toEqual(['api']);
    expect(Object.keys(snapshot.table.devices).sort()).toEqual([LAPTOP, STUDIO]);
    expect(effectiveProviderUse({ index: snapshot.index, table: snapshot.table }, 'api', STUDIO)).toMatchObject({ mode: 'off', source: 'cell' });

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(server.log).toHaveLength(6);
  });

  it('shows a change at once, saves it, and the other computer picks it up when it is told', async () => {
    const { server, studio, laptop } = await pair();
    const held = gate();
    server.intercept((call) => (call.method === 'POST' ? held.wait : undefined));
    const saving = laptop.sync.submit(setCell('api', LAPTOP, 'off'));
    await settle();
    expect(laptop.sync.snapshot().pending).toBe(1);
    expect(shownCell(laptop, 'api', LAPTOP)).toMatchObject({ mode: 'off', updatedBy: LAPTOP, updatedAt: START });
    expect(savedCells(server, LAPTOP)).toEqual({});
    held.open();
    await expect(saving).resolves.toEqual(SAVED);
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(savedCells(server, LAPTOP).api).toMatchObject({ mode: 'off', updatedBy: LAPTOP });

    server.intercept(undefined);
    studio.sync.notifyPreferenceChanged(providerUseColumnKey(LAPTOP));
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS - 1);
    expect(shownCell(studio, 'api', LAPTOP)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(shownCell(studio, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
    server.log.length = 0;
    await expect(laptop.sync.submit(register(LAPTOP))).resolves.toEqual(SAVED);
    expect(server.log).toEqual(['GET header']);
  });

  it('keeps both changes when two computers edit one column at the same moment', async () => {
    const { server, studio, laptop } = await pair();
    await studio.sync.submit(addApi('other'));
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(SAVED);
    server.log.length = 0;
    await expect(studio.sync.submit(setCell('other', LAPTOP, 'direct'))).resolves.toEqual(SAVED);
    expect(server.log).toEqual([`POST column:${LAPTOP}`, `GET column:${LAPTOP}`, `POST column:${LAPTOP}`]);
    expect(savedCells(server, LAPTOP)).toMatchObject({ api: { mode: 'off', updatedBy: LAPTOP }, other: { mode: 'direct', updatedBy: STUDIO } });
    expect(shownCell(studio, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
  });

  it('lets the later change win when two computers set the same cell', async () => {
    const { server, studio, laptop } = await pair();
    await laptop.sync.submit(setCell('api', LAPTOP, 'off'));
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(studio.sync.submit(setCell('api', LAPTOP, 'direct'))).resolves.toEqual(SAVED);
    expect(savedCells(server, LAPTOP).api).toMatchObject({ mode: 'direct', updatedBy: STUDIO });

    studio.session.online = false;
    await expect(studio.sync.submit(setCell('api', STUDIO, 'off'))).resolves.toEqual(QUEUED);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(laptop.sync.submit(setCell('api', STUDIO, 'direct'))).resolves.toEqual(SAVED);
    studio.session.online = true;
    await studio.sync.sync();
    expect(savedCells(server, STUDIO).api).toMatchObject({ mode: 'direct', updatedBy: LAPTOP });
    expect(studio.sync.snapshot().pending).toBe(0);
    expect(shownCell(studio, 'api', STUDIO)).toMatchObject({ mode: 'direct', updatedBy: LAPTOP });
  });

  it('keeps a change made offline across a restart and sends it when the connection is back', async () => {
    const server = chatServer();
    const files = disk();
    const first = device(server, { id: LAPTOP, disk: files });
    first.sync.start();
    await first.sync.submit(register(LAPTOP));
    await first.sync.submit(addApi('api'));
    await settle();
    first.session.online = false;
    await expect(first.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(QUEUED);
    expect(first.sync.snapshot().pending).toBe(1);
    expect(shownCell(first, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
    first.sync.stop();

    const second = device(server, { id: LAPTOP, disk: files });
    second.session.online = false;
    second.sync.start();
    await settle();
    expect(second.sync.snapshot()).toMatchObject({ phase: 'ready', fresh: false, pending: 1 });
    expect(liveKeys(second)).toEqual(['api']);
    expect(shownCell(second, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
    expect(savedCells(server, LAPTOP)).toEqual({});
    second.session.online = true;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(savedCells(server, LAPTOP)).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(second.sync.snapshot()).toMatchObject({ fresh: true, pending: 0 });
    expect(savedCells(server, LAPTOP).api).toMatchObject({ mode: 'off', updatedBy: LAPTOP, updatedAt: START });
    await settle();
    second.sync.stop();

    const third = device(server, { id: LAPTOP, disk: files });
    third.session.online = false;
    third.sync.start();
    await settle();
    expect(third.sync.snapshot()).toMatchObject({ phase: 'ready', fresh: false, pending: 0 });
    expect(shownCell(third, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
  });

  it('does not write a change twice when the reply to the first write was lost', async () => {
    const { server, laptop } = await pair();
    const column = providerUseColumnKey(LAPTOP);
    server.loseNextReply();
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(QUEUED);
    expect(server.rows().get(column)?.revision).toBe(1);
    await laptop.sync.sync();
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(server.rows().get(column)?.revision).toBe(1);
    expect(shownCell(laptop, 'api', LAPTOP)).toMatchObject({ mode: 'off', updatedAt: START });
  });

  it('does not bring back a provider that was removed while this computer was away', async () => {
    const server = chatServer();
    const studio = device(server, { id: STUDIO });
    const laptop = device(server, { id: LAPTOP });
    laptop.session.online = false;
    studio.sync.start();
    laptop.sync.start();
    await studio.sync.submit(addApi('old-api'));
    await expect(laptop.sync.submit(addApi('old-api', true))).resolves.toEqual(QUEUED);
    expect(liveKeys(laptop)).toEqual(['old-api']);
    await studio.sync.submit({ type: 'entry.remove', entryKey: 'old-api' });

    laptop.session.online = true;
    await laptop.sync.sync();
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(liveKeys(laptop)).toEqual([]);
    expect(posts(server).filter((line) => line === 'POST list')).toHaveLength(2);
    server.log.length = 0;
    await expect(laptop.sync.submit(addApi('old-api', true))).resolves.toEqual(rejected('superseded'));
    expect(liveKeys(laptop)).toEqual([]);
    expect(server.log).toEqual([]);
    await expect(laptop.sync.submit(addApi('old-api'))).resolves.toEqual(SAVED);
    expect(liveKeys(laptop)).toEqual(['old-api']);
  });

  it('says that a change lost to a later one instead of calling it saved', async () => {
    const { server, studio, laptop } = await pair();
    const column = providerUseColumnKey(LAPTOP);
    const chosenElsewhere = (mode: string, at: number) => server.put(column, { v: 1, cells: { api: { mode, updatedAt: at, updatedBy: STUDIO } } });
    chosenElsewhere('off', START + 5_000);
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(SAVED);
    expect(posts(server)).toEqual([`POST column:${LAPTOP}`]);
    expect(savedCells(server, LAPTOP).api).toMatchObject({ mode: 'off', updatedBy: STUDIO });

    chosenElsewhere('direct', START + 9_000);
    server.log.length = 0;
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(rejected('superseded'));
    expect(posts(server)).toEqual([`POST column:${LAPTOP}`]);
    expect(savedCells(server, LAPTOP).api).toMatchObject({ mode: 'direct', updatedBy: STUDIO });
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(shownCell(laptop, 'api', LAPTOP)).toMatchObject({ mode: 'direct', updatedBy: STUDIO });
    expect(laptop.warnings).toEqual([]);

    await expect(studio.sync.submit({ type: 'entry.remove', entryKey: 'api' })).resolves.toEqual(SAVED);
    const rename: ProviderSyncChange = { type: 'entry.update', entryKey: 'api', patch: { name: 'renamed' } };
    await expect(laptop.sync.submit(rename)).resolves.toEqual(rejected('superseded'));
    expect(liveKeys(laptop)).toEqual([]);
    server.log.length = 0;
    await expect(laptop.sync.submit(rename)).resolves.toEqual(rejected('superseded'));
    expect(server.log).toEqual([]);
    expect(laptop.sync.snapshot().pending).toBe(0);
  });

  it('keeps the newer name of a computer when an older registration is sent late', async () => {
    const server = chatServer();
    const files = disk();
    const named = (name: string): ProviderSyncChange => ({ type: 'device.register', deviceId: LAPTOP, name, platform: 'darwin' });
    const desktop = device(server, { id: LAPTOP, disk: files });
    desktop.sync.start();
    await expect(desktop.sync.submit(named('Laptop'))).resolves.toEqual(SAVED);
    await settle();
    const host = device(server, { id: LAPTOP, disk: files });
    host.session.online = false;
    host.sync.start();
    await settle();
    await expect(host.sync.submit(named('Old name'))).resolves.toEqual(QUEUED);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(desktop.sync.submit(named('Work laptop'))).resolves.toEqual(SAVED);

    host.session.online = true;
    await host.sync.sync();
    const saved = (server.value(HEADER) as { devices: Record<string, { name: string; addedAt: number }> }).devices[LAPTOP];
    expect(saved).toMatchObject({ name: 'Work laptop', addedAt: START });
    expect(host.sync.snapshot().pending).toBe(0);
    expect(host.sync.snapshot().table.devices[LAPTOP]).toMatchObject({ name: 'Work laptop' });
  });

  it('reads a changed record or status once for a burst of notifications and ignores records that are not its own', async () => {
    const { server, laptop } = await pair();
    const column = providerUseColumnKey(STUDIO);
    for (let i = 0; i < 5; i += 1) laptop.sync.notifyPreferenceChanged(column);
    laptop.sync.notifyPreferenceChanged('relay.offers.v1');
    laptop.sync.notifyPreferenceChanged(providerUseColumnKey('a-stranger'));
    laptop.sync.notifyPreferenceChanged(providerDefinitionKey('api'));
    laptop.sync.notifyPreferenceChanged(providerDeviceStatusKey(STUDIO));
    laptop.sync.notifyPreferenceChanged(providerDeviceStatusKey(STUDIO));
    laptop.sync.notifyPreferenceChanged(providerDeviceStatusKey('a-stranger'));
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS - 1);
    expect(server.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.log).toEqual([`GET column:${STUDIO}`, `GET ${providerDeviceStatusKey(STUDIO)}`]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.log).toHaveLength(2);

    server.log.length = 0;
    const held = gate();
    server.intercept((call) => (call.method === 'GET' ? held.wait : undefined));
    laptop.sync.notifyPreferenceChanged(column);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    laptop.sync.notifyPreferenceChanged(column);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    expect(server.log).toEqual([`GET column:${STUDIO}`]);
    server.intercept(undefined);
    held.open();
    await settle();
    expect(server.log).toEqual([`GET column:${STUDIO}`, `GET column:${STUDIO}`]);
  });

  it('starts reading a computer that registers later', async () => {
    const server = chatServer();
    const laptop = device(server, { id: LAPTOP });
    laptop.sync.start();
    await laptop.sync.submit(register(LAPTOP));
    await laptop.sync.submit(addApi('api'));
    await settle();

    const studio = device(server, { id: STUDIO });
    studio.sync.start();
    await studio.sync.submit(setCell('api', STUDIO, 'off'));
    await studio.sync.submit(register(STUDIO));
    await settle();
    server.log.length = 0;
    laptop.sync.notifyPreferenceChanged(providerUseColumnKey(STUDIO));
    laptop.sync.notifyPreferenceChanged(HEADER);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    expect(server.log).toEqual(['GET header', `GET column:${STUDIO}`, `GET ${providerDeviceStatusKey(STUDIO)}`]);
    expect(shownCell(laptop, 'api', STUDIO)).toMatchObject({ mode: 'off', updatedBy: STUDIO });
  });

  it('refuses a change that no longer fits and still lets the record shrink', async () => {
    const { server, laptop } = await pair();
    const column = providerUseColumnKey(LAPTOP);
    server.put(column, nearlyFullColumn(50));
    await laptop.sync.sync();
    server.log.length = 0;
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(rejected('too-large'));
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(shownCell(laptop, 'api', LAPTOP)).toBeUndefined();
    expect(server.log).toEqual([]);

    const crowded = nearlyFullColumn(50);
    for (let i = 0; i < 4; i += 1) crowded.cells[`extra-${i}`] = crowded.cells['filler-0'];
    expect(providerSyncValueBytes(crowded)).toBeGreaterThan(PROVIDER_SYNC_VALUE_MAX_BYTES);
    server.put(column, crowded);
    await laptop.sync.sync();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(laptop.sync.submit({ type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['extra-0'] })).resolves.toEqual(SAVED);
    expect(savedCells(server, LAPTOP)['extra-0']).toBeUndefined();
    expect(savedCells(server, LAPTOP)['extra-1']).toBeDefined();
  });

  it('sends the changes that fit and drops the one that does not when the record filled up meanwhile', async () => {
    const { server, laptop } = await pair();
    server.put(providerUseColumnKey(LAPTOP), nearlyFullColumn(100));
    const results = await Promise.all([
      laptop.sync.submit(setCell('x1', LAPTOP, 'off')),
      laptop.sync.submit(setCell('x2', LAPTOP, 'off')),
    ]);
    expect(results).toEqual([SAVED, rejected('too-large')]);
    expect(savedCells(server, LAPTOP).x1).toMatchObject({ mode: 'off' });
    expect(savedCells(server, LAPTOP).x2).toBeUndefined();
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(shownCell(laptop, 'x2', LAPTOP)).toBeUndefined();
    expect(laptop.warnings).toContain('provider sync changes dropped');
  });

  it('leaves records written by a newer version alone', async () => {
    const { server, laptop } = await pair();
    server.put(providerUseColumnKey(STUDIO), { v: 2, cells: { api: { mode: 'rotate' } } });
    await laptop.sync.sync();
    expect(laptop.sync.snapshot()).toMatchObject({ unsupported: false, unsupportedDevices: [STUDIO] });
    server.log.length = 0;
    await expect(laptop.sync.submit(setCell('api', STUDIO, 'off'))).resolves.toEqual(rejected('unsupported'));
    expect(server.log).toEqual([]);
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(SAVED);

    laptop.session.online = false;
    await expect(laptop.sync.submit(addApi('late'))).resolves.toEqual(QUEUED);
    server.put(LIST, { v: 2, groups: [] });
    laptop.session.online = true;
    server.log.length = 0;
    await laptop.sync.sync();
    expect(laptop.sync.snapshot()).toMatchObject({ phase: 'ready', unsupported: true, pending: 0 });
    expect(liveKeys(laptop)).toEqual([]);
    await expect(laptop.sync.submit(addApi('more'))).resolves.toEqual(rejected('unsupported'));
    expect(posts(server)).toEqual([]);
    expect(server.value(LIST)).toEqual({ v: 2, groups: [] });
  });

  it('keeps accounts apart on a computer that switches between them', async () => {
    const server = chatServer();
    const laptop = device(server, { id: LAPTOP });
    laptop.sync.start();
    await laptop.sync.submit(register(LAPTOP));
    await laptop.sync.submit(addApi('alice-api'));
    await settle();
    laptop.session.online = false;
    await expect(laptop.sync.submit(setCell('alice-api', LAPTOP, 'off'))).resolves.toEqual(QUEUED);

    laptop.session.account = 'bob';
    laptop.session.online = true;
    expect(laptop.sync.snapshot()).toMatchObject({ phase: 'waiting', pending: 0 });
    expect(liveKeys(laptop)).toEqual([]);
    await laptop.sync.sync();
    expect(laptop.sync.snapshot()).toMatchObject({ phase: 'ready', fresh: true, pending: 0 });
    expect(liveKeys(laptop)).toEqual([]);
    expect(server.rows('bob').size).toBe(0);
    await expect(laptop.sync.submit(addApi('bob-api'))).resolves.toEqual(SAVED);

    laptop.session.account = 'alice';
    await laptop.sync.sync();
    expect(liveKeys(laptop)).toEqual(['alice-api']);
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(savedCells(server, LAPTOP)['alice-api']).toMatchObject({ mode: 'off' });
    expect(Object.keys((server.value(LIST, 'bob') as { entries: object }).entries)).toEqual(['bob-api']);
  });

  it('drops a reply that arrives after the account changed', async () => {
    const server = chatServer();
    const seed = device(server, { id: STUDIO });
    seed.sync.start();
    await seed.sync.submit(addApi('alice-api'));
    const laptop = device(server, { id: LAPTOP });
    const held = gate();
    server.intercept((call) => (call.account === 'alice' ? held.wait : undefined));
    laptop.sync.start();
    await settle();
    laptop.session.account = 'bob';
    expect(laptop.sync.snapshot().phase).toBe('waiting');
    await settle();
    held.open();
    await settle();
    expect(laptop.sync.snapshot()).toMatchObject({ phase: 'ready', fresh: true });
    expect(liveKeys(laptop)).toEqual([]);
  });

  it('never sends a waiting change under another account that signed in at the last moment', async () => {
    const server = chatServer();
    const laptop = device(server, { id: LAPTOP });
    laptop.sync.start();
    await laptop.sync.submit(register(LAPTOP));
    await settle();
    server.onLeaving((call) => {
      if (call.method === 'POST' && call.key === LIST) laptop.session.account = 'bob';
    });
    await expect(laptop.sync.submit(addApi('alice-api'))).resolves.toEqual(rejected('signed-out'));
    server.onLeaving(undefined);
    await settle();
    expect(server.rows('bob').size).toBe(0);
    expect(server.value(LIST)).toBeUndefined();
    laptop.session.account = 'alice';
    await laptop.sync.sync();
    expect(Object.keys((server.value(LIST) as { entries: object }).entries)).toEqual(['alice-api']);
    expect(server.rows('bob').size).toBe(0);
  });

  it('gives up after four conflicts in a row and sends the change the next time', async () => {
    const { server, laptop } = await pair();
    const column = providerUseColumnKey(LAPTOP);
    let writes = 0;
    server.intercept((call) => {
      if (call.method !== 'POST' || call.key !== column) return;
      writes += 1;
      server.put(column, { v: 1, cells: { busy: { mode: 'off', updatedAt: START + writes, updatedBy: STUDIO } } });
    });
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(QUEUED);
    expect(posts(server)).toEqual(Array.from({ length: 4 }, () => `POST column:${LAPTOP}`));
    expect(laptop.warnings).toContain('provider sync send kept conflicting');
    expect(shownCell(laptop, 'api', LAPTOP)).toMatchObject({ mode: 'off' });

    server.intercept(undefined);
    await laptop.sync.sync();
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(savedCells(server, LAPTOP)).toMatchObject({ api: { mode: 'off', updatedBy: LAPTOP }, busy: { mode: 'off', updatedBy: STUDIO } });
  });

  it('writes columns, then the header, then the list, and stops at the first one that fails', async () => {
    const server = chatServer();
    const laptop = device(server, { id: LAPTOP });
    laptop.sync.start();
    await laptop.sync.sync();
    laptop.session.online = false;
    await laptop.sync.submit(addApi('api'));
    await laptop.sync.submit(register(LAPTOP));
    await laptop.sync.submit(setCell('api', LAPTOP, 'off'));
    expect(laptop.sync.snapshot().pending).toBe(3);

    laptop.session.online = true;
    server.log.length = 0;
    server.intercept((call) => {
      if (call.method === 'POST' && call.key === HEADER) throw new AccountPreferenceError('INTERNAL', 500);
    });
    await laptop.sync.sync();
    expect(posts(server)).toEqual([`POST column:${LAPTOP}`, 'POST header']);
    expect(laptop.sync.snapshot().pending).toBe(2);

    server.intercept(undefined);
    server.log.length = 0;
    await laptop.sync.sync();
    expect(posts(server)).toEqual(['POST header', 'POST list']);
    expect(laptop.sync.snapshot().pending).toBe(0);
  });

  it('trusts the server over what it saved last time', async () => {
    const server = chatServer();
    const files = disk();
    const first = device(server, { id: LAPTOP, disk: files });
    first.sync.start();
    for (const name of ['a', 'b', 'c']) await first.sync.submit(addApi(name));
    await settle();
    first.sync.stop();
    expect(server.rows().get(LIST)?.revision).toBe(3);
    server.rows().set(LIST, {
      value: { v: 1, entries: { restored: { kind: 'api', name: 'restored', origin: { deviceId: STUDIO }, updatedAt: START } }, order: ['restored'] },
      revision: 1,
    });

    const second = device(server, { id: LAPTOP, disk: files });
    second.session.online = false;
    second.sync.start();
    await settle();
    expect(liveKeys(second)).toEqual(['a', 'b', 'c']);
    second.session.online = true;
    await second.sync.sync();
    expect(liveKeys(second)).toEqual(['restored']);
    await expect(second.sync.submit(addApi('d'))).resolves.toEqual(SAVED);
    expect(server.rows().get(LIST)?.revision).toBe(2);
  });

  it('trusts the server over what it saved last time even when the record was started over and got just as far', async () => {
    const server = chatServer();
    const files = disk();
    const first = device(server, { id: LAPTOP, disk: files });
    first.sync.start();
    for (const name of ['a', 'b', 'c']) await first.sync.submit(addApi(name));
    await settle();
    first.sync.stop();
    const told = server.rows().get(LIST)!;
    server.rows().set(LIST, { value: reordered(told.value), revision: told.revision });
    expect(JSON.stringify(server.value(LIST))).not.toBe(JSON.stringify(told.value));
    const kept = files.touched();
    const unchanged = device(server, { id: LAPTOP, disk: files });
    unchanged.sync.start();
    await unchanged.sync.sync();
    await settle();
    expect(liveKeys(unchanged)).toEqual(['a', 'b', 'c']);
    unchanged.sync.stop();
    expect(files.touched() - kept).toBe(1);

    expect(server.rows().get(LIST)?.revision).toBe(3);
    server.rows().set(LIST, {
      value: { v: 1, entries: { restored: { kind: 'api', name: 'restored', origin: { deviceId: STUDIO }, updatedAt: START } }, order: ['restored'] },
      revision: 3,
    });
    const before = files.touched();
    const second = device(server, { id: LAPTOP, disk: files });
    second.sync.start();
    await second.sync.sync();
    await settle();
    expect(liveKeys(second)).toEqual(['restored']);
    expect(files.touched() - before).toBe(2);
    await expect(second.sync.submit(addApi('d'))).resolves.toEqual(SAVED);
    expect(liveProviderEntryKeys(parsedList(server))).toEqual(['restored', 'd']);
    expect(server.rows().get(LIST)?.revision).toBe(4);
  });

  it('goes by how far the server has counted a record even where what the record holds is what it has', async () => {
    const server = chatServer();
    const files = disk();
    const first = device(server, { id: LAPTOP, disk: files });
    first.sync.start();
    await first.sync.submit(addApi('a'));
    await settle();
    first.sync.stop();

    server.put(LIST, server.value(LIST));
    const again = device(server, { id: LAPTOP, disk: files });
    again.sync.start();
    await again.sync.sync();
    await settle();
    server.log.length = 0;
    await expect(again.sync.submit(addApi('b'))).resolves.toEqual(SAVED);
    expect(server.log).toEqual(['POST list']);

    server.put(LIST, server.value(LIST));
    server.log.length = 0;
    await expect(again.sync.submit(addApi('c'))).resolves.toEqual(SAVED);
    expect(server.log).toEqual(['POST list', 'GET list', 'POST list']);
    expect(liveProviderEntryKeys(parsedList(server))).toEqual(['a', 'b', 'c']);
  });

  it('does not go back on what it wrote for an answer that was already on its way', async () => {
    const { server, laptop } = await pair();
    const held = gate();
    let reads = 0;
    server.onReply((call) => (call.key === LIST && (reads += 1) === 1 ? held.wait : undefined));
    laptop.sync.notifyPreferenceChanged(LIST);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    expect(reads).toBe(1);
    await expect(laptop.sync.submit(addApi('later'))).resolves.toEqual(SAVED);
    expect(liveKeys(laptop)).toEqual(['api', 'later']);

    held.open();
    await settle();
    expect(liveKeys(laptop)).toEqual(['api', 'later']);
    server.log.length = 0;
    await expect(laptop.sync.submit(addApi('last'))).resolves.toEqual(SAVED);
    expect(server.log).toEqual(['POST list']);
  });

  it('says nothing and saves nothing when a record it reads again has not changed', async () => {
    const { server, laptop } = await pair();
    let told = 0;
    laptop.sync.subscribe(() => { told += 1; });
    const saved = laptop.files.touched();
    laptop.sync.notifyPreferenceChanged(LIST);
    laptop.sync.notifyPreferenceChanged(providerUseColumnKey(STUDIO));
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    await settle();
    expect([...server.log].sort()).toEqual([`GET column:${STUDIO}`, 'GET list']);
    expect(told).toBe(0);
    expect(laptop.files.touched()).toBe(saved);
  });

  it('does not lose the waiting changes of another process on the same computer', async () => {
    const server = chatServer();
    const files = disk();
    const offline = (target: Device) => {
      target.session.online = false;
      target.sync.start();
      return target;
    };
    const desktop = offline(device(server, { id: LAPTOP, disk: files }));
    const host = offline(device(server, { id: LAPTOP, disk: files }));
    await settle();
    await expect(desktop.sync.submit(addApi('from-desktop'))).resolves.toEqual(QUEUED);
    await expect(host.sync.submit(addApi('from-host'))).resolves.toEqual(QUEUED);

    const restarted = offline(device(server, { id: LAPTOP, disk: files }));
    await settle();
    expect(restarted.sync.snapshot().pending).toBe(2);
    expect(liveKeys(restarted).sort()).toEqual(['from-desktop', 'from-host']);

    desktop.session.online = true;
    await desktop.sync.sync();
    await settle();
    const later = offline(device(server, { id: LAPTOP, disk: files }));
    await settle();
    expect(later.sync.snapshot().pending).toBe(1);
    expect(liveKeys(later).sort()).toEqual(['from-desktop', 'from-host']);
    expect(Object.keys((server.value(LIST) as { entries: object }).entries)).toEqual(['from-desktop']);
  });

  it('tells its listeners when something changed, even if one of them fails', async () => {
    const { laptop } = await pair();
    const before = laptop.sync.snapshot();
    expect(laptop.sync.snapshot()).toBe(before);
    const heard = vi.fn();
    const stop = laptop.sync.subscribe(heard);
    laptop.sync.subscribe(() => { throw new Error('listener bug'); });
    await laptop.sync.submit(setCell('api', LAPTOP, 'off'));
    expect(heard).toHaveBeenCalled();
    expect(laptop.sync.snapshot()).not.toBe(before);
    expect(laptop.warnings).toContain('provider sync listener failed');
    stop();
    heard.mockClear();
    await laptop.sync.submit(setCell('api', LAPTOP, 'direct'));
    expect(heard).not.toHaveBeenCalled();
  });

  it('stops taking changes when too many are waiting to be sent', async () => {
    const { laptop } = await pair();
    laptop.session.online = false;
    for (let i = 0; i < PROVIDER_SYNC_MAX_QUEUED_CHANGES; i += 1) {
      await expect(laptop.sync.submit(setCell('api', LAPTOP, i % 2 ? 'direct' : 'off'))).resolves.toEqual(QUEUED);
    }
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(rejected('backlog'));
    expect(laptop.sync.snapshot().pending).toBe(PROVIDER_SYNC_MAX_QUEUED_CHANGES);
    laptop.session.online = true;
    await laptop.sync.sync();
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(shownCell(laptop, 'api', LAPTOP)).toMatchObject({ mode: 'direct' });
  });

  it('counts the waiting changes of every process on the computer and never drops one to make room', async () => {
    const server = chatServer();
    const files = disk();
    const offline = (target: Device) => {
      target.session.online = false;
      target.sync.start();
      return target;
    };
    const desktop = offline(device(server, { id: LAPTOP, disk: files }));
    const host = offline(device(server, { id: LAPTOP, disk: files }));
    await settle();
    const flip = (i: number) => setCell('api', LAPTOP, i % 2 ? 'direct' : 'off');
    for (let i = 0; i < 150; i += 1) await expect(desktop.sync.submit(flip(i))).resolves.toEqual(QUEUED);
    const fromDesktop = files.peek().queue;
    expect(fromDesktop).toHaveLength(150);

    const room = PROVIDER_SYNC_MAX_QUEUED_CHANGES - 150;
    for (let i = 0; i < room; i += 1) await expect(host.sync.submit(flip(i))).resolves.toEqual(QUEUED);
    await expect(host.sync.submit(addApi('one-too-many'))).resolves.toEqual(rejected('backlog'));
    expect(host.sync.snapshot().pending).toBe(room);
    expect(liveKeys(host)).toEqual([]);
    expect(files.peek().queue).toHaveLength(PROVIDER_SYNC_MAX_QUEUED_CHANGES);
    expect(files.peek().queue.slice(0, 150)).toEqual(fromDesktop);

    host.session.online = true;
    await expect(host.sync.submit(addApi('sent-at-once'))).resolves.toEqual(SAVED);
    await settle();
    expect(host.sync.snapshot().pending).toBe(0);
    expect(files.peek().queue).toEqual(fromDesktop);
  });

  it('neither writes back nor turns away a change that another process already sent for it', async () => {
    const server = chatServer();
    const files = disk();
    const desktop = device(server, { id: LAPTOP, disk: files });
    desktop.session.online = false;
    desktop.sync.start();
    await settle();
    await expect(desktop.sync.submit(addApi('early'))).resolves.toEqual(QUEUED);
    const host = device(server, { id: LAPTOP, disk: files });
    host.sync.start();
    await host.sync.sync();
    await settle();
    expect(Object.keys((server.value(LIST) as { entries: object }).entries)).toEqual(['early']);
    expect(files.peek().queue).toEqual([]);
    host.session.online = false;
    for (let i = 0; i < PROVIDER_SYNC_MAX_QUEUED_CHANGES; i += 1) {
      await expect(host.sync.submit(setCell('early', LAPTOP, i % 2 ? 'direct' : 'off'))).resolves.toEqual(QUEUED);
    }
    const full = files.peek().queue;
    expect(full).toHaveLength(PROVIDER_SYNC_MAX_QUEUED_CHANGES);

    await expect(desktop.sync.submit(addApi('late'))).resolves.toEqual(rejected('backlog'));
    expect(desktop.sync.snapshot().pending).toBe(1);
    expect(liveKeys(desktop)).toEqual(['early']);
    expect(files.peek().queue).toEqual(full);
    desktop.session.online = true;
    await desktop.sync.sync();
    expect(desktop.sync.snapshot().pending).toBe(0);
    expect(liveKeys(desktop)).toEqual(['early']);
  });

  it('leaves alone what another version of Cindy left in the shared file', async () => {
    const server = chatServer();
    const files = disk();
    const theirs = { id: 'from-a-newer-version', intent: { type: 'cell.rotate', at: START, weights: [1, 2] }, note: 'as written' };
    files.seed({ v: 1, rows: {}, queue: [theirs, 'nobody can claim this'] });
    const laptop = device(server, { id: LAPTOP, disk: files });
    laptop.session.online = false;
    laptop.sync.start();
    await settle();
    expect(laptop.sync.snapshot().pending).toBe(0);
    await expect(laptop.sync.submit(addApi('api'))).resolves.toEqual(QUEUED);
    expect(files.peek().queue).toEqual([theirs, expect.objectContaining({ intent: expect.objectContaining({ type: 'entry.add' }) })]);
    laptop.session.online = true;
    await laptop.sync.sync();
    await settle();
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(files.peek().queue).toEqual([theirs]);

    const newer = { v: 2, state: { rows: 'in another shape' }, queue: [theirs] };
    files.seed(newer, 'bob');
    const other = device(server, { id: LAPTOP, disk: files });
    other.session.account = 'bob';
    other.session.online = false;
    other.sync.start();
    await settle();
    expect(other.sync.snapshot()).toMatchObject({ phase: 'waiting', pending: 0 });
    await expect(other.sync.submit(addApi('api'))).resolves.toEqual(rejected('storage-failed'));
    other.session.online = true;
    await expect(other.sync.submit(addApi('api'))).resolves.toEqual(SAVED);
    await settle();
    expect(files.peek('bob')).toEqual(newer);
  });

  it('does not say a change is waiting when it could be neither sent nor saved on this computer', async () => {
    const { server, laptop } = await pair();
    laptop.session.online = false;
    laptop.files.breakWrites();
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(rejected('storage-failed'));
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(shownCell(laptop, 'api', LAPTOP)).toBeUndefined();
    expect(laptop.warnings).toContain('provider sync cache write failed');

    laptop.session.online = true;
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(SAVED);
    expect(savedCells(server, LAPTOP).api).toMatchObject({ mode: 'off' });
    await settle();

    laptop.files.breakWrites(false);
    laptop.session.online = false;
    await laptop.sync.sync();
    await settle();
    const restarted = device(server, { id: LAPTOP, disk: laptop.files });
    restarted.session.online = false;
    restarted.sync.start();
    await settle();
    expect(shownCell(restarted, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
  });

  it('keeps a change that looks already done waiting until the server can be asked', async () => {
    const { server, laptop } = await pair();
    laptop.session.online = false;
    await expect(laptop.sync.submit(register(LAPTOP))).resolves.toEqual(QUEUED);
    await expect(laptop.sync.submit(addApi('more'))).resolves.toEqual(QUEUED);
    await expect(laptop.sync.submit(addApi('more'))).resolves.toEqual(QUEUED);
    expect(laptop.sync.snapshot().pending).toBe(3);
    expect(laptop.files.peek().queue).toHaveLength(3);

    laptop.files.breakWrites();
    await expect(Promise.all([laptop.sync.submit(addApi('twice')), laptop.sync.submit(addApi('twice'))]))
      .resolves.toEqual([rejected('storage-failed'), rejected('storage-failed')]);
    expect(laptop.sync.snapshot().pending).toBe(3);
    expect(liveKeys(laptop)).toEqual(['api', 'more']);

    laptop.files.breakWrites(false);
    laptop.session.online = true;
    server.log.length = 0;
    await laptop.sync.sync();
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(posts(server)).toEqual(['POST list']);
    await settle();
    expect(laptop.files.peek().queue).toEqual([]);
  });

  it('does not take what it kept from an earlier run for the word of the server', async () => {
    const server = chatServer();
    const files = disk();
    const first = device(server, { id: LAPTOP, disk: files });
    first.sync.start();
    await first.sync.submit(addApi('api'));
    await settle();
    first.sync.stop();
    const studio = device(server, { id: STUDIO });
    studio.sync.start();
    await expect(studio.sync.submit(addApi('added-meanwhile'))).resolves.toEqual(SAVED);
    await vi.advanceTimersByTimeAsync(60_000);

    const second = device(server, { id: LAPTOP, disk: files });
    second.session.online = false;
    second.sync.start();
    await settle();
    expect(second.sync.snapshot()).toMatchObject({ phase: 'ready', fresh: false });
    expect(liveKeys(second)).toEqual(['api']);
    await expect(second.sync.submit({ type: 'entry.remove', entryKey: 'added-meanwhile' })).resolves.toEqual(QUEUED);
    expect(second.sync.snapshot().pending).toBe(1);
    expect(files.peek().queue).toHaveLength(1);

    second.session.online = true;
    await second.sync.sync();
    expect(second.sync.snapshot().pending).toBe(0);
    await studio.sync.sync();
    expect(liveKeys(studio)).toEqual(['api']);
  });

  it('asks the server before it calls a change saved, and writes it when the server no longer agrees', async () => {
    const { server, studio, laptop } = await pair();
    await expect(studio.sync.submit({ type: 'entry.remove', entryKey: 'api' })).resolves.toEqual(SAVED);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(liveKeys(laptop)).toEqual(['api']);
    server.log.length = 0;
    await expect(laptop.sync.submit(addApi('api'))).resolves.toEqual(SAVED);
    expect(server.log).toEqual(['GET list', 'POST list']);
    await studio.sync.sync();
    expect(liveKeys(studio)).toEqual(['api']);
  });

  it('does not settle a change that needs no write on an answer that was already on its way', async () => {
    const { server, studio, laptop } = await pair();
    const held = gate();
    let reads = 0;
    server.onReply((call) => (call.key === LIST && (reads += 1) === 1 ? held.wait : undefined));
    laptop.sync.notifyPreferenceChanged(LIST);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    expect(reads).toBe(1);
    await expect(studio.sync.submit({ type: 'entry.remove', entryKey: 'api' })).resolves.toEqual(SAVED);
    await vi.advanceTimersByTimeAsync(5_000);
    server.log.length = 0;
    const saving = laptop.sync.submit(addApi('api'));
    await settle();
    expect(server.log).toEqual([]);
    held.open();
    await expect(saving).resolves.toEqual(SAVED);
    expect(server.log).toEqual(['GET list', 'POST list']);
    await studio.sync.sync();
    expect(liveKeys(studio)).toEqual(['api']);
  });

  it('asks again for a change that came in after it had asked', async () => {
    const { server, studio, laptop } = await pair();
    const held = gate();
    let reads = 0;
    server.onReply((call) => (call.key === LIST && (reads += 1) === 1 ? held.wait : undefined));
    const first = laptop.sync.submit(addApi('api'));
    await settle();
    expect(reads).toBe(1);
    await expect(studio.sync.submit({ type: 'entry.remove', entryKey: 'api' })).resolves.toEqual(SAVED);
    await vi.advanceTimersByTimeAsync(5_000);
    const second = laptop.sync.submit(addApi('api'));
    await settle();
    held.open();
    await expect(Promise.all([first, second])).resolves.toEqual([rejected('superseded'), SAVED]);
    await studio.sync.sync();
    expect(liveKeys(studio)).toEqual(['api']);
  });

  it('never reports more than what happened, in whatever order things happen', async () => {
    const changes: ProviderSyncChange[] = [
      register(LAPTOP),
      { type: 'device.register', deviceId: LAPTOP, name: 'renamed', platform: 'darwin' },
      addApi('api'),
      addApi('b'),
      { type: 'entry.remove', entryKey: 'b' },
      { type: 'entry.update', entryKey: 'api', patch: { name: 'one' } },
      { type: 'entry.update', entryKey: 'api', patch: { name: 'two' } },
      { type: 'order.set', order: ['b', 'api'] },
      setCell('api', LAPTOP, 'off'),
      setCell('api', LAPTOP, 'direct'),
      setCell('b', STUDIO, 'off'),
      { type: 'deviceDefault.set', deviceId: LAPTOP, choice: { mode: 'off' } },
      { type: 'deviceDefault.set', deviceId: LAPTOP, choice: { mode: 'direct' } },
      { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['b'] },
    ];
    type Step =
      | { kind: 'laptop' | 'studio'; change: ProviderSyncChange }
      | { kind: 'online' | 'offline' | 'disk-fails' | 'disk-works' | 'restart' | 'told' | 'sync' }
      | { kind: 'wait'; ms: number };
    const change = fc.constantFrom(...changes);
    const step: fc.Arbitrary<Step> = fc.oneof(
      { weight: 4, arbitrary: fc.record({ kind: fc.constant('laptop' as const), change }) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant('studio' as const), change }) },
      { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom('online', 'offline', 'disk-fails', 'disk-works', 'restart', 'told', 'sync') }) },
      { weight: 1, arbitrary: fc.record({ kind: fc.constant('wait' as const), ms: fc.integer({ min: 0, max: 3_000 }) }) },
    );

    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 30, size: 'max' }), async (steps) => {
      vi.setSystemTime(START);
      const server = chatServer();
      const files = disk();
      const studio = device(server, { id: STUDIO });
      studio.sync.start();
      let laptop = device(server, { id: LAPTOP, disk: files });
      laptop.sync.start();
      await settle();
      const waiting = () => files.peek().queue.map((item) => (item as { id: string }).id);
      const saysSo = (wanted: ProviderSyncChange): boolean => {
        const record = (server.value(providerSyncIntentKey(wanted)) ?? {}) as Record<string, Record<string, Record<string, unknown>> | undefined>;
        const entries = record.entries ?? {};
        const live = (key: string) => entries[key] !== undefined && entries[key].deleted === undefined;
        switch (wanted.type) {
          case 'entry.add': return live(wanted.entryKey);
          case 'entry.update': return live(wanted.entryKey) && entries[wanted.entryKey]?.name === wanted.patch.name;
          case 'entry.remove': return !live(wanted.entryKey);
          case 'order.set': {
            const order = (record.order ?? []) as unknown as string[];
            return order.filter((key) => wanted.order.includes(key)).join() === wanted.order.filter(live).join();
          }
          case 'device.register': return record.devices?.[wanted.deviceId]?.name === wanted.name;
          case 'deviceDefault.set': return record.deviceDefaults?.[wanted.deviceId]?.mode === wanted.choice.mode;
          case 'cell.set': return record.cells?.[wanted.entryKey]?.mode === wanted.choice.mode;
          case 'cells.prune': return true;
        }
      };

      for (const next of steps) {
        if (next.kind === 'laptop') {
          const before = waiting();
          const online = laptop.session.online;
          const result = await laptop.sync.submit(next.change);
          await settle();
          const added = waiting().filter((id) => !before.includes(id));
          if (result.status === 'saved') expect({ result, onServer: saysSo(next.change), added }).toEqual({ result, onServer: true, added: [] });
          else if (result.status === 'queued') expect({ result, online, added: added.length }).toEqual({ result, online: false, added: 1 });
          else expect({ result, added }).toEqual({ result, added: [] });
        } else if (next.kind === 'studio') {
          await studio.sync.sync();
          await studio.sync.submit(next.change);
        } else if (next.kind === 'wait') {
          await vi.advanceTimersByTimeAsync(next.ms);
        } else if (next.kind === 'online' || next.kind === 'offline') {
          laptop.session.online = next.kind === 'online';
        } else if (next.kind === 'disk-fails' || next.kind === 'disk-works') {
          files.breakWrites(next.kind === 'disk-fails');
        } else if (next.kind === 'sync') {
          await laptop.sync.sync();
        } else if (next.kind === 'told') {
          for (const key of [LIST, HEADER, providerUseColumnKey(LAPTOP), providerUseColumnKey(STUDIO)]) laptop.sync.notifyPreferenceChanged(key);
          await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
        } else {
          const online = laptop.session.online;
          laptop.sync.stop();
          laptop = device(server, { id: LAPTOP, disk: files });
          laptop.session.online = online;
          laptop.sync.start();
          await settle();
        }
      }

      laptop.session.online = true;
      files.breakWrites(false);
      await laptop.sync.sync();
      await settle();
      await studio.sync.sync();
      const shown = (target: Device) => {
        const { index, table, pending } = target.sync.snapshot();
        return { index, table, pending };
      };
      expect(shown(laptop)).toEqual(shown(studio));
      expect(shown(laptop).pending).toBe(0);
      expect(waiting()).toEqual([]);
      laptop.sync.stop();
      studio.sync.stop();
    }), { seed: 0x70b1, numRuns: 300 });
  });

  it('rejects a change that is not well formed, and any change before this device has an id', async () => {
    const { server, laptop } = await pair();
    await expect(laptop.sync.submit(setCell('bad key', LAPTOP, 'off'))).resolves.toEqual(rejected('invalid'));
    await expect(laptop.sync.submit(setCell('api', 'bad id!', 'off'))).resolves.toEqual(rejected('invalid'));
    await expect(laptop.sync.submit({ type: 'cell.merge' } as unknown as ProviderSyncChange)).resolves.toEqual(rejected('invalid'));
    laptop.session.deviceId = null;
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(rejected('signed-out'));
    expect(server.log).toEqual([]);
  });
});

describe('provider sync when the connection to the server comes back', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const HOUR = 60 * 60 * 1000;
  const EVERYTHING = [
    'GET list', 'GET header', `GET column:${STUDIO}`, `GET column:${LAPTOP}`,
    `GET ${providerDeviceStatusKey(STUDIO)}`, `GET ${providerDeviceStatusKey(LAPTOP)}`,
  ];
  const attempts = (server: Server) => server.log.filter((line) => line === 'GET list').length;
  const answer = (server: Server, status: number | undefined, method?: 'GET' | 'POST') => server.intercept((call) => {
    if (!method || call.method === method) throw new AccountPreferenceError('FAILED', status);
  });
  const waitsBetweenAttempts = async (server: Server, rounds: number, before?: () => void) => {
    const waits: number[] = [];
    for (let round = 0; round < rounds; round += 1) {
      const seen = attempts(server);
      before?.();
      let waited = 0;
      while (attempts(server) === seen && waited < HOUR) {
        await vi.advanceTimersByTimeAsync(1_000);
        waited += 1_000;
      }
      waits.push(waited);
    }
    return waits;
  };

  it('asks the server for nothing when it has read everything and has nothing to send', async () => {
    const { server, studio } = await pair();
    studio.sync.resumed(false);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.log).toEqual([]);
  });

  it('reads everything again by itself after a change it was told about could not be read', async () => {
    const { server, studio, laptop } = await pair();
    await laptop.sync.submit(setCell('api', LAPTOP, 'off'));
    await settle();
    server.log.length = 0;
    studio.session.online = false;
    studio.sync.notifyPreferenceChanged(providerUseColumnKey(LAPTOP));
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    expect(server.log).toEqual([`GET column:${LAPTOP}`]);
    expect(shownCell(studio, 'api', LAPTOP)).toBeUndefined();
    studio.session.online = true;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(server.log).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.log.slice(1)).toEqual(EVERYTHING);
    expect(shownCell(studio, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
    studio.sync.resumed(false);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.log).toHaveLength(1 + EVERYTHING.length);
  });

  it('reads everything again by itself after a full read that failed, once however many reads failed', async () => {
    const { server, studio, laptop } = await pair();
    await laptop.sync.submit(setCell('api', LAPTOP, 'off'));
    await settle();
    studio.session.online = false;
    await studio.sync.sync();
    await studio.sync.sync();
    studio.session.online = true;
    server.log.length = 0;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(server.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.log).toEqual(EVERYTHING);
    expect(shownCell(studio, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.log).toHaveLength(EVERYTHING.length);
  });

  it('reads by itself what it could not read when it started', async () => {
    const { server } = await pair();
    const late = device(server, { id: LAPTOP });
    late.session.online = false;
    late.sync.start();
    await settle();
    expect(late.sync.snapshot().fresh).toBe(false);
    late.session.online = true;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(late.sync.snapshot().fresh).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(late.sync.snapshot()).toMatchObject({ phase: 'ready', fresh: true });
    expect(liveKeys(late)).toEqual(['api']);
  });

  it('sends by itself the changes that were waiting', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    await expect(studio.sync.submit(setCell('api', STUDIO, 'off'))).resolves.toEqual(QUEUED);
    studio.session.online = true;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(savedCells(server, STUDIO)).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(savedCells(server, STUDIO).api).toMatchObject({ mode: 'off', updatedBy: STUDIO });
    expect(studio.sync.snapshot().pending).toBe(0);
  });

  it('reads everything again when it is told that changes were missed while it was away', async () => {
    const { server, studio, laptop } = await pair();
    await laptop.sync.submit(setCell('api', LAPTOP, 'off'));
    await settle();
    server.log.length = 0;
    studio.sync.resumed(true);
    await settle();
    expect(server.log).toEqual(EVERYTHING);
    expect(shownCell(studio, 'api', LAPTOP)).toMatchObject({ mode: 'off' });
  });

  it('asks for the list and the header and sends one waiting change each time it tries, and no more', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    await expect(studio.sync.submit(setCell('api', STUDIO, 'off'))).resolves.toEqual(QUEUED);
    for (const wait of [PROVIDER_SYNC_RESUME_BACKOFF_MS, 2 * PROVIDER_SYNC_RESUME_BACKOFF_MS]) {
      server.log.length = 0;
      await vi.advanceTimersByTimeAsync(wait);
      expect(server.log).toEqual(['GET list', 'GET header', `POST column:${STUDIO}`]);
    }
  });

  it('tries again by itself, further and further apart, while the server cannot be reached', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    studio.sync.resumed(true);
    await settle();
    expect(attempts(server)).toBe(1);
    expect(await waitsBetweenAttempts(server, 11)).toEqual([
      2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 512_000,
      PROVIDER_SYNC_RETRY_MAX_BACKOFF_MS, PROVIDER_SYNC_RETRY_MAX_BACKOFF_MS,
    ]);

    studio.session.online = true;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RETRY_MAX_BACKOFF_MS);
    server.log.length = 0;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.log).toEqual([]);
    studio.session.online = false;
    studio.sync.resumed(true);
    await settle();
    expect(attempts(server)).toBe(1);
    expect(await waitsBetweenAttempts(server, 2)).toEqual([2_000, 4_000]);
  });

  it('keeps retry backoff on elapsed time when the system clock moves backwards and forwards', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    studio.sync.resumed(true);
    await settle();
    expect(attempts(server)).toBe(1);

    vi.setSystemTime(START - 30 * 24 * HOUR);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts(server)).toBe(2);

    vi.setSystemTime(START);
    studio.session.online = true;
    studio.sync.resumed(false);
    await vi.advanceTimersByTimeAsync(2 * PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(attempts(server)).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts(server)).toBe(3);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(3);
  });

  it('tries sooner when it is asked, though never sooner than a minute at the most, and makes up once for a call that came too soon', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    studio.sync.resumed(true);
    await settle();
    expect(attempts(server)).toBe(1);

    for (let i = 0; i < 5; i += 1) studio.sync.resumed(false);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts(server)).toBe(2);

    expect(await waitsBetweenAttempts(server, 7, () => studio.sync.resumed(false))).toEqual([
      4_000, 8_000, 16_000, 32_000,
      PROVIDER_SYNC_RESUME_MAX_BACKOFF_MS, PROVIDER_SYNC_RESUME_MAX_BACKOFF_MS, PROVIDER_SYNC_RESUME_MAX_BACKOFF_MS,
    ]);

    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_MAX_BACKOFF_MS);
    const before = attempts(server);
    studio.sync.resumed(false);
    await settle();
    expect(attempts(server)).toBe(before + 1);
    expect(await waitsBetweenAttempts(server, 1)).toEqual([PROVIDER_SYNC_RETRY_MAX_BACKOFF_MS]);
  });

  it('does not keep asking a server that turned it down, and asks again when it is told to', async () => {
    const { server, studio } = await pair();
    answer(server, 403);
    studio.sync.resumed(true);
    await settle();
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(1);
    studio.sync.resumed(false);
    await settle();
    expect(attempts(server)).toBe(2);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(2);

    const late = device(server, { id: LAPTOP });
    late.sync.start();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(3);
    await late.sync.sync();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(4);

    server.intercept(undefined);
    server.log.length = 0;
    studio.sync.resumed(false);
    await settle();
    expect(server.log).toEqual(EVERYTHING);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.log).toHaveLength(EVERYTHING.length);
  });

  it('asks once more when it was told again while a server that turns it down was answering', async () => {
    const { server, studio } = await pair();
    const held = gate();
    server.intercept(async (call) => {
      if (call.method !== 'GET') return;
      await held.wait;
      throw new AccountPreferenceError('FAILED', 403);
    });
    studio.sync.resumed(true);
    await settle();
    studio.sync.resumed(false);
    held.open();
    await settle();
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS);
    expect(attempts(server)).toBe(2);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(2);
  });

  it('tries again by itself after a failure that may pass, and not after a plain refusal', async () => {
    const cases: Array<[number | undefined, boolean]> = [
      [302, true], [400, false], [401, true], [403, false], [404, false], [408, true], [422, false], [429, true],
      [499, false], [500, true], [503, true], [undefined, true],
    ];
    const seen: Array<[number | undefined, boolean]> = [];
    for (const [status] of cases) {
      const { server, studio } = await pair();
      answer(server, status);
      await studio.sync.sync();
      server.intercept(undefined);
      await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS);
      seen.push([status, attempts(server) === 2]);
      expect(attempts(server)).toBeLessThanOrEqual(2);
    }
    expect(seen).toEqual(cases);
  });

  it('does not try by itself to send a change the server turned down, and tries once it merely fails', async () => {
    const { server, studio } = await pair();
    answer(server, 403, 'POST');
    await expect(studio.sync.submit(setCell('api', STUDIO, 'off'))).resolves.toEqual(QUEUED);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(posts(server)).toHaveLength(1);

    let failing = true;
    server.intercept((call) => {
      if (call.method !== 'POST' || !failing) return;
      failing = false;
      throw new AccountPreferenceError('FAILED', 500);
    });
    studio.sync.notifyPreferenceChanged(LIST);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    expect(posts(server)).toHaveLength(2);
    expect(studio.sync.snapshot().pending).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(studio.sync.snapshot().pending).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(studio.sync.snapshot().pending).toBe(0);
    expect(savedCells(server, STUDIO).api).toMatchObject({ mode: 'off', updatedBy: STUDIO });
  });

  it('tries again by itself after a change kept running into other writers, even if the server had turned it down before', async () => {
    const { server, laptop } = await pair();
    const column = providerUseColumnKey(LAPTOP);
    answer(server, 403);
    await laptop.sync.sync();
    await vi.advanceTimersByTimeAsync(HOUR);
    let writes = 0;
    server.intercept((call) => {
      if (call.method !== 'POST' || call.key !== column) return;
      writes += 1;
      if (writes <= 4) server.put(column, { v: 1, cells: { busy: { mode: 'off', updatedAt: START + writes, updatedBy: STUDIO } } });
    });
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(QUEUED);
    expect(laptop.warnings).toContain('provider sync send kept conflicting');
    await vi.advanceTimersByTimeAsync(2 * PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(laptop.sync.snapshot().pending).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(laptop.sync.snapshot().pending).toBe(0);
    expect(savedCells(server, LAPTOP)).toMatchObject({ api: { mode: 'off', updatedBy: LAPTOP }, busy: { mode: 'off', updatedBy: STUDIO } });
  });

  it('does not start counting from the beginning because something else went through while an attempt was on its way', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    studio.sync.resumed(true);
    await settle();
    expect(await waitsBetweenAttempts(server, 2)).toEqual([2_000, 4_000]);
    studio.session.online = true;
    const held = gate();
    server.intercept((call) => (call.key === LIST ? held.wait : undefined));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(attempts(server)).toBe(4);
    studio.sync.notifyPreferenceChanged(providerUseColumnKey(LAPTOP));
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    studio.session.online = false;
    server.intercept(undefined);
    held.open();
    await settle();
    await vi.advanceTimersByTimeAsync(16_000 - 1);
    expect(attempts(server)).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts(server)).toBe(5);
  });

  it('says once that the server cannot be reached however often it tries, and again after it got through or the reason changed', async () => {
    const { server, studio } = await pair();
    const said = () => studio.warnings.filter((message) => message === 'provider sync read failed').length;
    studio.session.online = false;
    studio.sync.resumed(true);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBeGreaterThan(5);
    expect(said()).toBe(1);

    studio.session.online = true;
    answer(server, 500);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RETRY_MAX_BACKOFF_MS);
    expect(said()).toBe(2);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RETRY_MAX_BACKOFF_MS);
    expect(said()).toBe(2);

    server.intercept(undefined);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RETRY_MAX_BACKOFF_MS);
    answer(server, 500);
    studio.sync.resumed(true);
    await settle();
    expect(said()).toBe(3);
  });

  it('reads once more when it is told about missed changes while a read is already on its way', async () => {
    const { server, studio, laptop } = await pair();
    const held = gate();
    server.onReply((call) => (call.key === LIST ? held.wait : undefined));
    studio.sync.resumed(true);
    await settle();
    server.onReply(undefined);
    await laptop.sync.submit(addApi('second'));
    studio.sync.resumed(true);
    held.open();
    await settle();
    expect(liveKeys(studio)).not.toContain('second');
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts(server)).toBe(2);
    expect(liveKeys(studio)).toContain('second');
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(2);
  });

  it('reads once more when it is told about missed changes while a read that someone else asked for is on its way', async () => {
    const { server, studio, laptop } = await pair();
    const held = gate();
    server.onReply((call) => (call.key === LIST ? held.wait : undefined));
    const asked = studio.sync.sync();
    await settle();
    server.onReply(undefined);
    await laptop.sync.submit(addApi('second'));
    studio.sync.resumed(true);
    held.open();
    await asked;
    await settle();
    expect(liveKeys(studio)).not.toContain('second');
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts(server)).toBe(2);
    expect(liveKeys(studio)).toContain('second');
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(2);
  });

  it('reads once more after missed changes even when the server had turned it down some time before', async () => {
    const { server, studio, laptop } = await pair();
    answer(server, 403);
    await studio.sync.sync();
    await vi.advanceTimersByTimeAsync(HOUR);
    server.intercept(undefined);
    const held = gate();
    server.onReply((call) => (call.key === LIST ? held.wait : undefined));
    const asked = studio.sync.sync();
    await settle();
    server.onReply(undefined);
    await laptop.sync.submit(addApi('second'));
    studio.sync.resumed(true);
    held.open();
    await asked;
    await settle();
    expect(liveKeys(studio)).not.toContain('second');
    await vi.advanceTimersByTimeAsync(2 * PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(liveKeys(studio)).not.toContain('second');
    await vi.advanceTimersByTimeAsync(1);
    expect(liveKeys(studio)).toContain('second');
  });

  it('keeps trying by itself when a read that someone else asked for fails', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    const held = gate();
    server.intercept((call) => (call.method === 'GET' ? held.wait : undefined));
    const asked = studio.sync.sync();
    await settle();
    studio.sync.resumed(true);
    server.intercept(undefined);
    held.open();
    await asked;
    await settle();
    expect(attempts(server)).toBe(1);
    expect(await waitsBetweenAttempts(server, 3)).toEqual([2_000, 4_000, 8_000]);
  });

  it('makes up only once for the calls that came while an attempt was on its way', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    const held = gate();
    server.intercept((call) => (call.method === 'GET' ? held.wait : undefined));
    studio.sync.resumed(true);
    await settle();
    for (let i = 0; i < 3; i += 1) studio.sync.resumed(true);
    server.intercept(undefined);
    held.open();
    await settle();
    expect(attempts(server)).toBe(1);
    studio.session.online = true;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(attempts(server)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts(server)).toBe(2);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(attempts(server)).toBe(2);
  });

  it('does not let an attempt that was on its way under one account hold up the next account', async () => {
    const { server, studio } = await pair();
    const held = gate();
    server.intercept((call) => (call.account === 'alice' && call.method === 'GET' ? held.wait : undefined));
    studio.sync.resumed(true);
    await settle();

    studio.session.account = 'bob';
    studio.session.online = false;
    expect(studio.sync.snapshot().phase).toBe('waiting');
    await settle();
    studio.session.online = true;
    server.log.length = 0;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS);
    expect(server.log).toEqual(['GET list', 'GET header', `GET column:${STUDIO}`]);
    expect(studio.sync.snapshot().fresh).toBe(true);
    held.open();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.log).toHaveLength(3);
    expect(liveKeys(studio)).toEqual([]);
  });

  it('does not let what was waiting or counted under one account carry over to the next account', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    studio.sync.resumed(true);
    await settle();
    expect(await waitsBetweenAttempts(server, 3)).toEqual([2_000, 4_000, 8_000]);

    studio.session.account = 'bob';
    server.log.length = 0;
    expect(studio.sync.snapshot().phase).toBe('waiting');
    await settle();
    expect(server.log).toEqual(['GET list', 'GET header']);
    expect(studio.warnings.filter((message) => message === 'provider sync read failed')).toHaveLength(2);
    studio.session.online = true;
    server.log.length = 0;
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS);
    expect(server.log).toEqual(['GET list', 'GET header', `GET column:${STUDIO}`]);
    expect(studio.sync.snapshot().fresh).toBe(true);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.log).toHaveLength(3);
  });

  it('is not slowed down under one account by a read that ended late under another', async () => {
    const { server, studio } = await pair();
    const held = gate();
    server.intercept((call) => (call.account === 'alice' && call.method === 'GET' ? held.wait : undefined));
    const asked = studio.sync.sync();
    await settle();

    studio.session.account = 'bob';
    expect(studio.sync.snapshot().phase).toBe('waiting');
    await settle();
    answer(server, 403);
    await studio.sync.sync();
    held.open();
    await asked;
    await settle();
    server.intercept(undefined);
    server.log.length = 0;
    studio.sync.resumed(false);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_RESUME_BACKOFF_MS - 1);
    expect(server.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.log).toEqual(['GET list', 'GET header', `GET column:${STUDIO}`]);
  });

});

describe('provider definitions and the status of this computer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const DEF = providerDefinitionKey('relay');
  const STATUS = providerDeviceStatusKey(STUDIO);
  const ONE = '1'.repeat(64);
  const TWO = '2'.repeat(64);
  const THREE = '3'.repeat(64);
  const afterDebounce = () => vi.advanceTimersByTimeAsync(PROVIDER_SYNC_STATUS_DEBOUNCE_MS);

  it('writes a definition straight to the server, and another computer reads it', async () => {
    const { server, studio, laptop } = await pair();
    await expect(laptop.sync.readDefinition('relay')).resolves.toEqual({ status: 'ok', definition: null });
    await expect(studio.sync.writeDefinition('relay', { fingerprint: ONE, at: START })).resolves.toEqual({ status: 'saved', updatedAt: START });
    expect(server.value(DEF)).toEqual({ v: 1, fingerprint: ONE, updatedAt: START, updatedBy: STUDIO });
    await expect(laptop.sync.readDefinition('relay')).resolves.toEqual({
      status: 'ok', definition: { v: 1, fingerprint: ONE, updatedAt: START, updatedBy: STUDIO },
    });
    await expect(laptop.sync.writeDefinition('relay', { fingerprint: ONE, at: START + 50 })).resolves.toEqual({ status: 'unchanged', updatedAt: START });
    expect(posts(server)).toEqual([`POST ${DEF}`]);
    expect(JSON.stringify(studio.files.peek())).not.toContain(ONE);
    expect(studio.sync.snapshot().pending).toBe(0);
  });

  it('lets the later edit of a definition win, whichever computer sends it first', async () => {
    const { studio, laptop } = await pair();
    await studio.sync.writeDefinition('relay', { fingerprint: ONE, at: START + 100 });
    await expect(laptop.sync.writeDefinition('relay', { fingerprint: TWO, at: START + 50 }))
      .resolves.toEqual({ status: 'superseded', updatedAt: START + 100 });
    await expect(laptop.sync.writeDefinition('relay', { fingerprint: TWO, at: START + 500, ifAbsent: true }))
      .resolves.toEqual({ status: 'superseded', updatedAt: START + 100 });
    await expect(laptop.sync.writeDefinition('relay', { fingerprint: TWO, at: START + 50, base: START + 100 }))
      .resolves.toEqual({ status: 'saved', updatedAt: START + 101 });
    await expect(studio.sync.readDefinition('relay')).resolves.toEqual({
      status: 'ok', definition: { v: 1, fingerprint: TWO, updatedAt: START + 101, updatedBy: LAPTOP },
    });
  });

  it('applies its edit again on top of what another computer wrote in between', async () => {
    const { server, studio } = await pair();
    await studio.sync.writeDefinition('relay', { fingerprint: ONE, at: START });
    let raced = false;
    server.intercept(({ method, key }) => {
      if (method !== 'POST' || key !== DEF || raced) return;
      raced = true;
      server.put(DEF, { ...(server.value(DEF) as Record<string, unknown>), futureField: 'kept', updatedAt: START + 10 });
    });
    await expect(studio.sync.writeDefinition('relay', { fingerprint: TWO, at: START + 500 }))
      .resolves.toEqual({ status: 'saved', updatedAt: START + 500 });
    expect(server.value(DEF)).toEqual({ v: 1, futureField: 'kept', fingerprint: TWO, updatedAt: START + 500, updatedBy: STUDIO });
    expect(posts(server)).toEqual([`POST ${DEF}`, `POST ${DEF}`, `POST ${DEF}`]);
  });

  it('gives up on a definition that keeps being written by others, and leaves it for the next time', async () => {
    const { server, studio } = await pair();
    let bumps = 0;
    server.intercept(({ method, key }) => {
      if (method !== 'POST' || key !== DEF) return;
      bumps += 1;
      server.put(DEF, { v: 1, fingerprint: bumps % 2 ? TWO : THREE, updatedAt: START + bumps, updatedBy: LAPTOP });
    });
    await expect(studio.sync.writeDefinition('relay', { fingerprint: ONE, at: START + 500 })).resolves.toEqual(rejected('unavailable'));
    expect(bumps).toBe(4);
    expect(studio.warnings).toContain('provider sync definition write kept conflicting');
  });

  it('says so when a definition could not be written, and does not keep it for later', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    await expect(studio.sync.writeDefinition('relay', { fingerprint: ONE, at: START })).resolves.toEqual(rejected('unavailable'));
    await expect(studio.sync.readDefinition('relay')).resolves.toEqual({ status: 'unavailable' });
    studio.session.online = true;
    await studio.sync.sync();
    expect(server.value(DEF)).toBeUndefined();
    expect(studio.sync.snapshot().pending).toBe(0);

    const full = { v: 1, futureField: 'x'.repeat(PROVIDER_SYNC_VALUE_MAX_BYTES) };
    server.put(providerDefinitionKey('full'), full);
    await expect(studio.sync.writeDefinition('full', { fingerprint: ONE, at: START })).resolves.toEqual(rejected('too-large'));
    expect(server.value(providerDefinitionKey('full'))).toEqual(full);
    await expect(studio.sync.writeDefinition('bad key', { fingerprint: ONE, at: START })).resolves.toEqual(rejected('invalid'));
    await expect(studio.sync.writeDefinition('relay', { fingerprint: 'https://relay.example/v1', at: START })).resolves.toEqual(rejected('invalid'));
    server.put(providerDefinitionKey('newer'), { v: 2, fingerprint: ONE, updatedAt: START });
    await expect(studio.sync.writeDefinition('newer', { fingerprint: ONE, at: START + 1 })).resolves.toEqual(rejected('unsupported'));
    await expect(studio.sync.readDefinition('newer')).resolves.toEqual({ status: 'unsupported' });
    expect(posts(server)).toEqual([]);

    server.put(providerDefinitionKey('full'), { ...full, fingerprint: ONE, updatedAt: START, updatedBy: LAPTOP });
    await expect(studio.sync.writeDefinition('full', { fingerprint: TWO, at: START + 5 })).resolves.toEqual({ status: 'saved', updatedAt: START + 5 });
    expect(server.value(providerDefinitionKey('full'))).toMatchObject({ fingerprint: TWO, futureField: full.futureField });

    studio.session.account = null;
    await expect(studio.sync.writeDefinition('relay', { fingerprint: ONE, at: START })).resolves.toEqual(rejected('signed-out'));
    await expect(studio.sync.readDefinition('relay')).resolves.toEqual({ status: 'unavailable' });
  });

  it('never writes a definition under another account that signed in at the last moment', async () => {
    const { server, studio } = await pair();
    server.onLeaving(({ method, key }) => {
      if (method === 'POST' && key === DEF) studio.session.account = 'bob';
    });
    await expect(studio.sync.writeDefinition('relay', { fingerprint: ONE, at: START })).resolves.toEqual(rejected('signed-out'));
    await settle();
    expect(server.value(DEF, 'alice')).toBeUndefined();
    expect(server.value(DEF, 'bob')).toBeUndefined();
  });

  it('reports the status of this computer once after thirty seconds, and only when it changed', async () => {
    const { server, studio } = await pair();
    studio.sync.reportStatus({ api: 'needs-key' });
    studio.sync.reportStatus({ api: 'ready', 'bad key': 'ready', other: 'made-up' as never });
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_STATUS_DEBOUNCE_MS - 1);
    expect(server.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.log).toEqual([`GET ${STATUS}`, `POST ${STATUS}`]);
    expect(server.value(STATUS)).toEqual({
      v: 1, appVersion: '1.0.0', entries: { api: 'ready' }, updatedAt: START + PROVIDER_SYNC_STATUS_DEBOUNCE_MS,
    });

    server.log.length = 0;
    studio.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    expect(server.log).toEqual([]);

    studio.sync.reportStatus({ api: 'serving-closed' });
    await afterDebounce();
    expect(server.log).toEqual([`POST ${STATUS}`]);
    studio.session.appVersion = '1.1.0';
    studio.sync.reportStatus({ api: 'serving-closed' });
    await afterDebounce();
    expect(server.value(STATUS)).toMatchObject({ appVersion: '1.1.0', entries: { api: 'serving-closed' } });
    studio.sync.reportStatus({});
    await afterDebounce();
    expect((server.value(STATUS) as { entries: unknown }).entries).toEqual({});
  });

  it('does not write a status record that would not fit', async () => {
    const { server, studio } = await pair();
    const many: Record<string, 'ready'> = {};
    for (let i = 0; i < 700; i += 1) many[`provider-${String(i).padStart(4, '0')}-${'x'.repeat(100)}`] = 'ready';
    studio.sync.reportStatus(many);
    await afterDebounce();
    expect(posts(server)).toEqual([]);
    expect(studio.warnings).toContain('provider sync status too large');
  });

  it('asks what the server has before the first write of a run, and leaves a record from a newer version alone', async () => {
    const { server, studio, laptop } = await pair();
    server.put(STATUS, { v: 1, appVersion: '1.0.0', entries: { api: 'ready' }, updatedAt: START - 1000, futureField: 'kept' });
    studio.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    expect(server.log).toEqual([`GET ${STATUS}`]);
    studio.sync.reportStatus({ api: 'needs-login' });
    await afterDebounce();
    expect(server.value(STATUS)).toMatchObject({ entries: { api: 'needs-login' }, futureField: 'kept' });

    const other = providerDeviceStatusKey(LAPTOP);
    server.put(other, { v: 2, entries: { api: ['ready'] } });
    server.log.length = 0;
    laptop.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    expect(server.log).toEqual([`GET ${other}`]);
  });

  it('reads again and compares when its status record changed under it', async () => {
    const { server, studio } = await pair();
    let raced = false;
    server.intercept(({ method, key }) => {
      if (method !== 'POST' || key !== STATUS || raced) return;
      raced = true;
      server.put(STATUS, { v: 1, appVersion: '1.0.0', entries: { api: 'ready' }, updatedAt: START });
    });
    studio.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    expect(server.log).toEqual([`GET ${STATUS}`, `POST ${STATUS}`, `GET ${STATUS}`]);
    expect(server.value(STATUS)).toMatchObject({ updatedAt: START });
  });

  it('writes the status that was reported last, one write at a time, when it changes while the earlier one is on its way', async () => {
    const { server, studio } = await pair();
    const held = gate();
    let writes = 0;
    server.intercept(async ({ method, key }) => {
      if (method === 'POST' && key === STATUS && (writes += 1) === 1) await held.wait;
    });
    studio.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    studio.sync.reportStatus({ api: 'serving-closed' });
    await afterDebounce();
    expect(posts(server)).toEqual([`POST ${STATUS}`]);
    held.open();
    await settle();
    expect(posts(server)).toEqual([`POST ${STATUS}`, `POST ${STATUS}`]);
    expect(server.value(STATUS)).toMatchObject({ entries: { api: 'serving-closed' } });

    const again = gate();
    server.intercept(async ({ method, key }) => {
      if (method === 'POST' && key === STATUS) await again.wait;
    });
    studio.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    studio.sync.reportStatus({ api: 'needs-key' });
    server.intercept(undefined);
    again.open();
    await settle();
    expect(server.value(STATUS)).toMatchObject({ entries: { api: 'ready' } });
    await afterDebounce();
    expect(server.value(STATUS)).toMatchObject({ entries: { api: 'needs-key' } });
  });

  it('does not try again on its own when the status could not be written, and writes it the next time it is reported', async () => {
    const { server, studio } = await pair();
    studio.session.online = false;
    studio.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    studio.session.online = true;
    await vi.advanceTimersByTimeAsync(10 * PROVIDER_SYNC_STATUS_DEBOUNCE_MS);
    expect(server.value(STATUS)).toBeUndefined();
    studio.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    expect(server.value(STATUS)).toMatchObject({ entries: { api: 'ready' } });
  });

  it('does not report the status of one account under another, or before it is started', async () => {
    const { server, studio } = await pair();
    studio.sync.reportStatus({ api: 'ready' });
    studio.session.account = 'bob';
    await afterDebounce();
    expect(server.value(STATUS, 'alice')).toBeUndefined();
    expect(server.value(STATUS, 'bob')).toBeUndefined();

    const idle = device(server, { id: 'idle-3' });
    idle.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    expect(server.value(providerDeviceStatusKey('idle-3'))).toBeUndefined();

    const late = await pair();
    late.server.onLeaving(({ method, key }) => {
      if (method === 'POST' && key === STATUS) late.studio.session.account = 'bob';
    });
    late.studio.sync.reportStatus({ api: 'ready' });
    await afterDebounce();
    expect(posts(late.server)).toEqual([]);
    expect(late.server.value(STATUS, 'alice')).toBeUndefined();
    expect(late.server.value(STATUS, 'bob')).toBeUndefined();
  });
});

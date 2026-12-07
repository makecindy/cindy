import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_LIST_INDEX_KEY,
  PROVIDER_SYNC_VALUE_MAX_BYTES,
  PROVIDER_USE_HEADER_KEY,
  effectiveProviderUse,
  liveProviderEntryKeys,
  providerDefinitionKey,
  providerDeviceStatusKey,
  providerSyncValueBytes,
  providerUseColumnKey,
  type ProviderSyncChange,
} from '@cindy/model-providers/provider-use';
import {
  AccountPreferenceError,
  createAccountPreferences,
  type AccountPreferenceRequest,
} from '../../account-preferences/accountPreferencesCore.js';
import {
  PROVIDER_SYNC_CHANGE_DEBOUNCE_MS,
  PROVIDER_SYNC_MAX_QUEUED_CHANGES,
  createProviderSync,
  type ProviderSyncStorage,
} from '../providerSyncCore.js';

const STUDIO = 'studio-1';
const LAPTOP = 'laptop-2';
const START = 1_800_000_000_000;
const LIST = PROVIDER_LIST_INDEX_KEY;
const HEADER = PROVIDER_USE_HEADER_KEY;

interface Call { account: string; method: 'GET' | 'POST'; key: string }
interface Session { account: string | null; online: boolean; deviceId: string | null }

function label(key: string): string {
  if (key === LIST) return 'list';
  if (key === HEADER) return 'header';
  return key.startsWith(`${HEADER}:`) ? `column:${key.slice(HEADER.length + 1)}` : key;
}

/** A Chat Server that keeps each account's records in memory and checks the revision on every write. */
function chatServer() {
  const accounts = new Map<string, Map<string, { value: unknown; revision: number }>>();
  const log: string[] = [];
  let hook: ((call: Call) => void | Promise<void>) | undefined;
  let leaving: ((call: Omit<Call, 'account'>) => void) | undefined;
  let loseReply = false;
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const rows = (account = 'alice') => {
    let found = accounts.get(account);
    if (!found) accounts.set(account, (found = new Map()));
    return found;
  };
  return {
    /** Every request that reached the server, in order. */
    log,
    rows,
    value: (key: string, account = 'alice'): unknown => rows(account).get(key)?.value,
    /** Another device of the account writes this value. */
    put(key: string, value: unknown, account = 'alice') {
      rows(account).set(key, { value: wire(value), revision: (rows(account).get(key)?.revision ?? 0) + 1 });
    },
    /** Runs when a request arrives, before the server answers it. */
    intercept(next: typeof hook) { hook = next; },
    /** Runs on the device, just before a request leaves it. */
    onLeaving(next: typeof leaving) { leaving = next; },
    /** The next write is stored, but its reply never reaches the device. */
    loseNextReply() { loseReply = true; },
    client(session: Session): AccountPreferenceRequest {
      return async (path, init) => {
        const key = init.method === 'GET'
          ? decodeURIComponent(path.slice(path.indexOf('key=') + 4))
          : (init.body as { key: string }).key;
        leaving?.({ method: init.method, key });
        // Like the real request: the sign-in is read here, and the caller gets a last look before it goes out.
        const account = session.account;
        init.assertCurrent?.();
        if (!account) throw new AccountPreferenceError('AUTH_REQUIRED');
        log.push(`${init.method} ${label(key)}`);
        await hook?.({ account, method: init.method, key });
        if (!session.online) throw new TypeError('fetch failed');
        const row = rows(account).get(key);
        if (init.method === 'GET') return wire(row ? [{ key, ...row }] : []);
        const body = init.body as { expectedRevision: number; value: unknown };
        const revision = row?.revision ?? 0;
        if (body.expectedRevision !== revision) throw new AccountPreferenceError('REVISION_CONFLICT', 409);
        rows(account).set(key, { value: wire(body.value), revision: revision + 1 });
        if (loseReply) {
          loseReply = false;
          throw new TypeError('fetch failed');
        }
        return { key, revision: revision + 1 };
      };
    },
  };
}

/** What one computer keeps on disk; processes on that computer share it. */
function disk() {
  const files = new Map<string, string>();
  let touched = 0;
  return {
    touched: () => touched,
    open(session: Session): ProviderSyncStorage {
      const check = (account: string) => {
        touched += 1;
        if (session.account !== account) throw new Error('account changed');
      };
      const read = (account: string): unknown => {
        const text = files.get(account);
        return text ? JSON.parse(text) : null;
      };
      return {
        async load(account) {
          check(account);
          return read(account);
        },
        async update(account, change) {
          check(account);
          files.set(account, JSON.stringify(change(read(account))));
        },
      };
    },
  };
}

type Server = ReturnType<typeof chatServer>;

/** One running Cindy on a computer, signed in as alice unless told otherwise. */
function device(server: Server, options: { id: string; disk?: ReturnType<typeof disk> }) {
  const session: Session = { account: 'alice', online: true, deviceId: options.id };
  const files = options.disk ?? disk();
  const warnings: string[] = [];
  const sync = createProviderSync({
    preferences: createAccountPreferences({ request: server.client(session), operationPrefix: 'providers' }),
    storage: files.open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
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

/** Lets everything that does not depend on a timer or a held request finish. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const liveKeys = (target: Device) => liveProviderEntryKeys(target.sync.snapshot().index);
const shownCell = (target: Device, entryKey: string, deviceId: string) => target.sync.snapshot().table.cells[entryKey]?.[deviceId];
const savedCells = (server: Server, deviceId: string) =>
  (server.value(providerUseColumnKey(deviceId)) as { cells?: Record<string, { mode?: string; updatedBy?: string }> } | undefined)?.cells ?? {};
const posts = (server: Server) => server.log.filter((line) => line.startsWith('POST'));

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

/** A column with exactly `free` bytes left before it is full. */
function nearlyFullColumn(free: number) {
  const cell = { mode: 'off', updatedAt: START, updatedBy: STUDIO };
  const cells: Record<string, unknown> = {};
  const left = () => PROVIDER_SYNC_VALUE_MAX_BYTES - providerSyncValueBytes({ v: 1, cells });
  for (let i = 0; i < 760; i += 1) cells[`filler-${i}`] = cell;
  for (let i = 760; left() - free > 187; i += 1) cells[`filler-${i}`] = cell;
  // One last cell whose name is as long as it takes to land on the exact size.
  cells['p'.repeat(left() - free - 67)] = cell;
  expect(left()).toBe(free);
  return { v: 1, cells };
}

/** Two computers of one account that both know the list (one provider, `api`) and each other. */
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
      await vi.advanceTimersByTimeAsync(60_000);
      expect({ requests: server.log.length, files: laptop.files.touched() }).toEqual(before);
    };
    await quiet();
    expect(server.log).toEqual([]);
    laptop.session.account = null;
    laptop.sync.start();
    await quiet();
    expect(server.log).toEqual([]);
    // Signing in is enough; nothing has to tell it.
    laptop.session.account = 'alice';
    expect(laptop.sync.snapshot().phase).toBe('waiting');
    await laptop.sync.submit(addApi('api'));
    await settle();
    expect(laptop.sync.snapshot()).toMatchObject({ phase: 'ready', fresh: true });
    expect(liveKeys(laptop)).toEqual(['api']);
    laptop.sync.stop();
    await quiet();
  });

  it('reads the list, the table header and each registered computer once, then stays quiet', async () => {
    const { server, studio } = await pair();
    await studio.sync.submit(setCell('api', STUDIO, 'off'));
    await settle();
    server.log.length = 0;

    const fresh = device(server, { id: LAPTOP });
    fresh.sync.start();
    expect(fresh.sync.snapshot().phase).toBe('waiting');
    await settle();
    expect(server.log).toEqual(['GET list', 'GET header', `GET column:${LAPTOP}`, `GET column:${STUDIO}`]);
    const snapshot = fresh.sync.snapshot();
    expect(snapshot).toMatchObject({ phase: 'ready', fresh: true, unsupported: false, pending: 0, unsupportedDevices: [] });
    expect(liveProviderEntryKeys(snapshot.index)).toEqual(['api']);
    expect(Object.keys(snapshot.table.devices).sort()).toEqual([LAPTOP, STUDIO]);
    expect(effectiveProviderUse({ index: snapshot.index, table: snapshot.table }, 'api', STUDIO)).toMatchObject({ mode: 'off', source: 'cell' });

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(server.log).toHaveLength(4);
  });

  it('shows a change at once, saves it, and the other computer picks it up when it is told', async () => {
    const { server, studio, laptop } = await pair();
    const held = gate();
    server.intercept((call) => (call.method === 'POST' ? held.wait : undefined));
    const saving = laptop.sync.submit(setCell('api', LAPTOP, 'off'));
    await settle();
    // Still on its way to the server, already what this computer shows.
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
    // Saying the same thing again is not another write.
    server.log.length = 0;
    await expect(laptop.sync.submit(register(LAPTOP))).resolves.toEqual(SAVED);
    expect(server.log).toEqual([]);
  });

  it('keeps both changes when two computers edit one column at the same moment', async () => {
    const { server, studio, laptop } = await pair();
    await studio.sync.submit(addApi('other'));
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(SAVED);
    // The studio has not heard about that yet and edits another cell of the same column.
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
    // The studio still shows the old state and sets the same cell a second later.
    await expect(studio.sync.submit(setCell('api', LAPTOP, 'direct'))).resolves.toEqual(SAVED);
    expect(savedCells(server, LAPTOP).api).toMatchObject({ mode: 'direct', updatedBy: STUDIO });

    // A change made earlier but sent later does not undo a newer one.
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
    // No retry on its own: it waits until it is asked or told.
    second.session.online = true;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(savedCells(server, LAPTOP)).toEqual({});
    await second.sync.sync();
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
    // The laptop upgrades while offline and offers the provider it has always had.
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
    // Adding it again on purpose does bring it back.
    await expect(laptop.sync.submit(addApi('old-api'))).resolves.toEqual(SAVED);
    expect(liveKeys(laptop)).toEqual(['old-api']);
  });

  it('reads a changed record once for a burst of notifications and ignores records that are not its own', async () => {
    const { server, laptop } = await pair();
    const column = providerUseColumnKey(STUDIO);
    for (let i = 0; i < 5; i += 1) laptop.sync.notifyPreferenceChanged(column);
    laptop.sync.notifyPreferenceChanged('relay.offers.v1');
    laptop.sync.notifyPreferenceChanged(providerUseColumnKey('a-stranger'));
    laptop.sync.notifyPreferenceChanged(providerDefinitionKey('api'));
    laptop.sync.notifyPreferenceChanged(providerDeviceStatusKey(STUDIO));
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS - 1);
    expect(server.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.log).toEqual([`GET column:${STUDIO}`]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.log).toHaveLength(1);

    // It changes again while that read is still on its way: one more read, after the first.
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
    // Its column changes first; the laptop does not know that computer yet.
    laptop.sync.notifyPreferenceChanged(providerUseColumnKey(STUDIO));
    laptop.sync.notifyPreferenceChanged(HEADER);
    await vi.advanceTimersByTimeAsync(PROVIDER_SYNC_CHANGE_DEBOUNCE_MS);
    expect(server.log).toEqual(['GET header', `GET column:${STUDIO}`]);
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

    // A record that is already past the limit can still be made smaller.
    const crowded = nearlyFullColumn(50);
    for (let i = 0; i < 4; i += 1) crowded.cells[`extra-${i}`] = crowded.cells['filler-0'];
    expect(providerSyncValueBytes(crowded)).toBeGreaterThan(PROVIDER_SYNC_VALUE_MAX_BYTES);
    server.put(column, crowded);
    await laptop.sync.sync();
    await expect(laptop.sync.submit({ type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['extra-0'] })).resolves.toEqual(SAVED);
    expect(savedCells(server, LAPTOP)['extra-0']).toBeUndefined();
    expect(savedCells(server, LAPTOP)['extra-1']).toBeDefined();
  });

  it('sends the changes that fit and drops the one that does not when the record filled up meanwhile', async () => {
    const { server, laptop } = await pair();
    // Another computer nearly fills the column; the laptop has not heard about it.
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
    // Only the studio's column is in a newer format: everything else keeps working.
    server.put(providerUseColumnKey(STUDIO), { v: 2, cells: { api: { mode: 'rotate' } } });
    await laptop.sync.sync();
    expect(laptop.sync.snapshot()).toMatchObject({ unsupported: false, unsupportedDevices: [STUDIO] });
    server.log.length = 0;
    await expect(laptop.sync.submit(setCell('api', STUDIO, 'off'))).resolves.toEqual(rejected('unsupported'));
    expect(server.log).toEqual([]);
    await expect(laptop.sync.submit(setCell('api', LAPTOP, 'off'))).resolves.toEqual(SAVED);

    // The list itself is newer: nothing is shown, nothing is written, and a change that was waiting is dropped.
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

    // Alice's change waited in her own file and goes to her own records.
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
    // It was saved for Alice before the switch and reaches her records once she is back.
    laptop.session.account = 'alice';
    await laptop.sync.sync();
    expect(Object.keys((server.value(LIST) as { entries: object }).entries)).toEqual(['alice-api']);
    expect(server.rows('bob').size).toBe(0);
  });

  it('gives up after four conflicts in a row and sends the change the next time', async () => {
    const { server, laptop } = await pair();
    const column = providerUseColumnKey(LAPTOP);
    let writes = 0;
    // Another computer keeps writing the same record just before each attempt.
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
    // The server lost that history: the record is back at an earlier revision with other content.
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

    // The desktop gets through and takes only its own change out of the file.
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

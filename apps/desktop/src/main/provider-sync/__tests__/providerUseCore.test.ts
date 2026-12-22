import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY } from '@cindy/model-providers/provider-use';
import { createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import type { LocalProviderFact } from '../localProviderFacts.js';
import { createProviderSync } from '../providerSyncCore.js';
import { createProviderUse } from '../providerUseCore.js';
import { createProviderUseRecorder } from '../providerUseRecorderCore.js';
import { chatServer, disk, type Session } from './providerSyncFixtures.js';

const SWITCH = 'CINDY_PROVIDER_SYNC';
const STUDIO = 'studio-1';
const START = 1_800_000_000_000;
const LIST = PROVIDER_LIST_INDEX_KEY;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const builtin = (id: string): LocalProviderFact =>
  ({ localId: id, kind: 'builtin', name: id, family: id, presence: 'here', use: { mode: 'direct' }, status: 'ready' });

function computer() {
  const server = chatServer();
  const session: Session = { account: 'alice', online: true, deviceId: STUDIO };
  const files = disk();
  const record = disk();
  const log = { info() {}, warn() {} };
  const sync = createProviderSync({
    preferences: createAccountPreferences({ request: server.client(session), operationPrefix: 'providers' }),
    storage: files.open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    appVersion: () => '1.0.0',
    now: () => Date.now(),
    log,
  });
  const local = {
    providers: [builtin('anthropic')],
    looked: 0,
    listeners: new Set<() => void>(),
    changed() {
      for (const listener of [...local.listeners]) listener();
    },
  };
  const recorder = createProviderUseRecorder({
    sync,
    storage: record.open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    device: () => ({ name: 'Studio', platform: 'darwin' }),
    readLocalProviders: async () => {
      local.looked += 1;
      return local.providers;
    },
    now: () => Date.now(),
    log,
  });
  const use = createProviderUse({
    sync,
    recorder,
    onLocalChange(listener) {
      local.listeners.add(listener);
      return () => { local.listeners.delete(listener); };
    },
  });
  const listed = () => Object.values((server.value(LIST) as { entries?: Record<string, { name: string }> } | undefined)?.entries ?? {})
    .map((entry) => entry.name).sort();
  const devices = () => Object.keys((server.value(PROVIDER_USE_HEADER_KEY) as { devices?: object } | undefined)?.devices ?? {});
  const untouched = () => [server.log, files.touched(), record.touched(), local.looked, local.listeners.size, vi.getTimerCount()];
  return { server, sync, local, use, listed, devices, untouched };
}

const QUIET = [[], 0, 0, 0, 0, 0];

describe('recording providers only once the switch is turned on', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('asks the account nothing, saves nothing, listens to nothing and leaves nothing waiting while the switch is not set', async () => {
    vi.stubEnv(SWITCH, undefined);
    const c = computer();
    c.use.start();
    c.use.resumed(true);
    c.sync.notifyPreferenceChanged(LIST);
    c.local.changed();
    expect(c.untouched()).toEqual(QUIET);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(c.untouched()).toEqual(QUIET);
    expect(c.sync.snapshot().phase).toBe('off');
  });

  it.each(['', '0', 'true', 'on', 'yes', '01', '11', '1 ', ' 1'])('takes %j for off', async (value) => {
    vi.stubEnv(SWITCH, value);
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(DAY);
    expect(c.untouched()).toEqual(QUIET);
  });

  it('records this computer and what it has once the switch is 1', async () => {
    vi.stubEnv(SWITCH, '1');
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.devices(), c.listed(), c.local.listeners.size]).toEqual([[STUDIO], ['anthropic'], 1]);
    expect(c.sync.snapshot().phase).toBe('ready');
  });

  it('goes by the switch as it is when asked to start, so a start that was turned down leaves nothing in the way of a later one', async () => {
    vi.stubEnv(SWITCH, undefined);
    const c = computer();
    c.use.start();
    vi.stubEnv(SWITCH, '1');
    await vi.advanceTimersByTimeAsync(DAY);
    expect(c.untouched()).toEqual(QUIET);
    c.use.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.devices(), c.listed()]).toEqual([[STUDIO], ['anthropic']]);
  });

  it('listens once however many times it is started, and records what changes here', async () => {
    vi.stubEnv(SWITCH, '1');
    const c = computer();
    c.use.start();
    c.use.start();
    expect(c.local.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    c.local.providers = [builtin('anthropic'), builtin('openai')];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(c.listed()).toEqual(['anthropic']);
    c.local.changed();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(c.listed()).toEqual(['anthropic', 'openai']);
  });

  it('lets go of everything when it is stopped, starts again when asked, and not once the switch is off again', async () => {
    vi.stubEnv(SWITCH, '1');
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    c.use.stop();
    expect([c.local.listeners.size, c.sync.snapshot().phase, vi.getTimerCount()]).toEqual([0, 'off', 0]);
    const before = [c.server.log.length, c.local.looked];
    c.local.providers = [builtin('anthropic'), builtin('openai')];
    c.use.resumed(true);
    await vi.advanceTimersByTimeAsync(DAY);
    expect([c.server.log.length, c.local.looked]).toEqual(before);

    c.use.start();
    expect(c.local.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(c.listed()).toEqual(['anthropic', 'openai']);

    c.use.stop();
    vi.stubEnv(SWITCH, '0');
    const stopped = [c.server.log.length, c.local.looked];
    c.use.start();
    await vi.advanceTimersByTimeAsync(DAY);
    expect([c.server.log.length, c.local.looked, c.local.listeners.size]).toEqual([...stopped, 0]);
  });

  it('reads the account again only when told that notices were missed, and looks at this computer again either way', async () => {
    vi.stubEnv(SWITCH, '1');
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    const list = c.server.value(LIST) as { entries: Record<string, object>; order: string[] };
    c.server.put(LIST, {
      ...list,
      entries: { ...list.entries, elsewhere: { kind: 'api', name: 'Elsewhere', origin: { deviceId: 'laptop-2' }, updatedAt: Date.now() } },
      order: [...list.order, 'elsewhere'],
    });
    const before = c.server.log.length;
    c.use.resumed(false);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect([c.server.log.length, c.sync.snapshot().index.order.includes('elsewhere')]).toEqual([before, false]);
    c.use.resumed(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(c.sync.snapshot().index.order.includes('elsewhere')).toBe(true);

    c.local.providers = [builtin('anthropic'), builtin('openai')];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(c.listed()).toEqual(['Elsewhere', 'anthropic']);
    c.use.resumed(false);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(c.listed()).toEqual(['Elsewhere', 'anthropic', 'openai']);
  });
});

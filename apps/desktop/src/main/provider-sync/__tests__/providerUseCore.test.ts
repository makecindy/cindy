import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_LIST_INDEX_KEY,
  PROVIDER_SYNC_SWITCH_KEY,
  PROVIDER_USE_HEADER_KEY,
} from '@cindy/model-providers/provider-use';
import { createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import type { LocalProviderFact } from '../localProviderFacts.js';
import { createProviderSync } from '../providerSyncCore.js';
import { createProviderSyncSwitch, providerSyncForcedByEnv } from '../providerSyncSwitchCore.js';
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
  const kept = disk();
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
  const toggle = createProviderSyncSwitch({
    preferences: createAccountPreferences({ request: server.client(session), operationPrefix: 'providers' }),
    storage: kept.open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    forced: () => providerSyncForcedByEnv(process.env[SWITCH]),
    now: () => Date.now(),
    log,
  });
  const use = createProviderUse({
    sync,
    recorder,
    switch: toggle,
    onLocalChange(listener) {
      local.listeners.add(listener);
      return () => { local.listeners.delete(listener); };
    },
  });
  const listed = () => Object.values((server.value(LIST) as { entries?: Record<string, { name: string }> } | undefined)?.entries ?? {})
    .map((entry) => entry.name).sort();
  const devices = () => Object.keys((server.value(PROVIDER_USE_HEADER_KEY) as { devices?: object } | undefined)?.devices ?? {});
  const untouched = () => [server.log, files.touched(), record.touched(), local.looked, local.listeners.size, vi.getTimerCount()];
  const turnElsewhere = (on: boolean) => {
    server.put(PROVIDER_SYNC_SWITCH_KEY, { v: 1, on, updatedAt: Date.now(), updatedBy: 'laptop-2' });
    toggle.notifyPreferenceChanged(PROVIDER_SYNC_SWITCH_KEY);
  };
  return { server, session, sync, local, use, toggle, kept, listed, devices, untouched, turnElsewhere };
}

const QUIET = [[], 0, 0, 0, 0, 0];
const ONLY_SWITCH = [['GET providers.sync.v1'], 0, 0, 0, 0, 0];

describe('recording providers only while the account switch is on', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    vi.stubEnv(SWITCH, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('asks the account only for the switch, saves nothing, listens to nothing and leaves nothing waiting while it is off', async () => {
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(0);
    c.use.resumed(false);
    c.sync.notifyPreferenceChanged(LIST);
    c.local.changed();
    await vi.advanceTimersByTimeAsync(DAY);
    expect(c.untouched()).toEqual([['GET providers.sync.v1', 'GET providers.sync.v1'], 0, 0, 0, 0, 0]);
    expect([c.sync.snapshot().phase, c.use.running(), c.toggle.state()]).toEqual(
      ['off', false, { signedIn: true, on: false, known: true, forced: null }],
    );
    expect(c.kept.peek()).toEqual({ queue: [] });
  });

  it('asks nothing at all when the variable forces it off, even with the account switch on', async () => {
    vi.stubEnv(SWITCH, '0');
    const c = computer();
    c.server.put(PROVIDER_SYNC_SWITCH_KEY, { v: 1, on: true, updatedAt: START });
    c.use.start();
    c.turnElsewhere(true);
    c.use.resumed(true);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(c.untouched()).toEqual(QUIET);
  });

  it.each(['', 'true', 'on', 'yes', '01', '11', '1 ', ' 1'])('takes %j as not forcing anything', async (value) => {
    vi.stubEnv(SWITCH, value);
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(DAY);
    expect(c.untouched()).toEqual(ONLY_SWITCH);
  });

  it('records this computer and what it has when the variable forces it on, without asking for the switch', async () => {
    vi.stubEnv(SWITCH, '1');
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.devices(), c.listed(), c.local.listeners.size]).toEqual([[STUDIO], ['anthropic'], 1]);
    expect(c.sync.snapshot().phase).toBe('ready');
    expect(c.server.log).not.toContain('GET providers.sync.v1');
  });

  it('starts when the switch is turned on from another computer and stops when it is turned off, keeping what was recorded', async () => {
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(c.use.running()).toBe(false);

    c.turnElsewhere(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.use.running(), c.devices(), c.listed(), c.local.listeners.size]).toEqual([true, [STUDIO], ['anthropic'], 1]);

    c.turnElsewhere(false);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.use.running(), c.sync.snapshot().phase, c.local.listeners.size]).toEqual([false, 'off', 0]);
    const before = c.server.log.length;
    c.local.providers = [builtin('anthropic'), builtin('openai')];
    c.local.changed();
    await vi.advanceTimersByTimeAsync(DAY);
    expect(c.server.log.slice(before)).toEqual([]);
    expect(c.listed()).toEqual(['anthropic']);

    c.turnElsewhere(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(c.listed()).toEqual(['anthropic', 'openai']);
  });

  it('saves the switch for the whole account when it is turned on here, naming this computer', async () => {
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expect(c.toggle.set(true)).resolves.toEqual({ signedIn: true, on: true, known: true, forced: null });
    expect(c.server.value(PROVIDER_SYNC_SWITCH_KEY)).toEqual({ v: 1, on: true, updatedAt: START + MINUTE, updatedBy: STUDIO });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.use.running(), c.devices()]).toEqual([true, [STUDIO]]);
    const writes = c.server.log.filter((line) => line === 'POST providers.sync.v1').length;
    await c.toggle.set(true);
    expect(c.server.log.filter((line) => line === 'POST providers.sync.v1').length).toBe(writes);
  });

  it('ignores a switch read that was already on its way when the switch was changed here', async () => {
    const c = computer();
    c.server.put(PROVIDER_SYNC_SWITCH_KEY, { v: 1, on: true, updatedAt: START, updatedBy: 'laptop-2' });
    let release: () => void = () => undefined;
    let held = false;
    c.server.onReply(async ({ method }) => {
      if (method !== 'GET' || held) return;
      held = true;
      await new Promise<void>((resolve) => { release = resolve; });
    });
    c.use.start();
    await vi.advanceTimersByTimeAsync(0);
    await c.toggle.set(false);
    release();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.toggle.state().on, (c.server.value(PROVIDER_SYNC_SWITCH_KEY) as { on: boolean }).on]).toEqual([false, false]);
    expect(c.use.running()).toBe(false);
  });

  it('does not save the switch to another account when the account changes on the way out', async () => {
    const c = computer();
    c.use.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    c.server.onLeaving((call) => {
      if (call.method === 'POST' && call.key === PROVIDER_SYNC_SWITCH_KEY) c.session.account = 'bob';
    });
    await expect(c.toggle.set(true)).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
    expect([c.server.value(PROVIDER_SYNC_SWITCH_KEY), c.server.value(PROVIDER_SYNC_SWITCH_KEY, 'bob')]).toEqual([undefined, undefined]);
  });

  it('goes by the last switch it saw while the account cannot be reached, and settles once it can', async () => {
    const c = computer();
    c.kept.seed({ v: 1, on: true });
    c.server.put(PROVIDER_SYNC_SWITCH_KEY, { v: 1, on: false, updatedAt: START });
    c.session.online = false;
    c.use.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.use.running()).toBe(true);
    c.session.online = true;
    c.use.resumed(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.use.running(), c.kept.peek()]).toEqual([false, { queue: [], v: 1, on: false }]);
  });

  it('listens once however many times it is started, and records what changes here', async () => {
    const c = computer();
    c.server.put(PROVIDER_SYNC_SWITCH_KEY, { v: 1, on: true, updatedAt: START });
    c.use.start();
    c.use.start();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(c.local.listeners.size).toBe(1);
    c.local.providers = [builtin('anthropic'), builtin('openai')];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(c.listed()).toEqual(['anthropic']);
    c.local.changed();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(c.listed()).toEqual(['anthropic', 'openai']);
  });

  it('lets go of everything when it is stopped and starts again when asked', async () => {
    const c = computer();
    c.server.put(PROVIDER_SYNC_SWITCH_KEY, { v: 1, on: true, updatedAt: START });
    c.use.start();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    c.use.stop();
    expect([c.local.listeners.size, c.sync.snapshot().phase, vi.getTimerCount()]).toEqual([0, 'off', 0]);
    const before = [c.server.log.length, c.local.looked];
    c.local.providers = [builtin('anthropic'), builtin('openai')];
    c.use.resumed(true);
    c.turnElsewhere(true);
    await vi.advanceTimersByTimeAsync(DAY);
    expect([c.server.log.length, c.local.looked]).toEqual(before);

    c.use.start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect([c.local.listeners.size, c.listed()]).toEqual([1, ['anthropic', 'openai']]);
  });

  it('reads the account again only when told that notices were missed, and looks at this computer again either way', async () => {
    const c = computer();
    c.server.put(PROVIDER_SYNC_SWITCH_KEY, { v: 1, on: true, updatedAt: START });
    c.use.start();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    const list = c.server.value(LIST) as { entries: Record<string, object>; order: string[] };
    c.server.put(LIST, {
      ...list,
      entries: { ...list.entries, elsewhere: { kind: 'api', name: 'Elsewhere', origin: { deviceId: 'laptop-2' }, updatedAt: Date.now() } },
      order: [...list.order, 'elsewhere'],
    });
    c.use.resumed(false);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(c.sync.snapshot().index.order.includes('elsewhere')).toBe(false);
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

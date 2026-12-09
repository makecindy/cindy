import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerUseColumnKey, type ProviderUseChoice } from '@cindy/model-providers/provider-use';
import { createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import { providerIdDigest, type LocalProviderFact } from '../localProviderFacts.js';
import { createProviderSync } from '../providerSyncCore.js';
import { createProviderUseRecorder } from '../providerUseRecorderCore.js';
import { buildProviderUseView, providerListingAllowed, setProviderUseCell } from '../providerUseViewCore.js';
import type { ProviderUseSetCellInput } from '../../../shared/providerUseView.js';
import { chatServer, disk, type Session } from './providerSyncFixtures.js';

const STUDIO = 'studio-1';
const LAPTOP = 'laptop-2';
const START = 1_800_000_000_000;
const MINUTE = 60_000;
const ANTHROPIC = providerIdDigest('provider', 'anthropic');

type Server = ReturnType<typeof chatServer>;

const builtin = (id: string, use: ProviderUseChoice = { mode: 'direct' }): LocalProviderFact =>
  ({ localId: id, kind: 'builtin', name: id, family: id, presence: 'here', use, status: 'ready' });

function computer(server: Server, id: string) {
  const session: Session = { account: 'alice', online: true, deviceId: id };
  const log = { info() {}, warn() {} };
  const sync = createProviderSync({
    preferences: createAccountPreferences({ request: server.client(session), operationPrefix: 'providers' }),
    storage: disk().open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    appVersion: () => '1.0.0',
    now: () => Date.now(),
    log,
  });
  const local = {
    providers: [builtin('anthropic')],
    applied: [] as Array<{ localId: string; choice: ProviderUseChoice }>,
    busy: false,
    access: new Map<string, boolean>(),
    accessSets: [] as Array<{ localId: string; enabled: boolean }>,
  };
  const recorder = createProviderUseRecorder({
    sync,
    storage: disk().open(session),
    account: () => session.account,
    deviceId: () => session.deviceId,
    device: () => ({ name: id, platform: 'darwin' }),
    readLocalProviders: async () => local.providers,
    async applyLocal(fact, choice) {
      if (local.busy) throw Object.assign(new Error('store is busy'), { code: 'BUSY' });
      local.applied.push({ localId: fact.localId, choice });
      local.providers = local.providers.map((item) => (item.localId === fact.localId ? { ...item, use: choice } : item));
    },
    remoteAccess: {
      allowed: (fact) => local.access.get(fact.localId) === true,
      async set(fact, enabled) {
        local.accessSets.push({ localId: fact.localId, enabled });
        local.access.set(fact.localId, enabled);
      },
    },
    now: () => Date.now(),
    log,
  });
  const ports = {
    sync,
    recorder,
    switch: { state: () => ({ signedIn: true, on: true, known: true, forced: null }) },
    use: { running: () => true },
    deviceId: () => session.deviceId,
  };
  return {
    sync,
    recorder,
    local,
    ports,
    start() {
      sync.start();
      recorder.start();
    },
    async told(...keys: string[]) {
      for (const key of keys) sync.notifyPreferenceChanged(key);
      await vi.advanceTimersByTimeAsync(MINUTE);
    },
    async changed(providers: LocalProviderFact[]) {
      local.providers = providers;
      recorder.schedule();
      await vi.advanceTimersByTimeAsync(MINUTE);
    },
    set(input: Omit<ProviderUseSetCellInput, 'entryKey'> & { entryKey?: string }) {
      return setProviderUseCell(ports, { entryKey: ANTHROPIC, ...input });
    },
    listing: (requester: string, localId = 'anthropic') => providerListingAllowed(ports, requester, localId),
    view: () => buildProviderUseView(ports),
  };
}

function cell(server: Server, deviceId: string, entryKey = ANTHROPIC): string | undefined {
  const cells = (server.value(providerUseColumnKey(deviceId)) as
    { cells?: Record<string, { mode: string; via?: string[] }> } | undefined)?.cells ?? {};
  const found = cells[entryKey];
  if (!found) return undefined;
  return found.mode === 'via' ? `via ${(found.via ?? []).join(',')}` : found.mode;
}

async function pair() {
  const server = chatServer();
  const studio = computer(server, STUDIO);
  studio.start();
  await vi.advanceTimersByTimeAsync(MINUTE);
  const laptop = computer(server, LAPTOP);
  laptop.start();
  await vi.advanceTimersByTimeAsync(MINUTE);
  await studio.told(providerUseColumnKey(LAPTOP), 'providers.use.v1');
  return { server, studio, laptop };
}

describe('the table and this computer follow each other', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies a change made for this computer from another one, and does not write it back', async () => {
    const { server, studio, laptop } = await pair();
    expect([cell(server, STUDIO), cell(server, LAPTOP)]).toEqual(['direct', 'direct']);

    await expect(laptop.set({ deviceId: STUDIO, choice: { mode: 'off' } })).resolves.toEqual({ status: 'saved' });
    expect(cell(server, STUDIO)).toBe('off');
    const before = server.log.filter((line) => line === `POST column:${STUDIO}`).length;
    await studio.told(providerUseColumnKey(STUDIO));
    expect(studio.local.applied).toEqual([{ localId: 'anthropic', choice: { mode: 'off' } }]);
    await studio.changed(studio.local.providers);
    expect(studio.local.applied).toHaveLength(1);
    expect(server.log.filter((line) => line === `POST column:${STUDIO}`).length).toBe(before);
    expect(cell(server, STUDIO)).toBe('off');
  });

  it('records a change made here instead of undoing it', async () => {
    const { server, studio } = await pair();
    await studio.changed([builtin('anthropic', { mode: 'off' })]);
    expect([cell(server, STUDIO), studio.local.applied]).toEqual(['off', []]);
  });

  it('applies the change for this computer when it is made here in the table', async () => {
    const { server, studio } = await pair();
    await expect(studio.set({ deviceId: STUDIO, choice: { mode: 'via', via: LAPTOP } })).resolves.toEqual({ status: 'saved' });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(cell(server, STUDIO)).toBe(`via ${LAPTOP}`);
    expect(studio.local.applied).toEqual([{ localId: 'anthropic', choice: { mode: 'via', via: [LAPTOP] } }]);
  });

  it('keeps the change waiting while this computer cannot take it, and applies it once it can', async () => {
    const { server, studio, laptop } = await pair();
    studio.local.busy = true;
    await laptop.set({ deviceId: STUDIO, choice: { mode: 'off' } });
    await studio.told(providerUseColumnKey(STUDIO));
    expect([cell(server, STUDIO), studio.local.applied]).toEqual(['off', []]);
    studio.local.busy = false;
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect([cell(server, STUDIO), studio.local.applied]).toEqual(['off', [{ localId: 'anthropic', choice: { mode: 'off' } }]]);
  });
});

describe('opening this computer to the ones that use a provider through it', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens remote use when another computer starts using it through here, and closes it again when none does', async () => {
    const { studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.local.accessSets).toEqual([{ localId: 'anthropic', enabled: true }]);
    expect(studio.recorder.local().get(ANTHROPIC)?.autoOpened).toBe(true);
    expect(studio.view().entries.find((entry) => entry.key === ANTHROPIC)?.autoOpened).toBe(true);

    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'direct' } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.local.accessSets).toEqual([
      { localId: 'anthropic', enabled: true },
      { localId: 'anthropic', enabled: false },
    ]);
    expect(studio.recorder.local().get(ANTHROPIC)?.autoOpened).toBe(false);
  });

  it('never closes remote use that was already open', async () => {
    const { studio, laptop } = await pair();
    studio.local.access.set('anthropic', true);
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'off' } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect([studio.local.accessSets, studio.local.access.get('anthropic')]).toEqual([[], true]);
  });

  it('leaves remote use closed when it is closed by hand, until another computer newly asks for it', async () => {
    const { studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    studio.local.access.set('anthropic', false);
    await studio.changed(studio.local.providers);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(studio.local.accessSets).toEqual([{ localId: 'anthropic', enabled: true }]);
    expect(studio.recorder.local().get(ANTHROPIC)?.autoOpened).toBe(false);

    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'off' } });
    vi.setSystemTime(Date.now() + MINUTE);
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.local.accessSets.at(-1)).toEqual({ localId: 'anthropic', enabled: true });
  });
});

describe('changing the table by hand', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks before turning off the computer others use it through, and turns them off too once agreed', async () => {
    const { server, studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    await expect(studio.set({ deviceId: STUDIO, choice: { mode: 'off' } })).resolves.toEqual({ status: 'confirm', dependents: [LAPTOP] });
    expect(cell(server, STUDIO)).toBe('direct');
    await expect(studio.set({ deviceId: STUDIO, choice: { mode: 'off' }, alsoOff: [LAPTOP] })).resolves.toEqual({ status: 'saved' });
    expect([cell(server, STUDIO), cell(server, LAPTOP)]).toEqual(['off', 'off']);
  });

  it('refuses what cannot work', async () => {
    const { studio } = await pair();
    await expect(studio.set({ deviceId: STUDIO, choice: { mode: 'via', via: STUDIO } }))
      .resolves.toEqual({ status: 'refused', reason: 'self' });
    await expect(studio.set({ deviceId: 'nowhere', choice: { mode: 'off' } }))
      .resolves.toEqual({ status: 'refused', reason: 'unavailable' });
    await expect(studio.set({ entryKey: providerIdDigest('provider', 'missing'), deviceId: STUDIO, choice: { mode: 'off' } }))
      .resolves.toEqual({ status: 'refused', reason: 'removed' });
    await expect(setProviderUseCell({ ...studio.ports, use: { running: () => false } }, {
      entryKey: ANTHROPIC, deviceId: STUDIO, choice: { mode: 'off' },
    })).resolves.toEqual({ status: 'refused', reason: 'unavailable' });
  });

  it('shows every computer with what each one does', async () => {
    const { studio, laptop } = await pair();
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    const view = studio.view();
    expect([view.enabled, view.ready, view.selfDeviceId]).toEqual([true, true, STUDIO]);
    expect(view.devices.map((device) => [device.deviceId, device.self])).toEqual([[STUDIO, true], [LAPTOP, false]]);
    const entry = view.entries.find((item) => item.key === ANTHROPIC)!;
    expect([entry.localProviderId, entry.cells[STUDIO]?.mode, entry.cells[LAPTOP]?.mode, entry.cells[LAPTOP]?.via])
      .toEqual(['anthropic', 'direct', 'via', [STUDIO]]);
  });
});

describe('what this computer offers to another one', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('hides its copy from a computer the table says uses it some other way, and from no one else', async () => {
    const { studio, laptop } = await pair();
    expect(studio.listing(LAPTOP)).toBe(false);
    await laptop.set({ deviceId: LAPTOP, choice: { mode: 'via', via: STUDIO } });
    await studio.told(providerUseColumnKey(LAPTOP));
    expect(studio.listing(LAPTOP)).toBe(true);
    expect(studio.listing(STUDIO)).toBe(true);
    expect(studio.listing('phone-3')).toBe(true);
    expect(studio.listing(LAPTOP, 'something-else')).toBe(true);
    expect(providerListingAllowed({ ...studio.ports, use: { running: () => false } }, LAPTOP, 'anthropic')).toBe(true);
  });
});

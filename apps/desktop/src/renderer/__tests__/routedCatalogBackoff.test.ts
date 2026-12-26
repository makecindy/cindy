import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareCommand } from '../../shared/providerShare';
import { PLUGIN_ENGINES_INVOKE } from '../../shared/pluginEngines';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, modelCatalogKey } from '../../shared/controlledModelCatalog';
import {
  __testing as dataOwnerTesting,
  getDataOwnerGeneration,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { ensureProviderShareReceivedStarted, resetProviderShareStoreForTests } from '@/features/provider-share/providerShareStore';
import * as capabilities from '@/hooks/useAgentCapabilities';
import * as providers from '@/hooks/useDeviceProviders';
import {
  invalidateControlledCatalogRoutes,
  invalidateRemoteCatalogSnapshots,
  refreshDiscoveredCatalogRoutes,
  retryProviderShareCatalog,
} from '@/lib/remoteCatalogSnapshot';
import { invokeModelCatalog } from '@/lib/invokeModelCatalog';
import {
  getRoutedCatalogReadRefusal,
  isRoutedCatalogNegativelyCached,
  routedCatalogResource,
  setControlledLocationsAuthority,
} from '@/lib/routedCatalogAvailability';

const HOST = 'task-host';
const SHARE = 'share:partial';
const ROUTE = modelCatalogKey(SHARE, HOST)!;
const UNAVAILABLE = '[PRECONDITION_FAILED] Model source is currently unavailable';
const UNLISTED = '[PRECONDITION_FAILED] Remote model permissions could not be read';

interface RoutedRead {
  op: string;
  channel: string;
  args: unknown[];
}

const received: ProviderShareReceived = {
  shareId: 'partial', memberId: 'member', providerId: 'anthropic', providerLabel: 'Anthropic',
  hostDeviceId: 'host', deviceName: 'Host', status: 'active', hostOnline: true, hostCapable: true,
  owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
};

function startPolling(refuse: (read: RoutedRead) => string | null) {
  const ownerStamp = { dataOwnerId: 'recipient', ownerGeneration: 1 };
  setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
  let receivedChanged: (value: ProviderShareReceived[]) => void = () => {};
  const refused: RoutedRead[] = [];
  const answered: RoutedRead[] = [];
  const catalog = { providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, agents: ['codex'], models: { codex: [] } }] };
  const caps = { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [] };
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    if (channel !== CONTROLLED_MODEL_CATALOG_CHANNEL) return channel === 'maker:provider:list' ? catalog : caps;
    const read = args[0] as RoutedRead;
    const refusal = refuse(read);
    (refusal ? refused : answered).push(read);
    if (refusal) throw new Error(refusal);
    return read.channel === 'maker:provider:list' ? catalog : caps;
  });
  let order = 0;
  const command = vi.fn(async (request: ProviderShareCommand) => request.action === 'received-snapshot' ? {
    ownerStamp, confirmedRegions: ['global'], received: [received], receivedChangeSequence: 1,
    regionBudget: { global: { id: `snap-${++order}`, order, remainingMs: 30 * 60_000, generatedAt: Date.now() } },
  } : { ok: true });
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    electronAPI: {
      providerShare: { command, onReceivedChanged: (handler: typeof receivedChanged) => { receivedChanged = handler; } },
      deviceLink: { invoke },
    },
  }));
  setControlledLocationsAuthority(getDataOwnerGeneration(), HOST, new Set([SHARE]));
  const poll = async (minutes: number) => {
    for (let minute = 0; minute < minutes; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      receivedChanged([received]);
      await vi.advanceTimersByTimeAsync(0);
    }
  };
  return { refused, answered, poll };
}

let releases: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  invalidateRemoteCatalogSnapshots();
});

afterEach(() => {
  for (const release of releases) release();
  releases = [];
  resetProviderShareStoreForTests();
  dataOwnerTesting.reset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mountCatalog() {
  releases.push(providers.subscribeDeviceProviders(ROUTE, () => {}));
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    releases.push(capabilities.subscribeDeviceCapabilities(ROUTE, agent, () => {}));
  }
  ensureProviderShareReceivedStarted();
  await vi.advanceTimersByTimeAsync(0);
  await providers.prefetchDeviceProviders(ROUTE);
  await capabilities.prefetchDeviceCapabilities(ROUTE);
}

const models = () => providers.getCachedDeviceProviders(ROUTE)?.providers.length ?? 0;

describe('routed catalog background backoff', () => {
  it('backs off the one engine a source keeps refusing while its healthy reads continue', async () => {
    const link = startPolling(read => read.args[0] === 'pi' ? UNAVAILABLE : null);
    await mountCatalog();
    link.refused.length = 0;
    link.answered.length = 0;
    await link.poll(60);
    expect(link.refused).toHaveLength(12);
    expect(link.answered).toHaveLength(180);
    expect(models()).toBe(1);
    expect(capabilities.getCachedCapabilities('codex', ROUTE)).not.toBeNull();
    expect(capabilities.getCachedCapabilities('claude-code', ROUTE)).not.toBeNull();
  });

  it('backs off a source that keeps refusing with an unlisted precondition and settles each poll with that reason', async () => {
    const link = startPolling(() => UNLISTED);
    await mountCatalog();
    link.refused.length = 0;
    const events: Array<{ status: string; error?: string }> = [];
    releases.push(providers.subscribeDeviceProviders(ROUTE, event => events.push(event)));
    await link.poll(60);
    expect(link.refused).toHaveLength(48);
    expect(events.at(-1)).toMatchObject({ status: 'error', error: UNLISTED });
  });

  it('reads again on the next poll after a single transient refusal', async () => {
    let failing = true;
    const link = startPolling(() => failing ? UNLISTED : null);
    await mountCatalog();
    await providers.prefetchDeviceProviders(ROUTE);
    failing = false;
    await link.poll(1);
    expect(models()).toBe(1);
  });

  it.each([
    ['a catalog push', async () => {
      refreshDiscoveredCatalogRoutes(HOST, invalidateControlledCatalogRoutes(HOST, true));
    }],
    ['a manual retry', async () => { await retryProviderShareCatalog(ROUTE); }],
    ['opening the model list', async () => { await providers.prefetchDeviceProviders(ROUTE); }],
    ['returning to the window', async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      window.dispatchEvent(new Event('focus'));
    }],
  ])('recovers without waiting for the backoff after %s', async (_name, signal) => {
    let failing = true;
    const link = startPolling(() => failing ? UNLISTED : null);
    await mountCatalog();
    await link.poll(1);
    failing = false;
    const before = link.answered.length;
    await signal();
    await vi.advanceTimersByTimeAsync(0);
    expect(link.answered.length).toBeGreaterThan(before);
    expect(models()).toBe(1);
  });

  it('finds a silently recovered source within five minutes and then stops suppressing the rest of it', async () => {
    let failing = true;
    const link = startPolling(() => failing ? UNLISTED : null);
    await mountCatalog();
    await link.poll(31);
    failing = false;
    let minutes = 0;
    while (!models() && minutes < 15) {
      await link.poll(1);
      minutes++;
    }
    expect(minutes).toBeLessThanOrEqual(5);
    expect(capabilities.getCachedCapabilities('pi', ROUTE)).not.toBeNull();
  });

  it('keeps the longer backoff for a source that answered once and then went silent', async () => {
    let failing = false;
    const link = startPolling(() => failing ? UNAVAILABLE : null);
    await mountCatalog();
    await link.poll(1);
    failing = true;
    await link.poll(60);
    expect(link.refused).toHaveLength(28);
  });

  it.each([
    ['keeps refusing', UNLISTED],
    ['times out', '[DEVICE_LINK_TIMEOUT] Model source is temporarily unavailable'],
  ])('reads at most once a minute on focus while a backed-off source %s', async (_name, failure) => {
    let message = UNLISTED;
    const link = startPolling(() => message);
    await mountCatalog();
    await link.poll(1);
    message = failure;
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(link.refused.length).toBeGreaterThan(8);
    link.refused.length = 0;
    for (let second = 0; second < 59; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      window.dispatchEvent(new Event('focus'));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(link.refused).toHaveLength(0);
  });
});

describe('routed catalog refusal ordering', () => {
  const LIST = 'maker:provider:list';
  const CAPS = 'maker:get-capabilities';
  const PLUGINS = PLUGIN_ENGINES_INVOKE.LIST;
  const PRIMARY = routedCatalogResource(LIST, []);
  const PI = routedCatalogResource(CAPS, ['pi']);
  const ACCESS = '[PRECONDITION_FAILED] Model source refused access on the task computer';
  const ABSENT = '[PRECONDITION_FAILED] Model source is unavailable on the task computer';

  function read(channel: string, args: unknown[] = []) {
    let answer!: () => void;
    let refuse!: (message: string) => void;
    const reply = new Promise<unknown>((resolve, reject) => {
      answer = () => resolve(channel === PLUGINS ? [] : {});
      refuse = message => reject(new Error(message));
    });
    const done = invokeModelCatalog({ invoke: () => reply }, ROUTE, channel, args).catch(() => undefined);
    return {
      answer: () => { answer(); return done; },
      refuse: (message: string) => { refuse(message); return done; },
    };
  }

  async function backOff(channel: string, args: unknown[] = []) {
    await read(channel, args).refuse(UNLISTED);
    await vi.advanceTimersByTimeAsync(30_000);
    await read(channel, args).refuse(UNLISTED);
  }

  it('ignores a refusal that started before a newer success of the same read', async () => {
    const late = read(CAPS, ['pi']);
    await read(CAPS, ['pi']).answer();
    await late.refuse(ACCESS);
    expect(getRoutedCatalogReadRefusal(ROUTE, PI)).toBeNull();
  });

  it('keeps a newer refusal when an older success of the same read arrives late', async () => {
    const late = read(CAPS, ['pi']);
    await read(CAPS, ['pi']).refuse(ACCESS);
    await late.answer();
    expect(getRoutedCatalogReadRefusal(ROUTE, PI)?.kind).toBe('access');
  });

  it('does not let a late absence retire a route that has answered since', async () => {
    const late = read(CAPS, ['pi']);
    await read(LIST).answer();
    await late.refuse(ABSENT);
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(false);
  });

  it('keeps one refused read from suppressing the model list or the whole route', async () => {
    await read(PLUGINS).refuse(ACCESS);
    expect(getRoutedCatalogReadRefusal(ROUTE, PRIMARY)).toBeNull();
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(false);
  });

  it.each([
    ['the model list', LIST, []],
    ['a read that never succeeded before', 'maker:agent:status', ['codex']],
  ])('reopens every backed-off read when %s answers', async (_name, channel, args) => {
    await backOff(LIST);
    await backOff(CAPS, ['pi']);
    await read(CAPS, ['codex']).refuse(ACCESS);
    await read(channel as string, args as unknown[]).answer();
    expect(getRoutedCatalogReadRefusal(ROUTE, PRIMARY)).toBeNull();
    expect(getRoutedCatalogReadRefusal(ROUTE, PI)).toBeNull();
    expect(getRoutedCatalogReadRefusal(ROUTE, routedCatalogResource(CAPS, ['codex']))).toBeNull();
  });

  it('does not take an empty shared plugin list as proof that the source answers', async () => {
    await backOff(LIST);
    await read(PLUGINS).answer();
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(true);
  });

  it('drops refusals when the account changes', async () => {
    await read(LIST).refuse(ACCESS);
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(true);
    setDataOwnerGeneration('next-owner', 2);
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(false);
  });
});

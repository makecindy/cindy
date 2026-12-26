import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareCommand } from '../../shared/providerShare';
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
import {
  captureRoutedCatalogReadTicket,
  getRoutedCatalogReadRefusal,
  isRoutedCatalogNegativelyCached,
  noteRoutedCatalogRefusal,
  noteRoutedCatalogSuccess,
  PROVIDER_CATALOG_RESOURCE,
  setControlledLocationsAuthority,
} from '@/lib/routedCatalogAvailability';

const HOST = 'task-host';
const SHARE = 'share:partial';
const ROUTE = modelCatalogKey(SHARE, HOST)!;
const UNAVAILABLE = '[PRECONDITION_FAILED] Model source is currently unavailable';
const REPLY_MS = 250;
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

function startPolling(refuse: (read: RoutedRead) => string | null, reply?: (read: RoutedRead) => unknown) {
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
    const override = refusal ? undefined : reply?.(read);
    (refusal ? refused : answered).push(read);
    // real-wait: runs on the fake clock installed in beforeEach.
    await new Promise(resolve => setTimeout(resolve, REPLY_MS));
    if (refusal) throw new Error(refusal);
    if (override !== undefined) return override;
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
      await vi.advanceTimersByTimeAsync(60_000 - REPLY_MS);
      receivedChanged([received]);
      await vi.advanceTimersByTimeAsync(REPLY_MS);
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
  await settled(Promise.all([providers.prefetchDeviceProviders(ROUTE), capabilities.prefetchDeviceCapabilities(ROUTE)]));
}

async function settled(work: Promise<unknown>) {
  await vi.advanceTimersByTimeAsync(REPLY_MS);
  await work;
}

const models = () => providers.getCachedDeviceProviders(ROUTE)?.providers.length ?? 0;

describe('routed catalog background backoff', () => {
  it('backs off the one engine a source keeps refusing while its healthy reads continue', async () => {
    const link = startPolling(read => read.args[0] === 'pi' ? UNAVAILABLE : null);
    await mountCatalog();
    link.refused.length = 0;
    link.answered.length = 0;
    await link.poll(60);
    expect(link.refused).toHaveLength(10);
    expect(link.answered).toHaveLength(180);
    expect(models()).toBe(1);
    expect(capabilities.getCachedCapabilities('codex', ROUTE)).not.toBeNull();
    expect(capabilities.getCachedCapabilities('claude-code', ROUTE)).not.toBeNull();
  });

  it.each([
    ['the rest of the source is healthy', null],
    ['the rest of the source is refused too', UNAVAILABLE],
  ])('keeps one engine backed off while another alternates between refusing and answering and %s', async (_name, rest) => {
    let piReads = 0;
    const link = startPolling(({ args: [agent] }) => {
      if (agent === 'pi') return piReads++ % 2 ? null : UNAVAILABLE;
      return agent === 'claude-code' ? UNAVAILABLE : rest;
    });
    await mountCatalog();
    link.refused.length = 0;
    await link.poll(60);
    expect(link.refused.filter(read => read.args[0] === 'claude-code').length).toBeLessThanOrEqual(10);
    expect(link.refused.filter(read => read.args[0] === 'pi').length).toBeGreaterThan(10);
  });

  it.each([
    ['is not a provider list', { providers: 'broken' }],
    ['has already expired', { providers: [], providerContinuity: { stale: true, remainingMs: 0 } }],
  ])('keeps backing off when the reply %s', async (_name, body) => {
    let failing = true;
    const link = startPolling(() => failing ? UNLISTED : null, () => body);
    await mountCatalog();
    await link.poll(1);
    failing = false;
    await settled(providers.prefetchDeviceProviders(ROUTE).catch(() => undefined));
    expect(link.answered).toHaveLength(1);
    expect(getRoutedCatalogReadRefusal(ROUTE, PROVIDER_CATALOG_RESOURCE)).not.toBeNull();
  });

  it('keeps backing off when an accepted-looking reply belongs to a superseded read', async () => {
    let failing = true;
    const link = startPolling(() => failing ? UNLISTED : null);
    await mountCatalog();
    await link.poll(1);
    failing = false;
    const superseded = providers.prefetchDeviceProviders(ROUTE).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    providers.evictDeviceProviders(ROUTE, { keepIdle: true });
    await settled(superseded);
    expect(link.answered).toHaveLength(1);
    expect(getRoutedCatalogReadRefusal(ROUTE, PROVIDER_CATALOG_RESOURCE)).not.toBeNull();
  });

  it('reads on the next poll after the window returned too soon to read at once', async () => {
    let failing = true;
    const link = startPolling(() => failing ? UNLISTED : null);
    await mountCatalog();
    await link.poll(1);
    failing = false;
    await vi.advanceTimersByTimeAsync(10_000);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    expect(link.answered).toHaveLength(0);
    await link.poll(1);
    expect(models()).toBe(1);
    expect(capabilities.getCachedCapabilities('pi', ROUTE)).not.toBeNull();
  });

  it('backs off a source that keeps refusing with an unlisted precondition and settles each poll with that reason', async () => {
    const link = startPolling(() => UNLISTED);
    await mountCatalog();
    link.refused.length = 0;
    const events: Array<{ status: string; error?: string }> = [];
    releases.push(providers.subscribeDeviceProviders(ROUTE, event => events.push(event)));
    await link.poll(60);
    expect(link.refused).toHaveLength(40);
    expect(events.at(-1)).toMatchObject({ status: 'error', error: UNLISTED });
  });

  it('reads again on the next poll after a single transient refusal', async () => {
    let failing = true;
    const link = startPolling(() => failing ? UNLISTED : null);
    await mountCatalog();
    await settled(providers.prefetchDeviceProviders(ROUTE));
    failing = false;
    await link.poll(1);
    expect(models()).toBe(1);
  });

  it.each([
    ['a catalog push', async () => {
      refreshDiscoveredCatalogRoutes(HOST, invalidateControlledCatalogRoutes(HOST, true));
    }],
    ['a manual retry', async () => {
      const retry = retryProviderShareCatalog(ROUTE);
      await vi.advanceTimersByTimeAsync(REPLY_MS);
      await settled(retry);
    }],
    ['opening the model list', async () => { await settled(providers.prefetchDeviceProviders(ROUTE)); }],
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
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    expect(link.answered.length).toBeGreaterThan(before);
    expect(models()).toBe(1);
  });

  it('finds a silently recovered source within six minutes and then stops suppressing the rest of it', async () => {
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
    expect(minutes).toBeLessThanOrEqual(6);
    expect(capabilities.getCachedCapabilities('pi', ROUTE)).not.toBeNull();
  });

  it('keeps the longer backoff for a source that answered once and then went silent', async () => {
    let failing = false;
    const link = startPolling(() => failing ? UNAVAILABLE : null);
    await mountCatalog();
    await link.poll(1);
    failing = true;
    await link.poll(60);
    expect(link.refused).toHaveLength(24);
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
    await vi.advanceTimersByTimeAsync(REPLY_MS);
    expect(link.refused.length).toBeGreaterThan(8);
    link.refused.length = 0;
    for (let second = 0; second < 58; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      window.dispatchEvent(new Event('focus'));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(link.refused).toHaveLength(0);
  });
});

describe('routed catalog refusal ordering', () => {
  const PI = 'maker:get-capabilities:pi';
  const CODEX = 'maker:get-capabilities:codex';
  const ACCESS = '[PRECONDITION_FAILED] Model source refused access on the task computer';
  const ABSENT = '[PRECONDITION_FAILED] Model source is unavailable on the task computer';

  function read(resource: string) {
    const ticket = captureRoutedCatalogReadTicket(ROUTE, resource);
    return {
      answer: () => noteRoutedCatalogSuccess(ticket),
      refuse: (message: string) => noteRoutedCatalogRefusal(ticket, new Error(message)),
    };
  }

  const refusalOf = (resource: string) => getRoutedCatalogReadRefusal(ROUTE, resource);

  async function backOff(resource: string) {
    read(resource).refuse(UNLISTED);
    await vi.advanceTimersByTimeAsync(30_000);
    read(resource).refuse(UNLISTED);
  }

  it('ignores a refusal that started before a newer success of the same read', () => {
    const late = read(PI);
    read(PI).answer();
    late.refuse(ACCESS);
    expect(refusalOf(PI)).toBeNull();
  });

  it('counts a newer refusal that arrives after an older success', () => {
    const older = read(PI);
    const newer = read(PI);
    older.answer();
    newer.refuse(ACCESS);
    expect(refusalOf(PI)?.kind).toBe('access');
  });

  it('writes nothing when an older success arrives after a newer refusal', () => {
    const older = read(PROVIDER_CATALOG_RESOURCE);
    read(PROVIDER_CATALOG_RESOURCE).refuse(ACCESS);
    older.answer();
    expect(refusalOf(PROVIDER_CATALOG_RESOURCE)?.kind).toBe('access');
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(true);
  });

  it('does not let an older absence replace a newer access refusal or retire the route', () => {
    read(PROVIDER_CATALOG_RESOURCE).answer();
    const older = read(PI);
    read(PI).refuse(ACCESS);
    older.refuse(ABSENT);
    expect(refusalOf(PI)?.kind).toBe('access');
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(false);
  });

  it('does not let a late absence retire a route that has answered since', () => {
    const late = read(PI);
    read(PROVIDER_CATALOG_RESOURCE).answer();
    late.refuse(ABSENT);
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(false);
  });

  it('keeps one refused read from suppressing the model list or the whole route', () => {
    read(PI).refuse(ACCESS);
    expect(refusalOf(PROVIDER_CATALOG_RESOURCE)).toBeNull();
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(false);
  });

  it('reopens every backed-off read when a source that refused everything answers', async () => {
    await backOff(PROVIDER_CATALOG_RESOURCE);
    await backOff(PI);
    read(CODEX).refuse(ACCESS);
    read(PROVIDER_CATALOG_RESOURCE).answer();
    expect([PROVIDER_CATALOG_RESOURCE, PI, CODEX].map(refusalOf)).toEqual([null, null, null]);
  });

  it('keeps other refusals when one read recovers on a source that kept answering', async () => {
    await backOff(PI);
    await backOff(CODEX);
    read(PROVIDER_CATALOG_RESOURCE).answer();
    read(CODEX).answer();
    expect(refusalOf(CODEX)).toBeNull();
    expect(refusalOf(PI)).not.toBeNull();
  });

  it('drops refusals when the account changes', () => {
    read(PROVIDER_CATALOG_RESOURCE).refuse(ACCESS);
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(true);
    setDataOwnerGeneration('next-owner', 2);
    expect(isRoutedCatalogNegativelyCached(ROUTE)).toBe(false);
  });
});

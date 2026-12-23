import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderShareReceivedSnapshot } from '../../../shared/providerShare';

export const PARITY_START_MS = 1_000_000;
export const PARITY_ENDPOINT = 'https://device-link.parity.invalid';
const RECEIVED_URL = PARITY_ENDPOINT + '/api/device-link/provider-shares/received';

type Reply = { rows: string[] } | { status: number; code?: string; retryAfterS?: number } | { offline: true };

export interface ParityDriver {
  start(): Promise<void>;
  refresh(): Promise<void>;
  listDirect(): Promise<unknown>;
  advance(ms: number): void;
  settle(): Promise<void>;
  snapshot(): ProviderShareReceivedSnapshot;
  list(options?: { retainUnavailable: true }): readonly ProviderShareReceived[];
  accessEpoch(shareId: string): number;
}

export const parityRow = (shareId: string, memberId = 'member-' + shareId) => ({
  shareId, memberId, providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: 'owner-mac-' + shareId,
  deviceName: 'Owner Mac', owner: { displayName: 'Owner', avatarUrl: null, region: 'global' }, status: 'active',
  hostOnline: true, hostCapable: true,
});

export function createParityServer(events?: string[]) {
  const queue: { reply: Reply; gate?: Promise<void> }[] = [];
  const releases: (() => void)[] = [];
  let hits = 0;
  return {
    get hits() { return hits; },
    reply(...replies: Reply[]) { for (const reply of replies) queue.push({ reply }); },
    replyHeld(reply: Reply) {
      let release!: () => void;
      queue.push({ reply, gate: new Promise<void>(resolve => { release = resolve; }) });
      releases.push(release);
    },
    release() { releases.shift()?.(); },
    async fetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href !== RECEIVED_URL || (init?.method ?? 'GET') !== 'GET') throw new Error('PARITY_UNEXPECTED_REQUEST ' + href);
      hits++;
      events?.push('get');
      const next = queue.shift();
      if (!next) throw new Error('PARITY_REPLY_MISSING');
      await next.gate;
      const reply = next.reply;
      if ('offline' in reply) throw new TypeError('fetch failed');
      if ('rows' in reply) return Response.json({ shares: reply.rows.map(id => parityRow(id)) });
      return Response.json({ error: { code: reply.code ?? 'HTTP_' + reply.status, message: 'parity' } }, { status: reply.status,
        ...(reply.retryAfterS === undefined ? {} : { headers: { 'retry-after': String(reply.retryAfterS) } }) });
    },
  };
}

export type ParityServer = ReturnType<typeof createParityServer>;

function observe(driver: ParityDriver, server: ParityServer, label: string, epochOrder: Map<number, number>, sequenceBase: number) {
  const { ownerStamp: _owner, unreachableShareIds: _desktopOnly, regionBudget, receivedChangeSequence, ...snapshot } = driver.snapshot();
  const epoch = (value: number) => {
    if (value === 0) return 0;
    if (!epochOrder.has(value)) epochOrder.set(value, epochOrder.size + 1);
    return epochOrder.get(value)!;
  };
  return {
    label, hits: server.hits,
    available: driver.list().map(share => share.shareId),
    retained: driver.list({ retainUnavailable: true }).map(share => share.shareId),
    epochs: ['a', 'b'].map(id => epoch(driver.accessEpoch(id))),
    snapshot: { ...snapshot, receivedChangeSequence: (receivedChangeSequence ?? 0) - sequenceBase,
      received: snapshot.received.map(share => share.shareId),
      ...(regionBudget ? { regionBudget: Object.fromEntries(Object.entries(regionBudget).map(([region, budget]) =>
        [region, { remainingMs: budget?.remainingMs, generatedAt: budget?.generatedAt }])) } : {}) },
  };
}

export type ParityObservation = ReturnType<typeof observe>;

const scenarios: Record<string, (driver: ParityDriver, server: ParityServer, seen: (label: string) => Promise<void>) => Promise<void>> = {
  async success(driver, server, seen) {
    server.reply({ rows: ['a'] });
    await driver.start(); await seen('first list');
    driver.advance(60_000);
    server.reply({ rows: ['a', 'b'] });
    await driver.refresh(); await seen('second share');
  },
  async 'transient failure within grace'(driver, server, seen) {
    server.reply({ rows: ['a'] });
    await driver.start();
    driver.advance(10_000);
    server.reply({ offline: true });
    await driver.refresh(); await seen('offline keeps the share');
    driver.advance(10_000);
    server.reply({ status: 408 });
    await driver.refresh(); await seen('timeout keeps the share');
    server.reply({ rows: ['a'] });
    await driver.refresh(); await seen('recovered');
  },
  async 'transient failure past grace'(driver, server, seen) {
    server.reply({ rows: ['a'] });
    await driver.start();
    for (const step of [60_000, 60_000, 59_999, 1]) {
      driver.advance(step);
      server.reply({ offline: true });
      await driver.refresh(); await seen('offline after ' + step);
    }
  },
  async 'explicit 401'(driver, server, seen) {
    server.reply({ rows: ['a'] });
    await driver.start();
    server.reply({ status: 401, code: 'UNAUTHORIZED' });
    await driver.refresh(); await seen('401 drops the share');
  },
  async 'explicit 403'(driver, server, seen) {
    server.reply({ rows: ['a', 'b'] });
    await driver.start();
    server.reply({ status: 403, code: 'PERMISSION_DENIED' });
    await driver.refresh(); await seen('403 drops the shares');
    server.reply({ rows: ['b'] });
    await driver.refresh(); await seen('fresh list after 403');
  },
  async 'rate limited'(driver, server, seen) {
    server.reply({ rows: ['a'] });
    await driver.start();
    server.reply({ status: 429, code: 'RATE_LIMITED', retryAfterS: 30 });
    await driver.refresh(); await seen('429 keeps the share');
    driver.advance(29_000);
    await driver.refresh(); await seen('throttled without a request');
    driver.advance(1_001);
    server.reply({ rows: ['a'] });
    await driver.refresh(); await seen('after retry-after');
  },
  async 'empty list'(driver, server, seen) {
    server.reply({ rows: ['a'] });
    await driver.start(); await seen('listed');
    server.reply({ rows: [] });
    await driver.refresh(); await seen('empty');
    server.reply({ rows: ['a'] });
    await driver.refresh(); await seen('rejoined');
  },
  async 'out of order replies'(driver, server, seen) {
    server.reply({ rows: ['a'] });
    await driver.start();
    driver.advance(1_000);
    server.replyHeld({ rows: ['a'] });
    const slow = driver.refresh();
    await driver.settle();
    server.reply({ rows: ['b'] });
    await driver.listDirect();
    await driver.settle(); await seen('newer list read first');
    server.release();
    await slow; await seen('older reply arrives last');
    server.reply({ rows: ['b'] });
    await driver.refresh(); await seen('next poll');
  },
};

export const PARITY_SCENARIOS = Object.keys(scenarios);

export interface AccessFailureDriver extends ParityDriver {
  accessFailure(shareId?: string): void;
  stopOnDenial?(): void;
}

const accessFailureScenarios: Record<string, (driver: AccessFailureDriver, server: ParityServer, seen: (label: string) => Promise<void>, baseline: () => Promise<void>) => Promise<void>> = {
  async 'refusal of a listed share'(driver, server, seen, baseline) {
    server.reply({ rows: ['a'] });
    await driver.start(); await baseline();
    server.reply({ rows: ['a'] });
    driver.accessFailure('a'); await seen('refused a');
  },
  async 'refusal without a share id'(driver, server, seen, baseline) {
    server.reply({ rows: ['a'] });
    await driver.start(); await baseline();
    server.reply({ rows: ['a'] });
    driver.accessFailure(); await seen('refused without id');
  },
  async 'refusal of an unknown share id'(driver, server, seen, baseline) {
    server.reply({ rows: ['a'] });
    await driver.start(); await baseline();
    server.reply({ rows: ['a'] });
    driver.accessFailure('unknown'); await seen('refused unknown');
  },
  async 'two refusals within the refresh throttle'(driver, server, seen, baseline) {
    server.reply({ rows: ['a', 'b'] });
    await driver.start(); await baseline();
    server.reply({ rows: ['a', 'b'] });
    driver.accessFailure('a'); await seen('first refusal');
    driver.advance(9_999);
    driver.accessFailure('b'); await seen('second refusal inside the throttle');
    driver.advance(1);
    server.reply({ rows: ['b'] });
    driver.accessFailure('a'); await seen('third refusal after the throttle');
  },
};

const desktopAccessFailureScenarios: typeof accessFailureScenarios = {
  async 'a denial listener that stops the guest before the refresh'(driver, server, seen, baseline) {
    server.reply({ rows: ['a'] });
    await driver.start(); await baseline();
    driver.stopOnDenial!();
    driver.accessFailure('a'); await seen('refused a, guest stopped by its denial listener');
  },
};

export const ACCESS_FAILURE_SCENARIOS = Object.keys(accessFailureScenarios);
export const DESKTOP_ACCESS_FAILURE_SCENARIOS = [...ACCESS_FAILURE_SCENARIOS, ...Object.keys(desktopAccessFailureScenarios)];

export async function runAccessFailureScenario(name: string, driver: AccessFailureDriver, server: ParityServer, events: string[]) {
  const trace: { label: string; hits: number; epochs: number[]; available: string[]; events: string[] }[] = [];
  const epochOrder = new Map<number, number>();
  const epoch = (value: number) => {
    if (value === 0) return 0;
    if (!epochOrder.has(value)) epochOrder.set(value, epochOrder.size + 1);
    return epochOrder.get(value)!;
  };
  await (accessFailureScenarios[name] ?? desktopAccessFailureScenarios[name])!(driver, server, async label => {
    await driver.settle();
    trace.push({ label, hits: server.hits, epochs: ['a', 'b', 'unknown'].map(id => epoch(driver.accessEpoch(id))),
      available: driver.list().map(share => share.shareId), events: events.splice(0) });
  }, async () => {
    await driver.settle();
    for (const id of ['a', 'b', 'unknown']) epoch(driver.accessEpoch(id));
    events.length = 0;
  });
  return trace;
}

export async function runParityScenario(name: string, driver: ParityDriver, server: ParityServer): Promise<ParityObservation[]> {
  const trace: ParityObservation[] = [];
  const epochOrder = new Map<number, number>(), sequenceBase = driver.snapshot().receivedChangeSequence ?? 0;
  await scenarios[name]!(driver, server, async label => {
    await driver.settle();
    trace.push(observe(driver, server, label, epochOrder, sequenceBase));
  });
  return trace;
}

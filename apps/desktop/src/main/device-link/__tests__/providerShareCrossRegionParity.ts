import type { ProviderShareReceived } from '@cindy/device-link';

type Region = 'cn' | 'global';

export type CrossRegionParityRead = { ok: string[]; credential: boolean } | { fail: 'network' | 'denied' };

export interface CrossRegionParityStep {
  region: Region;
  read: CrossRegionParityRead;
}

export interface CrossRegionParityObservation {
  received: string[];
  loaded: Region[];
  membership: Region[];
  unavailable: string[];
  unconfirmed: boolean;
  complete: boolean;
  marker: { accounts: Region[][]; emptyAccounts: Region[][] };
}

export interface CrossRegionParityDriver {
  step(step: CrossRegionParityStep, index: number): Promise<void>;
  observe(): CrossRegionParityObservation;
}

export const CROSS_REGION_PARITY_SCENARIOS: Readonly<Record<string, readonly CrossRegionParityStep[]>> = {
  'both regions list their shares': [
    { region: 'global', read: { ok: ['a', 'b'], credential: true } },
    { region: 'cn', read: { ok: ['c'], credential: true } },
  ],
  'a failed read keeps the shares it listed before and stops confirming them': [
    { region: 'global', read: { ok: ['a', 'b'], credential: true } },
    { region: 'global', read: { fail: 'network' } },
    { region: 'global', read: { ok: ['a'], credential: true } },
  ],
  'an authoritative denial empties the region without confirming it': [
    { region: 'global', read: { ok: ['a'], credential: true } },
    { region: 'global', read: { fail: 'denied' } },
  ],
  'a confirmed empty list is recorded as empty, not as shares': [
    { region: 'global', read: { ok: [], credential: false } },
    { region: 'global', read: { ok: ['a'], credential: true } },
    { region: 'global', read: { ok: [], credential: false } },
  ],
  'one region failing leaves the other region untouched': [
    { region: 'global', read: { ok: ['a'], credential: true } },
    { region: 'cn', read: { ok: ['c'], credential: true } },
    { region: 'cn', read: { fail: 'network' } },
    { region: 'global', read: { ok: ['a', 'b'], credential: true } },
  ],
  'a region that never read successfully stays unconfirmed': [
    { region: 'global', read: { fail: 'network' } },
    { region: 'cn', read: { ok: ['c'], credential: false } },
  ],
};

export function crossRegionParityShare(shareId: string, region: Region): ProviderShareReceived {
  return {
    shareId, memberId: 'member-' + shareId, providerId: 'openai', providerLabel: 'OpenAI', hostDeviceId: 'owner-pc',
    deviceName: 'Studio', owner: { displayName: 'Ann', avatarUrl: null, region }, status: 'active', hostOnline: true, hostCapable: true,
  } as ProviderShareReceived;
}

export function crossRegionParityFailure(kind: 'network' | 'denied'): Error {
  return kind === 'denied' ? Object.assign(new Error('forbidden'), { statusCode: 403 }) : new Error('temporarily unavailable');
}

export function normalizeCrossRegionParityMarker(text: string | null): CrossRegionParityObservation['marker'] {
  const parsed = text ? JSON.parse(text) as { accounts?: Record<string, Region[]>; emptyAccounts?: Record<string, Region[]> } : {};
  return { accounts: Object.values(parsed.accounts ?? {}), emptyAccounts: Object.values(parsed.emptyAccounts ?? {}) };
}

export async function runCrossRegionParityScenario(name: string, driver: CrossRegionParityDriver): Promise<CrossRegionParityObservation[]> {
  const steps = CROSS_REGION_PARITY_SCENARIOS[name];
  const trace: CrossRegionParityObservation[] = [];
  for (const [index, step] of steps.entries()) {
    await driver.step(step, index);
    trace.push(driver.observe());
  }
  return trace;
}

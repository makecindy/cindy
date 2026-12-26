import type { ProviderView } from '@cindy/model-providers';
import type { GhostProviderInfoRequest, GhostProviderInfoSnapshot } from '@cindy/plugin-protocol';
import type { ModelGroupCandidate } from '../../../shared/modelGroups.js';
import type { ClaudeAccountUsageSnapshot } from '../../usage/organizationAccountUsageCore.js';

export type SampleAccount = 'default' | 'second';
export type SampleOutcome = Omit<GhostProviderInfoSnapshot, 'at' | 'ok'> | 'NOT_FOUND';

export interface ProviderInfoSample {
  name: string;
  query: GhostProviderInfoRequest;
  accounts?: readonly { id: SampleAccount; usedPercent: number; paused?: true }[];
  disconnected?: true;
  savedBeforePools?: number;
  boundAccount?: SampleAccount | 'key';
  group?: readonly ModelGroupCandidate[];
  organizationQuota?: ClaudeAccountUsageSnapshot;
  expected: SampleOutcome;
  onHost?: SampleOutcome;
}

export const PROVIDER_INFO_SAMPLE_NOTES = {
  onHost: '两端答案不同的样例单独写出 Host 的答案。Host 的任务只用默认登录，保存的用量也要能核对到当前登录，否则额度不可用。',
} as const;

export const SAMPLE_TASK = 'sample-task';
export const SAMPLE_GROUP = 'sample-group';
export const SAMPLE_MODEL = 'gpt-6.2-sol';

const view = (id: string, kind: 'api' | 'subscription' | 'managed'): ProviderView => ({
  id, name: `private ${id}`, source: 'builtin', connected: true, agents: [], routing: {}, models: {},
  auth: { method: kind === 'subscription' ? 'oauth' : kind === 'api' ? 'apiKey' : 'managed' },
  access: kind === 'subscription' ? { kind, product: 'official plan' } : { kind },
});

export const sampleProviders = (openaiConnected = true): ProviderView[] =>
  [{ ...view('openai', 'subscription'), connected: openaiConnected }, view('byok', 'api'), view('xd', 'managed')];

export function sampleCodexUsage(usedPercent: number, now: number) {
  return { planType: 'pro', credits: null, buckets: { codex: {
    planType: 'pro', limitId: 'codex', limitName: null, updatedAt: now,
    primary: { usedPercent, windowMinutes: 300, resetsAt: now / 1000 + 3600 }, secondary: null,
  } } };
}

export function providerInfoSamples(now: number): ProviderInfoSample[] {
  const candidate = { providerId: 'openai', agentKind: 'codex' as const, model: SAMPLE_MODEL };
  const subscription = (usedPercent: number | null): Omit<GhostProviderInfoSnapshot, 'at' | 'ok' | 'topology' | 'providerId'> => ({
    connected: true, accessKind: 'subscription', billingMode: 'subscription',
    plan: usedPercent === null ? null : { label: 'Pro', type: 'pro', tier: null },
    quota: usedPercent === null ? { status: 'unavailable', updatedAt: null, windows: [] } : {
      status: 'available', updatedAt: now, windows: [{ id: 'five_hour', label: null, usedPercent,
        remainingPercent: 100 - usedPercent, windowMinutes: 300, resetsAt: now + 3_600_000, updatedAt: now,
        capacity: { status: 'warming', fullUsd: null, remainingUsd: null, observedDeltaPercent: 0, requiredDeltaPercent: 10 } }],
    },
  });
  const unknown = { accessKind: 'unknown', billingMode: 'unknown', plan: null, quota: null } as const;
  const local = { providerId: 'openai', topology: 'local' } as const;
  const both = [{ id: 'default', usedPercent: 27 }, { id: 'second', usedPercent: 64 }] as const;
  return [
    { name: 'the only signed-in account', query: { providerId: 'openai' },
      accounts: [{ id: 'default', usedPercent: 27 }], expected: { ...local, ...subscription(27) } },
    { name: 'a sign-in saved before account pools existed', query: { providerId: 'openai' },
      savedBeforePools: 35, expected: { ...local, ...subscription(35) }, onHost: { ...local, ...subscription(null) } },
    { name: 'two usable accounts stay undecided', query: { providerId: 'openai' },
      accounts: both, expected: { ...local, ...subscription(null) } },
    { name: 'a paused account is skipped', query: { providerId: 'openai' },
      accounts: [{ ...both[0], paused: true }, both[1]], expected: { ...local, ...subscription(64) }, onHost: { ...local, ...subscription(null) } },
    { name: 'a paused only account', query: { providerId: 'openai' },
      accounts: [{ ...both[0], paused: true }], expected: { ...local, ...subscription(null) } },
    { name: 'the account a task already uses', query: { providerId: 'openai', sessionId: SAMPLE_TASK },
      accounts: both, boundAccount: 'second', expected: { ...local, ...subscription(64) }, onHost: { ...local, ...subscription(null) } },
    { name: 'a task on the default account', query: { providerId: 'openai', sessionId: SAMPLE_TASK },
      accounts: both, boundAccount: 'default', expected: { ...local, ...subscription(27) } },
    { name: 'an API key added to the subscription', query: { providerId: 'openai', sessionId: SAMPLE_TASK },
      accounts: both, boundAccount: 'key',
      expected: { ...local, connected: true, accessKind: 'api', billingMode: 'metered', plan: null, quota: null } },
    { name: 'this computer named by its device id', query: { providerId: 'device:self:openai' },
      accounts: [{ id: 'default', usedPercent: 27 }],
      expected: { providerId: 'device:self:openai', topology: 'local', ...subscription(27) } },
    { name: 'a disconnected subscription keeps its saved usage private', query: { providerId: 'openai' },
      accounts: [{ id: 'default', usedPercent: 27 }], disconnected: true, expected: { ...local, ...subscription(null), connected: false } },
    { name: 'an API key connection', query: { providerId: 'byok' },
      expected: { providerId: 'byok', topology: 'local', connected: true, accessKind: 'api', billingMode: 'metered', plan: null, quota: null } },
    { name: 'the organization budget', query: { providerId: 'xd' },
      organizationQuota: { spend: 6, maxBudget: 10, currency: 'USD', budgetResetAt: new Date(now + 86_400_000).toISOString(), todaySpend: 1, fetchedAt: now },
      expected: { providerId: 'xd', topology: 'local', connected: true, accessKind: 'managed', billingMode: 'quota', plan: null,
        quota: { status: 'available', updatedAt: now, windows: [],
          balances: [{ currency: 'USD', remaining: 4, total: 10, resetsAt: now + 86_400_000 }] } } },
    { name: 'a group with one member', query: { providerId: SAMPLE_GROUP }, accounts: [{ id: 'default', usedPercent: 27 }],
      group: [candidate], expected: { providerId: SAMPLE_GROUP, topology: 'group', ...subscription(27) } },
    { name: 'a group with several members stays undecided', query: { providerId: SAMPLE_GROUP },
      group: [candidate, { providerId: 'byok', agentKind: 'codex', model: 'other-model' }],
      expected: { providerId: SAMPLE_GROUP, topology: 'group', connected: true, ...unknown } },
    { name: 'a group member on a computer without cached quota', query: { providerId: SAMPLE_GROUP },
      accounts: [{ id: 'default', usedPercent: 27 }], group: [{ ...candidate, agentDeviceId: 'other-computer' }],
      expected: { providerId: SAMPLE_GROUP, topology: 'group', connected: false, ...unknown } },
    { name: 'another computer without cached quota', query: { providerId: 'device:other-computer:openai' },
      accounts: [{ id: 'default', usedPercent: 27 }],
      expected: { providerId: 'device:other-computer:openai', topology: 'device', connected: false, ...unknown } },
    { name: 'a provider that does not exist', query: { providerId: 'missing' }, expected: 'NOT_FOUND' },
  ];
}

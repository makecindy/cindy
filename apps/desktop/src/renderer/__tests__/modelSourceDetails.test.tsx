// @vitest-environment jsdom
import { useProviderWeeklyQuota } from '@/components/new-chat/useProviderWeeklyQuota';
import React from 'react';
import en from '../i18n/locales/en/common.json';
import zhCN from '../i18n/locales/zh-CN/common.json';
import zhTW from '../i18n/locales/zh-TW/common.json';
import ja from '../i18n/locales/ja/common.json';
import ko from '../i18n/locales/ko/common.json';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerPresetOAuth, type ProviderView } from '@cindy/model-providers';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';
import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage';
import type { XaiSubscriptionUsageSnapshot } from '../../shared/xaiSubscriptionUsage';
import type { RateLimitSnapshot } from '@/hooks/useAccountUsage';
import type { SubscriptionPoolView } from '../../shared/subscriptionAccounts';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => null,
  useOptionalAuthDeviceId: () => reads.deviceId,
  useOptionalDataOwnerGeneration: () => reads.ownerGeneration,
}));

const reads = vi.hoisted(() => ({
  deviceId: null as string | null,
  ownerGeneration: 0,
  pendingLabel: '',
  allowanceLocale: 'en',
  realRemoteClaude: false,
  codex: vi.fn(),
  web: vi.fn(),
  claude: vi.fn(),
  xai: vi.fn(),
  accounts: {} as Record<string, MobileCodexRateLimitsResult>,
  webSnapshot: null as RateLimitSnapshot | null,
  claudeSnapshot: null as ClaudeSubscriptionUsageSnapshot | null,
  xaiSnapshot: null as XaiSubscriptionUsageSnapshot | null,
  remoteCodex: vi.fn(),
  remoteClaude: vi.fn(),
  remoteXai: vi.fn(),
}));
vi.mock('@/hooks/useCodexRateLimits', () => ({ useCodexRateLimits: reads.codex }));
vi.mock('@/hooks/useAccountUsage', async (importActual) => ({
  ...(await importActual<typeof import('@/hooks/useAccountUsage')>()),
  useAccountUsage: reads.web,
}));
vi.mock('@/hooks/useRemoteDeviceUsage', () => ({
  useRemoteCodexAccountUsage: reads.remoteCodex,
  useRemoteXaiSubscriptionUsage: reads.remoteXai,
}));
vi.mock('@/hooks/useRemoteClaudeSubscriptionUsage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useRemoteClaudeSubscriptionUsage')>();
  return {
    useRemoteClaudeSubscriptionUsage: (...args: Parameters<typeof actual.useRemoteClaudeSubscriptionUsage>) =>
      reads.realRemoteClaude ? actual.useRemoteClaudeSubscriptionUsage(...args) : reads.remoteClaude(...args),
  };
});
vi.mock('@/hooks/useClaudeSubscriptionUsage', () => ({ useClaudeSubscriptionUsage: reads.claude }));
vi.mock('@/hooks/useXaiSubscriptionUsage', () => ({ useXaiSubscriptionUsage: reads.xai }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { resolvedLanguage: reads.allowanceLocale },
    t: (key: string, args?: { percent?: number; time?: string; remaining?: string; total?: string; balance?: string }) =>
      ({
        'todaySpend.unit.day': '天',
        'todaySpend.unit.hour': '小时',
        'todaySpend.unit.minute': '分钟',
        'todaySpend.unit.second': '秒',
        'providerAccountUsage.deepSeek.chipBalance': `Balance ${args?.balance}`,
        'providerAccountUsage.mimo.creditsLine': `${args?.remaining} / ${args?.total} credits`,
        'menubar.detail.allowanceCredits': (reads.allowanceLocale === 'zh-CN' ? zhCN : en).menubar.detail.allowanceCredits
          .replace('{{remaining}}', args?.remaining ?? '').replace('{{total}}', args?.total ?? ''),
        'quotaCard.resetPending': reads.pendingLabel,
        'quotaCard.remainingPercent': `剩余 ${args?.percent}%`,
        'providerAccountUsage.stepFunPlan.expiresIn': `${args?.time}后到期`,
      })[key] ?? key,
  }),
}));
import {
  ModelSourceDetails,
  ModelSourceUsageProvider,
} from '@/components/new-chat/ModelSourceDetails';
import { SessionSubscriptionAccountProvider } from '@/components/new-chat/SessionSubscriptionAccount';
import { withSourceRouteProviders } from '@/features/model-groups/sourceRouteProviders';

const quotaText = (text: string) => (_: string, node: Element | null) =>
  node?.textContent === text &&
  !Array.from(node.children).some((child) => child.textContent === text);

const now = Date.UTC(2026, 8, 12);
const local = { deviceId: null };
const provider = (id: string, native: 'codex' | 'claude' | 'xai' = 'codex'): ProviderView => ({
  id,
  name: id,
  source: 'user',
  auth: { method: 'oauth', native },
  connected: true,
  agents: [],
  routing: {},
  models: {},
  access: { kind: 'subscription', product: 'test' },
});
function snapshot(used: number): MobileCodexRateLimitsResult {
  return {
    account: { email: null, accountId: null, planType: 'pro' },
    rateLimits: {
      primary: { usedPercent: used, windowMinutes: 300, resetsAt: now / 1000 + 7200 },
      secondary: { usedPercent: 58, windowMinutes: 10080, resetsAt: now / 1000 + 5 * 86400 },
    },
    rateLimitsByLimitId: null,
    rateLimitResetCredits: null,
    resetOffer: null,
  };
}
function details(id = 'account-a', modelId = 'gpt-5.6') {
  return <ModelSourceDetails providerId={id} label={id} modelId={modelId} />;
}
beforeEach(() => {
  reads.ownerGeneration = 0;
  setDataOwnerGeneration(null, 0);
  vi.useFakeTimers();
  vi.setSystemTime(now);
  reads.realRemoteClaude = false;
  reads.pendingLabel = zhCN.quotaCard.resetPending;
  reads.allowanceLocale = 'en';
  reads.accounts = { 'account-a': snapshot(22), 'account-b': snapshot(88) };
  reads.webSnapshot = null;
  reads.claudeSnapshot = null;
  reads.xaiSnapshot = null;
  reads.codex.mockImplementation((enabled: boolean, id: string) => ({
    snapshot: enabled ? (reads.accounts[id] ?? null) : null,
  }));
  reads.web.mockImplementation((_session, vendor) =>
    vendor === 'codex' ? reads.webSnapshot : null,
  );
  reads.claude.mockImplementation((enabled: boolean) => (enabled ? reads.claudeSnapshot : null));
  reads.xai.mockImplementation((enabled: boolean) => (enabled ? reads.xaiSnapshot : null));
  reads.remoteCodex.mockReturnValue(null);
  reads.remoteClaude.mockReturnValue(null);
  reads.remoteXai.mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('model source second line', () => {
  it('reads official balances by local runtime and hides stale or rejected snapshots without percentages', async () => {
    const connection: ProviderView = {
      ...provider('deepseek-with-relay'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: {
        'claude-code': { upstream: 'https://api.deepseek.com/anthropic', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://relay.example/v1', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://api.deepseek.com/v1', authStrategy: 'api-key-header' },
      },
    };
    const changes = new Set<() => void>();
    let phase: 'ready' | 'stale' | 'auth' = 'ready';
    const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent: string }) => phase === 'auth'
      ? { status: 'unavailable', error: 'auth', usageKind: 'deepseek-balance' }
      : { status: 'ready', stale: phase === 'stale', snapshot: {
          kind: 'deepseek-balance', fetchedAt: now, isAvailable: true,
          balances: [{ currency: 'USD', totalBalance: agent === 'pi' ? '42.0123' : '7.00', grantedBalance: '0', toppedUpBalance: '0' }],
        } });
    vi.stubGlobal('electronAPI', { maker: {
      fetchProviderAccountUsage,
      onProvidersChanged: (callback: () => void) => {
        changes.add(callback);
        return () => { changes.delete(callback); };
      },
    } });
    function Rows({ scope }: { scope: { deviceId: string | null } }) {
      return (
        <ModelSourceUsageProvider providers={[connection]} scope={scope}>
          <ModelSourceDetails providerId={connection.id} label="Official Claude" modelId="one" agent="claude-code" />
          <ModelSourceDetails providerId={connection.id} label="Official Pi" modelId="two" agent="pi" />
          <ModelSourceDetails providerId={connection.id} label="Another Pi model" modelId="three" agent="pi" />
          <ModelSourceDetails providerId={connection.id} label="Relay" modelId="four" agent="codex" />
        </ModelSourceUsageProvider>
      );
    }
    try {
      const view = render(<Rows scope={local} />);
      await act(async () => {});
      const rows = [...view.container.querySelectorAll('[data-model-source-details]')];
      expect(rows.map(row => row.textContent)).toEqual([
        'Official Claude · Balance $7.00', 'Official Pi · Balance $42.0123', 'Another Pi model · Balance $42.0123', 'Relay',
      ]);
      expect(fetchProviderAccountUsage.mock.calls.map(([input]) => input.agent)).toEqual(['claude-code', 'pi']);
      expect(view.container.textContent).not.toContain('%');
      for (const next of ['stale', 'auth'] as const) {
        phase = next;
        await act(async () => { for (const callback of [...changes]) callback(); });
        expect(view.container.textContent).not.toContain('Balance');
      }
      fetchProviderAccountUsage.mockClear();
      view.rerender(<Rows scope={{ deviceId: 'remote-device' }} />);
      await act(async () => {});
      expect(fetchProviderAccountUsage).not.toHaveBeenCalled();
      expect(view.container.textContent).not.toContain('Balance');
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('pauses official balance reads while the picker window is hidden and resumes once shown', async () => {
    const connection: ProviderView = {
      ...provider('deepseek'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: { pi: { upstream: 'https://api.deepseek.com/v1', authStrategy: 'api-key-header' } },
    };
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    let setNativeHidden: ((hidden: boolean) => void) | undefined;
    let providerChanged: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready', stale: false, snapshot: {
        kind: 'deepseek-balance', fetchedAt: now, isAvailable: true,
        balances: [{ currency: 'USD', totalBalance: '7.00', grantedBalance: '0', toppedUpBalance: '7.00' }],
      },
    }));
    vi.stubGlobal('electronAPI', {
      onWindowHiddenChange: (callback: (hidden: boolean) => void) => {
        setNativeHidden = callback;
        return unsubscribe;
      },
      maker: {
        fetchProviderAccountUsage,
        onProvidersChanged: (callback: () => void) => {
          providerChanged = callback;
          return () => { providerChanged = undefined; };
        },
      },
    });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[connection]} scope={local}>
          <ModelSourceDetails providerId={connection.id} label="DeepSeek" modelId="deepseek" agent="pi" />
        </ModelSourceUsageProvider>,
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(fetchProviderAccountUsage).not.toHaveBeenCalled();
      await act(async () => {
        visibility.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(fetchProviderAccountUsage).toHaveBeenCalledExactlyOnceWith({
        providerId: 'deepseek', agent: 'pi', forceRefresh: false,
      });
      await act(async () => { setNativeHidden?.(true); });
      expect(document.visibilityState).toBe('visible');
      await act(async () => { providerChanged?.(); await vi.advanceTimersByTimeAsync(120_000); });
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(1);
      expect(view.container.textContent).toBe('DeepSeek');
      await act(async () => { setNativeHidden?.(false); });
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(2);
      expect(view.container.textContent).toBe('DeepSeek · Balance $7.00');
      await act(async () => {
        visibility.mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await act(async () => { setNativeHidden?.(false); await vi.advanceTimersByTimeAsync(60_000); });
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(2);
      view.unmount();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(providerChanged).toBeUndefined();
    } finally {
      cleanup();
      visibility.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('shares balance reads for isolated local favorites without lending them to the remote device', async () => {
    reads.deviceId = 'controller';
    const connection: ProviderView = {
      ...provider('deepseek'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: { pi: { upstream: 'https://api.deepseek.com/v1', authStrategy: 'api-key-header' } },
    };
    const controller = { deviceId: 'controller' };
    const remote = { deviceId: 'remote-executor' };
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready', stale: false, snapshot: {
        kind: 'deepseek-balance', fetchedAt: now, isAvailable: true,
        balances: [{ currency: 'USD', totalBalance: '7.00', grantedBalance: '0', toppedUpBalance: '7.00' }],
      },
    }));
    const unsubscribe = vi.fn();
    const subscribe = vi.fn(() => unsubscribe);
    vi.stubGlobal('electronAPI', {
      onWindowHiddenChange: subscribe,
      maker: { fetchProviderAccountUsage, onProvidersChanged: vi.fn(() => () => {}) },
    });
    function Picker({ showFavorites }: { showFavorites: boolean }) {
      return (
        <ModelSourceUsageProvider providers={[connection]} scope={remote}
          favoriteBalanceSources={showFavorites ? [{ provider: connection, deviceId: controller.deviceId }, { provider: connection, deviceId: controller.deviceId }] : []}>
          <input aria-label="Search models" />
          {showFavorites && <>
            <ModelSourceUsageProvider isolated providers={[connection]} scope={controller}>
              <ModelSourceDetails providerId={connection.id} label="Local A" modelId="a" agent="pi" />
            </ModelSourceUsageProvider>
            <ModelSourceUsageProvider isolated providers={[connection]} scope={controller}>
              <ModelSourceDetails providerId={connection.id} label="Local B" modelId="b" agent="pi" />
            </ModelSourceUsageProvider>
          </>}
          <ModelSourceUsageProvider isolated providers={[connection]} scope={remote}>
            <ModelSourceDetails providerId={connection.id} label="Remote" modelId="a" agent="pi" />
          </ModelSourceUsageProvider>
        </ModelSourceUsageProvider>
      );
    }
    try {
      const view = render(<Picker showFavorites />);
      await act(async () => {});
      expect([...view.container.querySelectorAll('[data-model-source-details]')].map(row => row.textContent)).toEqual([
        'Local A · Balance $7.00', 'Local B · Balance $7.00', 'Remote',
      ]);
      expect(fetchProviderAccountUsage).toHaveBeenCalledExactlyOnceWith({
        providerId: 'deepseek', agent: 'pi', forceRefresh: false,
      });
      expect(subscribe).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(2);
      const search = screen.getByRole('textbox', { name: 'Search models' });
      search.focus();
      expect(document.activeElement).toBe(search);
      view.rerender(<Picker showFavorites={false} />);
      expect(document.activeElement).toBe(search);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(2);
      view.rerender(<Picker showFavorites />);
      await act(async () => {});
      expect(document.activeElement).toBe(search);
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(3);
    } finally {
      cleanup();
      reads.deviceId = null;
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])('never shows another runtime’s Step Plan quota on the DeepSeek source (balance ready: %s)', async ready => {
    const mixed: ProviderView = {
      ...provider('mixed-deepseek-step'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: {
        'claude-code': { upstream: 'https://api.stepfun.com/step_plan', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://api.deepseek.com/v1', authStrategy: 'api-key-header' },
      },
    };
    const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent?: string }) => agent === 'pi'
      ? ready ? {
          status: 'ready', stale: false, snapshot: {
            kind: 'deepseek-balance', fetchedAt: now, isAvailable: true,
            balances: [{ currency: 'USD', totalBalance: '7.00', grantedBalance: '0', toppedUpBalance: '7.00' }],
          },
        } : { status: 'unavailable', error: 'auth', usageKind: 'deepseek-balance' }
      : { status: 'ready', stale: false, snapshot: {
          kind: 'stepfun-plan-quota', fetchedAt: now,
          buckets: [{ total: '100', remaining: '61', usedPercent: 39, resetsAt: null, expiresAt: now + 2000 }],
        } });
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[mixed]} scope={local}>
          <ModelSourceDetails providerId={mixed.id} label="DeepSeek" modelId="deepseek" agent="pi" />
          <ModelSourceDetails providerId={mixed.id} label="Step" modelId="step" agent="claude-code" />
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      const [deepSeek, step] = view.container.querySelectorAll('[data-model-source-details]');
      expect(deepSeek.textContent).toBe(ready ? 'DeepSeek · Balance $7.00' : 'DeepSeek');
      expect(step.textContent).toContain('61%');
      expect(step.textContent).not.toContain('Balance');
      expect(fetchProviderAccountUsage.mock.calls.map(([input]) => input.agent)).toEqual([undefined, 'pi']);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each([true, false])('keeps the GLM row independent of Step Plan (GLM ready: %s)', async glmReady => {
    const mixed: ProviderView = {
      ...provider('mixed-step-glm'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: {
        pi: { upstream: 'https://api.stepfun.com/step_plan', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' },
      },
    };
    const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent?: string }) => agent === 'codex'
      ? glmReady ? {
          status: 'ready', stale: false, snapshot: {
            kind: 'zhipu-coding-plan-quota', level: 'pro', noPlan: false, fetchedAt: now,
            fiveHour: { usedPercent: 25, resetsAt: null }, weekly: null,
          },
        } : { status: 'unavailable', error: 'no-credentials' }
      : {
          status: 'ready', stale: false, snapshot: {
            kind: 'stepfun-plan-quota', fetchedAt: now,
            buckets: [{ total: '100', remaining: '61', usedPercent: 39, resetsAt: null, expiresAt: now + 2000 }],
          },
        });
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[mixed]} scope={local}>
          <ModelSourceDetails providerId={mixed.id} label="GLM model" modelId="glm-5" agent="codex" />
          <ModelSourceDetails providerId={mixed.id} label="Step model" modelId="step-5" agent="pi" />
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      expect(fetchProviderAccountUsage.mock.calls.map(([request]) => request.agent)).toEqual([undefined, 'codex']);
      const [glm, step] = view.container.querySelectorAll('[data-model-source-details]');
      expect(glm.textContent).not.toContain('61%');
      if (glmReady) {
        expect(glm.textContent).toContain('PRO');
        expect(glm.textContent).toContain('75%');
      } else {
        expect(glm.textContent).toBe('GLM model');
      }
      expect(step.textContent).toContain('61%');
      expect(step.textContent).not.toContain('PRO');
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each([false, true])('shows each GLM runtime only its own quota (Codex has key: %s)', async codexHasKey => {
    const glm: ProviderView = {
      ...provider('mixed-glm'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: {
        'claude-code': { upstream: 'https://api.deepseek.com/anthropic', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' },
      },
    };
    const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent?: string }) =>
      agent === 'pi' || (agent === 'codex' && codexHasKey) ? {
        status: 'ready', stale: false, snapshot: {
          kind: 'zhipu-coding-plan-quota', level: agent === 'pi' ? 'pro' : 'lite', noPlan: false, fetchedAt: now,
          fiveHour: { usedPercent: agent === 'pi' ? 25 : 60, resetsAt: null }, weekly: null,
        },
      } : { status: 'unavailable', error: 'no-credentials' });
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[glm]} scope={local}>
          <ModelSourceDetails providerId={glm.id} label="Pi model" modelId="glm-5" agent="pi" />
          <ModelSourceDetails providerId={glm.id} label="Codex model" modelId="glm-5" agent="codex" />
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      expect(fetchProviderAccountUsage.mock.calls.map(([request]) => request.agent)).toEqual(['codex', 'pi', 'claude-code']);
      const [pi, codex] = view.container.querySelectorAll('[data-model-source-details]');
      expect(pi.textContent).toContain('PRO');
      expect(pi.textContent).toContain('75%');
      if (codexHasKey) {
        expect(codex.textContent).toContain('LITE');
        expect(codex.textContent).toContain('40%');
      } else {
        expect(codex.textContent).toBe('Codex model');
      }
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each(['lite', 'pro', 'max'])('shows the returned GLM %s tier and both reset windows', async level => {
    const glm: ProviderView = {
      ...provider('glm-plan'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      routing: { codex: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' } },
    };
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready', stale: false, snapshot: {
        kind: 'zhipu-coding-plan-quota', level, noPlan: false, fetchedAt: now,
        fiveHour: { usedPercent: 100, resetsAt: now + 2_000 },
        weekly: { usedPercent: 50, resetsAt: now + 259_200_000 },
      },
    }));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[glm]} scope={local}>
          {details(glm.id, 'glm-5')}
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      const row = view.container.querySelector('[data-model-source-details]');
      expect(row?.textContent).toContain(level.toUpperCase());
      expect(row?.textContent).toContain('2秒 0%');
      expect(row?.getAttribute('title')).toContain('quotaCard.fiveHourLabel · 2秒 · 剩余 0%');
      expect(row?.getAttribute('title')).toContain('quotaCard.weeklyLabel · 3天 · 剩余 50%');

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(row?.textContent).toContain('3天 50%');
      expect(row?.getAttribute('title')).not.toContain('剩余 0%');
      view.unmount();
      render(
        <ModelSourceUsageProvider providers={[glm]} scope={{ deviceId: 'remote-peer' }}>
          {details(glm.id, 'glm-5')}
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(new RegExp(level.toUpperCase()))).toBeNull();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('shows Command Code plan and all windows locally and excludes expired windows from the rail', async () => {
    const commandCode: ProviderView = {
      ...provider('command-code'), auth: { method: 'apiKey' }, agents: ['pi', 'codex'],
      routing: {
        pi: { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://example.test/v1', authStrategy: 'api-key-header' },
      },
      access: { kind: 'api' },
    };
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready', stale: false, agent: 'pi', snapshot: {
        kind: 'command-code-quota', planId: 'goat', fetchedAt: now,
        monthlyCredits: 30, monthlyCreditsGranted: 100,
        windows: [
          { id: 'fiveHour', usedPercent: 90, resetsAt: now + 20_000 },
          { id: 'weekly', usedPercent: 40, resetsAt: null },
          { id: 'monthly', usedPercent: 70, resetsAt: now + 15 * 86_400_000 },
        ],
      },
    }));
    const invoke = vi.fn();
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage }, deviceLink: { invoke } });
    function RailQuota({ deviceId }: { deviceId: string | null }) {
      const quota = useProviderWeeklyQuota(commandCode, { deviceId });
      return <output>{quota ? 100 - quota.usedPercent : '—'}</output>;
    }
    try {
      const view = render(<>
        <ModelSourceUsageProvider providers={[commandCode]} scope={local}>
          <ModelSourceDetails providerId={commandCode.id} label="Command Pi" modelId="command" agent="pi" />
          <ModelSourceDetails providerId={commandCode.id} label="Other Codex" modelId="other" agent="codex" />
        </ModelSourceUsageProvider>
        <RailQuota deviceId={null} />
      </>);
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledWith({ providerId: commandCode.id, agent: 'pi', forceRefresh: false });
      const source = view.container.querySelector('[data-model-source-details]');
      expect(source?.textContent).toContain('GOAT');
      expect(screen.getByText('Other Codex').closest('[data-model-source-details]')?.getAttribute('title')).toBe('Other Codex');
      expect(source?.getAttribute('title')).toContain('providerAccountUsage.kimi.limit_5h · 20秒 · 剩余 10%');
      expect(source?.getAttribute('title')).toContain('providerAccountUsage.kimi.limit_7d · 剩余 60%');
      expect(source?.getAttribute('title')).toContain('providerAccountUsage.kimi.limit_month_total · 15天 · 剩余 30%');
      expect(screen.getByRole('status').textContent).toBe('10');
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByRole('status').textContent).toBe('30');

      fetchProviderAccountUsage.mockClear();
      view.rerender(<>
        <ModelSourceUsageProvider providers={[commandCode]} scope={{ deviceId: 'another-device' }}>
          <ModelSourceDetails providerId={commandCode.id} label="Command Pi" modelId="command" agent="pi" />
          <ModelSourceDetails providerId={commandCode.id} label="Other Codex" modelId="other" agent="codex" />
        </ModelSourceUsageProvider>
        <RailQuota deviceId="another-device" />
      </>);
      await act(async () => {});
      expect(view.container.textContent).not.toContain('GOAT');
      expect(screen.getByRole('status').textContent).toBe('—');
      expect(fetchProviderAccountUsage).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('shows separate Command Code accounts per runtime beside a different plan family', async () => {
    const connection: ProviderView = {
      ...provider('mixed-plan'), auth: { method: 'apiKey' }, agents: ['pi', 'codex', 'claude-code'],
      routing: {
        pi: { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
        'claude-code': { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' },
      },
      access: { kind: 'api' },
    };
    const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent: string }) => ({
      status: 'ready', stale: false, agent, snapshot: {
        kind: 'command-code-quota', planId: agent === 'pi' ? 'goat' : 'pro', fetchedAt: now,
        windows: [{ id: 'weekly', usedPercent: agent === 'pi' ? 25 : 60, resetsAt: null }],
      },
    }));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[connection]} scope={local}>
          <ModelSourceDetails providerId={connection.id} label="Pi model" modelId="pi" agent="pi" />
          <ModelSourceDetails providerId={connection.id} label="Claude model" modelId="claude" agent="claude-code" />
          <ModelSourceDetails providerId={connection.id} label="Codex model" modelId="codex" agent="codex" />
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      const rows = view.container.querySelectorAll('[data-model-source-details]');
      expect(rows[0].textContent).toContain('GOAT');
      expect(rows[0].textContent).toContain('75%');
      expect(rows[1].textContent).toContain('PRO');
      expect(rows[1].textContent).toContain('40%');
      expect(rows[2].textContent).toBe('Codex model');
      expect(fetchProviderAccountUsage.mock.calls.map(([input]) => input.agent).sort()).toEqual(['claude-code', 'codex', 'pi']);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each(['no-credentials', 'auth'] as const)(
    'falls through mixed Command Code rail routes only when the first runtime reports %s',
    async (error) => {
      const connection: ProviderView = {
        ...provider('mixed-rail'), auth: { method: 'apiKey' }, agents: ['claude-code', 'codex', 'pi'],
        routing: {
          'claude-code': { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
          codex: { upstream: 'https://api.commandcode.ai/provider', authStrategy: 'api-key-header' },
          pi: { upstream: 'https://api.deepseek.com', authStrategy: 'api-key-header' },
        },
        access: { kind: 'api' },
      };
      const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent: string }) => agent === 'codex' ? {
        status: 'ready', stale: false, agent,
        snapshot: {
          kind: 'command-code-quota', fetchedAt: now, planId: null, monthlyCredits: 75, monthlyCreditsGranted: 100,
          windows: [{ id: 'weekly', usedPercent: 25, resetsAt: null }],
        },
      } : { status: 'unavailable', error });
      vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage } });
      function RailQuota() {
        const quota = useProviderWeeklyQuota(connection, local);
        return <output>{quota ? 100 - quota.usedPercent : 'unknown'}</output>;
      }
      try {
        render(<RailQuota />);
        await act(async () => {});
        expect(screen.getByRole('status').textContent).toBe(error === 'no-credentials' ? '75' : 'unknown');
        expect(fetchProviderAccountUsage.mock.calls.map(([input]) => input.agent)).toEqual(
          error === 'no-credentials' ? ['claude-code', 'codex'] : ['claude-code'],
        );
      } finally {
        cleanup();
        vi.unstubAllGlobals();
      }
    },
  );

  it('shows CloudOS once and limits its daily reading to matching model routes', async () => {
    const cloud: ProviderView = {
      ...provider('cloudos-coding-plan'), name: 'CloudOS Coding Plan', auth: { method: 'apiKey' },
      agents: ['codex', 'pi'], access: { kind: 'api' },
      routing: {
        codex: { upstream: 'https://example.test/v1', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://gemini-api.cloudos.com/v1', authStrategy: 'api-key-header' },
      },
    };
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready', stale: false, agent: 'pi',
      snapshot: { kind: 'cloudos-quota', fetchedAt: now, usedPercent: 39, resetsAt: now + 2000 },
    }));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} } });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[cloud]} scope={local}>
          <ModelSourceDetails providerId={cloud.id} label={cloud.name} modelId="model" agent="pi" />
          <ModelSourceDetails providerId={cloud.id} label="Other endpoint" modelId="model" agent="codex" />
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledExactlyOnceWith({ providerId: cloud.id, agent: 'pi', forceRefresh: false });
      expect(view.container.textContent?.match(/CloudOS Coding Plan/g)).toHaveLength(1);
      expect(view.container.textContent?.match(/61%/g)).toHaveLength(1);
      expect(view.container.querySelector('[data-model-source-details]')?.textContent).toContain('61%');
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(view.container.textContent).not.toContain('61%');
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('labels Step Plan allowance expiry without a reset and hides the expired quota', async () => {
    const stepPlan: ProviderView = {
      ...provider('stepfun-plan'), auth: { method: 'apiKey' }, agents: ['pi'],
      routing: { pi: { upstream: 'https://api.stepfun.com/step_plan', authStrategy: 'api-key-header' } },
      access: { kind: 'api' },
    };
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready', stale: false, snapshot: {
        kind: 'stepfun-plan-quota', fetchedAt: now,
        buckets: [{ total: '100', remaining: '61', usedPercent: 39, resetsAt: null, expiresAt: now + 2000 }],
      },
    }));
    vi.stubGlobal('electronAPI', {
      maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} },
    });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[stepPlan]} scope={local}>
          {details(stepPlan.id, 'step-5')}
        </ModelSourceUsageProvider>,
      );
      expect(view.container.textContent).not.toContain('61%');
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(1);
      expect(view.container.textContent).toContain('61%');
      expect(view.container.textContent).toContain('2秒后到期');
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(view.container.textContent).not.toContain('61%');
      expect(view.container.textContent).not.toContain('后到期');
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('shows Copilot quota through the local model-source context without reading it remotely', async () => {
    const copilot: ProviderView = {
      ...provider('copilot-local-test'),
      auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
      agents: ['pi', 'codex'],
      routing: { pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
        codex: { upstream: 'https://proxy.example.invalid', authStrategy: 'oauth-token' } },
      access: { kind: 'api' },
    };
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready', stale: false,
      snapshot: {
        kind: 'copilot-quota', plan: 'business', state: 'personal', unit: 'credits', hasQuota: true,
        used: 30, remaining: 70, percentRemaining: 70, resetsAt: now + 60_000, fetchedAt: now,
      },
    }));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} } });
    const view = (deviceId: string | null) => (
      <ModelSourceUsageProvider providers={[copilot]} scope={{ deviceId }}>
        <ModelSourceDetails providerId={copilot.id} label="Official" modelId="test" agent="pi" />
        <ModelSourceDetails providerId={copilot.id} label="Proxy" modelId="test" agent="codex" />
      </ModelSourceUsageProvider>
    );
    try {
      const localView = render(view(null));
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledOnce();
      expect(localView.container.textContent).toContain('business');
      expect(localView.container.textContent).toContain('70%');
      const [official, proxy] = localView.container.querySelectorAll('[data-model-source-details]');
      expect(official.textContent).toContain('70%');
      expect(proxy.textContent).not.toContain('70%');
      expect(proxy.textContent).not.toContain('business');
      localView.unmount();
      const remoteView = render(view('remote-peer'));
      await act(async () => {});
      expect(remoteView.container.textContent).not.toContain('70%');
      expect(fetchProviderAccountUsage).toHaveBeenCalledOnce();
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('renders MiMo Token Plan remaining quota locally and clears it once the cycle ends', async () => {
    const mimoPlan: ProviderView = {
      ...provider('xiaomi-mimo-token-plan-cn'),
      auth: { method: 'apiKey' },
      agents: ['codex'],
      routing: { codex: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' } },
      access: { kind: 'api' },
    };
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'mimo-token-plan-quota',
        planCode: 'pro',
        periodStartAt: now - 86_400_000,
        resetsAt: now + 2_000,
        totalCredits: 10_000_000,
        usedCredits: 1_500_000,
        remainingCredits: 8_500_000,
        usedPercent: 15,
        autoRenew: true,
        fetchedAt: now,
      },
    }));
    vi.stubGlobal('electronAPI', {
      maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} },
    });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[mimoPlan]} scope={local}>
          {details(mimoPlan.id, 'mimo-v2-pro')}
        </ModelSourceUsageProvider>,
      );
      expect(view.container.textContent).not.toContain('85%');
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(1);
      expect(view.container.textContent).toContain('PRO');
      expect(view.container.textContent).toContain('85%');
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(view.container.textContent).not.toContain('85%');
      view.unmount();

      render(
        <ModelSourceUsageProvider providers={[mimoPlan]} scope={{ deviceId: 'remote-peer' }}>
          {details(mimoPlan.id, 'mimo-v2-pro')}
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['en', '75 / 100 credits', true],
    ['zh-CN', '75 / 100 积分', true],
    ['en', '75 / 100 credits', false],
  ] as const)(
    'keeps Qianfan route quota isolated and localized (%s, %s, readable=%s)', async (locale, allowance, readable) => {
    reads.allowanceLocale = locale;
    const qianfan: ProviderView = {
      ...provider('qianfan-personal'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      agents: ['codex', 'pi'], routing: {
        codex: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' },
      },
    };
    const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent?: string }) => agent === 'codex' && !readable
      ? { status: 'unavailable', error: 'no-credentials' }
      : ({
      status: 'ready', stale: false,
      snapshot: agent === 'codex'
        ? { kind: 'qianfan-personal-quota', unit: 'credits', used: 25, total: 100, fetchedAt: now, expiresAt: now + 2000 }
        : { kind: 'mimo-token-plan-quota', usedPercent: 10, planCode: 'pro', resetsAt: now + 60_000, fetchedAt: now },
    }));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} } });
    try {
      const view = render(<ModelSourceUsageProvider providers={[qianfan]} scope={local}><ModelSourceDetails providerId={qianfan.id} label="Qianfan" modelId="ernie" agent="codex" />
        <ModelSourceDetails providerId={qianfan.id} label="Other endpoint" modelId="other" agent="pi" />
      </ModelSourceUsageProvider>);
      await act(async () => {});
      expect(fetchProviderAccountUsage.mock.calls.map(([request]) => request.agent).sort()).toEqual(['codex', 'pi']);
      const qianfanDetails = screen.getByText('Qianfan', { exact: false }).closest('[data-model-source-details]');
      expect(qianfanDetails).not.toBeNull();
      expect(qianfanDetails?.textContent).not.toContain('90%');
      if (readable) {
        expect(qianfanDetails?.textContent).toContain(allowance);
        expect(qianfanDetails?.textContent).toContain('75%');
      } else {
        expect(qianfanDetails?.textContent).not.toContain(allowance);
        expect(qianfanDetails?.textContent).not.toContain('75%');
      }
      const other = screen.getByText('Other endpoint', { exact: false }).closest('[data-model-source-details]');
      expect(other?.textContent).toContain('90%');
      expect(other?.textContent).not.toContain('75%');
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(view.container.textContent).not.toContain(allowance);
      view.unmount();
      render(<ModelSourceUsageProvider providers={[qianfan]} scope={{ deviceId: 'remote-peer' }}>{details(qianfan.id, 'ernie')}</ModelSourceUsageProvider>);
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('keeps Qianfan quota on its own runtime when the same connection uses Bailian Personal', async () => {
    const mixed: ProviderView = {
      ...provider('qianfan-and-bailian'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      agents: ['codex', 'pi', 'claude-code'], routing: {
        codex: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', authStrategy: 'api-key-header',
          catalogPresetId: 'aliyun-bailian-token-plan-cn' },
        'claude-code': { upstream: 'https://example.invalid/v1', authStrategy: 'api-key-header' },
      },
    };
    const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent?: string }) => ({
      status: 'ready', stale: false, snapshot: agent === 'codex'
        ? { kind: 'qianfan-personal-quota', unit: 'credits', used: 25, total: 100, fetchedAt: now, expiresAt: now + 2000 }
        : { kind: 'bailian-personal-quota', usedPercent: 20, fetchedAt: now, resetsAt: now + 60_000 },
    }));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} } });
    try {
      const view = render(<ModelSourceUsageProvider providers={[mixed]} scope={local}>
        <ModelSourceDetails providerId={mixed.id} label="Qianfan branch" modelId="ernie" agent="codex" />
        <ModelSourceDetails providerId={mixed.id} label="Bailian branch" modelId="qwen" agent="pi" />
        <ModelSourceDetails providerId={mixed.id} label="Unrelated endpoint" modelId="other" agent="claude-code" />
      </ModelSourceUsageProvider>);
      await act(async () => {});
      expect(fetchProviderAccountUsage.mock.calls.map(([request]) => request.agent).sort()).toEqual(['codex', 'pi']);
      const [qianfan, bailian, other] = view.container.querySelectorAll('[data-model-source-details]');
      expect(qianfan?.textContent).toContain('75 / 100 credits');
      expect(qianfan?.textContent).not.toContain('80%');
      expect(bailian?.textContent).toContain('80%');
      expect(other?.textContent).not.toMatch(/75%|80%/);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it.each(['no-credentials', 'invalid-response'] as const)('only falls back to the second MiMo route for missing credentials (%s)', async (error) => {
    const mixed: ProviderView = {
      ...provider('mixed-qianfan-mimo'), auth: { method: 'apiKey' }, access: { kind: 'api' },
      agents: ['claude-code', 'codex', 'pi'], routing: {
        'claude-code': { upstream: 'https://token-plan-cn.xiaomimimo.com/anthropic', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal', authStrategy: 'api-key-header' },
        pi: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' },
      },
    };
    const fetchProviderAccountUsage = vi.fn(async ({ agent }: { agent?: string }) => {
      if (agent === 'claude-code') return { status: 'unavailable', error };
      return { status: 'ready', stale: false, snapshot: agent === 'codex'
        ? { kind: 'qianfan-personal-quota', unit: 'credits', used: 25, total: 100, fetchedAt: now, expiresAt: now + 60_000 }
        : { kind: 'mimo-token-plan-quota', usedPercent: 10, planCode: 'pro', resetsAt: now + 60_000, fetchedAt: now } };
    });
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} } });
    try {
      const view = render(<ModelSourceUsageProvider providers={[mixed]} scope={local}>
        <ModelSourceDetails providerId={mixed.id} label="MiMo" modelId="mimo-v2-pro" agent="pi" />
      </ModelSourceUsageProvider>);
      await act(async () => {});
      const calls = fetchProviderAccountUsage.mock.calls.map(([request]) => request.agent).sort();
      if (error === 'no-credentials') {
        expect(calls).toEqual(['claude-code', 'codex', 'pi']);
        expect(view.container.textContent).toContain('90%');
      } else {
        expect(calls).toEqual(['claude-code', 'codex']);
        expect(view.container.textContent).not.toContain('90%');
      }
      expect(view.container.textContent).not.toContain('75%');
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('labels each local Bailian Coding Plan window in the title and skips remote directories', async () => {
    const coding: ProviderView = {
      ...provider('bailian-coding'),
      auth: { method: 'apiKey' },
      agents: ['codex'],
      routing: { codex: { upstream: 'https://coding.dashscope.aliyuncs.com/v1', authStrategy: 'api-key-header', catalogPresetId: 'aliyun-bailian-coding' } },
      access: { kind: 'api' },
    };
    const fetchProviderAccountUsage = vi.fn(async () => ({
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'bailian-coding-quota', level: 'pro', fetchedAt: now,
        windows: [
          { id: 'per5Hour', remaining: 80, total: 100, resetsAt: now + 2 * 3_600_000 },
          { id: 'perWeek', remaining: 60, total: 100, resetsAt: now + 2 * 86_400_000 },
          { id: 'perBillMonth', remaining: 25, total: 100, resetsAt: now + 10 * 86_400_000 },
        ],
      },
    }));
    vi.stubGlobal('electronAPI', { maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} } });
    try {
      const view = render(<ModelSourceUsageProvider providers={[coding]} scope={local}>{details(coding.id, 'qwen3')}</ModelSourceUsageProvider>);
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(1);
      expect(view.container.textContent).toContain('pro');
      const row = view.container.querySelector('[data-model-source-details]');
      expect(row?.textContent).toContain('10天 25%');
      expect(row?.textContent).not.toContain('limit_month_total');
      const title = row?.getAttribute('title');
      expect(title).toContain('providerAccountUsage.kimi.limit_5h · 2小时 · 剩余 80%');
      expect(title).toContain('providerAccountUsage.kimi.limit_7d · 2天 · 剩余 60%');
      expect(title).toContain('providerAccountUsage.kimi.limit_month_total · 10天 · 剩余 25%');
      view.unmount();
      const remote = render(
        <ModelSourceUsageProvider providers={[coding]} scope={{ deviceId: 'remote-peer' }}>{details(coding.id, 'qwen3')}</ModelSourceUsageProvider>,
      );
      await act(async () => {});
      expect(remote.container.textContent).not.toContain('25%');
      expect(fetchProviderAccountUsage).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('leaves the engine unset for multi-engine MiMo connections so the host picks the keyed route', async () => {
    const multi: ProviderView = {
      ...provider('multi-mimo'),
      source: 'user',
      auth: { method: 'apiKey' },
      agents: ['claude-code', 'codex'],
      routing: {
        'claude-code': { upstream: 'https://token-plan-cn.xiaomimimo.com/anthropic', authStrategy: 'api-key-header' },
        codex: { upstream: 'https://token-plan-cn.xiaomimimo.com/v1', authStrategy: 'api-key-header' },
      },
      access: { kind: 'api' },
    };
    const fetchProviderAccountUsage = vi.fn(async (_input: { providerId: string; agent?: string }) => ({
      status: 'ready',
      stale: false,
      agent: 'codex',
      snapshot: {
        kind: 'mimo-token-plan-quota',
        planCode: 'pro',
        periodStartAt: now - 86_400_000,
        resetsAt: now + 86_400_000,
        totalCredits: 10_000_000,
        usedCredits: 1_500_000,
        remainingCredits: 8_500_000,
        usedPercent: 15,
        autoRenew: true,
        fetchedAt: now,
      },
    }));
    vi.stubGlobal('electronAPI', {
      maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} },
    });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[multi]} scope={local}>
          {details(multi.id, 'mimo-v2-pro')}
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalled();
      expect(fetchProviderAccountUsage.mock.calls[0]?.[0]).not.toHaveProperty('agent');
      expect(view.container.textContent).toContain('85%');
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('pins the MiMo engine when a custom provider mixes Bailian and MiMo Token Plan routes', async () => {
    const mixed: ProviderView = {
      ...provider('mixed-bailian-mimo'),
      source: 'user',
      auth: { method: 'apiKey' },
      agents: ['claude-code', 'codex'],
      routing: {
        'claude-code': {
          upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
          catalogPresetId: 'aliyun-bailian-token-plan-cn',
          usagePresetId: 'aliyun-bailian-token-plan-cn',
          authStrategy: 'api-key-header',
        },
        codex: {
          upstream: 'https://token-plan-cn.xiaomimimo.com/v1',
          authStrategy: 'api-key-header',
        },
      },
      access: { kind: 'api' },
    };
    const fetchProviderAccountUsage = vi.fn(async (input: { providerId: string; agent?: string }) =>
      input.agent === 'codex'
        ? {
            status: 'ready',
            stale: false,
            agent: 'codex',
            snapshot: {
              kind: 'mimo-token-plan-quota',
              planCode: 'pro',
              periodStartAt: now - 86_400_000,
              resetsAt: now + 86_400_000,
              totalCredits: 10_000_000,
              usedCredits: 1_500_000,
              remainingCredits: 8_500_000,
              usedPercent: 15,
              autoRenew: true,
              fetchedAt: now,
            },
          }
        : {
            status: 'ready',
            stale: false,
            snapshot: { kind: 'bailian-personal-quota', usedPercent: 40, resetsAt: null, fetchedAt: now },
          },
    );
    vi.stubGlobal('electronAPI', {
      maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} },
    });
    try {
      const view = render(
        <ModelSourceUsageProvider providers={[mixed]} scope={local}>
          {details(mixed.id, 'mimo-v2-pro')}
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      expect(fetchProviderAccountUsage).toHaveBeenCalledWith(
        expect.objectContaining({ providerId: mixed.id, agent: 'codex' }),
      );
      expect(view.container.textContent).toContain('PRO');
      expect(view.container.textContent).toContain('85%');
    } finally {
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it('uses one assignable draft account and invalidates it when the pool changes', async () => {
    const usage = (used: number) => ({ sevenDay: { utilization: used, resetsAt: now / 1000 + 86400 } });
    reads.claudeSnapshot = { ...usage(93), subscriptionType: 'pro' };
    let pool: SubscriptionPoolView = {
      providerId: 'anthropic', configured: true, strategy: 'rotate',
      accounts: [
        { id: 'default', identity: 'a@example.test', plan: 'pro', paused: true, status: 'ready', running: 0, limit: 4, weight: 1, directory: '', usage: { claude: usage(93) } },
        { id: 'b', identity: 'b@example.test', plan: 'max', paused: false, status: 'ready', running: 0, limit: 4, weight: 1, directory: '', usage: { claude: usage(0) } },
      ],
    };
    let changed: ((event: { providerId: string }) => void) | undefined;
    const unsubscribe = vi.fn();
    const command = vi.fn(async () => pool);
    Object.assign(window, { electronAPI: { subscriptionAccounts: {
      command, onChanged: (callback: typeof changed) => { changed = callback; return unsubscribe; },
    } } });
    const view = render(
      <ModelSourceUsageProvider providers={[provider('anthropic', 'claude')]} scope={{ deviceId: null }}>
        <ModelSourceDetails providerId="anthropic" label="Claude" accountIdentity="a@example.test" modelId="claude-sonnet" />
      </ModelSourceUsageProvider>,
    );
    expect(view.container.textContent).not.toContain('Pro');
    await act(async () => {});
    expect(view.container.textContent).toContain('b@example.test · Max');
    expect(view.container.textContent).toContain('100%');
    expect(view.container.textContent).not.toContain('a@example.test');
    expect(command).toHaveBeenCalledTimes(2);
    pool = { ...pool, accounts: pool.accounts.map(account => ({ ...account, paused: true })) };
    act(() => changed?.({ providerId: 'anthropic' }));
    expect(view.container.textContent).toContain('b@example.test · Max');
    await act(async () => {});
    expect(view.container.textContent).toBe('Claude');
    expect(view.container.textContent).not.toMatch(/Pro|Max|%|@/);
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each(['subscriptionPool', 'subscriptionAccountPool'] as const)('shows the own account of a provider marked by %s', async (marker) => {
    const created = { ...provider('openai-sub-fixture', 'codex'), [marker]: 'openai' as const };
    const command = vi.fn(async () => ({
      providerId: 'openai-sub-fixture', kind: 'openai', configured: true, strategy: 'expiring',
      accounts: [{ id: 'cindy-x', identity: 'two@example.test', plan: 'pro', paused: false, status: 'ready',
        running: 0, limit: 4, weight: 1, directory: '' }],
    } satisfies SubscriptionPoolView));
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
    const view = render(
      <ModelSourceUsageProvider providers={[created]} scope={{ deviceId: null }}>
        <ModelSourceDetails providerId="openai-sub-fixture" label="OpenAI · two" modelId="gpt-5" />
      </ModelSourceUsageProvider>,
    );
    await act(async () => {});
    expect(command).toHaveBeenCalledExactlyOnceWith({ action: 'read', providerId: 'openai-sub-fixture' });
    expect(view.container.textContent).toContain('two@example.test');
  });

  it.each(['multiple', 'signed-out', 'unavailable', 'limited', 'busy', 'unknown-identity'] as const)(
    'retains known pool quotas without claiming an allocation when %s', async (state) => {
      reads.claudeSnapshot = { subscriptionType: 'pro', sevenDay: { utilization: 93 } };
      const account = { id: 'b', identity: state === 'unknown-identity' ? '' : 'b@example.test', plan: 'max', paused: false,
        status: state === 'signed-out' || state === 'unavailable' || state === 'limited' ? state : 'ready',
        running: state === 'busy' ? 4 : 0, limit: 4, weight: 1, directory: '',
        usage: { claude: { sevenDay: { utilization: 66 } } } };
      const command = vi.fn().mockResolvedValue({ providerId: 'anthropic', configured: true,
        accounts: state === 'multiple' ? [account, { ...account, id: 'c', identity: 'c@example.test' }] : [account] });
      Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
      const view = render(
        <ModelSourceUsageProvider providers={[provider('anthropic', 'claude')]} scope={{ deviceId: null }}>
          <ModelSourceDetails providerId="anthropic" label="Claude" accountIdentity="a@example.test" modelId="claude-sonnet" />
        </ModelSourceUsageProvider>,
      );
      await act(async () => {});
      if (state === 'signed-out' || state === 'unavailable')
        expect(view.container.textContent).toBe('Claude');
      else {
        expect(view.container.textContent).toBe('Claude');
        expect(view.container.querySelector('[data-model-source-details]')?.getAttribute('title')).toContain('34');
        expect(view.container.textContent).not.toContain('a@example.test');
      }
      expect(reads.claude).not.toHaveBeenCalledWith(true, 'anthropic');
    },
  );

  it('ignores superseded pool reads and never restores the native account on read failure', async () => {
    let finish!: (pool: SubscriptionPoolView) => void;
    const command = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockRejectedValue(new Error('unavailable'));
    let changed!: (event: { providerId: string }) => void;
    Object.assign(window, { electronAPI: { subscriptionAccounts: {
      command, onChanged: (callback: typeof changed) => { changed = callback; return () => {}; },
    } } });
    const view = render(
      <ModelSourceUsageProvider providers={[provider('anthropic', 'claude')]} scope={{ deviceId: null }}>
        <ModelSourceDetails providerId="anthropic" label="Claude" accountIdentity="a@example.test" modelId="claude-sonnet" />
      </ModelSourceUsageProvider>,
    );
    await act(async () => { changed({ providerId: 'anthropic' }); });
    await act(async () => { finish({ providerId: 'anthropic', configured: false, strategy: 'rotate', accounts: [] }); });
    expect(view.container.textContent).toBe('Claude');
    expect(command).toHaveBeenCalledTimes(2);
  });

  it('uses the same candidate rules locally and remotely; legacy fallback requires an explicit unconfigured pool', async () => {
    reads.claudeSnapshot = { subscriptionType: 'pro', sevenDay: { utilization: 93 } };
    const command = vi.fn().mockResolvedValue({ providerId: 'anthropic', configured: false, accounts: [] });
    const invoke = vi.fn().mockResolvedValue({ providerId: 'anthropic', configured: true, accounts: [
      { identity: 'remote@example.test', plan: 'max', paused: false, status: 'ready', running: 0, limit: 4,
        usage: { claude: { sevenDay: { utilization: 40 } } } },
    ] });
    Object.assign(window, { electronAPI: {
      subscriptionAccounts: { command, onChanged: () => () => {} },
      deviceLink: { invoke, onRemotePush: () => () => {} },
    } });
    const menu = (deviceId: string | null) => (
      <ModelSourceUsageProvider providers={[provider('anthropic', 'claude')]} scope={{ deviceId }}>
        <ModelSourceDetails providerId="anthropic" label="Claude" accountIdentity="a@example.test" modelId="claude-sonnet" />
      </ModelSourceUsageProvider>
    );
    const view = render(menu(null));
    expect(view.container.textContent).not.toContain('a@example.test');
    await act(async () => {});
    expect(view.container.textContent).toContain('a@example.test · Pro');
    expect(view.container.textContent).toContain('7%');
    expect(command).toHaveBeenCalledExactlyOnceWith({ action: 'preview', providerId: 'anthropic' });
    view.rerender(menu('other-device'));
    expect(view.container.textContent).not.toContain('a@example.test');
    await act(async () => {});
    expect(view.container.textContent).toContain('remote@example.test · Max');
    expect(view.container.textContent).toContain('60%');
    expect(invoke).toHaveBeenCalledWith('other-device', 'maker:subscription-accounts', [{ action: 'read', providerId: 'anthropic' }]);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it('honors a paused task binding and never guesses when the host cannot resolve it', async () => {
    const accounts = [
      { id: 'a', identity: 'bound@example.test', plan: 'pro', paused: true, status: 'ready', running: 1, limit: 1, usage: { claude: { sevenDay: { utilization: 66 } } } },
      { id: 'b', identity: 'candidate@example.test', plan: 'max', paused: false, status: 'ready', running: 0, limit: 4 },
    ];
    const command = vi.fn().mockResolvedValue({ providerId: 'anthropic', configured: true, boundAccountId: 'a', accounts });
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
    const menu = (taskId: string) => <ModelSourceUsageProvider providers={[provider('anthropic', 'claude')]} scope={{ deviceId: null, taskId }}>
      <ModelSourceDetails providerId="anthropic" label="Claude" accountIdentity="default@example.test" modelId="claude-sonnet" />
    </ModelSourceUsageProvider>;
    const view = render(menu('existing'));
    await act(async () => {});
    expect(command).toHaveBeenCalledWith({ action: 'read', providerId: 'anthropic', taskId: 'existing' });
    expect(view.container.textContent).toContain('bound@example.test · Pro');
    expect(view.container.textContent).toContain('34%');
    expect(view.container.textContent).not.toContain('candidate@example.test');
    command.mockResolvedValue({ providerId: 'anthropic', configured: true, accounts });
    view.rerender(menu('old-peer-task'));
    await act(async () => {});
    expect(view.container.textContent).toBe('Claude');
    expect(view.container.querySelector('[data-model-source-details]')?.getAttribute('title')).toContain('candidate@example.test');
    expect(view.container.textContent).not.toContain('bound@example.test');
  });

  it('reloads a draft account after a same-owner repair without a focus or pool event', async () => {
    const pool = (identity: string): SubscriptionPoolView => ({
      providerId: 'anthropic', configured: true, strategy: 'rotate', accounts: [{
        id: 'b', identity, plan: 'max', paused: false, status: 'ready',
        running: 0, limit: 4, weight: 1, directory: '',
        usage: { claude: { sevenDay: { utilization: 0 } } },
      }],
    });
    let finish!: (value: SubscriptionPoolView) => void;
    const command = vi.fn().mockResolvedValue(pool('before@example.test'));
    Object.assign(window, { electronAPI: { subscriptionAccounts: { command, onChanged: () => () => {} } } });
    const menu = () => (
      <ModelSourceUsageProvider providers={[provider('anthropic', 'claude')]} scope={{ deviceId: null }}>
        <ModelSourceDetails providerId="anthropic" label="Claude" accountIdentity="default@example.test" modelId="claude-sonnet" />
      </ModelSourceUsageProvider>
    );
    const view = render(menu());
    await act(async () => {});
    expect(view.container.textContent).toContain('before@example.test · Max');
    command.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    reads.ownerGeneration = 1;
    setDataOwnerGeneration(null, 1);
    view.rerender(menu());
    expect(view.container.textContent).toBe('Claude');
    command.mockResolvedValue(pool('after@example.test'));
    await act(async () => { finish?.(pool('after@example.test')); });
    expect(view.container.textContent).toContain('after@example.test · Max');
    expect(view.container.textContent).toContain('100%');
    expect(view.container.textContent).not.toMatch(/before@|default@/);
  });

  it('does not invoke device usage when browsing a shared directory', async () => {
    reads.realRemoteClaude = true;
    const invoke = vi.fn().mockResolvedValue(null);
    Object.assign(window, { electronAPI: { deviceLink: { invoke, onRemotePush: () => () => {} } } });
    const view = render(
      <ModelSourceUsageProvider providers={[provider('anthropic', 'claude')]} scope={{ deviceId: 'share:shared-directory' }}>
        {details('anthropic', 'claude-sonnet')}
      </ModelSourceUsageProvider>,
    );
    await act(async () => {});
    expect(view.container.textContent).toContain('anthropic');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('shares one reader per account across duplicate model and favorite rows', () => {
    reads.accounts['account-b'] = snapshot(100);
    const { container } = render(
      <ModelSourceUsageProvider
        providers={[provider('account-a'), provider('account-b')]}
        scope={local}
      >
        {details()}
        {details()}
        {details('account-b')}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getAllByText(quotaText('5天 42%'))).toHaveLength(2);
    expect(screen.getByText(quotaText('2小时 0%'))).toBeTruthy();
    expect(screen.queryByText(/2小时 78%/)).toBeNull();
    expect(container.textContent).not.toContain('/');
    expect(container.querySelector('[data-model-source-details]')?.getAttribute('title')).toBe(
      'account-a · Pro · 2小时 · 剩余 78% · 5天 · 剩余 42%',
    );
    expect(
      reads.codex.mock.calls.filter(([enabled, id]) => enabled && id === 'account-a'),
    ).toHaveLength(1);
    expect(container.querySelector('svg, [role="progressbar"]')).toBeNull();
    expect(container.textContent).not.toMatch(/5 小时|本周|剩余/);
    for (const line of container.querySelectorAll('[data-model-source-details]')) {
      expect(line.className).toContain('whitespace-nowrap');
      expect(line.querySelector('span')?.className).toContain('truncate');
    }
  });
  it.each([70, 71, 89, 90, 98, 99.6, 100])('warns only on the percentage at %s percent used and keeps exhausted 0% neutral gray', (used) => {
    reads.accounts['account-a'] = {
      ...snapshot(22),
      rateLimits: {
        primary: { usedPercent: 22, windowMinutes: 300, resetsAt: now / 1000 + 7200 },
        secondary: { usedPercent: used, windowMinutes: 10080, resetsAt: now / 1000 + 5 * 86400 },
      },
    };
    render(
      <ModelSourceUsageProvider providers={[provider('account-a')]} scope={local}>
        {details()}
      </ModelSourceUsageProvider>,
    );
    const remaining = Math.round(100 - used);
    const percentage = screen.getByText(`${remaining}%`);
    expect(percentage.className).toBe(
      remaining <= 0
        ? 'text-[var(--text-tertiary)]'
        : used >= 90
          ? 'text-[var(--quota-bar-crit)]'
          : used >= 70
            ? 'text-[var(--quota-bar-warn)]'
            : '',
    );
    expect(percentage.parentElement?.className).toBe('');
    expect(percentage.parentElement?.textContent).toBe(`5天 ${remaining}%`);
  });
  it('shows only the source when the directory may not show account usage', () => {
    render(
      <ModelSourceUsageProvider providers={[provider('account-a')]} scope={null}>
        {details()}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText('account-a')).toBeTruthy();
    expect(reads.codex).not.toHaveBeenCalled();
    expect(reads.web).not.toHaveBeenCalled();
    expect(reads.remoteCodex).not.toHaveBeenCalled();
  });
  it('reads a remote directory from the device mirror, never this desktop', () => {
    const bucket = (limitId: string, used: number, limitName?: string) => ({
      limitId,
      limitName,
      planType: 'plus',
      primary: { usedPercent: used, windowMinutes: 300, resetsAt: now / 1000 + 7200 },
    });
    reads.remoteCodex.mockImplementation((deviceId: string | null, id: string) =>
      deviceId === 'device-1' && id === 'account-a'
        ? {
            ...bucket('codex_other', 5),
            webSnapshot: {
              source: 'openai-web',
              primary: { usedPercent: 61, resetsAt: now / 1000 + 3600 },
            },
            appServerBuckets: {
              codex: bucket('codex', 40),
              spark: bucket('spark', 90, 'GPT-5.3-Codex-Spark'),
            },
          }
        : null,
    );
    reads.remoteClaude.mockImplementation((deviceId: string | null) =>
      deviceId ? { subscriptionType: 'pro', fiveHour: { utilization: 25 } } : null,
    );
    render(
      <ModelSourceUsageProvider
        providers={[provider('account-a'), provider('claude', 'claude')]}
        scope={{ deviceId: 'device-1' }}
      >
        {details()}
        {details('account-a', 'gpt-5.3-codex-spark')}
        {details('account-a', 'chatgpt/gpt-5.6')}
        {details('claude', 'claude-opus-5')}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText(quotaText('2小时 60%'))).toBeTruthy();
    expect(screen.getByText(quotaText('2小时 10%'))).toBeTruthy();
    expect(screen.getByText(quotaText('1小时 39%'))).toBeTruthy();
    expect(screen.getByText('claude · Pro')).toBeTruthy();
    expect(screen.getAllByText('account-a · Plus')).toHaveLength(2);
    expect(reads.remoteCodex).toHaveBeenCalledWith('device-1', 'account-a', { live: true, web: true });
    expect(reads.codex.mock.calls.some(([enabled]) => enabled)).toBe(false);
    expect(reads.web.mock.calls.some(([, vendor]) => vendor === 'codex')).toBe(false);
    expect(reads.claude.mock.calls.some(([enabled]) => enabled)).toBe(false);
    expect(reads.xai.mock.calls.some(([enabled]) => enabled)).toBe(false);
  });
  it('does not borrow a native subscription for API or reconnect-required connections', () => {
    const api = { ...provider('account-a'), auth: { method: 'apiKey' as const } };
    const reconnect = {
      ...provider('account-b', 'claude'),
      subscriptionAccount: { source: 'oauth' as const, reconnectRequired: true },
    };
    render(
      <ModelSourceUsageProvider providers={[api, reconnect]} scope={local}>
        {details()}
        {details('account-b')}
      </ModelSourceUsageProvider>,
    );
    expect(reads.codex).not.toHaveBeenCalled();
    expect(reads.claude).not.toHaveBeenCalled();
  });
  it('uses the generic Codex bucket for the matching model, not the latest promotional bucket', () => {
    const data = reads.accounts['account-a']!;
    data.rateLimitsByLimitId = {
      codex: data.rateLimits,
      promo: {
        limitId: 'promo',
        primary: { usedPercent: 99, windowMinutes: 300, resetsAt: now / 1000 + 7200 },
      },
    };
    data.rateLimits = data.rateLimitsByLimitId.promo!;
    render(
      <ModelSourceUsageProvider providers={[provider('account-a')]} scope={local}>
        {details()}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText(quotaText('5天 42%'))).toBeTruthy();
    expect(screen.queryByText(/1%/)).toBeNull();
  });
  it('never falls back to Codex CLI quota for a ChatGPT bridge model', () => {
    const { rerender } = render(
      <ModelSourceUsageProvider providers={[provider('account-a')]} scope={local}>
        {details('account-a', 'chatgpt/gpt-5.6')}
      </ModelSourceUsageProvider>,
    );
    expect(screen.queryByText(quotaText('2小时 78%'))).toBeNull();
    expect(screen.getByText('account-a')).toBeTruthy();
    expect(screen.queryByText('account-a · Pro')).toBeNull();
    reads.webSnapshot = { primary: { usedPercent: 61, resetsAt: now / 1000 + 3600 } };
    rerender(
      <ModelSourceUsageProvider providers={[provider('account-a')]} scope={local}>
        {details('account-a', 'chatgpt/gpt-5.6')}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText(quotaText('1小时 39%'))).toBeTruthy();
    expect(screen.queryByText('account-a · Pro')).toBeNull();
  });
  it('uses Claude model-scoped weekly quota and keeps unknown reset times honest', () => {
    reads.claudeSnapshot = {
      subscriptionType: 'max',
      fiveHour: { utilization: 95 },
      sevenDay: { utilization: 50, resetsAt: now / 1000 + 86400 },
      scoped: [
        {
          modelDisplayName: 'Opus',
          modelId: 'claude-opus-5',
          utilization: 80,
          resetsAt: now / 1000 + 2 * 86400,
        },
      ],
    };
    const { container, rerender } = render(
      <ModelSourceUsageProvider providers={[provider('claude', 'claude')]} scope={local}>
        {details('claude', 'claude-opus-5')}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText('claude · Max')).toBeTruthy();
    expect(screen.getByText(quotaText('2天 20%'))).toBeTruthy();
    expect(container.querySelector('[data-model-source-details]')?.getAttribute('title')).toBe(
      'claude · Max · 剩余 5% · 2天 · 剩余 20%',
    );
    reads.claudeSnapshot = { ...reads.claudeSnapshot, fiveHour: { utilization: 100 } };
    rerender(
      <ModelSourceUsageProvider providers={[provider('claude', 'claude')]} scope={local}>
        {details('claude', 'claude-opus-5')}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText(quotaText('— 0%'))).toBeTruthy();
  });
  it('caps countdowns at the window length right after a reset, except xAI', () => {
    reads.accounts['account-a'] = {
      ...snapshot(0),
      rateLimits: {
        primary: { usedPercent: 100, windowMinutes: 300, resetsAt: now / 1000 + 5 * 3600 + 30 },
        secondary: { usedPercent: 0, windowMinutes: 10080, resetsAt: now / 1000 + 7 * 86400 + 30 },
      },
    };
    reads.claudeSnapshot = {
      subscriptionType: 'max',
      fiveHour: { utilization: 0, resetsAt: now / 1000 + 5 * 3600 + 30 },
      sevenDay: { utilization: 0, resetsAt: now / 1000 + 7 * 86400 + 30 },
    };
    reads.xaiSnapshot = {
      planLabel: 'SuperGrok',
      creditUsagePercent: 0,
      resetsAt: now / 1000 + 25 * 86400,
      updatedAt: now,
    };
    render(
      <ModelSourceUsageProvider
        providers={[provider('account-a'), provider('claude', 'claude'), provider('xai', 'xai')]}
        scope={local}
      >
        {details()}
        {details('claude', 'claude-opus-5')}
        {details('xai', 'grok-4')}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText(quotaText('5小时 0%'))).toBeTruthy();
    expect(screen.getByText(quotaText('7天 100%'))).toBeTruthy();
    expect(screen.getByText(quotaText('25天 100%'))).toBeTruthy();
    expect(screen.queryByText(/8天|6小时/)).toBeNull();
  });
  it('shows current xAI weekly quota and hides stale values', () => {
    reads.xaiSnapshot = {
      planLabel: 'SuperGrok',
      creditUsagePercent: 36,
      resetsAt: now / 1000 + 86400,
      updatedAt: now,
    };
    const view = () => (
      <ModelSourceUsageProvider providers={[provider('xai', 'xai')]} scope={local}>
        {details('xai', 'grok-4')}
      </ModelSourceUsageProvider>
    );
    const { rerender } = render(view());
    expect(screen.getByText('xai · SuperGrok')).toBeTruthy();
    expect(screen.getByText(quotaText('1天 64%'))).toBeTruthy();
    reads.xaiSnapshot = { ...reads.xaiSnapshot, updatedAt: now - 10 * 86400000 };
    rerender(view());
    expect(screen.queryByText(quotaText('1天 64%'))).toBeNull();
  });

  it.each([en, zhCN, zhTW, ja, ko])(
    'constrains two localized pending windows and retains the full title',
    (locale) => {
      reads.pendingLabel = locale.quotaCard.resetPending;
      reads.accounts['account-a']!.rateLimits.primary!.resetsAt = now / 1000;
      reads.accounts['account-a']!.rateLimits.secondary!.resetsAt = now / 1000;
      const { container } = render(
        <ModelSourceUsageProvider providers={[provider('account-a')]} scope={local}>
          {details()}
        </ModelSourceUsageProvider>,
      );
      const line = container.querySelector('[data-model-source-details]')!;
      expect(screen.getAllByText(reads.pendingLabel)).toHaveLength(1);
      expect(line.getAttribute('title')).toBe(
        `account-a · Pro · ${reads.pendingLabel} · ${reads.pendingLabel}`,
      );
      const quota = line.lastElementChild!;
      expect(quota.className).toContain('max-w-[70%]');
      expect(quota.className).toContain('min-w-0');
      expect(quota.className).toContain('truncate');
      expect(quota.className).not.toContain('shrink-0');
    },
  );

  it('replaces an expired period with reset pending, never inferred full quota', () => {
    reads.accounts['account-a']!.rateLimits.primary!.resetsAt = now / 1000 + 1;
    reads.accounts['account-a']!.rateLimits.secondary = null;
    render(
      <ModelSourceUsageProvider providers={[provider('account-a')]} scope={local}>
        {details()}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText(quotaText('1秒 78%'))).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText(reads.pendingLabel)).toBeTruthy();
    expect(screen.queryByText(/100%/)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(10 * 60 * 1000);
    });
    expect(screen.queryByText(reads.pendingLabel)).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.queryByText('78%')).toBeNull();
  });

  it('keeps a live window at 0% used over a later window awaiting reset', () => {
    reads.accounts['account-a'] = snapshot(0);
    reads.accounts['account-a'].rateLimits.secondary!.resetsAt = now / 1000;
    render(
      <ModelSourceUsageProvider providers={[provider('account-a')]} scope={local}>
        {details()}
      </ModelSourceUsageProvider>,
    );
    expect(screen.getByText(quotaText('2小时 100%'))).toBeTruthy();
    expect(screen.queryByText(reads.pendingLabel)).toBeNull();
  });
});

it('shows Kimi remaining quota on its own model source without borrowing Codex usage', async () => {
  const kimi = { ...provider('kimi-custom'), auth: { method: 'apiKey' }, routing: { pi: { upstream: 'https://api.kimi.com/coding/v1' } } } as ProviderView;
  const fetchUsage = vi.fn().mockResolvedValue({ status: 'ready', stale: false, snapshot: { kind: 'kimi-coding-quota', fetchedAt: now, windows: [{ id: 'limit_5h', usedPercent: 23, resetsAt: now + 7200000 }] } });
  Object.assign(window, { electronAPI: { maker: { fetchProviderAccountUsage: fetchUsage, onProvidersChanged: () => () => {} } } });
  const view = render(<ModelSourceUsageProvider providers={[kimi]} scope={local}>{details('kimi-custom', 'kimi-code')}</ModelSourceUsageProvider>);
  await act(async () => {});
  expect(screen.getByText(quotaText('2小时 77%'))).toBeTruthy();
  expect(view.container.textContent).not.toContain('Pro');
  expect(fetchUsage).toHaveBeenCalledTimes(1);
  expect(reads.codex.mock.calls.some(([enabled]) => enabled)).toBe(false);
});

describe('model source for an existing task on a subscription account pool', () => {
  let taskSequence = 0;
  const bound = {
    providerId: 'anthropic',
    state: 'bound',
    account: {
      isDefault: false, number: 2, identity: 'b@example.test', plan: 'max', paused: false, status: 'ready',
      usage: { claude: { sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 } } },
    },
  };
  const unconfigured = { providerId: 'anthropic', configured: false, accounts: [] };
  function mount(deviceId: string | null, reply: () => Promise<unknown>, readable = true, pool: unknown = unconfigured) {
    const taskId = `account-display-task-${++taskSequence}`;
    const sessionAccount = vi.fn(reply);
    const command = vi.fn(async () => pool);
    const invoke = vi.fn(async (_device: string, channel: string, args: { action?: string }[]) => {
      if (channel !== 'maker:subscription-accounts') throw new Error('TEMPORARILY_BUSY');
      return args[0]?.action === 'session' ? reply() : unconfigured;
    });
    Object.assign(window, { electronAPI: {
      subscriptionAccounts: { sessionAccount, command, onChanged: () => () => {} },
      deviceLink: { invoke, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {} },
    } });
    const tree = () => (
      <SessionSubscriptionAccountProvider providerId="anthropic" deviceId={deviceId} sessionId={taskId} nativeSessionId="sdk-1">
        <ModelSourceUsageProvider providers={[provider('anthropic', 'claude')]} scope={readable ? { deviceId } : null}>
          <ModelSourceDetails providerId="anthropic" label="Claude" accountIdentity="a@example.test" modelId="claude-sonnet" />
        </ModelSourceUsageProvider>
      </SessionSubscriptionAccountProvider>
    );
    const view = render(tree());
    return { view, sessionAccount, invoke, taskId, rerender: () => view.rerender(tree()) };
  }
  beforeEach(() => {
    reads.claudeSnapshot = { subscriptionType: 'pro', sevenDay: { utilization: 93 } };
    reads.remoteClaude.mockReturnValue({ subscriptionType: 'pro', sevenDay: { utilization: 93 } });
  });

  it.each([null, 'group-member'])('names the pinned account and reads only its quota (device %s)', async (deviceId) => {
    const { view, sessionAccount, invoke, taskId } = mount(deviceId, async () => bound);
    expect(view.container.textContent).not.toMatch(/a@example|7%/);
    await act(async () => {});
    expect(view.container.textContent).toContain('b@example.test · Max');
    expect(view.container.textContent).toContain('80%');
    expect(view.container.textContent).not.toMatch(/a@example|Pro|7%/);
    expect(reads.claude).not.toHaveBeenCalledWith(true, 'anthropic');
    expect(reads.remoteClaude).not.toHaveBeenCalledWith('group-member', 'anthropic');
    const query = { action: 'session', providerId: 'anthropic', sessionId: taskId, nativeSessionId: 'sdk-1' };
    if (deviceId) expect(invoke).toHaveBeenCalledWith(deviceId, 'maker:subscription-accounts', [query]);
    else expect(sessionAccount).toHaveBeenCalledWith(query);
  });

  it('shows a task that has not run the same pool preview as a new task', async () => {
    const member = (id: string, used: number) => ({ id, identity: `${id}@example.test`, plan: 'max', paused: false,
      status: 'ready', running: 0, limit: 4, weight: 1, directory: '',
      usage: { claude: { sevenDay: { utilization: used, resetsAt: now / 1000 + 86400 } } } });
    const pool = { providerId: 'anthropic', configured: true, strategy: 'rotate', accounts: [member('b', 20), member('c', 60)] };
    const { view } = mount(null, async () => ({ providerId: 'anthropic', state: 'unassigned' }), true, pool);
    await act(async () => {});
    expect(view.container.textContent).toBe('Claude');
    const title = view.container.querySelector('[data-model-source-details]')?.getAttribute('title') ?? '';
    expect(title).toContain('b@example.test');
    expect(title).toContain('c@example.test');
    expect(title).not.toContain('a@example.test');
  });

  it('keeps the task account out of an unreadable model-source scope', async () => {
    const { view } = mount(null, async () => bound, false);
    await act(async () => {});
    expect(view.container.textContent).not.toMatch(/b@example|80%/);
  });

  it('keeps the original account reader for an explicitly unconfigured pool', async () => {
    const { view } = mount(null, async () => ({ providerId: 'anthropic', state: 'legacy' }));
    await act(async () => {});
    expect(view.container.textContent).toContain('a@example.test · Pro');
    expect(view.container.textContent).toContain('7%');
  });

  it.each([null, 'busy-executor'])('hides the default account after a failed read and retries (device %s)', async (deviceId) => {
    let failing = true;
    const { view } = mount(deviceId, async () => {
      if (failing) throw new Error('TEMPORARILY_BUSY');
      return bound;
    });
    await act(async () => {});
    expect(view.container.textContent).not.toMatch(/a@example|7%|80%/);
    failing = false;
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(view.container.textContent).toContain('b@example.test · Max');
    expect(view.container.textContent).toContain('80%');
  });

  it('recovers the task account after a same-owner generation change', async () => {
    let reply = bound;
    const { view, rerender } = mount(null, async () => reply);
    await act(async () => {});
    expect(view.container.textContent).toContain('b@example.test');
    reply = { ...bound, account: { ...bound.account, identity: 'renewed@example.test',
      usage: { claude: { sevenDay: { utilization: 50, resetsAt: now / 1000 + 86400 } } } } };
    reads.ownerGeneration = 1;
    setDataOwnerGeneration(null, 1);
    rerender();
    await act(async () => {});
    expect(view.container.textContent).toContain('renewed@example.test');
    expect(view.container.textContent).toContain('50%');
    expect(view.container.textContent).not.toMatch(/b@example|80%/);
  });
});

describe('synthetic source-route providers never query per-provider usage or pool channels', () => {
  it.each([null, 'remote-peer'] as const)(
    'skips per-provider codex/account/pool/plan reads for sroute: entries (device %s)',
    async (deviceId) => {
      const legacyCodex: ProviderView = {
        ...provider('openai-11223344', 'codex'),
        agents: ['codex'],
        subscriptionAccountPool: 'openai',
        models: { codex: [{ id: 'gpt-6-luna', name: 'GPT-6-LUNA', efforts: [] }] },
      } as unknown as ProviderView;
      const createdSub: ProviderView = {
        ...provider('openai-sub-a1b2c3d4', 'codex'),
        source: 'builtin',
        agents: ['codex'],
        auth: { method: 'oauth' },
        subscriptionPool: 'openai',
        models: { codex: [{ id: 'gpt-6-luna', name: 'GPT-6-LUNA', efforts: [] }] },
      } as unknown as ProviderView;
      const stepPlan: ProviderView = {
        ...provider('stepfun-plan'),
        auth: { method: 'apiKey' },
        agents: ['pi'],
        routing: { pi: { upstream: 'https://api.stepfun.com/step_plan', authStrategy: 'api-key-header' } },
        access: { kind: 'api' },
        models: { pi: [{ id: 'step-5', name: 'Step 5', efforts: [] }] },
      } as unknown as ProviderView;
      const merged = withSourceRouteProviders([legacyCodex, createdSub, stepPlan], {
        sourceRoutes: [
          {
            id: 'auto:openai',
            name: 'OpenAI',
            strategy: 'expiring',
            auto: true,
            sources: [{ providerId: legacyCodex.id }, { providerId: createdSub.id }],
          },
          {
            id: 'auto:openai-pool',
            name: 'OpenAI Pool',
            strategy: 'expiring',
            auto: true,
            sources: [{ providerId: createdSub.id }],
          },
          {
            id: 'auto:stepfun',
            name: 'StepFun',
            strategy: 'expiring',
            auto: true,
            sources: [{ providerId: stepPlan.id }],
          },
        ],
        routes: [
          {
            id: 'src:luna',
            name: 'GPT-6-LUNA',
            strategy: 'expiring',
            parent: { id: 'auto:openai', name: 'OpenAI' },
            candidates: [{ agentKind: 'codex', providerId: legacyCodex.id, model: 'gpt-6-luna' }],
          },
          {
            id: 'src:pool',
            name: 'GPT-6-LUNA',
            strategy: 'expiring',
            parent: { id: 'auto:openai-pool', name: 'OpenAI Pool' },
            candidates: [{ agentKind: 'codex', providerId: createdSub.id, model: 'gpt-6-luna' }],
          },
          {
            id: 'src:step',
            name: 'Step 5',
            strategy: 'expiring',
            parent: { id: 'auto:stepfun', name: 'StepFun' },
            candidates: [{ agentKind: 'pi', providerId: stepPlan.id, model: 'step-5' }],
          },
        ],
      });
      const virtualOnly = merged.providers.filter((item) => item.id.startsWith('sroute:'));
      expect(virtualOnly.map((item) => item.id)).toEqual([
        'sroute:auto:openai',
        'sroute:auto:openai-pool',
        'sroute:auto:stepfun',
      ]);

      const command = vi.fn(async () => ({ providerId: 'openai', configured: false, accounts: [] }));
      const invoke = vi.fn(async () => ({ providerId: 'openai', configured: false, accounts: [] }));
      const fetchProviderAccountUsage = vi.fn(async () => ({ status: 'unavailable', error: 'unsupported' }));
      vi.stubGlobal('electronAPI', {
        subscriptionAccounts: { command, onChanged: () => () => {} },
        deviceLink: { invoke, onRemotePush: () => () => {} },
        maker: { fetchProviderAccountUsage, onProvidersChanged: () => () => {} },
      });
      try {
        render(
          <ModelSourceUsageProvider providers={virtualOnly} scope={{ deviceId }}>
            <ModelSourceDetails providerId="sroute:auto:openai" label="OpenAI · 智能路由" modelId="gpt-6-luna" />
          </ModelSourceUsageProvider>,
        );
        await act(async () => {});
        expect(reads.codex).not.toHaveBeenCalledWith(true, expect.stringMatching(/^sroute:/));
        expect(reads.web).not.toHaveBeenCalledWith(
          undefined,
          'codex',
          expect.anything(),
          expect.anything(),
          expect.stringMatching(/^sroute:/),
        );
        expect(reads.remoteCodex).not.toHaveBeenCalledWith(
          deviceId ?? expect.anything(),
          expect.stringMatching(/^sroute:/),
          expect.anything(),
        );
        expect(command).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalled();
        expect(fetchProviderAccountUsage).not.toHaveBeenCalled();
      } finally {
        cleanup();
        vi.unstubAllGlobals();
      }
    },
  );
});

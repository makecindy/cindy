// @vitest-environment jsdom

import { act, cleanup, fireEvent, render as renderUI, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReactElement } from 'react';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

function render(ui: ReactElement) {
  return renderUI(ui, { wrapper: ConfirmDialogProvider });
}

import type { ClaudeSubscriptionUsageSnapshot } from '../../../../shared/claudeSubscriptionUsage';
import type { SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import type { ProviderView } from '@cindy/model-providers';

type TestProvider = Pick<ProviderView, 'id' | 'openAiAccount' | 'subscriptionAccount'> & {
  name?: string;
} & Partial<Pick<ProviderView, 'agents' | 'models' | 'routing' | 'connected' | 'suspended' | 'source' | 'subscriptionPool' | 'subscriptionAccountPool'>> & {
  auth?: { method?: string; native?: string };
};

const mocks = vi.hoisted(() => ({
  codexAuthInjection: null as string | null,
  localProviders: [] as TestProvider[],
  deviceProviders: [] as TestProvider[],
  localProvidersLoading: false,
  deviceProvidersLoading: false,
  deviceProvidersError: null as string | null,
  remoteProviderIds: [] as Array<string | undefined>,
  localClaudeSnapshot: null as ClaudeSubscriptionUsageSnapshot | null,
  localClaudeReadEnabled: [] as boolean[],
  localClaudeRoute: null as 'gateway' | 'subscription' | null,
  localCodexReadKinds: [] as Array<string | undefined>,
  localCodexLimitsEnabled: [] as boolean[],
  remoteClaudeSnapshot: null as ClaudeSubscriptionUsageSnapshot | null,
  remoteHookDeviceIds: [] as Array<string | null>,
  requestRemoteRefresh: vi.fn(),
  remoteRoute: null as 'gateway' | 'subscription' | null,
  remoteRouteDeviceIds: [] as Array<string | null>,
  remoteCodexPayload: null as Record<string, unknown> | null,
  remoteCodexDeviceIds: [] as Array<string | null>,
  remoteCodexLive: [] as boolean[],
  remoteCodexPoll: [] as (boolean | undefined)[],
  remoteCodexRefresh: vi.fn(),
  remoteClaudeQuota: null as Record<string, unknown> | null,
  remoteXaiSnapshot: null as Record<string, unknown> | null,
  openCodeUsageProviderIds: [] as Array<string | undefined>,
  openCodeUsageDeviceIds: [] as Array<string | null>,
  openCodeUsage: null as Record<string, unknown> | null,
  sessionUsage: {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: null,
  } as SessionUsageMoney,
  sessionTokens: null as number | null,
  displaySnapshot: {
    messages: [] as Array<Record<string, unknown>>,
  },
  openExternal: vi.fn(() => Promise.resolve()),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
    t: (key: string, options: Record<string, string | number> = {}) => {
      const templates: Record<string, string> = {
        'todaySpend.claude.weeklyLabel': '周限',
        'todaySpend.claude.modelWeeklyLabel': '{{model}} 周限',
        'todaySpend.claude.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.codex.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.codex.weekWindow': '周限',
        'todaySpend.codex.limitWindow': '限额',
        'todaySpend.codex.daysWindow': '{{days}}天',
        'todaySpend.xai.windowSegment': '{{label}} 剩余 {{remaining}}',
        'todaySpend.xai.weekWindow': '周限',
        'todaySpend.unit.day': '天',
        'todaySpend.unit.hour': '小时',
        'todaySpend.sessionCostLabel': '本任务 {{cost}}',
        'todaySpend.sessionEstimateLabel': '本任务估算费用 {{cost}}',
        'todaySpend.codex.sessionValueLabel': '本任务价值 {{cost}}',
        'todaySpend.codex.sessionTokensLine': '本任务已用 {{tokens}} token',
        'todaySpend.codex.noUsageLabel': '暂无用量',
        'menubar.detail.apiKey': 'API Key',
        'todaySpend.codex.openAiApiLabel': 'OpenAI API',
        'todaySpend.codex.noUsageDetail': '本任务尚未产生用量。',
        'todaySpend.codex.unavailableLabel': '用量暂不可用',
        'todaySpend.codex.unavailableDetail': '用量数据暂时不可用。',
        'todaySpend.dailyLimitLabel': '今日 {{spend}}/{{limit}}',
        'todaySpend.monthlyLimitLabel': '本月 {{spend}}/{{limit}}',
        'todaySpend.creditLabel': '额度 {{used}}/{{total}}',
        'quotaCard.fiveHourLabel': '5 小时',
        'quotaCard.weeklyLabel': '周限',
        'quotaCard.modelWeeklyLabel': '{{model}} 周限',
        'quotaCard.usedPercent': '已用 {{percent}}%',
        'quotaCard.waiting': '等待额度数据',
        'modelGroups.overview.balance.creditsLeft': '{{left}}% · {{credits}} credits',
        'modelGroups.overview.balance.creditsUnlimited': '{{left}}% · credits 不限',
      };
      return (templates[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) =>
        String(options[name] ?? ''),
      );
    },
  }),
}));

vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({
  providers: mocks.localProviders.map(provider => ({ agents: [], routing: {}, models: {}, connected: false, ...provider })),
  loading: mocks.localProvidersLoading, error: null,
}) }));
vi.mock('@/hooks/useDeviceProviders', () => ({ useDeviceProviders: () => ({
  providers: mocks.deviceProviders.map(provider => ({ agents: [], routing: {}, models: {}, connected: false, ...provider })),
  loading: mocks.deviceProvidersLoading, error: mocks.deviceProvidersError,
}) }));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ hasSavedKey: false, isReconciling: false }),
}));
vi.mock('@/hooks/useClaudeOAuthConnected', () => ({
  useClaudeOAuthConnected: () => null,
}));
vi.mock('@/hooks/useClaudeSessionRoute', () => ({
  useClaudeSessionRoute: () => mocks.localClaudeRoute,
}));
vi.mock('@/hooks/useSessionUsageMoney', () => ({
  useSessionUsageMoney: () => mocks.sessionUsage,
}));
vi.mock('@/hooks/useSessionTokens', () => ({ useSessionTokens: () => mocks.sessionTokens }));
vi.mock('@/hooks/useAccountUsage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useAccountUsage')>();
  return {
    ...actual,
    requestCodexAccountRefresh: vi.fn(),
    useAccountUsage: (_sessionId?: string, kind?: string) => {
      mocks.localCodexReadKinds.push(kind);
      return null;
    },
  };
});
vi.mock('@/hooks/useProviderAccountUsage', () => ({
  useProviderAccountUsage: (
    provider: { id: string } | undefined,
    _agent?: string,
    deviceId: string | null = null,
  ) => {
    mocks.openCodeUsageProviderIds.push(provider?.id);
    mocks.openCodeUsageDeviceIds.push(deviceId);
    return provider && mocks.openCodeUsage
      ? { supported: true, result: mocks.openCodeUsage, busy: false, refresh: vi.fn() }
      : { supported: false, result: null, busy: false, refresh: vi.fn() };
  },
}));
vi.mock('@/hooks/useClaudeAccountUsage', () => ({ useClaudeAccountUsage: () => null }));
vi.mock('@/hooks/useModelAccessCreditUsage', () => ({ useModelAccessCreditUsage: () => null }));
vi.mock('@/hooks/useClaudeSubscriptionUsage', () => ({
  requestClaudeSubscriptionRefresh: vi.fn(),
  useClaudeSubscriptionUsage: (enabled: boolean) => {
    mocks.localClaudeReadEnabled.push(enabled);
    return enabled ? mocks.localClaudeSnapshot : null;
  },
}));
vi.mock('@/hooks/useRemoteClaudeSubscriptionUsage', () => ({
  requestRemoteClaudeSubscriptionRefresh: mocks.requestRemoteRefresh,
  useRemoteClaudeSubscriptionUsage: (deviceId: string | null, providerId?: string) => {
    mocks.remoteProviderIds.push(providerId);
    mocks.remoteHookDeviceIds.push(deviceId);
    return deviceId ? mocks.remoteClaudeSnapshot : null;
  },
}));
vi.mock('@/hooks/useRemoteClaudeSessionRoute', () => ({
  useRemoteClaudeSessionRoute: (deviceId: string | null) => {
    mocks.remoteRouteDeviceIds.push(deviceId);
    return deviceId ? mocks.remoteRoute : null;
  },
}));
vi.mock('@/hooks/useRemoteDeviceUsage', async () => {
  const actual = await vi.importActual<typeof import('@/hooks/useRemoteDeviceUsage')>(
    '@/hooks/useRemoteDeviceUsage',
  );
  return {
    selectRemoteCodexAccountUsage: actual.selectRemoteCodexAccountUsage,
    requestRemoteCodexAccountRefresh: vi.fn(),
    requestRemoteXaiSubscriptionRefresh: vi.fn(),
    requestRemoteCodexLiveRefresh: mocks.remoteCodexRefresh,
    useRemoteCodexRefreshState: () => ({ failed: false, refreshing: false }),
    useRemoteCodexAccountUsage: (deviceId: string | null, _provider?: string, options?: { live?: boolean; poll?: boolean }) => {
      mocks.remoteCodexLive.push(options?.live === true);
      mocks.remoteCodexPoll.push(options?.poll);
      mocks.remoteCodexDeviceIds.push(deviceId);
      return deviceId ? mocks.remoteCodexPayload : null;
    },
    useRemoteClaudeAccountUsage: (deviceId: string | null) =>
      deviceId ? mocks.remoteClaudeQuota : null,
    useRemoteXaiSubscriptionUsage: (deviceId: string | null) =>
      deviceId ? mocks.remoteXaiSnapshot : null,
    useRemoteXaiRateLimit: () => null,
  };
});
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: mocks.codexAuthInjection }),
}));
vi.mock('@/hooks/useCodexRateLimits', () => ({
  useCodexRateLimits: (enabled: boolean) => {
    mocks.localCodexLimitsEnabled.push(enabled);
    return { snapshot: null, refresh: vi.fn() };
  },
}));
vi.mock('@/hooks/useXaiRateLimit', () => ({ useXaiRateLimit: () => null }));
vi.mock('@/components/chat/ChatDisplaySnapshotContext', () => ({
  useChatDisplaySnapshot: () => mocks.displaySnapshot,
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getSnapshot: () => mocks.displaySnapshot,
    hasClearedHistory: () => false,
    subscribe: () => () => undefined,
  },
}));

import { TodaySpendChip } from '../TodaySpendChip';
import { sessionSubscriptionPoolProvider, SessionSubscriptionAccountProvider } from '@/components/new-chat/SessionSubscriptionAccount';

function renderRemoteChip(providerId: string | null) {
  return render(
    <TodaySpendChip
      vendorKey="cc"
      providerId={providerId}
      modelId="claude-fable-5[1m]"
      sessionId="session-remote-1"
      deviceLinkDeviceId="device-abc"
    />,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.codexAuthInjection = null;
  mocks.localProviders = [];
  mocks.deviceProviders = [];
  mocks.localProvidersLoading = false;
  mocks.deviceProvidersLoading = false;
  mocks.deviceProvidersError = null;
  mocks.remoteProviderIds = [];
  mocks.localClaudeSnapshot = null;
  mocks.localClaudeReadEnabled = [];
  mocks.localClaudeRoute = null;
  mocks.localCodexReadKinds = [];
  mocks.localCodexLimitsEnabled = [];
  mocks.remoteClaudeSnapshot = null;
  mocks.remoteHookDeviceIds = [];
  mocks.remoteRoute = null;
  mocks.remoteRouteDeviceIds = [];
  mocks.remoteCodexPayload = null;
  mocks.remoteCodexDeviceIds = [];
  mocks.remoteCodexLive = [];
  mocks.remoteCodexPoll = [];
  mocks.remoteCodexRefresh.mockClear();
  mocks.remoteClaudeQuota = null;
  mocks.remoteXaiSnapshot = null;
  mocks.openCodeUsageProviderIds = [];
  mocks.openCodeUsageDeviceIds = [];
  mocks.openCodeUsage = null;
  mocks.sessionUsage = {
    actualMoney: null,
    estimatedValueMoney: null,
    totalMoney: null,
  };
  mocks.sessionTokens = null;
  mocks.displaySnapshot.messages = [];
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { openExternal: mocks.openExternal },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('TodaySpendChip device-link remote sessions', () => {
  it('显式 anthropic 远程会话用被控端镜像快照渲染订阅窗口段(与本机形态一致)', () => {
    mocks.remoteClaudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 12 },
      sevenDay: { utilization: 25 },
      scoped: [{ modelDisplayName: 'Fable', utilization: 34 }],
    };

    const { container } = renderRemoteChip('anthropic');

    expect(container.textContent).toContain('5h 剩余 88%');
    expect(container.textContent).toContain('Fable 周限 剩余 66%');
    expect(mocks.remoteHookDeviceIds).toContain('device-abc');
    expect(mocks.localClaudeReadEnabled.length).toBeGreaterThan(0);
    expect(mocks.localClaudeReadEnabled.every(enabled => !enabled)).toBe(true);
  });

  it('renders remote OpenCode Go rolling, weekly, and monthly meters independently', () => {
    mocks.deviceProviders = [{
      id: 'opencode-go',
      connected: true,
      suspended: false,
      auth: { method: 'apiKey' },
      routing: {},
      opencodeGoUsageAgents: ['codex'],
    } as unknown as TestProvider];
    mocks.openCodeUsage = {
      status: 'ready',
      stale: false,
      snapshot: {
        kind: 'opencode-go-quota',
        fetchedAt: Date.now(),
        windows: [
          { id: 'rolling', usedPercent: 10, limited: false, resetsAt: null },
          { id: 'weekly', usedPercent: 45, limited: false, resetsAt: null },
          { id: 'monthly', usedPercent: 65, limited: false, resetsAt: null },
        ],
      },
    };

    const { container } = render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="opencode-go"
        modelId="opencode-go/kimi-k2"
        sessionId="session-remote-opencode-go"
        deviceLinkDeviceId="device-opencode-go"
      />,
    );

    expect(mocks.openCodeUsageProviderIds).toContain('opencode-go');
    expect(mocks.openCodeUsageDeviceIds).toContain('device-opencode-go');
    expect(container.textContent).toContain('90%');
    expect(container.textContent).toContain('55%');
    expect(container.textContent).toContain('35%');
  });

  it('远程订阅会话悬停出额度卡,chip 不可点(看板属被控端账号)', () => {
    mocks.remoteClaudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 12 },
    };

    renderRemoteChip('anthropic');

    const trigger = screen.getByRole('button', { name: 'quotaCard.usageTitle' });
    expect(trigger.textContent).toContain('5h 剩余 88%');
    fireEvent.click(trigger);
    expect(mocks.openExternal).not.toHaveBeenCalled();

    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(300));
    const card = screen.getByTestId('quota-hover-card');
    expect(within(card).queryByRole('button')).toBeNull();
    expect(within(card).queryAllByRole('progressbar').length).toBeGreaterThan(0);
  });

  it('被控端镜像不可用(老被控端 / 断链)时降级回 ¥ 占位', () => {
    mocks.remoteClaudeSnapshot = null;

    const { container } = renderRemoteChip('anthropic');

    expect(container.textContent).not.toContain('剩余');
    expect(container.textContent).toMatch(/[¥$]/);
  });

  it('默认路由(providerId=null)且被控端无路由观察值时维持占位,不做本机启发式猜测', () => {
    mocks.localClaudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 12 },
    };
    mocks.remoteClaudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 34 },
    };
    mocks.remoteRoute = null;

    const { container } = renderRemoteChip(null);

    expect(container.textContent).not.toContain('剩余');
    expect(mocks.remoteHookDeviceIds.filter(Boolean)).toHaveLength(0);
    expect(mocks.remoteRouteDeviceIds).toContain('device-abc');
  });

  it('默认路由远程会话按被控端路由观察值解析形态(subscription → 订阅窗口段)', () => {
    mocks.remoteRoute = 'subscription';
    mocks.remoteClaudeSnapshot = {
      source: 'oauth-endpoint',
      fiveHour: { utilization: 12 },
    };

    const { container } = renderRemoteChip(null);

    expect(container.textContent).toContain('5h 剩余 88%');
  });

  it('默认路由远程会话路由观察值为 gateway 时按网关形态渲染被控端配额镜像', () => {
    mocks.remoteRoute = 'gateway';
    mocks.localProviders = [{ id: 'xd', name: 'Cindy AI · 个人' }];
    mocks.deviceProviders = [{ id: 'xd', name: 'Cindy AI · 心动' }];
    mocks.remoteClaudeQuota = {
      spend: 120,
      maxBudget: 3000,
      currency: 'CNY',
      todaySpend: 12,
    };

    const { container } = renderRemoteChip(null);

    expect(container.textContent).toContain('今日');
    expect(container.textContent).not.toContain('剩余 ');
    fireEvent.click(screen.getByRole('button', { name: 'quotaCard.usageTitle' }));
    expect(screen.getByText('Cindy AI · 心动')).toBeTruthy();
    expect(screen.queryByText('Cindy AI · 个人')).toBeNull();
  });

  it('远程 codex 会话按订阅形态渲染被控端账号窗口(组合 payload 选桶)', () => {
    mocks.localProviders = [
      {
        id: 'openai',
        auth: { native: 'codex' },
        openAiAccount: { source: 'oauth', identity: 'local@example.com' },
      },
    ];
    mocks.deviceProviders = [
      {
        id: 'openai',
        auth: { native: 'codex' },
        openAiAccount: { source: 'oauth', identity: 'remote@example.com' },
      },
    ];
    mocks.remoteCodexPayload = {
      source: 'codex-app-server',
      limitId: 'codex',
      primary: { usedPercent: 12, windowMinutes: 300 },
      secondary: { usedPercent: 34, windowMinutes: 10_080 },
      appServerBuckets: {
        codex: {
          source: 'codex-app-server',
          limitId: 'codex',
          primary: { usedPercent: 12, windowMinutes: 300 },
          secondary: { usedPercent: 34, windowMinutes: 10_080 },
        },
      },
      webSnapshot: null,
    };

    const { container } = render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="openai"
        modelId="gpt-5.6-sol"
        sessionId="session-remote-codex"
        deviceLinkDeviceId="device-abc"
      />,
    );

    expect(container.textContent).toContain('5h 剩余 88%');
    expect(container.textContent).toContain('7天 剩余 66%');
    expect(mocks.remoteCodexDeviceIds).toContain('device-abc');
    expect(mocks.localCodexReadKinds.length).toBeGreaterThan(0);
    expect(mocks.localCodexReadKinds).not.toContain('codex');
    expect(mocks.localCodexLimitsEnabled.length).toBeGreaterThan(0);
    expect(mocks.localCodexLimitsEnabled.every(enabled => !enabled)).toBe(true);
    fireEvent.mouseEnter(screen.getByRole('button'));
    act(() => vi.advanceTimersByTime(300));
    expect(mocks.remoteCodexLive).toContain(true);
    expect(mocks.remoteCodexPoll.every(value => value === false)).toBe(true);
    expect(mocks.remoteCodexRefresh).toHaveBeenCalledWith('device-abc', 'openai');
    expect(screen.getByText('remote@example.com')).toBeTruthy();
    expect(screen.queryByText('local@example.com')).toBeNull();
  });

  it('窗口刚重置时倒计时以窗口长度封顶,不显示「8天」', () => {
    const nowSec = Date.now() / 1000;
    const bucket = {
      source: 'codex-app-server',
      limitId: 'codex',
      primary: { usedPercent: 10, windowMinutes: 300, resetsAt: nowSec + 5 * 3600 + 30 },
      secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: nowSec + 7 * 86400 + 30 },
    };
    mocks.remoteCodexPayload = { ...bucket, appServerBuckets: { codex: bucket }, webSnapshot: null };

    const { container } = render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="openai"
        modelId="gpt-5.6-sol"
        sessionId="session-remote-codex-reset"
        deviceLinkDeviceId="device-abc"
      />,
    );

    expect(container.textContent).toContain('5小时 剩余 90%');
    expect(container.textContent).toContain('7天 剩余 80%');
    expect(container.textContent).not.toContain('8天');
  });

  it('xai 重置时间可能是非周账期,倒计时不按 7 天封顶', () => {
    mocks.remoteXaiSnapshot = {
      planLabel: 'SuperGrok',
      creditUsagePercent: 25,
      resetsAt: Date.now() / 1000 + 25 * 86400,
      updatedAt: Date.now(),
    };

    const { container } = render(
      <TodaySpendChip
        vendorKey="cc"
        providerId="xai"
        modelId="grok-4.6"
        sessionId="session-remote-xai-period"
        deviceLinkDeviceId="device-abc"
      />,
    );

    expect(container.textContent).toContain('25天 剩余 75%');
  });

  it('远程 codex 折扣模型(codex/)按网关形态渲染,不显示订阅窗口', () => {
    mocks.remoteCodexPayload = {
      source: 'codex-app-server',
      primary: { usedPercent: 12, windowMinutes: 300 },
    };
    mocks.remoteClaudeQuota = {
      spend: 8,
      maxBudget: 10_000,
      currency: 'CNY',
      todaySpend: 0.5,
    };

    const { container } = render(
      <TodaySpendChip
        vendorKey="codex"
        providerId={null}
        modelId="codex/gpt-5.5"
        sessionId="session-remote-codex-budget"
        deviceLinkDeviceId="device-abc"
      />,
    );

    expect(container.textContent).toContain('今日');
    expect(container.textContent).not.toContain('剩余 88%');
  });

  it('远程 xai 会话按周用量形态渲染被控端镜像', () => {
    mocks.remoteXaiSnapshot = {
      planLabel: 'SuperGrok',
      creditUsagePercent: 25,
      resetsAt: null,
      updatedAt: Date.now(),
    };

    const { container } = render(
      <TodaySpendChip
        vendorKey="cc"
        providerId="xai"
        modelId="grok-4.6"
        sessionId="session-remote-xai"
        deviceLinkDeviceId="device-abc"
      />,
    );

    expect(container.textContent).toContain('剩余 75%');
  });
});


describe('TodaySpendChip remote Agent account', () => {
  const agentSnapshot: ClaudeSubscriptionUsageSnapshot = {
    source: 'oauth-endpoint',
    fiveHour: { utilization: 12 },
    sevenDay: { utilization: 25 },
  };

  it('本机任务的 Agent 在另一台电脑:读那台的镜像,不读本机同名账号', () => {
    mocks.localClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 90 } };
    mocks.remoteClaudeSnapshot = agentSnapshot;

    const { container } = render(
      <TodaySpendChip
        vendorKey="cc"
        providerId="anthropic"
        modelId="claude-fable-5[1m]"
        sessionId="session-local-remote-agent"
        usageAccount={{ kind: 'device', deviceId: 'device-agent' }}
      />,
    );

    expect(container.textContent).toContain('5h 剩余 88%');
    expect(container.textContent).not.toContain('剩余 10%');
    expect(mocks.remoteHookDeviceIds).toContain('device-agent');
  });

  it('Agent 在另一台电脑用 Cindy 新建的 Claude 订阅供应商:显示任务绑定账号的额度', async () => {
    mocks.remoteClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 90 } };
    mocks.deviceProviders = [{
      id: 'anthropic-sub-0000abcd', source: 'builtin', connected: true,
      auth: { method: 'oauth' }, subscriptionPool: 'anthropic',
    }];
    const invoke = vi.fn().mockResolvedValue({
      providerId: 'anthropic', routeProviderId: 'anthropic-sub-0000abcd', state: 'bound',
      account: {
        isDefault: false, number: 1, identity: 'created@example.test', paused: false, status: 'ready',
        usage: { claude: { source: 'oauth-endpoint', fiveHour: { utilization: 30 } } },
      },
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal: mocks.openExternal,
        deviceLink: { invoke, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {} },
      },
    });

    const { container } = render(
      <SessionSubscriptionAccountProvider providerId="anthropic" routeProviderId="anthropic-sub-0000abcd"
        deviceId="device-agent" sessionId="session-created" nativeSessionId="sdk-created">
        <TodaySpendChip vendorKey="cc" providerId="anthropic-sub-0000abcd" modelId="claude-fable-5[1m]"
          sessionId="session-created" usageAccount={{ kind: 'device', deviceId: 'device-agent' }} />
      </SessionSubscriptionAccountProvider>,
    );
    await act(async () => {});

    expect(container.textContent).toContain('5h 剩余 70%');
    expect(container.textContent).not.toContain('剩余 10%');
    expect(invoke).toHaveBeenCalledWith('device-agent', 'maker:subscription-accounts', [expect.objectContaining({
      action: 'session', providerId: 'anthropic', routeProviderId: 'anthropic-sub-0000abcd',
    })]);
  });

  it('首次读取途中关闭设备控制:额度入口与读取失败时一致,不停在转圈', async () => {
    let onControl: (event: unknown) => void = () => {};
    let finish: (value: unknown) => void = () => {};
    const invoke = vi.fn().mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] timeout'));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal: mocks.openExternal,
        deviceLink: {
          invoke, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
          getState: async () => ({ disabledControlDeviceIds: [] }),
          onControlTargetChanged: (listener: typeof onControl) => { onControl = listener; return () => {}; },
        },
      },
    });
    const chip = (task: string) => (
      <SessionSubscriptionAccountProvider providerId="anthropic" routeProviderId="anthropic"
        deviceId="device-agent" sessionId={task} nativeSessionId={task}>
        <TodaySpendChip vendorKey="cc" providerId="anthropic" modelId="claude-fable-5[1m]"
          sessionId={task} usageAccount={{ kind: 'device', deviceId: 'device-agent' }} />
      </SessionSubscriptionAccountProvider>
    );
    const failed = render(chip('session-read-failed'));
    await act(async () => {});
    const expected = failed.container.innerHTML;
    expect(expected).not.toBe('');
    failed.unmount();

    invoke.mockReset().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const { container } = render(chip('session-read-interrupted'));
    await act(async () => {});
    act(() => onControl({ deviceId: 'device-agent', enabled: false, disabledControlDeviceIds: ['device-agent'] }));
    await act(async () => { finish({ providerId: 'anthropic', state: 'bound',
      account: { isDefault: false, number: 1, identity: 'late@example.test', paused: false, status: 'ready',
        usage: { claude: { source: 'oauth-endpoint', fiveHour: { utilization: 30 } } } } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });

    expect(invoke).toHaveBeenCalledOnce();
    expect(container.innerHTML).toBe(expected);
    expect(container.querySelector('.animate-spin, [aria-busy="true"], [role="progressbar"]')).toBeNull();
  });

  it('远程控制的任务把 Agent 放在第三台电脑:读第三台,不读被控电脑', () => {
    mocks.remoteClaudeSnapshot = agentSnapshot;

    const { container } = render(
      <TodaySpendChip
        vendorKey="cc"
        providerId="anthropic"
        modelId="claude-fable-5[1m]"
        sessionId="session-controlled-remote-agent"
        deviceLinkDeviceId="device-abc"
        usageAccount={{ kind: 'device', deviceId: 'device-agent' }}
      />,
    );

    expect(container.textContent).toContain('5h 剩余 88%');
    expect(mocks.remoteHookDeviceIds.filter(Boolean)).toEqual(
      expect.arrayContaining(['device-agent']),
    );
    expect(mocks.remoteHookDeviceIds).not.toContain('device-abc');
  });

  it('远程 Agent 的 codex 账号同样读那台', () => {
    mocks.remoteCodexPayload = {
      source: 'codex-app-server',
      limitId: 'codex',
      primary: { usedPercent: 12, windowMinutes: 300 },
      appServerBuckets: {
        codex: {
          source: 'codex-app-server',
          limitId: 'codex',
          primary: { usedPercent: 12, windowMinutes: 300 },
        },
      },
      webSnapshot: null,
    };

    const { container } = render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="openai"
        modelId="gpt-5.6-sol"
        sessionId="session-remote-agent-codex"
        usageAccount={{ kind: 'device', deviceId: 'device-agent' }}
      />,
    );

    expect(container.textContent).toContain('剩余 88%');
    expect(mocks.remoteCodexDeviceIds).toContain('device-agent');
  });

  it('远程控制的任务把 Agent 放在本机:读本机账号', () => {
    mocks.localProviders = [{ id: 'anthropic', auth: { native: 'claude' } }];
    mocks.localClaudeSnapshot = agentSnapshot;
    mocks.remoteClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 90 } };

    const { container } = render(
      <TodaySpendChip
        vendorKey="cc"
        providerId="anthropic"
        modelId="claude-fable-5[1m]"
        sessionId="session-controlled-agent-here"
        deviceLinkDeviceId="device-abc"
        usageAccount={{ kind: 'local' }}
      />,
    );

    expect(container.textContent).toContain('5h 剩余 88%');
    expect(mocks.remoteHookDeviceIds.filter(Boolean)).toHaveLength(0);
  });

  it('读不到那份账号(分享来的供应商等):只显示任务价值,不等数据、不拿别的账号凑数', () => {
    mocks.localClaudeSnapshot = agentSnapshot;
    mocks.remoteClaudeSnapshot = agentSnapshot;

    const { container } = render(
      <TodaySpendChip
        vendorKey="cc"
        providerId="anthropic"
        modelId="claude-fable-5[1m]"
        sessionId="session-shared-provider"
        usageAccount={{ kind: 'unreadable' }}
      />,
    );

    expect(container.textContent).not.toContain('剩余');
    expect(mocks.remoteHookDeviceIds.filter(Boolean)).toHaveLength(0);
    const trigger = screen.getByRole('button', { name: 'quotaCard.usageTitle' });
    fireEvent.mouseEnter(trigger);
    act(() => vi.advanceTimersByTime(300));
    const card = screen.getByTestId('quota-hover-card');
    expect(card.textContent).not.toContain('等待额度数据');
    expect(within(card).queryAllByRole('progressbar')).toHaveLength(0);
  });
});

describe('existing UI with remote account data', () => {
  it('renders the same subscription label and classes for identical local and remote data', () => {
    const snapshot: ClaudeSubscriptionUsageSnapshot = {
      source: 'oauth-endpoint', fiveHour: { utilization: 12 }, sevenDay: { utilization: 25 },
    };
    mocks.localClaudeSnapshot = snapshot;
    mocks.remoteClaudeSnapshot = snapshot;
    const local = render(<TodaySpendChip vendorKey="cc" providerId="anthropic" modelId="claude-fable-5[1m]" />);
    const label = local.container.textContent;
    const className = local.container.querySelector('button')?.className;
    local.unmount();
    const remote = renderRemoteChip('anthropic');
    expect(remote.container.textContent).toBe(label);
    expect(remote.container.querySelector('button')?.className).toBe(className);
  });

  it.each(['cc', 'pi', 'codex'] as const)('reads the selected remote Claude account for %s', vendorKey => {
    mocks.deviceProviders = [{ id: 'second-account', auth: { native: 'claude' } }];
    mocks.localProviders = [{ id: 'second-account', auth: { native: 'xai' } }];
    mocks.remoteClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 12 } };
    const { container } = render(<TodaySpendChip vendorKey={vendorKey} providerId="second-account"
      modelId="claude-fable-5[1m]" deviceLinkDeviceId="device-abc" />);
    expect(container.textContent).toContain('5h 剩余 88%');
    expect(mocks.remoteProviderIds).toContain('second-account');
  });
});

describe('TodaySpendChip on a subscription account pool', () => {
  it('shows the saved Claude task account on a null route and hides quota after switching to unknown history', async () => {
    mocks.localClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 90 } };
    const sessionAccount = vi.fn(async ({ sessionId }: { sessionId: string }) => sessionId === 'claude-b'
      ? {
          providerId: 'anthropic', state: 'bound', account: {
            isDefault: false, number: 2, identity: 'second@example.test', paused: false, status: 'ready',
            usage: { claude: { fiveHour: { utilization: 30 } } },
          },
        }
      : { providerId: 'anthropic', state: 'legacy' });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      openExternal: mocks.openExternal,
      subscriptionAccounts: { sessionAccount, onChanged: () => () => {} },
    } });
    const view = (id: string) => (
      <SessionSubscriptionAccountProvider
        providerId={sessionSubscriptionPoolProvider('cc', null, null, undefined, false, {
          providers: [], catalogReady: false, probeLocalClaude: true,
        })}
        routeProviderId={null} deviceId={null} sessionId={id} nativeSessionId={id + '-native'}>
        <TodaySpendChip vendorKey="cc" providerId={null} modelId="claude-opus-5-5" sessionId={id} />
      </SessionSubscriptionAccountProvider>
    );
    const { container, rerender } = render(view('claude-b'));
    await act(async () => {});
    expect(container.textContent).toContain('剩余 70%');
    expect(sessionAccount).toHaveBeenCalledWith({
      action: 'session', providerId: 'anthropic', bindingOnly: true, sessionId: 'claude-b', nativeSessionId: 'claude-b-native',
    });
    fireEvent.mouseEnter(screen.getByTestId('task-usage-trigger'));
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByTestId('quota-hover-card').textContent).toContain('second@example.test');
    rerender(view('claude-unknown'));
    expect(container.textContent).not.toContain('70%');
    await act(async () => {});
    expect(container.textContent).not.toMatch(/70%|10%/);
    expect(mocks.localClaudeReadEnabled.every(enabled => !enabled)).toBe(true);
  });

  it.each([
    { label: 'keeps the login quota without a pool or with only the default account', state: 'legacy', shown: true },
    { label: 'hides the login quota for an unbound task in a larger pool', state: 'unassigned', shown: false },
  ])('$label', async ({ state, shown }) => {
    mocks.localClaudeRoute = 'subscription';
    mocks.localClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 90 } };
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      openExternal: mocks.openExternal,
      subscriptionAccounts: { sessionAccount: async () => ({ providerId: 'anthropic', state }), onChanged: () => () => {} },
    } });
    const { container } = render(
      <SessionSubscriptionAccountProvider providerId="anthropic" routeProviderId={null} deviceId={null}
        sessionId={'claude-' + state} nativeSessionId={'native-' + state}>
        <TodaySpendChip vendorKey="cc" providerId={null} modelId="claude-opus-5-5" sessionId={'claude-' + state} />
      </SessionSubscriptionAccountProvider>,
    );
    await act(async () => {});
    if (shown) expect(container.textContent).toContain('剩余 10%');
    else expect(container.textContent).not.toContain('10%');
    expect(mocks.localClaudeReadEnabled.at(-1)).toBe(shown);
  });

  it.each([
    [false, 'https://api.openai.com/v1', undefined, 'OpenAI API'],
    [false, 'https://proxy.example/v1', undefined, 'API Key'],
    [false, 'https://api.openai.com/v1', 'https://proxy.example/v1', 'API Key'],
    [false, 'https://proxy.example/v1', 'https://api.openai.com/v1', 'OpenAI API'],
    [true, 'https://api.openai.com/v1', undefined, '暂无用量'],
  ] as const)('identifies an explicit Codex API source by its endpoint (pool=%s, base=%s, override=%s)', (mixed, upstream, override, label) => {
    mocks.localProviders = [{ id: 'custom-api', connected: true, auth: { method: 'apiKey' },
      routing: { codex: { upstream, authStrategy: 'api-key-header' } },
      models: { codex: [{ id: 'custom-model', name: 'model', contextWindow: 200000, efforts: [], defaultEffort: null,
        ...(override ? { route: { baseUrl: override, wireProtocol: 'openai-responses' as const } } : {}) }] },
      ...(mixed ? { subscriptionAccountPool: 'openai' as const } : {}) }];
    const { container } = render(<TodaySpendChip vendorKey="codex" modelId="custom-model" providerId="custom-api" sessionId="explicit-api" />);
    expect(container.textContent).toBe(label);
  });

  it.each(['disabled', 'unknown-model', 'loading', 'oauth'] as const)('does not mark an unconfirmed official-looking route (%s)', state => {
    mocks.localProvidersLoading = state === 'loading';
    mocks.localProviders = [{ id: 'custom-api', connected: true, auth: { method: 'apiKey' },
      routing: { codex: { upstream: 'https://api.openai.com/v1',
        authStrategy: state === 'oauth' ? 'oauth-passthrough' : 'api-key-header',
        ...(state === 'disabled' ? { disabled: true } : {}) } },
      models: { codex: [{ id: 'custom-model', name: 'model', contextWindow: 200000, efforts: [], defaultEffort: null }] },
    }];
    const { container } = render(<TodaySpendChip vendorKey="codex" providerId="custom-api" sessionId="unknown-api"
      modelId={state === 'unknown-model' ? 'missing-model' : 'custom-model'} />);
    expect(container.textContent).toBe('暂无用量');
  });

  it.each([
    ['openai', null, 'apiKey', null, 'OpenAI API'],
    ['openai', null, 'apiKey', 500, 'OpenAI API本任务已用 500 token'],
    ['openai', null, 'apiKey', 500, 'OpenAI API本任务 $1.25', 1.25, 'actual-cost'],
    ['openai', null, 'apiKey', 500, 'OpenAI API本任务估算费用 $16.31', 16.31, 'value-estimate'],
    ['mixed-provider', 'peer', 'apiKey', null, 'OpenAI API'],
    ['mixed-provider', null, 'subscription', null, '5h 剩余 70%'],
    ['openai', null, undefined, null, '暂无用量'],
  ] as const)('renders %s on %s with member %s and %s tokens', async (route, deviceId, kind, tokens, label, amount?: number, moneyKind?: 'actual-cost' | 'value-estimate') => {
    mocks.sessionTokens = tokens;
    if (amount !== undefined && moneyKind) mocks.sessionUsage.totalMoney = { amount, currency: 'USD', kind: moneyKind, approximate: false };
    const sessionId = ['mixed', route, deviceId, kind, tokens, amount].join('-');
    const account = { isDefault: false, number: 2, paused: false, status: 'ready', kind,
      ...(kind === 'subscription' ? { usage: { codex: { buckets: { codex: {
        primary: { usedPercent: 30, windowMinutes: 300, resetsAt: null }, secondary: null,
      } } } } } : {}),
    };
    const sessionAccount = async () => ({ providerId: 'openai', routeProviderId: route, state: 'bound', account });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      subscriptionAccounts: { sessionAccount, onChanged: () => () => {} },
      deviceLink: { invoke: sessionAccount, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {} },
    } });
    const { container } = render(<SessionSubscriptionAccountProvider providerId="openai" routeProviderId={route}
      deviceId={deviceId} sessionId={sessionId} nativeSessionId={null}>
      <TodaySpendChip vendorKey="codex" providerId={route} sessionId={sessionId} deviceLinkDeviceId={deviceId ?? undefined} />
    </SessionSubscriptionAccountProvider>);
    await act(async () => {});
    expect(container.textContent).toBe(label);
  });

  it.each(['oauth-bearer', null, 'env-key', 'provider-oauth'])(
    'shows the bound second account independently of the default host (%s)', async injection => {
    mocks.codexAuthInjection = injection;
    const sessionAccount = vi.fn().mockResolvedValue({
      providerId: 'openai', state: 'bound', account: {
        isDefault: false, number: 2, identity: 'second@example.test', paused: false, status: 'ready',
        usage: { codex: { credits: null, buckets: { codex: {
          updatedAt: Date.now(), primary: { usedPercent: 30, windowMinutes: 300, resetsAt: null },
          secondary: null,
        } } } },
      },
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      openExternal: mocks.openExternal,
      subscriptionAccounts: { sessionAccount, onChanged: () => () => {} },
    } });
    const { container } = render(
      <SessionSubscriptionAccountProvider
        providerId={sessionSubscriptionPoolProvider('codex', null, null, undefined, true, { modelId: 'gpt-6.1-sol', providers: [], catalogReady: true })}
        routeProviderId={null} deviceId={null} sessionId="legacy-null-10111" nativeSessionId="native-10111">
        <TodaySpendChip vendorKey="codex" providerId={null} modelId="gpt-6.1-sol" sessionId="legacy-null-10111" />
      </SessionSubscriptionAccountProvider>,
    );
    await act(async () => {});
    expect(container.textContent).toContain('5h 剩余 70%');
    expect(sessionAccount).toHaveBeenCalledExactlyOnceWith({
      action: 'session', providerId: 'openai', sessionId: 'legacy-null-10111', nativeSessionId: 'native-10111',
    });
    fireEvent.mouseEnter(screen.getAllByRole('button')[0]);
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByTestId('quota-hover-card').textContent).toContain('second@example.test');
  });

  it.each([
    ['depleted', 100, '32000', false, false, null, '0% · 3.2万 credits'],
    ['routed', 100, '32000', false, false, 0, '0% · 3.2万 credits'],
    ['routed with remaining quota', 100, '32000', false, false, 20, '0% · 3.2万 credits'],
    ['unlimited', 100, null, true, false, null, '0% · credits 不限'],
    ['paused', 100, '32000', false, true, null, null],
    ['empty balance', 100, '0', false, false, 0, null],
    ['quota remaining', 60, '32000', false, false, null, null],
  ] as const)('shows credits only for an exhausted local account: %s', async (name, usedPercent, balance, unlimited, paused, routeRemaining, label) => {
    const sessionAccount = async () => ({
      providerId: 'openai', state: 'bound',
      account: {
        isDefault: false, number: 2, kind: 'subscription', paused, status: 'limited',
        usage: { codex: {
          buckets: { codex: {
            primary: { usedPercent, windowMinutes: 300, resetsAt: null }, secondary: null,
          } },
          credits: { balance, hasCredits: true, unlimited },
        } },
      },
    });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      subscriptionAccounts: { sessionAccount, onChanged: () => () => {} },
    } });
    const { container } = render(
      <SessionSubscriptionAccountProvider providerId="openai" deviceId={null} sessionId={name} nativeSessionId={null}>
        <TodaySpendChip vendorKey="codex" providerId="openai" modelId="gpt-6.1-sol" sessionId={name}
          mixedBalance={routeRemaining === null ? null : { name: 'OpenAI', left: routeRemaining, usageCard: null, resetSoon: [] }} />
      </SessionSubscriptionAccountProvider>,
    );
    await act(async () => {});
    const trigger = within(container).getByTestId('task-usage-trigger');
    if (label) {
      expect(within(trigger).getByText(label).className).toContain('text-[var(--quota-bar-warn)]');
      expect(trigger.querySelector('[class*="quota-bar-crit"]')).toBeNull();
    } else {
      expect(trigger.textContent).not.toContain('credits');
      if (usedPercent === 100) expect(trigger.querySelector('[class*="quota-bar-crit"]')).not.toBeNull();
    }
  });

  it.each([
    { name: 'explicit gateway', providerId: 'xd', injection: 'env-key', model: 'gpt-6.1-sol', remoteHostId: undefined },
    { name: 'provider OAuth source', providerId: 'custom-oauth', injection: 'provider-oauth', model: 'gpt-6.1-sol', remoteHostId: undefined },
    { name: 'gateway model', providerId: null, injection: 'oauth-bearer', model: 'codex/gpt-5.5', remoteHostId: undefined },
    { name: 'custom', providerId: 'custom', injection: 'oauth-bearer', model: 'gpt-6.1-sol', remoteHostId: undefined },
    { name: 'SSH', providerId: null, injection: 'oauth-bearer', model: 'gpt-6.1-sol', remoteHostId: 'ssh' },
  ])('does not expose the probed account to $name', async ({ providerId, injection, model, remoteHostId }) => {
    mocks.codexAuthInjection = injection;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      openExternal: mocks.openExternal,
      subscriptionAccounts: { sessionAccount: async () => ({
        providerId: 'openai', state: 'bound', account: {
          isDefault: false, number: 2, identity: 'private@example.test', paused: false, status: 'ready',
          usage: { codex: { credits: null, buckets: { codex: {
            primary: { usedPercent: 30, windowMinutes: 300, resetsAt: null }, secondary: null,
          } } } },
        },
      }), onChanged: () => () => {} },
    } });
    const { container } = render(<SessionSubscriptionAccountProvider providerId="openai" routeProviderId={null}
      deviceId={null} sessionId={'negative-' + injection + model} nativeSessionId="native-negative">
      <TodaySpendChip vendorKey="codex" providerId={providerId} modelId={model} remoteHostId={remoteHostId} />
    </SessionSubscriptionAccountProvider>);
    await act(async () => {});
    expect(container.textContent).not.toContain('70%');
    expect(container.textContent).not.toContain('private@example.test');
  });

  it.each(['legacy', 'unassigned', 'unavailable'] as const)(
    'does not classify an unknown null-route binding as OAuth (%s)', async state => {
      mocks.codexAuthInjection = 'env-key';
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
        openExternal: mocks.openExternal,
        subscriptionAccounts: { sessionAccount: async () => ({ providerId: 'openai', state }),
          onChanged: () => () => {} },
      } });
      const { container } = render(<SessionSubscriptionAccountProvider providerId="openai" routeProviderId={null}
        deviceId={null} sessionId={'unknown-' + state} nativeSessionId="native-unknown">
        <TodaySpendChip vendorKey="codex" providerId={null} modelId="gpt-6.1-sol" />
      </SessionSubscriptionAccountProvider>);
      await act(async () => {});
      expect(container.textContent).not.toContain('5h');
      expect(mocks.localCodexReadKinds.some(kind => kind === 'codex')).toBe(false);
    });

  it.each([
    { name: 'local custom', source: 'custom', deviceId: null, loading: false, error: null, shows: false },
    { name: 'local gateway', source: 'xd', deviceId: null, loading: false, error: null, shows: false },
    { name: 'remote custom', source: 'custom', deviceId: 'peer', loading: false, error: null, shows: false },
    { name: 'remote OpenAI', source: 'openai', deviceId: 'peer', loading: false, error: null, shows: true },
    { name: 'loading local catalog', source: 'openai', deviceId: null, loading: true, error: null, shows: false },
    { name: 'loading remote catalog', source: 'openai', deviceId: 'peer', loading: true, error: null, shows: false },
    { name: 'failed remote catalog', source: 'openai', deviceId: 'peer', loading: false, error: 'offline', shows: false },
  ])('review10111: preserves the effective source for $name', async ({ source, deviceId, loading, error, shows }) => {
    const provider = (id: string): TestProvider => ({ id, source: id === 'openai' || id === 'xd' ? 'builtin' : 'user',
      connected: true, agents: ['codex'], routing: { codex: { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' } },
      models: { codex: [{ id: 'custom-model', name: 'model', contextWindow: 200000, efforts: [], defaultEffort: null }] },
    });
    mocks.localProviders = [provider(deviceId ? (source === 'openai' ? 'custom' : 'openai') : source)];
    mocks.deviceProviders = [provider(source)];
    mocks.localProvidersLoading = !deviceId && loading;
    mocks.deviceProvidersLoading = !!deviceId && loading;
    mocks.deviceProvidersError = error;
    const reply = { providerId: 'openai', state: 'bound', account: {
      isDefault: false, number: 2, identity: 'bound@example.test', paused: false, status: 'ready',
      usage: { codex: { credits: null, buckets: { codex: {
        primary: { usedPercent: 30, windowMinutes: 300, resetsAt: null }, secondary: null,
      } } } },
    } };
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      openExternal: mocks.openExternal, deviceLink: { invoke: async () => reply, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {} },
      subscriptionAccounts: { sessionAccount: async () => reply, onChanged: () => () => {} },
    } });
    const { container } = render(<SessionSubscriptionAccountProvider providerId="openai" routeProviderId={null}
      deviceId={deviceId} sessionId={'source-' + source + deviceId + loading + error} nativeSessionId="source-native">
      <TodaySpendChip vendorKey="codex" providerId={null} modelId="custom-model[1m]"
        usageAccount={deviceId ? { kind: 'device', deviceId } : { kind: 'task' }} />
    </SessionSubscriptionAccountProvider>);
    await act(async () => {});
    expect(container.textContent?.includes('5h 剩余 70%')).toBe(shows);
    if (shows) {
      fireEvent.mouseEnter(screen.getAllByRole('button')[0]);
      act(() => vi.advanceTimersByTime(300));
      expect(screen.getByTestId('quota-hover-card').textContent).toContain('bound@example.test');
    } else {
      expect(container.textContent).not.toContain('bound@example.test');
    }
  });

  it.each([true, false])('uses the bridge model native bucket (generic bucket present: %s)', async (generic) => {
    mocks.localProviders = [{ id: 'openai', auth: { native: 'codex' } }];
    const bucket = (usedPercent: number, limitId: string, limitName: string | null) => ({
      limitId, limitName, updatedAt: Date.now(),
      primary: { usedPercent, windowMinutes: 300, resetsAt: null }, secondary: null,
    });
    const reply = {
      providerId: 'openai', state: 'bound', account: {
        isDefault: false, number: 2, paused: false, status: 'ready',
        usage: { codex: { credits: null, buckets: {
          ...(generic ? { codex: bucket(100, 'codex', null) } : {}),
          spark: bucket(30, 'spark', 'GPT-5.3-Codex-Spark'),
        } } },
      },
    };
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      openExternal: mocks.openExternal,
      subscriptionAccounts: { sessionAccount: async () => reply, onChanged: () => () => {} },
    } });
    const { container } = render(
      <SessionSubscriptionAccountProvider providerId="openai" deviceId={null} sessionId={`pool-bridge-${generic}`} nativeSessionId={`sdk-bridge-${generic}`}>
        <TodaySpendChip vendorKey="cc" providerId="openai" modelId="chatgpt/gpt-5.3-codex-spark" sessionId={`pool-bridge-${generic}`} />
      </SessionSubscriptionAccountProvider>,
    );
    await act(async () => {});
    expect(container.textContent).toContain('5h 剩余 70%');
    expect(container.textContent).not.toContain('剩余 0%');
  });

  it.each([
    { where: 'this computer', deviceId: null },
    { where: 'a provider-group computer', deviceId: 'device-abc' },
  ])('shows the task account and its quota on $where', async ({ deviceId }) => {
    const reply = {
      providerId: 'anthropic',
      state: 'bound',
      account: {
        isDefault: false, number: 2, identity: 'b@example.test', paused: false, status: 'ready',
        usage: { claude: { source: 'oauth-endpoint', fiveHour: { utilization: 30 } } },
      },
    };
    const defaultAccount = { id: 'anthropic', subscriptionAccount: { source: 'local' as const, identity: 'a@example.test' } };
    mocks.localProviders = [defaultAccount];
    mocks.deviceProviders = [defaultAccount];
    mocks.localClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 90 } };
    mocks.remoteClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 90 } };
    const sessionAccount = vi.fn().mockResolvedValue(reply);
    const invoke = vi.fn().mockResolvedValue(reply);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal: mocks.openExternal,
        subscriptionAccounts: { sessionAccount, onChanged: () => () => {} },
        deviceLink: { invoke, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {} },
      },
    });
    const { container } = render(
      <SessionSubscriptionAccountProvider providerId="anthropic" deviceId={deviceId} sessionId="session-pool" nativeSessionId={`sdk-${deviceId}`}>
        <TodaySpendChip vendorKey="cc" providerId="anthropic" modelId="claude-fable-5[1m]" sessionId="session-pool"
          {...(deviceId ? { deviceLinkDeviceId: deviceId } : {})} />
      </SessionSubscriptionAccountProvider>,
    );
    expect(container.textContent).not.toContain('10%');
    await act(async () => {});
    expect(container.textContent).toContain('5h 剩余 70%');
    expect(container.textContent).not.toContain('10%');
    fireEvent.mouseEnter(screen.getAllByRole('button')[0]);
    act(() => vi.advanceTimersByTime(300));
    const card = screen.getByTestId('quota-hover-card');
    expect(card.textContent).toContain('b@example.test');
    expect(card.textContent).not.toContain('a@example.test');
    expect(deviceId ? invoke : sessionAccount).toHaveBeenCalled();
  });

  it.each(['anthropic', 'openai'] as const)('reads the %s task account through the native-session scope on an older executing computer', async (providerId) => {
    const claude = providerId === 'anthropic';
    const channel = claude ? 'maker:usage:claude-subscription' : 'maker:usage:account';
    mocks.deviceProviders = [{ id: providerId, subscriptionAccount: { source: 'local', identity: 'a@example.test' } }];
    mocks.remoteClaudeSnapshot = { source: 'oauth-endpoint', fiveHour: { utilization: 90 } };
    mocks.remoteCodexPayload = { primary: { usedPercent: 90, windowMinutes: 300 } };
    const invoke = vi.fn(async (_device: string, requestedChannel: string, args: unknown[]) => {
      if (requestedChannel === 'maker:subscription-accounts') throw new Error('[INVALID_PARAMS] Invalid account command');
      if (requestedChannel === channel && (args[2] as { subscriptionSessionId?: string })?.subscriptionSessionId === 'sdk-on-mac')
        return claude
          ? { providerId, fiveHour: { utilization: 30 } }
          : { providerId, primary: { usedPercent: 30, windowMinutes: 300, resetsAt: null } };
      return null;
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openExternal: mocks.openExternal,
        subscriptionAccounts: { onChanged: () => () => {} },
        deviceLink: { invoke, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {} },
      },
    });
    const { container } = render(
      <SessionSubscriptionAccountProvider providerId={providerId} deviceId="mac-mini" sessionId="task-1" nativeSessionId="sdk-on-mac">
        <TodaySpendChip vendorKey={claude ? 'cc' : 'codex'} providerId={providerId} modelId={claude ? 'claude-opus-5-5' : 'gpt-5.5'} sessionId="task-1"
          usageAccount={{ kind: 'device', deviceId: 'mac-mini' }} />
      </SessionSubscriptionAccountProvider>,
    );
    await act(async () => {});
    expect(container.textContent).toContain('5h 剩余 70%');
    expect(container.textContent).not.toContain('10%');
    expect(invoke).toHaveBeenCalledWith('mac-mini', channel,
      [claude ? providerId : 'codex', claude ? false : providerId, { subscriptionSessionId: 'sdk-on-mac' }]);
    const accountQueries = () => invoke.mock.calls.filter(([, requested]) => requested === 'maker:subscription-accounts').length;
    const legacyReads = () => invoke.mock.calls.filter(([, requested]) => requested === channel).length;
    const queriesBefore = accountQueries(), readsBefore = legacyReads();
    expect(queriesBefore).toBeLessThanOrEqual(1);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(accountQueries()).toBe(queriesBefore);
    expect(legacyReads()).toBeGreaterThan(readsBefore);
    fireEvent.mouseEnter(screen.getAllByRole('button')[0]);
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByTestId('quota-hover-card').textContent).not.toContain('a@example.test');
  });
});

describe('TodaySpendChip SSH remote Codex usage chip (#12149)', () => {
  function renderSshCodexChip(props: { providerId?: string | null; modelId?: string } = {}) {
    return render(
      <TodaySpendChip
        vendorKey="codex"
        providerId={props.providerId ?? null}
        modelId={props.modelId ?? 'gpt-6.1-sol'}
        sessionId="session-ssh-codex-1"
        remoteHostId="ssh-host-1"
      />,
    );
  }

  it('无额度窗口且金额为 0 时回退显示会话 token，不渲染孤立货币符号', () => {
    mocks.sessionTokens = 500;

    const { container } = renderSshCodexChip();

    expect(container.textContent).toContain('本任务已用 500 token');
    expect(container.textContent?.trim()).not.toMatch(/^[¥$]$/);
    expect(mocks.localCodexReadKinds.length).toBeGreaterThan(0);
    expect(mocks.localCodexReadKinds.every((kind) => kind !== 'codex')).toBe(true);
  });

  it('既无会话 token 也无已完成轮次时显示「暂无用量」', () => {
    mocks.sessionTokens = null;

    const { container } = renderSshCodexChip();

    expect(container.textContent).toContain('暂无用量');
    expect(container.textContent?.trim()).not.toMatch(/^[¥$]$/);
  });

  it('有已完成轮次但 token 尚未恢复时显示「用量暂不可用」', () => {
    mocks.sessionTokens = null;
    mocks.displaySnapshot.messages = [
      {
        role: 'assistant',
        clientId: 'msg-1',
        turnUsageDetails: {
          inputTokens: 1200,
          outputTokens: 340,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1540,
          cacheHitRate: null,
        },
      },
    ];

    const { container } = renderSshCodexChip();

    expect(container.textContent).toContain('用量暂不可用');
    expect(container.textContent?.trim()).not.toMatch(/^[¥$]$/);
  });

  it('有会话金额时保持原展示，不用 token 顶替', () => {
    mocks.sessionTokens = 500;
    mocks.sessionUsage = {
      actualMoney: null,
      estimatedValueMoney: null,
      totalMoney: { amount: 1.25, currency: 'USD', kind: 'value-estimate', approximate: false },
    } as SessionUsageMoney;

    const { container } = renderSshCodexChip();

    expect(container.textContent).toContain('本任务估算费用 $1.25');
    expect(container.textContent).not.toContain('本任务已用 500 token');
  });

  it('xai 账号或 xai/ 模型的 SSH 远程 Codex 也回退会话 token', () => {
    mocks.sessionTokens = 500;

    const xaiProvider = renderSshCodexChip({ providerId: 'xai' });
    expect(xaiProvider.container.textContent).toContain('本任务已用 500 token');
    expect(xaiProvider.container.textContent?.trim()).not.toMatch(/^[¥$]$/);
    cleanup();

    const xaiModel = renderSshCodexChip({ modelId: 'xai/grok-4' });
    expect(xaiModel.container.textContent).toContain('本任务已用 500 token');
    expect(xaiModel.container.textContent?.trim()).not.toMatch(/^[¥$]$/);
  });

  it('xai 账号的 SSH 远程 Codex 无 token 时显示「暂无用量」', () => {
    mocks.sessionTokens = null;

    const { container } = renderSshCodexChip({ providerId: 'xai' });

    expect(container.textContent).toContain('暂无用量');
    expect(container.textContent?.trim()).not.toMatch(/^[¥$]$/);
  });

  it('created OpenAI subscription provider without task account does not query local per-provider Codex channels', () => {
    mocks.localProviders = [
      {
        id: 'openai-sub-a1b2c3d4',
        connected: true,
        auth: { method: 'oauth' },
        subscriptionPool: 'openai',
        subscriptionAccountPool: 'openai',
      },
    ];
    render(
      <TodaySpendChip
        vendorKey="codex"
        providerId="openai-sub-a1b2c3d4"
        modelId="gpt-6.1-sol"
        sessionId="session-local-sub-pool"
      />,
    );
    expect(mocks.localCodexReadKinds.every((kind) => kind !== 'codex')).toBe(true);
    expect(mocks.localCodexLimitsEnabled.every((enabled) => enabled === false)).toBe(true);
  });
});

// @vitest-environment jsdom

/**
 * ProvidersSection — Cindy AI 卡片的「账户资产模块」不变量：
 *   1. 个人云账号 + 拿到余额 → 标题行下方出现「可用余额 + 金额 + 查看用量」；右侧一颗
 *      Black Pill 按套餐状态切换：非套餐购买套餐、还能升就升级、升满后才余额充值。
 *      查看用量始终在。
 *   2. 企业账号 → 整块不渲染（不是灰置、不给占位）。
 *   3. 凭据同步失败 → 故障说明 + 重试，且**不显示「已连接」**（凭据没同步上，说已连接是假的）。
 *   4. 正常态版面上不出现「重试 / 重新获取凭据 / 轮换密钥」这类按钮 —— 它们退进「···」菜单。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProviderView } from '@cindy/model-providers';
import { ProviderAccountUsageModule } from '../components/settings/ProviderAccountUsageModule';

const {
  providersState,
  authState,
  creditUsageState,
  quotaState,
  modelAccessState,
  apiKeyState,
  primaryActionState,
} = vi.hoisted(() => ({
  providersState: { providers: [] as unknown[], order: [] as string[] },
  authState: {
    mode: 'cloud' as 'cloud' | 'local' | 'signed-out',
    user: { membershipKind: 'personal' } as { membershipKind: 'personal' | 'org' } | null,
    dataOwnerId: 'account-1' as string | null,
  },
  quotaState: {
    unlimited: false,
    usage: null as import('../hooks/useClaudeAccountUsage').ClaudeAccountUsageSnapshot | null,
  },
  creditUsageState: { available: null as string | null },
  modelAccessState: {
    state: 'ok' as 'ok' | 'failed' | 'unsupported' | 'idle' | 'syncing' | 'disabled',
    source: 'server' as string | null,
    accountTier: null as 'free' | 'paid' | 'not_applicable' | null,
  },
  apiKeyState: { key: 'sk-live-abcd1234ef2a', hasSavedKey: true },
  primaryActionState: {
    value: 'buy-plan' as 'buy-plan' | 'upgrade-plan' | 'topup' | null,
    lastEnabled: false,
  },
}));

// These settings regressions don't exercise task-list loading; use the existing empty-cache boundary.
vi.mock('@/components/settings/useProviderTasksInUse', () => ({
  useProviderTasksInUse: () => ({
    rows: [],
    summary: { counts: { running: 0, awaiting: 0, error: 0, idle: 0 }, total: 0, truncated: false, status: 'idle', count: 0 },
  }),
}));

vi.mock('react-i18next', () => ({
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: providersState.providers,
    providerOrder: providersState.order,
    ownerGeneration: 1,
    loading: false,
    refetch: vi.fn(),
  }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ ...authState, exitLocalMode: vi.fn(async () => undefined) }),
}));

vi.mock('@/hooks/useModelAccessCreditUsage', () => ({
  useModelAccessCreditUsageResult: (enabled: boolean) => ({
    usage:
      enabled && creditUsageState.available !== null
        ? { available: creditUsageState.available }
        : null,
    loading: false,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/hooks/useClaudeAccountUsage', () => ({
  useClaudeAccountUsageResult: (enabled: boolean) => ({
    usage: enabled ? quotaState.usage : null,
    unlimited: enabled && quotaState.unlimited,
    loading: false,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/hooks/useXdAssetPrimaryAction', () => ({
  useXdAssetPrimaryAction: (enabled: boolean) => {
    primaryActionState.lastEnabled = enabled;
    return enabled ? primaryActionState.value : null;
  },
}));

vi.mock('@/hooks/useModelAccessStatus', () => ({
  useModelAccessStatus: () => ({ ...modelAccessState, endpoint: null }),
}));

vi.mock('@/hooks/useApiKey', () => ({
  useApiKey: () => ({ ...apiKeyState, clearKey: vi.fn(async () => true) }),
}));

vi.mock('@/hooks/useCodexAuth', () => ({
  isChatGptConnectionConnected: () => false,
  useCodexAuth: () => ({
    state: { kind: 'unauthenticated' },
    reconnectCredentialScope: undefined,
    recoveryCheck: 'idle',
    refresh: vi.fn(async () => undefined),
    triggerLogin: vi.fn(async () => 'authenticated'),
    cancelLogin: vi.fn(async () => undefined),
    logout: vi.fn(async () => undefined),
  }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/lib/customProviders', () => ({
  appendDiscoveredCustomProviderModels: vi.fn(),
  deleteCustomProvider: vi.fn(),
  providerViewToCustomProviderConfig: vi.fn(),
  readCustomProviderKey: vi.fn(async () => null),
  updateCustomProvider: vi.fn(),
}));

vi.mock('@/lib/providerModels', () => ({
  providerMonogram: () => 'X',
}));

vi.mock('@/lib/providerSubtitle', () => ({
  customProviderSubtitleForDisplay: () => '',
  providerSubtitleForDisplay: () => 'subtitle',
}));

vi.mock('@/state/modelVisibilityPrefs', () => ({
  isModelEnabled: () => true,
  setModelVisibilities: vi.fn(),
  setModelVisibility: vi.fn(),
  useModelVisibilityVersion: () => 0,
}));

vi.mock('@/components/settings/ProviderConnectionDialog', () => ({
  ProviderConnectionDialog: () => null,
}));

vi.mock('@/components/settings/AddProviderWizard', () => ({
  AddProviderWizard: () => React.createElement('div', { 'data-testid': 'wizard-stub' }),
}));

vi.mock('@/features/billing/money', () => ({
  BILLING_CURRENCY: 'cny',
  formatBillingAmount: (amount: string, currency: string) => `${currency}:${amount}`,
}));

import { ProvidersSection } from '@/components/settings/ProvidersSection';

function makeXd(): ProviderView {
  return {
    id: 'xd',
    name: 'Cindy AI',
    source: 'builtin',
    agents: ['claude-code', 'codex'],
    auth: { method: 'managed' },
    routing: {},
    models: {
      'claude-code': [
        {
          id: 'cindy-test-model',
          name: 'Cindy Test Model',
          contextWindow: 200000,
          efforts: ['high'],
          defaultEffort: 'high',
        },
      ],
      codex: [],
    },
    connected: true,
  } as unknown as ProviderView;
}

function SearchProbe() {
  const location = useLocation();
  return <div data-testid="search">{`${location.pathname}${location.search}`}</div>;
}

function renderSection() {
  return render(
    <MemoryRouter initialEntries={['/settings?tab=providers']}>
      <Routes>
        <Route
          path="/settings"
          element={
            <>
              <ProvidersSection />
              <SearchProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  providersState.order = [];
  providersState.providers = [makeXd()];
  authState.mode = 'cloud';
  authState.user = { membershipKind: 'personal' };
  authState.dataOwnerId = 'account-1';
  creditUsageState.available = '18.42';
  quotaState.usage = null;
  quotaState.unlimited = false;
  modelAccessState.state = 'ok';
  modelAccessState.source = 'server';
  modelAccessState.accountTier = null;
  apiKeyState.hasSavedKey = true;
  primaryActionState.value = 'buy-plan';
  primaryActionState.lastEnabled = false;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: {
      scanLocalCli: vi.fn(async () => ({ detections: [] })),
      requestProviderModelsAutoRefresh: vi.fn(async () => ({ ok: true })),
      setProviderOrder: vi.fn(async () => ({ ok: true })),
    },
    modelAccess: {
      retry: vi.fn(async () => undefined),
      rotate: vi.fn(async () => undefined),
    },
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// PR #7031: settings and chip must both open the queried account's dashboard.
// Unit/jsdom, a CN-first configuration whose usable key belongs to Global/Pi.
it.each(['ready', 'unavailable'])('uses the queried dashboard in the settings card (%s)', async (status) => {
  const dashboardUrl = 'https://z.ai/manage-apikey/coding-plan/personal/my-plan';
  Object.assign(window.electronAPI, { openExternal: vi.fn(async () => undefined) });
  Object.assign(window.electronAPI.maker, { fetchProviderAccountUsage: vi.fn(async () => ({
    status, dashboardUrl,
    ...(status === 'ready'
      ? { agent: 'pi', stale: false, snapshot: { kind: 'zhipu-coding-plan-quota', noPlan: true, level: null, fiveHour: null, weekly: null, fetchedAt: 1 } }
      : { error: 'auth' }),
  })) });
  render(<ProviderAccountUsageModule provider={{
    id: 'mixed-glm', auth: { method: 'apiKey' },
    routing: {
      'claude-code': { upstream: 'https://open.bigmodel.cn/api/anthropic', authStrategy: 'api-key-header' },
      pi: { upstream: 'https://api.z.ai/api/coding/paas/v4', authStrategy: 'api-key-header' },
    },
  } as ProviderView} />);
  await screen.findByText(status === 'ready' ? 'Pi' : 'providerAccountUsage.error.auth');
  fireEvent.click(screen.getByRole('button', { name: 'providerAccountUsage.zhipuCodingPlan.usage' }));
  expect(window.electronAPI.openExternal).toHaveBeenCalledExactlyOnceWith(dashboardUrl);
});

it('keeps the manual refresh action after the first OpenCode Go quota snapshot', async () => {
  Object.assign(window.electronAPI.maker, {
    fetchProviderAccountUsage: vi.fn(async () => ({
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
    })),
  });
  render(
    <ProviderAccountUsageModule
      provider={{
        id: 'opencode-go',
        connected: true,
        auth: { method: 'apiKey' },
        routing: {
          codex: {
            upstream: 'https://opencode.ai/zen/go/v1',
            authStrategy: 'api-key-header',
          },
        },
      } as ProviderView}
    />,
  );

  await screen.findByText('OpenCode Go');
  expect(screen.getByRole('button', { name: 'providerAccountUsage.kimi.refresh' })).toBeTruthy();
});

it('renders GitHub Copilot Business quota without engine identity or API-key error wording', async () => {
  const copilotProvider = {
    id: 'github-copilot',
    connected: true,
    auth: {
      method: 'oauth',
      oauth: {
        flow: 'device-code',
        deviceAuthorizationUrl: 'https://github.com/login/device/code',
        tokenUrl: 'https://github.com/login/oauth/access_token',
        clientId: 'Iv1.b507a08c87ecfe98',
        scopes: 'read:user',
      },
    },
    routing: {
      pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' },
    },
  } as ProviderView;
  Object.assign(window.electronAPI, { openExternal: vi.fn(async () => undefined) });
  Object.assign(window.electronAPI.maker, {
    fetchProviderAccountUsage: vi
      .fn()
      .mockResolvedValueOnce({
        status: 'ready',
        stale: false,
        agent: 'pi',
        dashboardUrl: 'https://github.com/settings/copilot',
        snapshot: {
          kind: 'github-copilot-quota',
          planLabel: 'Business',
          planScope: 'organization',
          tokenBasedBilling: true,
          resetsAt: null,
          fetchedAt: Date.now(),
          windows: [
            {
              id: 'premium_interactions',
              unit: 'ai-credits',
              usedPercent: 20,
              remaining: 1520,
              entitlement: 1900,
              overagePermitted: false,
              overageCount: 0,
              resetsAt: null,
            },
          ],
          pooledQuota: null,
          included: ['chat', 'completions'],
        },
      })
      .mockResolvedValueOnce({
        status: 'unavailable',
        error: 'auth',
        dashboardUrl: 'https://github.com/settings/copilot',
      }),
  });

  const view = render(<ProviderAccountUsageModule provider={copilotProvider} />);
  await screen.findByText('Business');
  expect(screen.queryByText('Pi')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'providerAccountUsage.githubCopilot.usage' }));
  expect(window.electronAPI.openExternal).toHaveBeenCalledExactlyOnceWith('https://github.com/settings/copilot');

  fireEvent.click(screen.getByRole('button', { name: 'providerAccountUsage.kimi.refresh' }));
  await screen.findByText('providerAccountUsage.githubCopilot.error.auth');
  view.unmount();

  // Disconnected Copilot connections must not stay stuck on a loading card.
  const disconnected = render(
    <ProviderAccountUsageModule provider={{ ...copilotProvider, connected: false }} />,
  );
  expect(disconnected.container.firstChild).toBeNull();
  disconnected.unmount();
});

// 测试价值
// - 生产入口与可观察结果：ProviderAccountUsageModule → QuotaHoverCard；保留的 Bailian 余量明确标记为过期，断开操作可用。
// - Bug 依据：PR #14976 当前 head 的 review #4774910172。
// - 现有覆盖缺口：现有设置页 stale 提示只覆盖 Kimi/OpenCodeGo/Command Code。
// - 最小失败输入与 tier：Bailian ready + stale 快照；unit。
it('marks a retained Bailian quota snapshot as stale in provider settings', async () => {
  (window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI = {
    maker: {
      fetchProviderAccountUsage: vi.fn(async () => ({
        status: 'ready',
        stale: true,
        snapshot: { kind: 'bailian-personal-quota', usedPercent: 37, resetsAt: null, fetchedAt: Date.now() },
      })),
      onBailianQuotaChanged: vi.fn(() => () => undefined),
      setBailianQuotaConnection: vi.fn(async () => ({ status: 'ready' })),
    },
  } as unknown as typeof window.electronAPI;

  render(<ProviderAccountUsageModule provider={{
    id: 'personal-bailian', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: {
      upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: 'aliyun-bailian-token-plan-cn', usagePresetId: 'aliyun-bailian-token-plan-cn',
      authStrategy: 'api-key-header',
    } },
  } as ProviderView} />);

  const status = await screen.findByTestId('quota-status');
  expect(status.textContent).toContain('providerAccountUsage.kimi.stale');
  expect(screen.getByTestId('quota-window')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'providerAccountUsage.bailian.disconnect' })).toBeTruthy();
});

// 测试价值
// - 生产入口与可观察结果：ProviderAccountUsageModule → QuotaHoverCard；快照过期时 OpenCode Go 只剩过期提示（与主干一致），
//   Copilot 额外保留组织共享池耗尽提示。
// - Bug／规则依据：本 PR 把过期提示从「替换」改成「追加」时作用到了所有供应商，连带改变了 OpenCode Go、Kimi、Bailian 等卡片。
// - 现有覆盖缺口：已有 stale 用例只断言出现过期提示，没有断言卡片上其余提示是被替换还是被保留。
// - 最小失败输入与 tier：带受限窗口的 OpenCode Go 过期快照、共享池已耗尽的 Copilot 过期快照；unit。
// - 实测耗时：约 60 ms。
it('keeps earlier notices beside the stale notice only for GitHub Copilot', async () => {
  const fetchProviderAccountUsage = vi.fn();
  Object.assign(window.electronAPI.maker, { fetchProviderAccountUsage });
  const noticeTexts = async () => (await screen.findAllByTestId('quota-status')).map((node) => node.textContent);

  fetchProviderAccountUsage.mockResolvedValueOnce({
    status: 'ready',
    stale: true,
    snapshot: {
      kind: 'opencode-go-quota',
      fetchedAt: Date.now(),
      windows: [{ id: 'weekly', usedPercent: 100, limited: true, resetsAt: null }],
    },
  });
  const openCodeGo = render(<ProviderAccountUsageModule provider={{
    id: 'opencode-go', connected: true, auth: { method: 'apiKey' },
    routing: { codex: { upstream: 'https://opencode.ai/zen/go/v1', authStrategy: 'api-key-header' } },
  } as ProviderView} />);
  expect(await noticeTexts()).toEqual(['providerAccountUsage.kimi.stale']);
  openCodeGo.unmount();

  fetchProviderAccountUsage.mockResolvedValueOnce({
    status: 'ready',
    stale: true,
    agent: 'pi',
    snapshot: {
      kind: 'github-copilot-quota',
      planLabel: 'Enterprise',
      planScope: 'organization',
      tokenBasedBilling: true,
      resetsAt: null,
      fetchedAt: Date.now(),
      windows: [],
      pooledQuota: { unit: 'ai-credits', creditsUsed: 206141, depleted: true, resetsAt: null },
      included: [],
    },
  });
  render(<ProviderAccountUsageModule provider={{
    id: 'github-copilot', connected: true,
    auth: { method: 'oauth', oauth: {
      flow: 'device-code',
      deviceAuthorizationUrl: 'https://github.com/login/device/code',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      clientId: 'Iv1.b507a08c87ecfe98',
      scopes: 'read:user',
    } },
    routing: { pi: { upstream: 'https://api.business.githubcopilot.com', authStrategy: 'oauth-token' } },
  } as ProviderView} />);
  expect(await noticeTexts()).toEqual([
    'providerAccountUsage.githubCopilot.pooledLimitReached',
    'providerAccountUsage.kimi.stale',
  ]);
});

// 测试价值
// - 生产入口与可观察结果：ProviderAccountUsageModule → QuotaHoverCard; no credentials explains the missing Bailian account connection.
// - Bug 依据：PR #14976 当前 review #4775002929。
// - 现有覆盖缺口：Bailian 的未连接态沿用通用 API Key 错误文案。
// - 最小失败输入与 tier：Bailian unavailable/no-credentials；unit。
it('explains that Bailian must be connected without blaming the model API key', async () => {
  (window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI = {
    maker: {
      fetchProviderAccountUsage: vi.fn(async () => ({ status: 'unavailable', error: 'no-credentials' })),
      onBailianQuotaChanged: vi.fn(() => () => undefined),
      setBailianQuotaConnection: vi.fn(async () => ({ status: 'ready' })),
    },
  } as unknown as typeof window.electronAPI;

  render(<ProviderAccountUsageModule provider={{
    id: 'personal-bailian', source: 'user', connected: true, auth: { method: 'apiKey' },
    routing: { codex: {
      upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      catalogPresetId: 'aliyun-bailian-token-plan-cn', usagePresetId: 'aliyun-bailian-token-plan-cn',
      authStrategy: 'api-key-header',
    } },
  } as ProviderView} />);

  expect(await screen.findByText('providerAccountUsage.bailian.error.no-credentials')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'providerAccountUsage.bailian.connect' })).toBeTruthy();
});

describe('ProvidersSection — Cindy AI 账户资产模块', () => {
  it.each(['Cindy AI · 个人', 'Cindy AI · 心动', 'Cindy AI · Example Studio'])(
    'shows the source name %s in the provider list and detail header', async (name) => {
      providersState.providers = [{ ...makeXd(), name }];
      renderSection();
      expect((await screen.findAllByText(name)).length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText('settings.providers.xd.title')).toBeNull();
    },
  );
  it('仅免费个人账号在 Cindy AI 名称后显示身份标签', async () => {
    modelAccessState.accountTier = 'free';
    renderSection();

    const badge = await screen.findByTestId('cindy-ai-free-tier-badge');
    expect(badge.textContent).toBe('settings.providers.xd.accountTier.free');
    const assetModule = screen.getByTestId('cindy-ai-asset-module');
    expect(assetModule.contains(badge)).toBe(false);
    expect(badge.previousElementSibling?.textContent).toBe('settings.providers.xd.title');
    expect(screen.getByTestId('provider-detail-metadata').textContent).not.toContain('settings.providers.models.modelCount');
    expect(screen.getByTestId('provider-detail-metadata').contains(badge)).toBe(true);

    cleanup();
    modelAccessState.accountTier = 'paid';
    renderSection();
    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.queryByTestId('cindy-ai-free-tier-badge')).toBeNull();

    cleanup();
    modelAccessState.accountTier = 'not_applicable';
    renderSection();
    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.queryByTestId('cindy-ai-free-tier-badge')).toBeNull();
  });

  it('非套餐用户:查看用量始终在,右边购买套餐,不显示充值', async () => {
    renderSection();

    expect(await screen.findByText('billing.balance.title')).toBeTruthy();
    expect(screen.getByText('cny:18.42')).toBeTruthy();
    expect(primaryActionState.lastEnabled).toBe(true);

    fireEvent.click(screen.getByText('settings.providers.xd.asset.viewUsage'));
    await waitFor(() =>
      expect(screen.getByTestId('search').textContent).toBe('/settings?tab=billing'),
    );

    fireEvent.click(screen.getByText('settings.providers.xd.asset.buyPlan'));
    await waitFor(() =>
      expect(screen.getByTestId('search').textContent).toBe(
        '/settings?tab=billing&intent=subscribe',
      ),
    );

    const buyPlan = screen.getByText('settings.providers.xd.asset.buyPlan').closest('button');
    expect(buyPlan?.className).toContain('[--button-face-bg:var(--accent-cta-bg-pure)]');
    expect(buyPlan?.className).toContain('text-[var(--accent-pure-cta-fg)]');
    const usageButton = screen.getByText('settings.providers.xd.asset.viewUsage').closest('button');
    expect(usageButton?.className).toContain('[--button-face-bg:var(--surface-elevated)]');
    expect(usageButton?.className).toContain('text-[var(--text-primary)]');
    expect(screen.queryByText('billing.settings.topupCard.action')).toBeNull();
    expect(screen.queryByText('settings.providers.xd.asset.upgradePlan')).toBeNull();

    const assetModule = screen.getByTestId('cindy-ai-asset-module');
    expect(assetModule.children).toHaveLength(2);
  });

  it('有套餐还能升级:查看用量始终在,右边升级套餐,不显示充值', async () => {
    primaryActionState.value = 'upgrade-plan';
    renderSection();

    expect(await screen.findByText('settings.providers.xd.asset.viewUsage')).toBeTruthy();
    expect(screen.getByText('settings.providers.xd.asset.upgradePlan')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.asset.buyPlan')).toBeNull();
    expect(screen.queryByText('billing.settings.topupCard.action')).toBeNull();

    const upgrade = screen.getByText('settings.providers.xd.asset.upgradePlan').closest('button');
    expect(upgrade?.className).toContain('[--button-face-bg:var(--accent-cta-bg-pure)]');
    expect(upgrade?.className).toContain('text-[var(--accent-pure-cta-fg)]');

    fireEvent.click(screen.getByText('settings.providers.xd.asset.upgradePlan'));
    await waitFor(() =>
      expect(screen.getByTestId('search').textContent).toBe(
        '/settings?tab=billing&intent=plan-change',
      ),
    );
  });

  it('升满以后:查看用量始终在,右边才是余额充值', async () => {
    primaryActionState.value = 'topup';
    renderSection();

    expect(await screen.findByText('settings.providers.xd.asset.viewUsage')).toBeTruthy();
    expect(screen.getByText('billing.settings.topupCard.action')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.asset.buyPlan')).toBeNull();
    expect(screen.queryByText('settings.providers.xd.asset.upgradePlan')).toBeNull();

    const topup = screen.getByText('billing.settings.topupCard.action').closest('button');
    expect(topup?.className).toContain('[--button-face-bg:var(--accent-cta-bg-pure)]');
    expect(topup?.className).toContain('text-[var(--accent-pure-cta-fg)]');

    fireEvent.click(screen.getByText('billing.settings.topupCard.action'));
    await waitFor(() =>
      expect(screen.getByTestId('search').textContent).toBe('/settings?tab=billing&intent=topup'),
    );
  });

  it('正常态版面上没有重试 / 轮换 / 重新获取凭据按钮(它们退进「···」菜单)', async () => {
    renderSection();

    await screen.findByText('billing.balance.title');
    expect(screen.queryByText('settings.providers.xd.sync.retry')).toBeNull();
    expect(screen.queryByText('settings.providers.xd.sync.rotate')).toBeNull();
    expect(screen.queryByText('settings.providers.xd.sync.refresh')).toBeNull();
    // 脱敏 key 也不在默认视图里。
    expect(screen.queryByText(/sk-/)).toBeNull();
    expect(screen.getByText('settings.providers.pill.connected')).toBeTruthy();
  });

  it('企业账号:显示周期额度,不读取个人余额或提供充值', async () => {
    authState.user = { membershipKind: 'org' };
    quotaState.usage = { spend: 25, maxBudget: 100, currency: 'USD', todaySpend: 5, fetchedAt: 1 };
    renderSection();

    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.queryByText('billing.balance.title')).toBeNull();
    expect(screen.queryByText('cny:18.42')).toBeNull();
    expect(screen.getByText('USD:75')).toBeTruthy();
    expect(primaryActionState.lastEnabled).toBe(false);
    expect(screen.queryByText('billing.settings.topupCard.action')).toBeNull();
  });

  it('shows no personal limit rather than an unavailable quota for an enterprise', async () => {
    authState.user = { membershipKind: 'org' };
    quotaState.unlimited = true;
    renderSection();
    expect(await screen.findByText('settings.providers.xd.asset.noPersonalLimit')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.asset.unavailable')).toBeNull();
    expect(screen.getByText('settings.providers.xd.asset.refresh')).toBeTruthy();
    expect(screen.queryByText('billing.balance.title')).toBeNull();
    expect(primaryActionState.lastEnabled).toBe(false);
  });

  it('local 会话(未登录云账号):同样不渲染', async () => {
    authState.mode = 'local';
    authState.user = null;
    renderSection();

    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.queryByText('billing.balance.title')).toBeNull();
  });

  it('拿不到余额:显示说明和就地重试,不伪造零余额', async () => {
    creditUsageState.available = null;
    renderSection();

    await screen.findAllByText('settings.providers.xd.title');
    expect(screen.getByText('billing.balance.title')).toBeTruthy();
    expect(screen.getByText('settings.providers.xd.asset.unavailable')).toBeTruthy();
    expect(screen.getByText('settings.providers.xd.asset.refresh')).toBeTruthy();
    expect(screen.queryByText('settings.providers.xd.asset.syncFailed')).toBeNull();
  });

  it('凭据同步失败:故障说明 + 重试,且不显示「已连接」', async () => {
    modelAccessState.state = 'failed';
    modelAccessState.source = null;
    renderSection();

    expect(await screen.findByText('settings.providers.xd.asset.syncFailed')).toBeTruthy();
    expect(screen.queryByText('settings.providers.pill.connected')).toBeNull();

    fireEvent.click(screen.getByText('settings.providers.xd.sync.retry'));
    await waitFor(() => expect(window.electronAPI.modelAccess.retry).toHaveBeenCalledOnce());
  });

  it('凭据管理三项与脱敏 key 都在「···」菜单里', async () => {
    renderSection();

    // Radix 的 DropdownMenuTrigger 走 pointerdown / 键盘,jsdom 下没有 PointerEvent,
    // 用键盘打开(与用户的键盘路径一致)。
    const providerIdentity = await screen.findByTestId('provider-detail-identity');
    const providerHeader = providerIdentity.parentElement;
    expect(providerHeader).not.toBeNull();
    fireEvent.keyDown(
      within(providerHeader!).getByLabelText('settings.providers.detail.moreActionsAria'),
      { key: 'Enter' },
    );

    expect(await screen.findByText('settings.providers.xd.sync.refresh')).toBeTruthy();
    expect(screen.getByText('settings.providers.xd.sync.rotate')).toBeTruthy();
    expect(screen.getByText('settings.providers.button.disconnect')).toBeTruthy();
    expect(screen.getByText('sk-••••••ef2a')).toBeTruthy();
    // 共用菜单里既有的供应商级动作不被挤掉。
    expect(screen.getByText('settings.providers.menu.disableProvider')).toBeTruthy();
  });
});

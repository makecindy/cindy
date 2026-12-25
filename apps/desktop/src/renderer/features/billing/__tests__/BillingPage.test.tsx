// @vitest-environment jsdom

import type { ProviderView } from '@cindy/model-providers';
import { beginProvidersRefresh, commitProvidersSnapshot, invalidateProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import type {
  BillingPaymentOrder,
  BillingPurchasedGiftCard,
  BillingPurchasedGiftCardCode,
  BillingSubscription,
  BillingSubscriptionPortalResult,
  BillingTaxInvoice,
} from '../../../../shared/billing';

import en from '../../../i18n/locales/en/common.json';
import ja from '../../../i18n/locales/ja/common.json';
import ko from '../../../i18n/locales/ko/common.json';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import zhTW from '../../../i18n/locales/zh-TW/common.json';
import de from '../../../i18n/locales/de/common.json';
import es from '../../../i18n/locales/es/common.json';
import fr from '../../../i18n/locales/fr/common.json';
import ptBR from '../../../i18n/locales/pt-BR/common.json';
import ptPT from '../../../i18n/locales/pt-PT/common.json';
import zhHansLzh from '../../../i18n/locales/zh-Hans-x-lzh/common.json';
import zhHantLzh from '../../../i18n/locales/zh-Hant-x-lzh/common.json';

const invoiceLocales = { en, ja, ko, 'zh-CN': zhCN, 'zh-TW': zhTW };
const billingLocales = {
  ...invoiceLocales, de, es, fr, 'pt-BR': ptBR, 'pt-PT': ptPT,
  'zh-Hans-x-lzh': zhHansLzh, 'zh-Hant-x-lzh': zhHantLzh,
};
const localNoon = (year: number, month: number, day: number) => new Date(year, month - 1, day, 12).toISOString();

const i18n = createInstance();
void i18n.init({
  lng: 'en',
  initAsync: false,
  interpolation: { escapeValue: false },
  resources: Object.fromEntries(
    Object.entries(billingLocales).map(([locale, resource]) => [locale, { translation: resource }]),
  ),
});

const uiMocks = vi.hoisted(() => ({
  clipboardWriteText: vi.fn(),
  confirm: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

const modelCatalogMocks = vi.hoisted(() => ({
  refreshBuiltinProviderModels: vi.fn(async () => ({
    ok: true as const,
    providerId: 'xd' as const,
  })),
}));

const authState = vi.hoisted(() => ({ dataOwnerId: 'account-fixture' as string | null }));

const routerState = vi.hoisted(() => ({ search: '' as string }));

const checkout = {
  state: {
    open: false,
    kind: null as 'CREDIT_TOPUP' | 'SUBSCRIPTION' | null,
    phase: 'IDLE',
    intent: null,
    order: null,
    subscription: null,
    error: false,
  },
  startTopup: vi.fn(),
  startSubscription: vi.fn(),
  refreshActive: vi.fn(),
  retry: vi.fn(),
  cancel: vi.fn(),
  close: vi.fn(),
};

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n,
    t: (key: string, params?: Record<string, string>) => {
      const providerLabels: Record<string, string> = {
        'billing.providers.alipay': 'alipay',
        'billing.providers.stripe': 'stripe',
      };
      if (providerLabels[key]) return providerLabels[key];
      if (
        [
          'billing.providers.wechat_pay',
          'billing.settings.supportHint',
          'billing.usage.promotionalDetails.rolloverName',
          'billing.orders.invoice.invoiceTitleHint',
          'billing.orders.invoice.overseasTitleHint',
          'billing.orders.invoice.personalApplication',
          'billing.orders.invoice.emailSubject',
          'billing.orders.invoice.emailBody',
          'billing.orders.refund.emailSubject',
          'billing.orders.refund.emailBody',
        ].includes(key)
      ) {
        return i18n.t(key, params);
      }
      return params ? `${key}:${JSON.stringify(params)}` : key;
    },
  }),
}));
vi.mock('../../../../shared/brandRegion', () => ({
  CURRENT_CINDY_REGION: 'cn',
  CURRENT_APP_ID: 'com.xd.cindycn',
}));
vi.mock('@/features/feature-context', () => ({
  useRegisterSidebarUpper: vi.fn(),
  useRegisterContentHeader: vi.fn(),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: authState.dataOwnerId }),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useSearchParams: () => [
    new URLSearchParams(routerState.search),
    (next: URLSearchParams) => {
      routerState.search = next.toString();
    },
  ],
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: uiMocks.confirm }),
}));
vi.mock('@/lib/toast', () => ({
  toast: {
    error: uiMocks.toastError,
    success: uiMocks.toastSuccess,
  },
}));
vi.mock('../useBillingCheckout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../useBillingCheckout')>()),
  useBillingCheckout: () => checkout,
}));
vi.mock('qrcode', () => ({
  toDataURL: vi.fn(async () => 'data:image/png;base64,fixture'),
}));

import { BillingPage, PURCHASED_CARDS_RETRY_DELAYS_MS } from '../BillingPage';
import {
  EMAIL_REFRESH_DELAY_MS,
  EMAIL_REFRESH_MAX_PAGES,
  EMAIL_REFRESH_MAX_ROUNDS,
  usePurchasedGiftCards,
} from '../usePurchasedGiftCards';
import * as QRCode from 'qrcode';

beforeEach(async () => {
  await i18n.changeLanguage('en');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: uiMocks.clipboardWriteText },
  });
  uiMocks.clipboardWriteText.mockReset().mockResolvedValue(undefined);
  uiMocks.confirm.mockReset().mockResolvedValue(false);
  uiMocks.toastError.mockReset();
  uiMocks.toastSuccess.mockReset();
  modelCatalogMocks.refreshBuiltinProviderModels.mockClear();
  authState.dataOwnerId = 'account-fixture';
  routerState.search = '';
  checkout.startSubscription.mockClear();
  checkout.startTopup.mockClear();
});

async function openSubscriptionManagementMenu() {
  const trigger = await screen.findByText('billing.settings.subscriptionCard.manageAction');
  fireEvent.pointerDown(trigger.closest('button')!, { button: 0, ctrlKey: false });
  await screen.findByRole('menu');
}

async function selectSubscriptionManagementAction(action: string) {
  await openSubscriptionManagementMenu();
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
}

describe('BillingPage remote catalog rendering', () => {

  it('renders MiniMax in a separate third-party quota section without invoking checkout', async () => {
    const token = beginProvidersRefresh();
    commitProvidersSnapshot(token, {
      dataOwnerId: getDataOwnerGeneration().dataOwnerId,
      ownerGeneration: 1,
      providerOrder: ['mini-test', 'mini-other', 'mini-metered'],
      providers: [['mini-test', 'MiniMax Work'], ['mini-other', 'MiniMax Personal'], ['mini-metered', 'MiniMax Metered']].map(([id, name]) => ({
        id, name, source: 'user', connected: true, auth: { method: 'apiKey' },
        routing: { codex: { upstream: 'https://api.minimax.io/v1', authStrategy: 'api-key-header' } },
      } as ProviderView)),
    });
    const fetchProviderAccountUsage = vi.fn(async ({ providerId }: { providerId: string }) => providerId === 'mini-metered'
      ? { status: 'unsupported' }
      : { status: 'ready', stale: false, snapshot: { kind: 'minimax-plan-quota', fetchedAt: Date.now(),
          windows: [{ id: 'weekly', remainingPercent: providerId === 'mini-test' ? 46 : 73, resetsAt: null, durationMs: null }] },
        });
    Object.defineProperty(window.electronAPI, 'maker', { value: { fetchProviderAccountUsage }, configurable: true });
    try {
      render(<BillingPage />);
      const quota = (await screen.findByText('providerAccountUsage.minimax.thirdPartyTitle')).closest('section')!;
      const work = (await within(quota).findByText('MiniMax Work')).closest('[data-slot=provider-account-usage]') as HTMLElement;
      const personal = (await within(quota).findByText('MiniMax Personal')).closest('[data-slot=provider-account-usage]') as HTMLElement;
      expect(await within(work).findByText('46%')).toBeTruthy();
      expect(await within(personal).findByText('73%')).toBeTruthy();
      expect(within(quota).queryByText('MiniMax Metered')).toBeNull();
      expect(within(quota).queryByRole('button', { name: 'providerAccountUsage.kimi.refresh' })).toBeNull();
      const balance = (await screen.findByText('billing.balance.title')).closest('section')!;
      expect(within(balance).queryByText('46%')).toBeNull();
      expect(checkout.startTopup).not.toHaveBeenCalled();
      expect(checkout.startSubscription).not.toHaveBeenCalled();
    } finally { invalidateProvidersSnapshot(); }
  });

  beforeEach(() => {
    Object.assign(checkout.state, {
      open: false,
      kind: null,
      phase: 'IDLE',
      intent: null,
      order: null,
      subscription: null,
      error: false,
    });
    checkout.startTopup.mockClear();
    checkout.startSubscription.mockClear();
    checkout.close.mockClear();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        billing: {
          getBalance: vi.fn(async () => ({
            planCredits: '7.000000001',
            purchasedCredits: '5.000000002',
            promotionalCredits: '0.345678898',
            available: '12.345678901',
            scale: 9 as const,
            observedAt: '2026-07-23T12:00:00.000Z',
          })),
          getCatalog: vi.fn(async () => ({
            products: [
              {
                code: 'credit_topup',
                name: 'Configured top-up',
                kind: 'CREDIT_TOPUP',
                level: null,
                sortOrder: 1,
                offers: [
                  {
                    code: 'credit_topup_custom',
                    interval: null,
                    currency: 'cny',
                    amount: null,
                    minAmount: '1',
                    maxAmount: '100',
                    creditAmount: null,
                    rolloverCap: null,
                    purchaseOptions: [
                      {
                        id: 'listing_alipay',
                        provider: 'alipay',
                        capability: 'ONE_TIME_PAYMENT',
                        paymentAction: 'QR_CODE',
                      },
                      {
                        id: 'listing_unknown',
                        provider: 'unknown_provider',
                        capability: 'ONE_TIME_PAYMENT',
                        paymentAction: 'REDIRECT',
                      },
                    ],
                  },
                ],
              },
              {
                code: 'plus',
                name: 'Configured subscription',
                kind: 'SUBSCRIPTION',
                level: 1,
                sortOrder: 2,
                offers: [
                  {
                    code: 'plus_month',
                    interval: 'MONTH',
                    currency: 'usd',
                    amount: '9',
                    minAmount: null,
                    maxAmount: null,
                    creditAmount: '100',
                    rolloverCap: '0',
                    purchaseOptions: [
                      {
                        id: 'listing_stripe',
                        provider: 'stripe',
                        capability: 'PROVIDER_MANAGED_SUBSCRIPTION',
                        paymentAction: 'REDIRECT',
                      },
                    ],
                  },
                ],
              },
              {
                code: 'unknown_provider_only',
                name: 'Unknown-provider offer',
                kind: 'CREDIT_TOPUP',
                level: null,
                sortOrder: 3,
                offers: [
                  {
                    code: 'unknown_provider_offer',
                    interval: null,
                    currency: 'cny',
                    amount: '10',
                    minAmount: null,
                    maxAmount: null,
                    creditAmount: '10',
                    rolloverCap: null,
                    purchaseOptions: [
                      {
                        id: 'listing_unknown_only',
                        provider: 'unknown_provider',
                        capability: 'ONE_TIME_PAYMENT',
                        paymentAction: 'REDIRECT',
                      },
                    ],
                  },
                ],
              },
              {
                code: 'coming_soon',
                name: 'Coming soon top-up',
                kind: 'CREDIT_TOPUP',
                level: null,
                sortOrder: 4,
                offers: [
                  {
                    code: 'coming_soon_offer',
                    salesState: 'COMING_SOON',
                    purchasable: false,
                    unavailableReason: 'OFFER_COMING_SOON',
                    interval: null,
                    currency: 'cny',
                    amount: '30',
                    minAmount: null,
                    maxAmount: null,
                    creditAmount: '30',
                    rolloverCap: null,
                    purchaseOptions: [],
                  },
                ],
              },
              {
                code: 'no_available_channel',
                name: 'No-channel top-up',
                kind: 'CREDIT_TOPUP',
                level: null,
                sortOrder: 5,
                offers: [
                  {
                    code: 'no_available_channel_offer',
                    salesState: 'AVAILABLE',
                    purchasable: false,
                    unavailableReason: 'NO_AVAILABLE_PAYMENT_CHANNEL',
                    interval: null,
                    currency: 'cny',
                    amount: '40',
                    minAmount: null,
                    maxAmount: null,
                    creditAmount: '40',
                    rolloverCap: null,
                    purchaseOptions: [],
                  },
                ],
              },
              {
                code: 'hidden',
                name: 'Unconfigured offer',
                kind: 'CREDIT_TOPUP',
                level: null,
                sortOrder: 6,
                offers: [
                  {
                    code: 'hidden_offer',
                    interval: null,
                    currency: 'cny',
                    amount: '10',
                    minAmount: null,
                    maxAmount: null,
                    creditAmount: '10',
                    rolloverCap: null,
                    purchaseOptions: [],
                  },
                ],
              },
              {
                code: 'legacy',
                name: 'Legacy offer without channel projection',
                kind: 'CREDIT_TOPUP',
                level: null,
                sortOrder: 7,
                offers: [
                  {
                    code: 'legacy_offer',
                    interval: null,
                    currency: 'cny',
                    amount: '20',
                    minAmount: null,
                    maxAmount: null,
                    creditAmount: '20',
                    rolloverCap: null,
                  },
                ],
              },
              {
                code: 'unsupported_action',
                name: 'Unsupported payment action',
                kind: 'CREDIT_TOPUP',
                level: null,
                sortOrder: 8,
                offers: [
                  {
                    code: 'unsupported_action_offer',
                    interval: null,
                    currency: 'cny',
                    amount: '10',
                    minAmount: null,
                    maxAmount: null,
                    creditAmount: '10',
                    rolloverCap: null,
                    purchaseOptions: [
                      {
                        id: 'listing_future_action',
                        provider: 'alipay',
                        capability: 'ONE_TIME_PAYMENT',
                        paymentAction: 'FUTURE_ACTION' as never,
                      },
                    ],
                  },
                ],
              },
              {
                code: 'unsupported_capability',
                name: 'Unsupported payment capability',
                kind: 'CREDIT_TOPUP',
                level: null,
                sortOrder: 9,
                offers: [
                  {
                    code: 'unsupported_capability_offer',
                    interval: null,
                    currency: 'cny',
                    amount: '10',
                    minAmount: null,
                    maxAmount: null,
                    creditAmount: '10',
                    rolloverCap: null,
                    purchaseOptions: [
                      {
                        id: 'listing_wrong_capability',
                        provider: 'stripe',
                        capability: 'PROVIDER_MANAGED_SUBSCRIPTION',
                        paymentAction: 'REDIRECT',
                      },
                    ],
                  },
                ],
              },
            ],
          })),
          getCurrentSubscription: vi.fn(async () => ({ subscription: null })),
          listOrders: vi.fn(async () => ({ orders: [], nextCursor: null })),
          listPaymentHistory: vi.fn(async () => ({ records: [], nextCursor: null })),
          listPurchasedGiftCards: vi.fn(async () => ({ cards: [], nextCursor: null, emailSupported: false })),
          openPaymentRedirect: vi.fn(async () => ({ success: true })),
        },
        maker: {
          refreshBuiltinProviderModels: modelCatalogMocks.refreshBuiltinProviderModels,
        },
        openExternal: vi.fn(),
      },
    });
  });

  it('opens Usage history from the balance usage section', async () => {
    routerState.search = 'tab=billing';
    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.usage.viewUsage' }));
    expect(routerState.search).toBe('tab=usage');
  });

  it('shows the server ledger total and all three balance pools', async () => {
    render(<BillingPage />);

    expect(await screen.findByText('billing.balance.plan')).toBeTruthy();
    expect(screen.getByText('billing.balance.purchased')).toBeTruthy();
    expect(screen.getByText('billing.balance.promotional')).toBeTruthy();
    expect(
      screen.getByText(
        new Intl.NumberFormat('en', { style: 'currency', currency: 'CNY' }).format(12.345678901),
      ),
    ).toBeTruthy();
    expect(screen.getByText('billing.usage.detailsUnavailable')).toBeTruthy();
  });

  it('does not describe missing plan credits as incomplete history when there is no subscription', async () => {
    window.electronAPI.billing.getCreditUsage = vi.fn(async () => ({
      available: '3',
      plan: { remaining: '0', used: null, total: null },
      purchased: { remaining: '0', used: '0', total: '0' },
      promotional: { remaining: '3', used: '0', total: '3' },
      promotionalGrants: [],
      promotionalGrantsComplete: true,
      promotionalGrantConsistency: 'OBSERVED' as const,
      ledgerUpdatedAt: null,
      scale: 9 as const,
      observedAt: '2026-07-23T12:00:00Z',
    }));

    render(<BillingPage />);

    expect(await screen.findByText('billing.usage.noPlanCredits')).toBeTruthy();
    expect(screen.queryByText('billing.usage.historyUnavailable')).toBeNull();
  });

  it('keeps nonzero plan balances truthful when there is no subscription', async () => {
    window.electronAPI.billing.getCreditUsage = vi.fn(async () => ({
      available: '3',
      plan: { remaining: '3', used: null, total: null },
      purchased: { remaining: '0', used: '0', total: '0' },
      promotional: { remaining: '0', used: '0', total: '0' },
      promotionalGrants: [],
      promotionalGrantsComplete: true,
      promotionalGrantConsistency: 'OBSERVED' as const,
      ledgerUpdatedAt: null,
      scale: 9 as const,
      observedAt: '2026-07-23T12:00:00Z',
    }));

    render(<BillingPage />);

    expect(await screen.findByText('billing.usage.historyUnavailable')).toBeTruthy();
    expect(screen.queryByText('billing.usage.noPlanCredits')).toBeNull();
  });

  it('shows current plan price, included credits, status, and renewal date', async () => {
    i18n.resolvedLanguage = 'ja';
    window.electronAPI.billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: {
        subscriptionId: 'subscription_fixture',
        status: 'ACTIVE' as const,
        currentPeriodStartAt: '2026-07-01T00:00:00.000Z',
        currentPeriodEndAt: localNoon(2026, 8, 1),
        entitlementValidUntil: '2026-08-02T00:00:00.000Z',
        cancelAtPeriodEnd: false,
        effectivePlan: {
          version: 1 as const,
          product: { code: 'plus', kind: 'SUBSCRIPTION' as const, level: 1 },
          offer: { code: 'plus_month', interval: 'MONTH' as const },
          terms: { amount: '9', currency: 'usd', creditAmount: '100', rolloverCap: '0' },
          capturedAt: '2026-07-01T00:00:00.000Z',
        },
        purchaseAttemptId: null,
        paymentAction: null,
      },
    }));

    render(<BillingPage />);

    expect(await screen.findByText('Configured subscription')).toBeTruthy();
    expect(screen.getByText('billing.subscriptionStatus.ACTIVE')).toBeTruthy();
    expect(
      screen.getByText((text) =>
        text.startsWith('billing.settings.subscriptionCard.priceInterval'),
      ),
    ).toBeTruthy();
    expect(
      screen.getByText((text) =>
        text.startsWith('billing.settings.subscriptionCard.includedCredits'),
      ),
    ).toBeTruthy();
    expect(
      screen.getByText('billing.settings.subscriptionCard.renewsAt:{"date":"2026/08/01"}'),
    ).toBeTruthy();
    await openSubscriptionManagementMenu();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.changeAction' }),
    ).toBeTruthy();
  });

  it('preserves the server order for offers within the same product', async () => {
    window.electronAPI.billing.getCatalog = vi.fn(async () => ({
      products: [
        {
          code: 'ordered_topup',
          name: 'Ordered top-up',
          kind: 'CREDIT_TOPUP' as const,
          level: null,
          sortOrder: 1,
          offers: [
            {
              code: 'z_twenty',
              interval: null,
              currency: 'cny',
              amount: '20',
              minAmount: null,
              maxAmount: null,
              creditAmount: '20',
              rolloverCap: null,
              purchaseOptions: [
                {
                  id: 'listing_twenty',
                  provider: 'alipay',
                  capability: 'ONE_TIME_PAYMENT' as const,
                  paymentAction: 'QR_CODE' as const,
                },
              ],
            },
            {
              code: 'a_hundred',
              interval: null,
              currency: 'cny',
              amount: '100',
              minAmount: null,
              maxAmount: null,
              creditAmount: '100',
              rolloverCap: null,
              purchaseOptions: [
                {
                  id: 'listing_hundred',
                  provider: 'alipay',
                  capability: 'ONE_TIME_PAYMENT' as const,
                  paymentAction: 'QR_CODE' as const,
                },
              ],
            },
          ],
        },
      ],
    }));

    render(<BillingPage />);
    fireEvent.click(await screen.findByText('billing.settings.topupCard.action'));

    const offerNames = await screen.findAllByText('Ordered top-up');
    const offerButtons = offerNames.map((name) => name.closest('button')!);
    const twenty = new Intl.NumberFormat('en', {
      style: 'currency',
      currency: 'CNY',
    }).format(20);
    const hundred = new Intl.NumberFormat('en', {
      style: 'currency',
      currency: 'CNY',
    }).format(100);
    expect(offerButtons[0].textContent).toContain(twenty);
    expect(offerButtons[1].textContent).toContain(hundred);
    expect(offerButtons[0].parentElement?.className).toContain('divide-y');
    expect(offerButtons[0].parentElement?.className).toContain('rounded-xl');
    expect(
      within(offerButtons[0]).getByText(`billing.credits:{"amount":"${twenty}"}`),
    ).toBeTruthy();
  });

  it('shows an end date for period-end cancellation and omits invalid dates', async () => {
    const subscription = {
      subscriptionId: 'subscription_fixture',
      status: 'ACTIVE' as const,
      currentPeriodStartAt: null,
      currentPeriodEndAt: '2026-08-01T00:00:00.000Z',
      entitlementValidUntil: null,
      cancelAtPeriodEnd: true,
      effectivePlan: null,
      purchaseAttemptId: null,
      paymentAction: null,
    };
    window.electronAPI.billing.getCurrentSubscription = vi
      .fn()
      .mockResolvedValueOnce({ subscription })
      .mockResolvedValueOnce({
        subscription: { ...subscription, currentPeriodEndAt: 'not-a-date' },
      });

    render(<BillingPage />);
    expect(
      await screen.findByText((text) =>
        text.startsWith('billing.settings.subscriptionCard.endsAt'),
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByText('billing.actions.refreshCatalog'));
    await waitFor(() =>
      expect(
        screen.queryByText((text) => text.startsWith('billing.settings.subscriptionCard.endsAt')),
      ).toBeNull(),
    );
    expect(
      screen.queryByText((text) => text.startsWith('billing.settings.subscriptionCard.renewsAt')),
    ).toBeNull();
  });

  it('never renders a payment recovery banner on the settings page', async () => {
    render(<BillingPage />);

    await screen.findByText('billing.balance.title');
    expect(screen.queryByText((text) => text.startsWith('billing.recovery'))).toBeNull();
  });

  it('sorts active grants first and each group by expiry while preserving usage details', async () => {
    const now = Date.now();
    window.electronAPI.billing.getCreditUsage = vi.fn(async () => ({
      available: '68',
      plan: { remaining: '40', used: '60', total: '100' },
      purchased: { remaining: '20', used: '30', total: '50' },
      promotional: { remaining: '8', used: '6', total: '14' },
      promotionalGrants: [
        {
          grantId: 'welcome',
          displayName: 'Welcome grant',
          originalAmount: '10',
          usedAmount: '4',
          remainingAmount: '6',
          expiresAt: new Date(now + 3 * 86_400_000).toISOString(),
          state: 'active' as const,
        },
        {
          grantId: 'depleted',
          displayName: 'Depleted grant',
          originalAmount: '2',
          usedAmount: '2',
          remainingAmount: '0',
          expiresAt: new Date(now + 86_400_000).toISOString(),
          state: 'depleted' as const,
        },
        {
          grantId: 'expired',
          displayName: null,
          originalAmount: '5',
          usedAmount: '1.25',
          remainingAmount: '0',
          expiresAt: new Date(now).toISOString(),
          state: 'expired' as const,
        },
        {
          grantId: 'voided',
          displayName: 'Voided grant',
          originalAmount: '3',
          usedAmount: '0.5',
          remainingAmount: '0',
          expiresAt: new Date(now + 2 * 86_400_000).toISOString(),
          state: 'voided' as const,
        },
        {
          grantId: 'active-sooner',
          displayName: 'Active sooner',
          originalAmount: '2',
          usedAmount: '0',
          remainingAmount: '2',
          expiresAt: new Date(now + 2 * 86_400_000).toISOString(),
          state: 'active' as const,
        },
      ],
      promotionalGrantsComplete: true,
      promotionalGrantConsistency: 'OBSERVED' as const,
      ledgerUpdatedAt: '2026-07-23T12:00:00Z',
      scale: 9 as const,
      observedAt: '2026-07-23T12:00:00Z',
    }));

    render(<BillingPage />);

    expect(await screen.findByText('Welcome grant')).toBeTruthy();
    expect(screen.getByText('Depleted grant')).toBeTruthy();
    expect(screen.getByText('Voided grant')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    expect(screen.getByText('billing.usage.promotionalDetails.unnamed')).toBeTruthy();
    expect(screen.getAllByText('billing.usage.promotionalDetails.states.active')).toHaveLength(2);
    expect(screen.getByText('billing.usage.promotionalDetails.states.depleted')).toBeTruthy();
    expect(screen.getByText('billing.usage.promotionalDetails.states.expired')).toBeTruthy();
    expect(screen.getByText('billing.usage.promotionalDetails.states.voided')).toBeTruthy();

    const grantRows = screen.getAllByRole('listitem');
    for (const [index, name] of [
      'Active sooner', 'Welcome grant', 'billing.usage.promotionalDetails.unnamed',
      'Depleted grant', 'Voided grant',
    ].entries()) {
      expect(within(grantRows[index]).getByText(name)).toBeTruthy();
    }
    const formatter = new Intl.NumberFormat('en', { style: 'currency', currency: 'CNY' });
    for (const [row, usedAmount] of [
      [grantRows[0], 0],
      [grantRows[1], 4],
      [grantRows[2], 1.25],
      [grantRows[3], 2],
      [grantRows[4], 0.5],
    ] as const) {
      const usedLabel = within(row).getByText('billing.usage.promotionalDetails.used');
      expect(usedLabel.nextElementSibling?.textContent).toBe(formatter.format(usedAmount));
    }
    const legacyWarningKey = `billing.usage.promotionalDetails.${[
      'historical',
      'UsageUnavailable',
    ].join('')}`;
    expect(screen.queryByText(legacyWarningKey)).toBeNull();
    expect(screen.getAllByRole('progressbar')).toHaveLength(3);
    expect(window.electronAPI.billing.getBalance).not.toHaveBeenCalled();
  });

  it.each([21, 30])('pages %s grants from the title with disabled boundary buttons and no extra requests', async (count) => {
    window.electronAPI.billing.getCreditUsage = vi.fn(async () => ({
      available: '0',
      plan: { remaining: '0', used: null, total: null },
      purchased: { remaining: '0', used: '0', total: '0' },
      promotional: { remaining: '0', used: null, total: null },
      promotionalGrants: Array.from({ length: count }, (_, index) => ({
        grantId: `history-${index}`, displayName: `Past grant ${index + 1}`,
        originalAmount: '1', usedAmount: '0', remainingAmount: '0',
        expiresAt: '2020-01-01T00:00:00Z', state: 'expired' as const,
      })),
      promotionalGrantsComplete: false, promotionalGrantConsistency: 'OBSERVED' as const,
      ledgerUpdatedAt: null, scale: 9 as const, observedAt: '2026-11-17T00:00:00Z',
    }));
    render(<BillingPage />);
    await screen.findByText('Past grant 1');
    const header = within(screen.getByRole('heading', {
      name: 'billing.usage.promotionalDetails.title',
    }).parentElement!);
    const previous = header.getByRole('button', { name: 'billing.orders.history.previous' });
    const next = header.getByRole('button', { name: 'billing.orders.history.next' });
    expect(header.getByText(`billing.usage.promotionalDetails.count:{"count":${count}}`)).toBeTruthy();
    expect(header.getByText('1/3')).toBeTruthy();
    expect(previous.hasAttribute('disabled')).toBe(true);
    expect(next.hasAttribute('disabled')).toBe(false);
    expect(screen.getAllByRole('listitem')).toHaveLength(10);
    expect(screen.getByText('Past grant 10')).toBeTruthy();
    expect(screen.queryByText('Past grant 11')).toBeNull();
    fireEvent.click(previous);
    expect(header.getByText('1/3')).toBeTruthy();
    fireEvent.click(next);
    expect(header.getByText('2/3')).toBeTruthy();
    expect(screen.getByText('Past grant 11')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(10);
    expect(previous.hasAttribute('disabled')).toBe(false);
    fireEvent.click(next);
    expect(header.getByText('3/3')).toBeTruthy();
    expect(next.hasAttribute('disabled')).toBe(true);
    expect(previous.hasAttribute('disabled')).toBe(false);
    expect(screen.getAllByRole('listitem')).toHaveLength(count - 20);
    expect(screen.getByText(`Past grant ${count}`)).toBeTruthy();
    expect(screen.queryByText('Past grant 20')).toBeNull();
    fireEvent.click(next);
    expect(header.getByText('3/3')).toBeTruthy();
    fireEvent.click(previous);
    expect(header.getByText('2/3')).toBeTruthy();
    expect(screen.getByText('Past grant 11')).toBeTruthy();
    expect(screen.getByText(`billing.usage.promotionalDetails.incomplete:{"count":${count}}`)).toBeTruthy();
    expect(window.electronAPI.billing.getCreditUsage).toHaveBeenCalledTimes(1);
  });

  it.each([0, 9, 10])('shows %s grants without pagination and retains the empty state', async (count) => {
    window.electronAPI.billing.getCreditUsage = vi.fn(async () => ({
      available: '0',
      plan: { remaining: '0', used: null, total: null },
      purchased: { remaining: '0', used: '0', total: '0' },
      promotional: { remaining: '0', used: '0', total: '0' },
      promotionalGrants: Array.from({ length: count }, (_, index) => ({
        grantId: `past-${index}`, displayName: `Past grant ${index + 1}`, originalAmount: '1',
        usedAmount: '0', remainingAmount: '0', expiresAt: '2020-01-01T00:00:00Z',
        state: 'expired' as const,
      })),
      promotionalGrantsComplete: true, promotionalGrantConsistency: 'OBSERVED' as const,
      ledgerUpdatedAt: null, scale: 9 as const, observedAt: '2026-11-17T00:00:00Z',
    }));
    render(<BillingPage />);
    expect(await screen.findByText(count > 0
      ? 'Past grant 1' : 'billing.usage.promotionalDetails.empty')).toBeTruthy();
    expect(screen.queryAllByRole('listitem')).toHaveLength(count);
    expect(screen.queryByRole('button', { name: 'billing.orders.history.previous' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'billing.orders.history.next' })).toBeNull();
  });

  it.each([
    ['en', 'Rollover grant'],
    ['zh-CN', '滚存额度'],
  ])('localizes rollover grants in %s and preserves other grant names', async (locale, name) => {
    await i18n.changeLanguage(locale);
    const grant = {
      originalAmount: '10', usedAmount: '0', remainingAmount: '10',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), state: 'active' as const,
    };
    window.electronAPI.billing.getCreditUsage = vi.fn(async () => ({
      available: '30',
      plan: { remaining: '0', used: null, total: null },
      purchased: { remaining: '0', used: '0', total: '0' },
      promotional: { remaining: '30', used: '0', total: '30' },
      promotionalGrants: [
        { ...grant, grantId: 'rollover', displayName: 'Server fallback',
          source: { type: 'subscription_rollover' as const } },
        { ...grant, grantId: 'other', displayName: '滚存额度' },
        { ...grant, grantId: 'null-source', displayName: 'Other gift', source: null },
      ],
      promotionalGrantsComplete: true, promotionalGrantConsistency: 'OBSERVED' as const,
      ledgerUpdatedAt: null, scale: 9 as const, observedAt: '2026-11-17T00:00:00Z',
    }));
    render(<BillingPage />);
    const rows = within(await screen.findByRole('list')).getAllByRole('listitem');
    expect(within(rows[0]).getByText(name)).toBeTruthy();
    expect(screen.queryByText('Server fallback')).toBeNull();
    expect(within(rows[1]).getByText('滚存额度')).toBeTruthy();
    expect(within(rows[2]).getByText('Other gift')).toBeTruthy();
  });

  it('shows gift card and localized rollover names from the same usage response', async () => {
    const grant = {
      originalAmount: '10', usedAmount: '0', remainingAmount: '10',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), state: 'active' as const,
    };
    window.electronAPI.billing.getCreditUsage = vi.fn(async () => ({
      available: '30',
      plan: { remaining: '0', used: '0', total: '0' },
      purchased: { remaining: '0', used: '0', total: '0' },
      promotional: { remaining: '30', used: '0', total: '30' },
      promotionalGrants: [
        { ...grant, grantId: 'gift', displayName: 'Server gift fallback',
          source: { type: 'gift_card' as const, senderName: 'Sample sender' } },
        { ...grant, grantId: 'rollover', displayName: 'Server rollover fallback',
          source: { type: 'subscription_rollover' as const } },
        { ...grant, grantId: 'other', displayName: 'Other grant', source: null },
      ],
      promotionalGrantsComplete: true, promotionalGrantConsistency: 'OBSERVED' as const,
      ledgerUpdatedAt: null, scale: 9 as const, observedAt: '2026-11-17T00:00:00Z',
    }));
    render(<BillingPage />);
    const rows = within(await screen.findByRole('list')).getAllByRole('listitem');
    expect(within(rows[0]).getByText('billing.usage.promotionalDetails.giftCard:{"sender":"Sample sender"}')).toBeTruthy();
    expect(within(rows[1]).getByText('Rollover grant')).toBeTruthy();
    expect(within(rows[2]).getByText('Other grant')).toBeTruthy();
    expect(screen.queryByText('Server gift fallback')).toBeNull();
    expect(screen.queryByText('Server rollover fallback')).toBeNull();
  });

  it('names a redeemed gift card with its sender, and keeps other grants as they were', async () => {
    const grant = (grantId: string, extra: Record<string, unknown>) => ({
      grantId,
      displayName: null,
      originalAmount: '20',
      usedAmount: '0',
      remainingAmount: '20',
      expiresAt: '2026-08-01T00:00:00Z',
      state: 'active' as const,
      ...extra,
    });
    window.electronAPI.billing.getCreditUsage = vi.fn(async () => ({
      available: '60',
      plan: { remaining: '0', used: '0', total: '0' },
      purchased: { remaining: '0', used: '0', total: '0' },
      promotional: { remaining: '60', used: '0', total: '60' },
      promotionalGrants: [
        grant('gift', { source: { type: 'gift_card' as const, senderName: 'Cindy Team' } }),
        grant('named', { displayName: 'Welcome grant' }),
        grant('plain', {}),
      ],
      promotionalGrantsComplete: true,
      promotionalGrantConsistency: 'OBSERVED' as const,
      ledgerUpdatedAt: '2026-07-23T12:00:00Z',
      scale: 9 as const,
      observedAt: '2026-07-23T12:00:00Z',
    }));

    render(<BillingPage />);

    expect(await screen.findByText('Welcome grant')).toBeTruthy();
    const rows = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(within(rows[0]).getByText((text) => text.startsWith('billing.usage.promotionalDetails.giftCard'))).toBeTruthy();
    expect(rows[0].textContent).toContain('Cindy Team');
    expect(within(rows[2]).getByText('billing.usage.promotionalDetails.unnamed')).toBeTruthy();
    expect(screen.getAllByText((text) => text.startsWith('billing.usage.promotionalDetails.giftCard'))).toHaveLength(1);
  });

  it('refreshes the balance and XD models once when a top-up succeeds', async () => {
    const pendingOrder = {
      orderId: 'order_paid',
      productCode: 'credit_topup',
      offerCode: 'credit_topup_custom',
      amount: '10',
      currency: 'cny',
      status: 'PENDING' as const,
      paymentAction: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
    };
    Object.assign(checkout.state, {
      open: true,
      kind: 'TOPUP',
      phase: 'AWAITING_PAYMENT',
      order: pendingOrder,
    });
    const getBalance = window.electronAPI.billing.getBalance;
    const view = render(<BillingPage />);
    await waitFor(() => expect(getBalance).toHaveBeenCalledTimes(1));

    Object.assign(checkout.state, {
      phase: 'COMPLETED',
      order: {
        ...pendingOrder,
        status: 'SUCCEEDED',
        fulfillmentStatus: 'FAILED',
      },
    });
    view.rerender(<BillingPage />);
    await waitFor(() => expect(getBalance).toHaveBeenCalledTimes(2));
    expect(screen.getByText('billing.checkout.completedTitle')).toBeTruthy();
    expect(screen.getByText('billing.checkout.paymentCompleted')).toBeTruthy();
    expect(screen.queryByText('billing.recovery.title')).toBeNull();
    expect(
      screen.queryByText((text) => text.startsWith('billing.recovery.continueTopup')),
    ).toBeNull();

    view.rerender(<BillingPage />);
    expect(getBalance).toHaveBeenCalledTimes(2);
    expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledWith('xd');
    expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledTimes(1);
  });

  it('force-refreshes the XD model catalog once when a subscription becomes active', async () => {
    const pendingSubscription = {
      subscriptionId: 'subscription_pending',
      status: 'INCOMPLETE' as const,
      currentPeriodStartAt: null,
      currentPeriodEndAt: null,
      entitlementValidUntil: null,
      cancelAtPeriodEnd: false,
      effectivePlan: null,
      purchaseAttemptId: 'attempt_subscription',
      paymentAction: null,
    };
    Object.assign(checkout.state, {
      open: true,
      kind: 'SUBSCRIPTION',
      phase: 'AWAITING_PAYMENT',
      subscription: pendingSubscription,
    });
    const view = render(<BillingPage />);
    await waitFor(() => expect(window.electronAPI.billing.getBalance).toHaveBeenCalledTimes(1));

    Object.assign(checkout.state, {
      phase: 'COMPLETED',
      subscription: { ...pendingSubscription, status: 'ACTIVE' as const },
    });
    view.rerender(<BillingPage />);

    await waitFor(() =>
      expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledWith('xd'),
    );
    view.rerender(<BillingPage />);
    expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledTimes(1);
  });

  it('offers Buy Gift Card only when the catalog sells gift cards', async () => {
    const view = render(<BillingPage />);
    await screen.findByText('billing.giftCard.action');
    expect(screen.queryByText('billing.giftCardPurchase.action')).toBeNull();
    view.unmount();

    const getCatalog = window.electronAPI.billing.getCatalog as ReturnType<typeof vi.fn>;
    getCatalog.mockResolvedValueOnce({
      products: [{
        code: 'gift_card', name: 'Gift card', kind: 'GIFT_CARD', level: null, sortOrder: 2,
        offers: [{
          code: 'gift_card_100', interval: null, currency: 'cny', amount: '100', minAmount: null,
          maxAmount: null, creditAmount: '100', rolloverCap: null,
          purchaseOptions: [{ id: 'listing_alipay', provider: 'alipay', capability: 'ONE_TIME_PAYMENT', paymentAction: 'QR_CODE' }],
        }],
      }],
    });
    render(<BillingPage />);
    expect(await screen.findByText('billing.giftCardPurchase.action')).toBeTruthy();
  });

  it('turns a paid gift card checkout into the cards-ready dialog for that order', async () => {
    const giftOrder = {
      orderId: 'order_gift',
      productCode: 'gift_card',
      offerCode: 'gift_card_100',
      amount: '200',
      currency: 'cny',
      status: 'PENDING' as const,
      paymentAction: null,
      productKind: 'GIFT_CARD' as const,
      quantity: 2,
      createdAt: '2026-11-19T08:00:00.000Z',
      updatedAt: '2026-11-19T08:00:00.000Z',
    };
    const purchased = (cardId: string, orderId: string, codeTail: string) => ({
      cardId, orderId, faceCode: 'cat', face: null, amount: '100', currency: 'cny', senderName: '小鱼',
      message: '生日快乐', codeTail, status: 'UNCLAIMED' as const, claimedAt: null,
      claimedByName: null, purchasedAt: '2026-11-19T08:01:00.000Z', email: null,
    });
    const listPurchasedGiftCards = vi.fn(async () => ({
      cards: [
        purchased('card_1', 'order_gift', '7KQ2'),
        purchased('card_2', 'order_gift', 'M3XD'),
        purchased('card_old', 'order_old', 'Q8TR'),
      ],
      nextCursor: null,
      emailSupported: false,
    }));
    window.electronAPI.billing.listPurchasedGiftCards = listPurchasedGiftCards;
    window.electronAPI.billing.revealPurchasedGiftCard = vi.fn(async () => ({
      code: 'C012-3456-789A-BCDE',
      claimUrl: 'https://share.example.test/gift?face=cat#C012-3456-789A-BCDE',
    }));
    Object.assign(checkout.state, {
      open: true,
      kind: 'TOPUP',
      phase: 'AWAITING_PAYMENT',
      order: giftOrder,
    });
    const view = render(<BillingPage />);
    await waitFor(() => expect(listPurchasedGiftCards).toHaveBeenCalledTimes(1));
    const getBalance = window.electronAPI.billing.getBalance as ReturnType<typeof vi.fn>;
    const balanceCalls = getBalance.mock.calls.length;

    Object.assign(checkout.state, { phase: 'COMPLETED', order: { ...giftOrder, status: 'SUCCEEDED' } });
    view.rerender(<BillingPage />);

    await screen.findByText('billing.giftCardPurchase.done.title:{"count":2}');
    expect(checkout.close).toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByText(/billing\.giftCardPurchase\.done\.cardTitle/)).toHaveLength(2);
    expect(within(dialog).queryByText(/Q8TR/)).toBeNull();
    expect(modelCatalogMocks.refreshBuiltinProviderModels).not.toHaveBeenCalled();
    expect(getBalance.mock.calls.length).toBe(balanceCalls);

    fireEvent.click(within(dialog).getAllByRole('button', { name: /billing\.giftCardPurchase\.actions\.copyLink/ })[0]!);
    await waitFor(() => expect(uiMocks.clipboardWriteText)
      .toHaveBeenCalledWith('https://share.example.test/gift?face=cat#C012-3456-789A-BCDE'));
    expect(window.electronAPI.billing.revealPurchasedGiftCard).toHaveBeenCalledWith({ cardId: 'card_1', faceCode: 'cat' });
  });

  it.each([
    ['an outage', () => new Error('timeout'), true],
    ['an old server', () => Object.assign(new Error('[NOT_FOUND] no route'), { code: 'NOT_FOUND' as const }), false],
  ])('shows the purchased-card load failure after %s only when it is real', async (_label, failure, shown) => {
    const list = vi.fn(async () => {
      throw failure();
    });
    window.electronAPI.billing.listPurchasedGiftCards = list;
    render(<BillingPage />);
    await waitFor(() => expect(list).toHaveBeenCalled());
    if (shown) {
      expect(await screen.findByText('billing.giftCardPurchase.list.loadFailed')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'billing.giftCardPurchase.list.retry' })).toBeTruthy();
    } else {
      await waitFor(() => expect(screen.queryByText('billing.giftCardPurchase.list.loadFailed')).toBeNull());
      expect(screen.queryByText('billing.giftCardPurchase.list.title')).toBeNull();
    }
  });

  it('shows a card held by a pending refund or chargeback as processing, without actions', async () => {
    const held = {
      cardId: 'card_held', orderId: 'order_gift', faceCode: 'cat', face: null, amount: '100', currency: 'cny',
      senderName: '小鱼', message: null, codeTail: '7KQ2', status: 'ON_HOLD' as const, claimedAt: null,
      claimedByName: null, purchasedAt: '2026-11-19T08:01:00.000Z', email: null,
    };
    window.electronAPI.billing.listPurchasedGiftCards = vi.fn(async () => ({
      cards: [held], nextCursor: null, emailSupported: true,
    }));
    render(<BillingPage />);
    expect(await screen.findByText(/billing\.giftCardPurchase\.list\.status\.onHold/)).toBeTruthy();
    expect(screen.getByRole('img', { name: /billing\.giftCard\.cardLabel/ }).closest('.opacity-50')).toBeNull();
    expect(screen.queryByText(/billing\.giftCardPurchase\.list\.status\.refunded/)).toBeNull();
    expect(screen.queryByRole('button', { name: /billing\.giftCardPurchase\.actions\./ })).toBeNull();
  });

  it.each([
    ['shows the cards once they appear', 3, 'billing.giftCardPurchase.done.title:{"count":1}'],
    ['gives up after a bounded wait', 1 + PURCHASED_CARDS_RETRY_DELAYS_MS.length, 'billing.giftCardPurchase.done.missing'],
  ])('keeps fetching a paid order\'s cards (%s)', async (_label, reads, text) => {
    vi.useFakeTimers();
    try {
      const issued = {
        cardId: 'card_new', orderId: 'order_gift', faceCode: 'cat', face: null, amount: '100', currency: 'cny',
        senderName: '小鱼', message: null, codeTail: '7KQ2', status: 'UNCLAIMED' as const, claimedAt: null,
        claimedByName: null, purchasedAt: '2026-11-19T08:01:00.000Z', email: null,
      };
      const empty = { cards: [], nextCursor: null, emailSupported: false };
      const list = vi.fn()
        .mockResolvedValueOnce(empty)
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValue(reads === 3 ? { ...empty, cards: [issued] } : empty);
      window.electronAPI.billing.listPurchasedGiftCards = list;
      const giftOrder = {
        orderId: 'order_gift', productCode: 'gift_card', offerCode: 'gift_card_100', amount: '100',
        currency: 'cny', status: 'PENDING' as const, paymentAction: null, productKind: 'GIFT_CARD' as const,
        quantity: 1, createdAt: '2026-11-19T08:00:00.000Z', updatedAt: '2026-11-19T08:00:00.000Z',
      };
      Object.assign(checkout.state, { open: true, kind: 'TOPUP', phase: 'AWAITING_PAYMENT', order: giftOrder });
      const view = render(<BillingPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(list).toHaveBeenCalledTimes(1);
      Object.assign(checkout.state, { phase: 'COMPLETED', order: { ...giftOrder, status: 'SUCCEEDED' } });
      view.rerender(<BillingPage />);
      for (const delay of [...PURCHASED_CARDS_RETRY_DELAYS_MS, 30_000]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
      }
      expect(list).toHaveBeenCalledTimes(reads);
      expect(screen.getByText(text)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops fetching a paid order\'s cards once the dialog is closed', async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn(async () => ({ cards: [], nextCursor: null, emailSupported: false }));
      window.electronAPI.billing.listPurchasedGiftCards = list;
      const giftOrder = {
        orderId: 'order_gift', productCode: 'gift_card', offerCode: 'gift_card_100', amount: '100',
        currency: 'cny', status: 'PENDING' as const, paymentAction: null, productKind: 'GIFT_CARD' as const,
        quantity: 1, createdAt: '2026-11-19T08:00:00.000Z', updatedAt: '2026-11-19T08:00:00.000Z',
      };
      Object.assign(checkout.state, { open: true, kind: 'TOPUP', phase: 'AWAITING_PAYMENT', order: giftOrder });
      const view = render(<BillingPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      Object.assign(checkout.state, { phase: 'COMPLETED', order: { ...giftOrder, status: 'SUCCEEDED' } });
      view.rerender(<BillingPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(list).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole('button', { name: 'billing.actions.close' }));
      for (const delay of PURCHASED_CARDS_RETRY_DELAYS_MS) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
      }
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['rejected', 'reject'],
    ['resolved', 'resolve'],
  ])('does nothing once unmounted when a code request comes back %s', async (_label, outcome) => {
    const list = vi.fn(async () => ({ cards: [], nextCursor: null, emailSupported: false }));
    window.electronAPI.billing.listPurchasedGiftCards = list;
    let settle: (ok: boolean) => void = () => undefined;
    window.electronAPI.billing.revealPurchasedGiftCard = vi.fn(() => new Promise<BillingPurchasedGiftCardCode>((resolve, reject) => {
      settle = (ok) => (ok
        ? resolve({ code: 'C012-3456-789A-BCDE', claimUrl: null })
        : reject(Object.assign(new Error('[PRECONDITION_FAILED] claimed'), { code: 'PRECONDITION_FAILED' as const })));
    }));
    const { result, unmount } = renderHook(() => usePurchasedGiftCards());
    const copied = result.current.copy({
      cardId: 'card_1', orderId: 'order_gift', faceCode: 'cat', face: null, amount: '100', currency: 'cny',
      senderName: '小鱼', message: null, codeTail: '7KQ2', status: 'UNCLAIMED', claimedAt: null,
      claimedByName: null, purchasedAt: '2026-11-19T08:01:00.000Z', email: null,
    }, 'code');
    unmount();
    settle(outcome === 'resolve');
    await expect(copied).resolves.toBe(false);
    expect(uiMocks.toastError).not.toHaveBeenCalled();
    expect(uiMocks.toastSuccess).not.toHaveBeenCalled();
    expect(uiMocks.clipboardWriteText).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  describe('sending a bought card by email', () => {
    const freezeClock = () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-19T08:06:00.000Z'));
    };
    afterEach(() => {
      vi.useRealTimers();
    });
    const later = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
    const card = (overrides: Partial<BillingPurchasedGiftCard> = {}): BillingPurchasedGiftCard => ({
      cardId: 'card_mail', orderId: 'order_gift', faceCode: 'cat', face: null, amount: '100', currency: 'cny',
      senderName: '小鱼', message: '生日快乐', codeTail: '7KQ2', status: 'UNCLAIMED', claimedAt: null,
      claimedByName: null, purchasedAt: '2026-11-19T08:01:00.000Z', email: null, ...overrides,
    });
    const delivery = (
      status: NonNullable<BillingPurchasedGiftCard['email']>['status'],
      nextInSeconds = 60,
    ): BillingPurchasedGiftCard['email'] => ({
      recipient: 'friend@example.com', status, updatedAt: '2026-11-19T08:05:00.000Z',
      nextAvailableAt: later(nextInSeconds),
    });
    const page = (cards: BillingPurchasedGiftCard[], emailSupported = true) =>
      ({ cards, nextCursor: null, emailSupported });

    async function openEmailDialog() {
      const more = await screen.findByRole('button', { name: 'billing.giftCardPurchase.actions.more' });
      fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'billing.giftCardPurchase.actions.sendEmail' }));
      return screen.findByLabelText('billing.giftCardPurchase.email.recipient') as Promise<HTMLInputElement>;
    }

    it('sends an unclaimed card to the address the buyer typed and shows it as sending', async () => {
      window.electronAPI.billing.listPurchasedGiftCards = vi.fn(async () => page([card()]));
      const send = vi.fn(async () => ({ ok: true as const, card: card({ email: delivery('PENDING') }) }));
      window.electronAPI.billing.sendPurchasedGiftCardEmail = send;
      render(<BillingPage />);

      const input = await openEmailDialog();
      expect(input.value).toBe('');
      fireEvent.change(input, { target: { value: ' friend@example.com ' } });
      fireEvent.click(screen.getByRole('button', { name: 'billing.giftCardPurchase.email.send' }));

      await waitFor(() => expect(send).toHaveBeenCalledWith({ cardId: 'card_mail', email: 'friend@example.com' }));
      expect(uiMocks.toastSuccess).toHaveBeenCalledWith('billing.giftCardPurchase.toasts.emailQueued:{"email":"friend@example.com"}');
      expect(await screen.findByText('billing.giftCardPurchase.email.status.sending:{"email":"friend@example.com"}')).toBeTruthy();
      expect(screen.queryByLabelText('billing.giftCardPurchase.email.recipient')).toBeNull();
      expect(window.electronAPI.billing.listPurchasedGiftCards).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['INVALID_EMAIL', () => ({ ok: false as const, reason: 'INVALID_EMAIL' as const }), 'billing.giftCardPurchase.email.invalid'],
      ['NOT_AVAILABLE', () => ({ ok: false as const, reason: 'NOT_AVAILABLE' as const }), 'billing.giftCardPurchase.toasts.unavailable'],
      ['COOLDOWN', () => ({ ok: false as const, reason: 'COOLDOWN' as const, retryAt: Date.now() + 42_000 }), 'billing.giftCardPurchase.email.cooldown:{"seconds":42}'],
      ['COOLDOWN without a deadline', () => ({ ok: false as const, reason: 'COOLDOWN' as const, retryAt: null }), 'billing.giftCardPurchase.email.cooldown:{"seconds":60}'],
    ])('explains %s in the dialog', async (_reason, result, message) => {
      freezeClock();
      window.electronAPI.billing.listPurchasedGiftCards = vi.fn(async () => page([card()]));
      window.electronAPI.billing.sendPurchasedGiftCardEmail = vi.fn(async () => result());
      render(<BillingPage />);
      const input = await openEmailDialog();
      fireEvent.change(input, { target: { value: 'friend@example.com' } });
      fireEvent.click(screen.getByRole('button', { name: 'billing.giftCardPurchase.email.send' }));
      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.getByLabelText('billing.giftCardPurchase.email.recipient')).toBeTruthy();
      expect(uiMocks.toastSuccess).not.toHaveBeenCalled();
    });

    it('starts from the last recipient and waits out the cooldown before sending again', async () => {
      freezeClock();
      window.electronAPI.billing.listPurchasedGiftCards = vi.fn(async () =>
        page([card({ email: delivery('SENT', 30) })]));
      render(<BillingPage />);
      expect(await screen.findByText('billing.giftCardPurchase.email.status.sent:{"email":"friend@example.com"}')).toBeTruthy();
      const input = await openEmailDialog();
      expect(input.value).toBe('friend@example.com');
      expect(screen.getByText('billing.giftCardPurchase.email.cooldown:{"seconds":30}')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'billing.giftCardPurchase.email.send' }).hasAttribute('disabled')).toBe(true);
    });

    it('does not offer sending by email when the server cannot send', async () => {
      window.electronAPI.billing.listPurchasedGiftCards = vi.fn(async () => page([card()], false));
      render(<BillingPage />);
      const more = await screen.findByRole('button', { name: 'billing.giftCardPurchase.actions.more' });
      fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
      await screen.findByRole('menuitem', { name: 'billing.giftCardPurchase.actions.copyCode' });
      expect(screen.queryByRole('menuitem', { name: 'billing.giftCardPurchase.actions.sendEmail' })).toBeNull();
    });

    it.each([
      ['keeps waiting', () => delivery('SENDING'), 'visible', 1 + EMAIL_REFRESH_MAX_ROUNDS],
      ['stops once sent', () => delivery('SENT'), 'visible', 2],
      ['pauses while hidden', () => delivery('SENDING'), 'hidden', 1],
      ['keeps going after a failed read', 'fail-then-sent', 'visible', 3],
    ] as const)('re-reads delivery status at most a few times (%s)', async (_label, next, visibility, reads) => {
      vi.useFakeTimers();
      const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(visibility);
      try {
        const list = next === 'fail-then-sent'
          ? vi.fn()
            .mockResolvedValueOnce(page([card({ email: delivery('PENDING') })]))
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValue(page([card({ email: delivery('SENT') })]))
          : vi.fn()
            .mockResolvedValueOnce(page([card({ email: delivery('PENDING') })]))
            .mockResolvedValue(page([card({ email: next() })]));
        window.electronAPI.billing.listPurchasedGiftCards = list;
        const { result, unmount } = renderHook(() => usePurchasedGiftCards());
        await act(async () => {
          await result.current.reload();
        });
        for (let round = 0; round < EMAIL_REFRESH_MAX_ROUNDS + 2; round += 1) {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(EMAIL_REFRESH_DELAY_MS);
          });
        }
        expect(list).toHaveBeenCalledTimes(reads);
        unmount();
      } finally {
        visibilityState.mockRestore();
        vi.useRealTimers();
      }
    });

    it('re-reads the page that holds an emailed card loaded through "load more"', async () => {
      vi.useFakeTimers();
      try {
        const older = card({ cardId: 'card_older', email: delivery('PENDING') });
        const list = vi.fn(async (payload: { limit: number; cursor?: string }) => payload.cursor === 'cursor_2'
          ? page([list.mock.calls.length > 2 ? { ...older, email: delivery('SENT') } : older])
          : { ...page([card()]), nextCursor: 'cursor_2' });
        window.electronAPI.billing.listPurchasedGiftCards = list;
        const { result, unmount } = renderHook(() => usePurchasedGiftCards());
        await act(async () => {
          await result.current.reload();
        });
        await act(async () => {
          await result.current.loadMore();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(EMAIL_REFRESH_DELAY_MS);
        });
        expect(list).toHaveBeenLastCalledWith({ limit: 20, cursor: 'cursor_2' });
        expect(result.current.state.cards.find((item) => item.cardId === 'card_older')?.email?.status).toBe('SENT');
        unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    it('forgets a cached code once that code is redeemed, however it was typed', async () => {
      const reveal = vi.fn(async () => ({ code: 'C012-3456-789A-BCDE', claimUrl: null }));
      window.electronAPI.billing.revealPurchasedGiftCard = reveal;
      window.electronAPI.billing.listPurchasedGiftCards = vi.fn(async () => page([card()]));
      const { result, unmount } = renderHook(() => usePurchasedGiftCards());
      await act(async () => {
        await result.current.reload();
      });
      await act(async () => {
        await result.current.reveal(card());
        await result.current.reveal(card());
      });
      expect(reveal).toHaveBeenCalledTimes(1);
      act(() => result.current.forgetCode('c0123456789abcde'));
      await act(async () => {
        await result.current.reveal(card());
      });
      expect(reveal).toHaveBeenCalledTimes(2);
      unmount();
    });

    it('does not let a late send-to-email result overwrite a newer reload', async () => {
      const pending = card();
      const redeemed = { ...pending, status: 'REDEEMED_BY_YOU' as const, claimedAt: '2026-11-19T08:10:00.000Z' };
      let resolveSend: (value: unknown) => void = () => undefined;
      window.electronAPI.billing.sendPurchasedGiftCardEmail = vi.fn(
        () => new Promise((resolve) => { resolveSend = resolve; }),
      ) as never;
      const list = vi.fn()
        .mockResolvedValueOnce(page([pending]))
        .mockResolvedValue(page([redeemed]));
      window.electronAPI.billing.listPurchasedGiftCards = list;
      const { result, unmount } = renderHook(() => usePurchasedGiftCards());
      await act(async () => {
        await result.current.reload();
      });
      let sent: Promise<unknown> = Promise.resolve();
      act(() => {
        sent = result.current.sendEmail(pending, 'friend@example.com');
      });
      await act(async () => {
        await result.current.reload();
      });
      await act(async () => {
        resolveSend({ ok: true, card: { ...pending, email: delivery('PENDING') } });
        await sent;
      });
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      expect(result.current.state.cards.map((item) => item.status)).toEqual(['REDEEMED_BY_YOU']);
      unmount();
    });

    it('drops an email-status refresh that started before a newer reload', async () => {
      vi.useFakeTimers();
      try {
        const pending = card({ email: delivery('PENDING') });
        let resolveStale: (value: unknown) => void = () => undefined;
        const list = vi.fn()
          .mockResolvedValueOnce(page([pending]))
          .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
          .mockResolvedValueOnce(page([{ ...pending, status: 'REDEEMED_BY_YOU', email: delivery('SENT') }]));
        window.electronAPI.billing.listPurchasedGiftCards = list;
        const { result, unmount } = renderHook(() => usePurchasedGiftCards());
        await act(async () => {
          await result.current.reload();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(EMAIL_REFRESH_DELAY_MS);
        });
        expect(list).toHaveBeenCalledTimes(2);
        await act(async () => {
          await result.current.reload();
        });
        await act(async () => {
          resolveStale(page([pending]));
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(result.current.state.cards.map((item) => [item.status, item.email?.status]))
          .toEqual([['REDEEMED_BY_YOU', 'SENT']]);
        unmount();
      } finally {
        vi.useRealTimers();
      }
    });

    it('re-reads at most a few pages per round, one request at a time', async () => {
      vi.useFakeTimers();
      try {
        let active = 0;
        let peak = 0;
        const list = vi.fn(async (payload: { limit: number; cursor?: string }) => {
          active += 1;
          peak = Math.max(peak, active);
          await Promise.resolve();
          active -= 1;
          const index = payload.cursor ? Number(payload.cursor.slice('cursor_'.length)) : 1;
          return {
            ...page([card({ cardId: `card_${index}`, email: delivery('PENDING') })]),
            nextCursor: index < 5 ? `cursor_${index + 1}` : null,
          };
        });
        window.electronAPI.billing.listPurchasedGiftCards = list;
        const { result, unmount } = renderHook(() => usePurchasedGiftCards());
        await act(async () => {
          await result.current.reload();
        });
        for (let loaded = 1; loaded < 5; loaded += 1) {
          await act(async () => {
            await result.current.loadMore();
          });
        }
        expect(result.current.state.cards).toHaveLength(5);
        const before = list.mock.calls.length;
        peak = 0;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(EMAIL_REFRESH_DELAY_MS);
        });
        expect(list.mock.calls.length - before).toBe(EMAIL_REFRESH_MAX_PAGES);
        expect(peak).toBe(1);
        unmount();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('refreshes the balance and XD models once a gift card is redeemed', async () => {
    const card = {
      status: 'AVAILABLE' as const,
      amount: '20',
      faceCode: 'cindy',
      face: null,
      senderName: 'Cindy Team',
      message: null,
      destination: 'PROMOTIONAL' as const,
      claimDeadline: '2026-12-31T16:00:00.000Z',
      validityDays: 90,
      claimedAt: null,
    };
    window.electronAPI.billing.previewGiftCard = vi.fn(async () => ({ ok: true as const, card }));
    window.electronAPI.billing.redeemGiftCard = vi.fn(async () => ({
      ok: true as const,
      card: { ...card, status: 'CLAIMED_BY_YOU' as const, claimedAt: '2026-11-16T12:00:00.000Z' },
      credit: { state: 'APPLIED' as const, amount: '20', expiresAt: '2027-02-14T12:00:00.000Z' },
    }));
    const getBalance = window.electronAPI.billing.getBalance;
    render(<BillingPage />);
    await waitFor(() => expect(getBalance).toHaveBeenCalledTimes(1));

    fireEvent.click(await screen.findByRole('button', { name: 'billing.giftCard.action' }));
    const input = within(await screen.findByRole('alertdialog'));
    fireEvent.change(input.getByRole('textbox'), { target: { value: 'C0123456789ABCDE' } });
    fireEvent.click(input.getByRole('button', { name: 'billing.giftCard.continue' }));
    const confirm = await screen.findByRole('button', { name: 'billing.giftCard.confirmAction' });
    expect(modelCatalogMocks.refreshBuiltinProviderModels).not.toHaveBeenCalled();
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledWith('xd'),
    );
    expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledTimes(1);
    expect(getBalance).toHaveBeenCalledTimes(2);
  });

  it.each([
    'https://qr.alipay.example/live',
    'weixin://wxpay/bizpayurl?pr=fixture',
  ])('switches to the expired hint once the server stops issuing %s', async (value) => {
    const order = {
      orderId: 'order_expiring_action',
      productCode: 'credit_topup',
      offerCode: 'credit_topup_custom',
      amount: '10',
      currency: 'cny',
      status: 'PENDING' as const,
      paymentAction: {
        type: 'QR_CODE' as const,
        value,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
    };
    Object.assign(checkout.state, {
      open: true,
      kind: 'TOPUP',
      phase: 'AWAITING_PAYMENT',
      order,
    });

    const view = render(<BillingPage />);
    const qrCode = await screen.findByAltText('billing.checkout.qrAlt');
    expect(qrCode.parentElement?.querySelectorAll('img')).toHaveLength(2);
    expect(vi.mocked(QRCode.toDataURL)).toHaveBeenCalledWith(
      order.paymentAction.value,
      expect.objectContaining({ errorCorrectionLevel: 'H', margin: 4, width: 320 }),
    );
    expect(screen.queryByText('billing.checkout.actionExpiredBody')).toBeNull();

    Object.assign(checkout.state, { order: { ...order, paymentAction: null } });
    view.rerender(<BillingPage />);
    expect(await screen.findByText('billing.checkout.actionExpiredBody')).toBeTruthy();
    expect(screen.queryByAltText('billing.checkout.qrAlt')).toBeNull();
  });

  it('opens a Stripe Checkout redirect automatically once and keeps the manual fallback', async () => {
    const url = 'https://checkout.stripe.com/c/pay/session_fixture';
    const subscription = {
      subscriptionId: 'subscription_incomplete',
      status: 'INCOMPLETE' as const,
      currentPeriodStartAt: null,
      currentPeriodEndAt: null,
      entitlementValidUntil: null,
      cancelAtPeriodEnd: false,
      effectivePlan: null,
      purchaseAttemptId: 'attempt_redirect',
      paymentAction: {
        type: 'REDIRECT' as const,
        url,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    Object.assign(checkout.state, {
      open: true,
      kind: 'SUBSCRIPTION',
      phase: 'AWAITING_PAYMENT',
      subscription,
    });
    const openPaymentRedirect = vi.mocked(window.electronAPI.billing.openPaymentRedirect);

    const view = render(<BillingPage />);
    await waitFor(() => expect(openPaymentRedirect).toHaveBeenCalledWith({ url }));

    Object.assign(checkout.state, { subscription: { ...subscription } });
    view.rerender(<BillingPage />);
    expect(openPaymentRedirect).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('billing.checkout.openPayment'));
    expect(openPaymentRedirect).toHaveBeenCalledTimes(2);
  });

  it('does not show zero or block purchases when balance is not provisioned', async () => {
    window.electronAPI.billing.getBalance = vi.fn(async () => {
      throw Object.assign(new Error('[NOT_FOUND] balance account is not provisioned'), {
        code: 'NOT_FOUND' as const,
      });
    });

    render(<BillingPage />);

    expect(await screen.findByText('billing.balance.notProvisioned')).toBeTruthy();
    expect(
      screen.queryByText(
        new Intl.NumberFormat('en', { style: 'currency', currency: 'CNY' }).format(0),
      ),
    ).toBeNull();
    await waitFor(() =>
      expect(
        screen.getByText('billing.settings.subscriptionCard.action').closest('button'),
      ).toHaveProperty('disabled', false),
    );
    expect(screen.getByText('billing.settings.topupCard.action').closest('button')).toHaveProperty(
      'disabled',
      false,
    );
  });

  it('does not wait for a slow balance response before enabling purchase entry points', async () => {
    window.electronAPI.billing.getBalance = vi.fn(() => new Promise<never>(() => undefined));

    render(<BillingPage />);

    await waitFor(() =>
      expect(
        screen.getByText('billing.settings.subscriptionCard.action').closest('button'),
      ).toHaveProperty('disabled', false),
    );
    expect(screen.getByText('billing.settings.topupCard.action').closest('button')).toHaveProperty(
      'disabled',
      false,
    );
  });

  it.each([
    [undefined, '10', /¥10[.]00$/],
    ['0.000000000', '0', /^[^-]*¥0[.]00$/],
    ['0', '15', /^[^-]*¥15[.]00$/],
    ['5', '20', /^[^-]*¥20[.]00$/],
    ['25', '20', /^[^-]*¥20[.]00$/],
    ['5', '0.000000000', /^-.*¥5[.]00$/],
    ['5', '0', /^-.*¥5[.]00$/],
    ['0.000000001', '0', /^-\(<.*¥0[.]01\)$/],
  ] as const)('shows debt %s only when available balance %s is zero', async (debtCredits, available, amount) => {
    vi.mocked(window.electronAPI.billing.getBalance).mockResolvedValue({
      available, promotionalCredits: available, purchasedCredits: '0', planCredits: '0',
      debtCredits, scale: 9, observedAt: '2026-07-23T12:00:00.000Z',
    });
    render(<BillingPage />);
    const section = screen.getByText('billing.balance.title').closest('section')!;
    expect(await within(section).findByText(amount)).toBeTruthy();
  });

  it('深链 ?intent=topup 直接打开充值弹窗，并把参数摘掉防返回/刷新重复弹', async () => {
    routerState.search = 'tab=billing&intent=topup';

    render(<BillingPage />);

    expect(await screen.findByText('Configured top-up')).toBeTruthy();
    expect(new URLSearchParams(routerState.search).get('intent')).toBeNull();
    expect(new URLSearchParams(routerState.search).get('tab')).toBe('billing');
  });

  it('没有 intent 参数时不自动弹充值弹窗', async () => {
    render(<BillingPage />);

    await screen.findByText('billing.settings.topupCard.action');
    expect(screen.queryByText('Configured top-up')).toBeNull();
  });

  it('深链 ?intent=subscribe 等目录与订阅加载完再打开购买弹窗，并摘掉参数', async () => {
    routerState.search = 'tab=billing&intent=subscribe';

    render(<BillingPage />);

    expect(await screen.findByText('Configured subscription')).toBeTruthy();
    expect(new URLSearchParams(routerState.search).get('intent')).toBeNull();
    expect(new URLSearchParams(routerState.search).get('tab')).toBe('billing');
  });

  it('深链 ?intent=subscribe 在目录加载失败时保留参数，刷新成功后再打开购买弹窗', async () => {
    routerState.search = 'tab=billing&intent=subscribe';
    vi.mocked(window.electronAPI.billing.getCatalog).mockRejectedValueOnce(
      new Error('catalog unavailable'),
    );

    render(<BillingPage />);

    await waitFor(() =>
      expect(
        screen
          .getByRole('button', { name: 'billing.actions.refreshCatalog' })
          .hasAttribute('disabled'),
      ).toBe(false),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(new URLSearchParams(routerState.search).get('intent')).toBe('subscribe');

    fireEvent.click(screen.getByText('billing.actions.refreshCatalog'));

    expect(await screen.findByText('Configured subscription')).toBeTruthy();
    expect(new URLSearchParams(routerState.search).get('intent')).toBeNull();
  });

  it('shows server-visible unavailable offers and only enables purchasable offers', async () => {
    render(<BillingPage />);

    expect(screen.getByText('billing.settings.subscriptionCard.action')).toBeTruthy();
    expect(screen.getByText('billing.settings.topupCard.action')).toBeTruthy();
    expect(screen.queryByText('Configured top-up')).toBeNull();
    expect(screen.queryByText('Configured subscription')).toBeNull();

    fireEvent.click(screen.getByText('billing.settings.topupCard.action'));
    await screen.findByText('Configured top-up');
    expect(screen.getByText('Coming soon top-up').closest('button')).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByText('No-channel top-up').closest('button')).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByText('billing.catalog.unavailableReasons.OFFER_COMING_SOON')).toBeTruthy();
    expect(
      screen.getByText('billing.catalog.unavailableReasons.NO_AVAILABLE_PAYMENT_CHANNEL'),
    ).toBeTruthy();
    expect(screen.queryByText('Unknown-provider offer')).toBeNull();
    expect(screen.queryByText('Unconfigured offer')).toBeNull();
    expect(screen.queryByText('Legacy offer without channel projection')).toBeNull();
    expect(screen.queryByText('Unsupported payment action')).toBeNull();
    expect(screen.queryByText('Unsupported payment capability')).toBeNull();
    expect(screen.queryByText('Configured subscription')).toBeNull();
    expect(screen.queryByText('unknown_provider')).toBeNull();
    expect(screen.queryByText('alipay')).toBeNull();
    expect(screen.queryByText('stripe')).toBeNull();

    const configuredTopup = screen.getByText('Configured top-up').closest('button')!;
    fireEvent.click(configuredTopup);
    expect(configuredTopup.getAttribute('aria-pressed')).toBe('true');
    expect(configuredTopup.className).not.toContain('shadow-[inset');
    expect(await screen.findByText('alipay')).toBeTruthy();
    expect(screen.queryByText('unknown_provider')).toBeNull();
    expect(screen.queryByText('stripe')).toBeNull();

    const alipayOption = screen.getByText('alipay').closest('button')!;
    fireEvent.click(alipayOption);
    expect(alipayOption.getAttribute('aria-pressed')).toBe('true');
    expect(alipayOption.className).not.toContain('shadow-[inset');
    fireEvent.change(screen.getByPlaceholderText('billing.amount.placeholder'), {
      target: { value: '1.001' },
    });
    expect(screen.getByText('billing.actions.pay').closest('button')).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByText('billing.amount.formatError:{"digits":2}')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('billing.actions.close'));
    await waitFor(() => expect(screen.queryByText('Configured top-up')).toBeNull());

    fireEvent.click(screen.getByText('billing.settings.subscriptionCard.action'));
    await screen.findByText('Configured subscription');
    expect(screen.getByText(/^billing\.comparison\.rolloverMonthlySummary:/)).toBeTruthy();
    fireEvent.click(
      (await screen.findByText('Configured subscription'))
        .closest('section')!
        .querySelector('button')!,
    );
    expect(screen.getByText(/^billing\.comparison\.rolloverMonthly:/)).toBeTruthy();
    expect(screen.getByText('stripe')).toBeTruthy();
    expect(screen.queryByText('alipay')).toBeNull();
    fireEvent.click(screen.getByText('stripe').closest('button')!);
    fireEvent.click(screen.getByText('billing.actions.pay'));
    expect(checkout.startSubscription).toHaveBeenCalledWith({
      offerCode: 'plus_month',
      purchaseOptionId: 'listing_stripe',
    });
  });

  it('starts a credit top-up with the selected WeChat Pay option', async () => {
    const getCatalog = vi.mocked(window.electronAPI.billing.getCatalog);
    const catalog = await getCatalog();
    const product = catalog.products.find((item) => item.code === 'credit_topup')!;
    const offer = product.offers[0];
    const purchaseOptions = [
      ...offer.purchaseOptions,
      { id: 'listing_wechat_pay', provider: 'wechat_pay', capability: 'ONE_TIME_PAYMENT' as const, paymentAction: 'QR_CODE' as const },
    ];
    getCatalog.mockResolvedValue({ products: [{ ...product, offers: [{ ...offer, purchaseOptions }] }] });

    render(<BillingPage />);
    fireEvent.click(await screen.findByText('billing.settings.topupCard.action'));
    fireEvent.click(await screen.findByRole('button', { name: /Configured top-up/ }));
    const wechatPay = screen.getByRole('button', { name: /WeChat Pay/ });
    fireEvent.click(wechatPay);
    expect(wechatPay.getAttribute('aria-pressed')).toBe('true');
    fireEvent.change(screen.getByPlaceholderText('billing.amount.placeholder'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: /^billing\.actions\.pay/ }));

    expect(checkout.startTopup).toHaveBeenCalledWith({
      offerCode: 'credit_topup_custom',
      amount: '20',
      purchaseOptionId: 'listing_wechat_pay',
    });
  });

  it('keeps the subscription empty state instead of showing a misleading FREE-only catalog', async () => {
    window.electronAPI.billing.getCatalog = vi.fn(async () => ({ products: [] }));
    render(<BillingPage />);
    fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('billing.catalog.emptyTitle')).toBeTruthy();
    expect(within(dialog).queryByText('billing.comparison.free')).toBeNull();
    expect(within(dialog).queryByText('billing.actions.pay')).toBeNull();
  });

  it.each(['OFFER_COMING_SOON', 'NO_AVAILABLE_PAYMENT_CHANNEL'] as const)(
    'keeps subscription reason %s visible and prevents purchase',
    async (reason) => {
      const catalog = await window.electronAPI.billing.getCatalog();
      const product = catalog.products.find((entry) => entry.kind === 'SUBSCRIPTION')!;
      window.electronAPI.billing.getCatalog = vi.fn(async () => ({
        products: [
          {
            ...product,
            offers: product.offers.map((offer) => ({
              ...offer,
              salesState:
                reason === 'OFFER_COMING_SOON' ? ('COMING_SOON' as const) : ('AVAILABLE' as const),
              purchasable: false,
              unavailableReason: reason,
              purchaseOptions: [],
            })),
          },
        ],
      }));
      render(<BillingPage />);
      fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));
      const dialog = await screen.findByRole('dialog');
      expect(
        await within(dialog).findByText(`billing.catalog.unavailableReasons.${reason}`),
      ).toBeTruthy();
      const button = within(dialog).getByRole('button', {
        name: `billing.catalog.unavailableReasons.${reason}`,
      });
      expect(button).toHaveProperty('disabled', true);
      fireEvent.click(button);
      expect(within(dialog).queryByText('billing.steps.channel.title')).toBeNull();
      expect(checkout.startSubscription).not.toHaveBeenCalled();
    },
  );

  it('uses identical action buttons, restores keyboard focus on back, and opens top-up from FREE', async () => {
    render(<BillingPage />);
    fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));
    const dialog = await screen.findByRole('dialog');
    const purchase = await within(dialog).findByRole('button', { name: /Configured subscription/ });
    const free = within(dialog).getByRole('button', { name: 'billing.comparison.topup' });
    expect(purchase.className).toBe(free.className);
    expect(purchase.hasAttribute('aria-pressed')).toBe(false);
    expect(purchase.className).not.toContain('accent-cta');
    expect(document.activeElement).toBe(purchase);
    fireEvent.click(purchase);
    fireEvent.click(within(dialog).getByRole('button', { name: 'billing.planChange.back' }));
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: /Configured subscription/ }),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'billing.comparison.topup' }));
    expect(await screen.findByRole('dialog', { name: 'billing.dialogs.topup.title' })).toBeTruthy();
    expect(checkout.startTopup).not.toHaveBeenCalled();
    expect(checkout.startSubscription).not.toHaveBeenCalled();
  });

  it('disables stale checkout while catalog refresh is pending or failed and allows retry', async () => {
    const catalog = await window.electronAPI.billing.getCatalog();
    let rejectRefresh!: (error: Error) => void;
    window.electronAPI.billing.getCatalog = vi
      .fn()
      .mockResolvedValueOnce(catalog)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectRefresh = reject;
          }),
      )
      .mockResolvedValueOnce(catalog);
    render(<BillingPage />);
    fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Configured subscription/ }));
    expect(within(dialog).getByRole('button', { name: /^billing\.actions\.pay/ })).toHaveProperty(
      'disabled',
      false,
    );
    fireEvent.click(screen.getByText('billing.actions.refreshCatalog'));
    expect(within(dialog).getByRole('button', { name: /^billing\.actions\.pay/ })).toHaveProperty(
      'disabled',
      true,
    );
    await act(async () => rejectRefresh(new Error('offline')));
    expect(within(dialog).getByText('billing.catalog.errorTitle')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /^billing\.actions\.pay/ })).toBeNull();
    expect(checkout.startSubscription).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'billing.actions.retry' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /Configured subscription/ }));
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: /^billing\.actions\.pay/ })).toHaveProperty(
        'disabled',
        false,
      ),
    );
  });

  it('returns to comparison if the selected offer becomes unavailable after refresh', async () => {
    const catalog = await window.electronAPI.billing.getCatalog();
    const unavailableCatalog = {
      products: catalog.products.map((product) =>
        product.kind === 'SUBSCRIPTION'
          ? {
              ...product,
              offers: product.offers.map((offer) => ({
                ...offer,
                salesState: 'COMING_SOON' as const,
                purchasable: false,
                unavailableReason: 'OFFER_COMING_SOON' as const,
                purchaseOptions: [],
              })),
            }
          : product,
      ),
    };
    window.electronAPI.billing.getCatalog = vi
      .fn()
      .mockResolvedValueOnce(catalog)
      .mockResolvedValueOnce(unavailableCatalog);
    render(<BillingPage />);
    const subscriptionAction = await screen.findByText('billing.settings.subscriptionCard.action');
    await waitFor(() =>
      expect(subscriptionAction.closest('button')).toHaveProperty('disabled', false),
    );
    fireEvent.click(subscriptionAction);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: /Configured subscription/ }));
    fireEvent.click(screen.getByText('billing.actions.refreshCatalog'));
    const action = await within(dialog).findByRole('button', {
      name: 'billing.catalog.unavailableReasons.OFFER_COMING_SOON',
    });
    expect(action).toHaveProperty('disabled', true);
    expect(
      within(dialog).getByText('billing.catalog.unavailableReasons.OFFER_COMING_SOON'),
    ).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: /^billing\.actions\.pay/ })).toBeNull();
    expect(checkout.startSubscription).not.toHaveBeenCalled();
  });

  it('does not expose plan change when an active subscription has no effective plan', async () => {
    window.electronAPI.billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: {
        subscriptionId: 'subscription_fixture',
        status: 'ACTIVE' as const,
        currentPeriodStartAt: null,
        currentPeriodEndAt: null,
        entitlementValidUntil: null,
        cancelAtPeriodEnd: false,
        effectivePlan: null,
        purchaseAttemptId: null,
        paymentAction: null,
      },
    }));

    render(<BillingPage />);

    await openSubscriptionManagementMenu();
    expect(
      await screen.findByRole('menuitem', { name: 'billing.settings.subscriptionCard.action' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('menuitem', { name: 'billing.settings.subscriptionCard.changeAction' }),
    ).toBeNull();
    expect(checkout.startSubscription).not.toHaveBeenCalled();
  });

  it('keeps the current product labeled and blocks duplicate purchase even with another Offer', async () => {
    window.electronAPI.billing.getCatalog = vi.fn(async () => ({
      products: [
        {
          code: 'plus',
          name: 'Configured subscription',
          kind: 'SUBSCRIPTION' as const,
          level: 1,
          sortOrder: 1,
          offers: [
            {
              code: 'plus_month',
              interval: 'MONTH' as const,
              currency: 'usd',
              amount: '9',
              minAmount: null,
              maxAmount: null,
              creditAmount: '100',
              rolloverCap: '0',
              purchaseOptions: [
                {
                  id: 'plus_month_stripe',
                  provider: 'stripe',
                  capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                  paymentAction: 'REDIRECT' as const,
                },
              ],
            },
            {
              code: 'plus_month_more',
              interval: 'MONTH' as const,
              currency: 'usd',
              amount: '1',
              minAmount: null,
              maxAmount: null,
              creditAmount: '250',
              rolloverCap: '0',
              purchaseOptions: [
                {
                  id: 'plus_month_more_stripe',
                  provider: 'stripe',
                  capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                  paymentAction: 'REDIRECT' as const,
                },
              ],
            },
          ],
        },
      ],
    }));
    window.electronAPI.billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: {
        subscriptionId: 'subscription_fixture',
        status: 'ACTIVE' as const,
        currentPeriodStartAt: '2026-07-01T00:00:00.000Z',
        currentPeriodEndAt: '2026-08-01T00:00:00.000Z',
        entitlementValidUntil: '2026-08-02T00:00:00.000Z',
        cancelAtPeriodEnd: true,
        effectivePlan: {
          version: 1 as const,
          product: { code: 'plus', kind: 'SUBSCRIPTION' as const, level: 1 },
          offer: { code: 'plus_month', interval: 'MONTH' as const },
          terms: {
            amount: '9',
            currency: 'usd',
            creditAmount: '100',
            rolloverCap: '0',
          },
          capturedAt: '2026-07-01T00:00:00.000Z',
        },
        purchaseAttemptId: null,
        paymentAction: null,
      },
    }));

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.action');

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    expect(
      within(dialog).getByRole('button', { name: 'billing.catalog.currentPlan' }),
    ).toHaveProperty('disabled', true);
    expect(
      within(dialog).getByText('billing.comparison.credits.MONTH:{"amount":"$250.00"}'),
    ).toBeTruthy();
    expect(checkout.startSubscription).not.toHaveBeenCalled();
  });

  it('defaults within a Product and keeps unavailable state at the Offer level', async () => {
    window.electronAPI.billing.getCatalog = vi.fn(async () => ({
      products: [
        {
          code: 'pro',
          name: 'Pro',
          kind: 'SUBSCRIPTION' as const,
          level: 1,
          sortOrder: 1,
          offers: [
            {
              code: 'pro_month_current',
              interval: 'MONTH' as const,
              currency: 'usd',
              amount: '9',
              minAmount: null,
              maxAmount: null,
              creditAmount: '100',
              rolloverCap: '0',
              purchaseOptions: [
                {
                  id: 'pro_current_stripe',
                  provider: 'stripe',
                  capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                  paymentAction: 'REDIRECT' as const,
                },
              ],
            },
            {
              code: 'pro_month_more',
              interval: 'MONTH' as const,
              currency: 'usd',
              amount: '20',
              minAmount: null,
              maxAmount: null,
              creditAmount: '250',
              rolloverCap: '0',
              purchaseOptions: [
                {
                  id: 'pro_more_stripe',
                  provider: 'stripe',
                  capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                  paymentAction: 'REDIRECT' as const,
                },
              ],
            },
          ],
        },
        {
          code: 'future',
          name: 'Coming Soon',
          kind: 'SUBSCRIPTION' as const,
          level: 2,
          sortOrder: 2,
          offers: [
            {
              code: 'future_month',
              salesState: 'COMING_SOON' as const,
              purchasable: false,
              unavailableReason: 'OFFER_COMING_SOON' as const,
              interval: 'MONTH' as const,
              currency: 'usd',
              amount: '30',
              minAmount: null,
              maxAmount: null,
              creditAmount: '500',
              rolloverCap: '0',
              purchaseOptions: [],
            },
          ],
        },
      ],
    }));
    window.electronAPI.billing.getCurrentSubscription = vi.fn(async () => ({ subscription: null }));

    render(<BillingPage />);
    fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    const futureProduct = within(dialog).getByRole('button', {
      name: 'billing.catalog.unavailableReasons.OFFER_COMING_SOON',
    });
    expect(futureProduct).toHaveProperty('disabled', true);
    expect(
      within(dialog).getByText('billing.catalog.unavailableReasons.OFFER_COMING_SOON'),
    ).toBeTruthy();
    expect(within(dialog).getByText('billing.comparison.free')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: /Pro/ }));
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    const more = within(dialog).getByRole('button', { name: /stripe.*\$20\.00/ });
    fireEvent.click(more);
    expect(more.getAttribute('aria-pressed')).toBe('true');
    expect(within(dialog).queryByText('pro_month_more')).toBeNull();
    expect(within(dialog).getAllByText('stripe')).toHaveLength(2);
    fireEvent.click(within(dialog).getByText('billing.actions.pay'));
    expect(checkout.startSubscription).toHaveBeenCalledWith({
      offerCode: 'pro_month_more',
      purchaseOptionId: 'pro_more_stripe',
    });
  });

  it.each([
    { channel: 'stripe', price: '$12.00', credits: '$15.00', offerCode: 'monthly_stripe', purchaseOptionId: 'card' },
    { channel: 'WeChat Pay', price: 'CN¥80.00', credits: 'CN¥100.00', offerCode: 'monthly_cny', purchaseOptionId: 'wechat_pay' },
  ])('shows every channel price and submits the offer and channel for $channel', async ({ channel, price, credits, offerCode, purchaseOptionId }) => {
    const catalog = await window.electronAPI.billing.getCatalog();
    const product = catalog.products.find((entry) => entry.kind === 'SUBSCRIPTION')!;
    const base = product.offers[0];
    window.electronAPI.billing.getCatalog = vi.fn(async () => ({
      products: [
        {
          ...product,
          offers: [
            {
              ...base,
              code: 'monthly_cny',
              currency: 'cny',
              amount: '80',
              creditAmount: '100',
              purchaseOptions: [
                {
                  id: 'ali',
                  provider: 'alipay',
                  capability: 'MERCHANT_INITIATED_MANDATE' as const,
                  paymentAction: 'QR_CODE' as const,
                },
                {
                  id: 'wechat_pay',
                  provider: 'wechat_pay',
                  capability: 'MERCHANT_INITIATED_MANDATE' as const,
                  paymentAction: 'QR_CODE' as const,
                },
              ],
            },
            {
              ...base,
              code: 'monthly_stripe',
              currency: 'usd',
              amount: '12',
              creditAmount: '15',
              purchaseOptions: [
                {
                  id: 'card',
                  provider: 'stripe',
                  capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                  paymentAction: 'REDIRECT' as const,
                },
              ],
            },
            {
              ...base,
              code: 'future',
              name: 'Future price',
              amount: '20',
              salesState: 'COMING_SOON' as const,
              purchasable: false,
              unavailableReason: 'OFFER_COMING_SOON' as const,
              purchaseOptions: [
                {
                  id: 'future_card',
                  provider: 'stripe',
                  capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                  paymentAction: 'REDIRECT' as const,
                },
              ],
            },
          ],
        },
      ],
    }));
    render(<BillingPage />);
    fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));
    const dialog = await screen.findByRole('dialog');
    const column = within(dialog)
      .getByRole('button', { name: /Configured subscription/ })
      .closest('section')!;
    expect(within(column).getByText(/billing\.comparison\.credits\.MONTH.*100/)).toBeTruthy();
    expect(
      within(column).getByText('billing.comparison.credits.MONTH:{"amount":"$15.00"}'),
    ).toBeTruthy();
    expect(within(column).queryByText('billing.comparison.priceFromSuffix')).toBeNull();
    fireEvent.click(await within(dialog).findByRole('button', { name: /Configured subscription/ }));
    expect(within(dialog).getByText('billing.dialogs.subscription.confirmTitle')).toBeTruthy();
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    expect(within(dialog).queryByText('billing.comparison.renewal')).toBeNull();
    const alipay = within(dialog).getByRole('button', { name: /alipay.*80\.00/ });
    const stripe = within(dialog).getByRole('button', { name: /stripe.*\$12\.00/ });
    const wechatPay = within(dialog).getByRole('button', { name: /WeChat Pay.*80\.00/ });
    const unavailable = within(dialog).getByRole('button', { name: /stripe.*OFFER_COMING_SOON/ });
    expect(unavailable).toHaveProperty('disabled', true);
    const selected = channel === 'stripe' ? stripe : wechatPay;
    fireEvent.click(selected);
    expect(selected.getAttribute('aria-pressed')).toBe('true');
    expect(alipay.getAttribute('aria-pressed')).toBe('false');
    expect(
      within(dialog).getByText(`billing.comparison.credits.MONTH:{"amount":"${credits}"}`),
    ).toBeTruthy();
    const pay = within(dialog).getByRole('button', { name: /^billing\.actions\.pay/ });
    expect(pay.textContent).toContain(price);
    fireEvent.click(unavailable);
    expect(pay.textContent).toContain(price);
    fireEvent.click(pay);
    expect(checkout.startSubscription).toHaveBeenCalledWith({
      offerCode,
      purchaseOptionId,
    });
  });

  it.each([
    { otherAmount: '9', expectedAmount: '9', expectedCode: 'pro_cheaper', from: true },
    { otherAmount: '20', expectedAmount: '20', expectedCode: 'pro_default', from: false },
  ])(
    'keeps comparison price, terms and checkout aligned ($otherAmount)',
    async ({ otherAmount, expectedAmount, expectedCode, from }) => {
      const offer = (code: string, amount: string) => ({
        code,
        interval: 'MONTH' as const,
        currency: 'usd',
        amount,
        minAmount: null,
        maxAmount: null,
        creditAmount: String(Number(amount) * 10),
        rolloverCap: String(Number(amount) * 5),
        purchaseOptions: [
          {
            id: `${code}_stripe`,
            provider: 'stripe',
            capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
            paymentAction: 'REDIRECT' as const,
          },
        ],
      });
      window.electronAPI.billing.getCatalog = vi.fn(async () => ({
        products: [
          {
            code: 'pro',
            name: 'Pro',
            kind: 'SUBSCRIPTION' as const,
            level: 1,
            sortOrder: 1,
            offers: [offer('pro_default', '20'), offer('pro_cheaper', otherAmount)],
          },
          {
            code: 'basic',
            name: 'Basic',
            kind: 'SUBSCRIPTION' as const,
            level: 0,
            sortOrder: 2,
            offers: [offer('basic_default', '5')],
          },
        ],
      }));
      window.electronAPI.billing.getCurrentSubscription = vi.fn(async () => ({
        subscription: null,
      }));

      render(<BillingPage />);
      fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));

      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).queryByRole('combobox')).toBeNull();
      const column = within(dialog).getByRole('button', { name: /Pro/ }).closest('section')!;
      const assertComparison = () => {
        const currentColumn = within(dialog)
          .getByRole('button', { name: /Pro/ })
          .closest('section')!;
        expect(currentColumn.textContent).toContain(`$${Number(expectedAmount).toFixed(2)}`);
        expect(
          Boolean(within(currentColumn).queryByText('billing.comparison.priceFromSuffix')),
        ).toBe(from);
        expect(
          within(currentColumn).getByText(
            `billing.comparison.credits.MONTH:{"amount":"$${(Number(expectedAmount) * 10).toFixed(2)}"}`,
          ),
        ).toBeTruthy();
        expect(
          within(currentColumn).getByText(
            `billing.comparison.rolloverMonthlySummary:{"amount":"$${(Number(expectedAmount) * 5).toFixed(2)}","period":"billing.comparison.nextPeriod.MONTH"}`,
          ),
        ).toBeTruthy();
      };
      assertComparison();
      fireEvent.click(within(column).getByRole('button', { name: /Pro/ }));
      const channels = within(dialog).getAllByRole('button', { name: /stripe.*\$20\.00/ });
      fireEvent.click(channels[0]);
      fireEvent.click(within(dialog).getByRole('button', { name: 'billing.planChange.back' }));
      assertComparison();
      fireEvent.click(within(dialog).getByRole('button', { name: /Pro/ }));
      expect(
        within(dialog).getByRole('button', { name: /^billing\.actions\.pay/ }).textContent,
      ).toContain(`$${Number(expectedAmount).toFixed(2)}`);
      fireEvent.click(within(dialog).getByRole('button', { name: /^billing\.actions\.pay/ }));
      expect(checkout.startSubscription).toHaveBeenCalledWith({
        offerCode: expectedCode,
        purchaseOptionId: `${expectedCode}_stripe`,
      });
    },
  );

  it('reselects the first valid Offer in the same Product after a catalog refresh', async () => {
    const firstOffer = {
      code: 'pro_month',
      interval: 'MONTH' as const,
      currency: 'usd',
      amount: '9',
      minAmount: null,
      maxAmount: null,
      creditAmount: '100',
      rolloverCap: '0',
      purchaseOptions: [
        {
          id: 'pro_month_stripe',
          provider: 'stripe',
          capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
          paymentAction: 'REDIRECT' as const,
        },
      ],
    };
    const secondOffer = {
      ...firstOffer,
      code: 'pro_month_more',
      amount: '20',
      creditAmount: '250',
      purchaseOptions: [
        {
          ...firstOffer.purchaseOptions[0],
          id: 'pro_month_more_stripe',
        },
      ],
    };
    const product = {
      code: 'pro',
      name: 'Pro',
      kind: 'SUBSCRIPTION' as const,
      level: 1,
      sortOrder: 1,
      offers: [firstOffer, secondOffer],
    };
    const otherProduct = {
      code: 'basic',
      name: 'Basic',
      kind: 'SUBSCRIPTION' as const,
      level: 0,
      sortOrder: 2,
      offers: [
        {
          ...firstOffer,
          code: 'basic_month',
          amount: '5',
          creditAmount: '50',
          purchaseOptions: [
            {
              ...firstOffer.purchaseOptions[0],
              id: 'basic_month_stripe',
            },
          ],
        },
      ],
    };
    window.electronAPI.billing.getCatalog = vi
      .fn()
      .mockResolvedValueOnce({ products: [product, otherProduct] })
      .mockResolvedValueOnce({ products: [{ ...product, offers: [firstOffer] }, otherProduct] })
      .mockResolvedValueOnce({ products: [otherProduct] });
    window.electronAPI.billing.getCurrentSubscription = vi.fn(async () => ({ subscription: null }));

    render(<BillingPage />);
    fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /Pro/ }));
    const more = within(dialog).getByRole('button', { name: /stripe.*\$20\.00/ });
    fireEvent.click(more);
    expect(more.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByText('billing.actions.refreshCatalog'));
    await within(dialog).findByRole('button', { name: /Pro/ });
    expect(within(dialog).getByText('$9.00')).toBeTruthy();
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    expect(within(dialog).queryByText('$20.00')).toBeNull();
    fireEvent.click(screen.getByText('billing.actions.refreshCatalog'));
    await within(dialog).findByRole('button', { name: /Basic/ });
    expect(within(dialog).queryByRole('button', { name: /Pro/ })).toBeNull();
  });

  it.each(['INCOMPLETE', 'CANCELED', 'INCOMPLETE_EXPIRED'] as const)(
    'does not treat a %s response as the current subscription',
    async (status) => {
      window.electronAPI.billing.getCurrentSubscription = vi.fn(async () => ({
        subscription: {
          subscriptionId: 'subscription_terminal',
          status,
          currentPeriodStartAt: null,
          currentPeriodEndAt: null,
          entitlementValidUntil: null,
          cancelAtPeriodEnd: false,
          effectivePlan: null,
          purchaseAttemptId: null,
          paymentAction: null,
        },
      }));

      render(<BillingPage />);
      expect(await screen.findByText('billing.settings.subscriptionCard.emptyTitle')).toBeTruthy();
      expect(screen.queryByText(`billing.subscriptionStatus.${status}`)).toBeNull();
      fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));

      fireEvent.click(
        (await screen.findByText('Configured subscription'))
          .closest('section')!
          .querySelector('button')!,
      );
      fireEvent.click(screen.getByText('stripe').closest('button')!);
      fireEvent.click(screen.getByText('billing.actions.pay'));

      expect(screen.queryByText('billing.settings.subscriptionCard.changeAction')).toBeNull();
      expect(checkout.startSubscription).toHaveBeenCalledWith({
        offerCode: 'plus_month',
        purchaseOptionId: 'listing_stripe',
      });
    },
  );

  it('keeps subscription purchases disabled when subscription status is unavailable', async () => {
    window.electronAPI.billing.getCurrentSubscription = vi.fn(async () => {
      throw new Error('subscription status unavailable');
    });

    render(<BillingPage />);

    expect(await screen.findByText('billing.settings.subscriptionCard.unavailable')).toBeTruthy();
    expect(
      screen.getByText('billing.settings.subscriptionCard.action').closest('button'),
    ).toHaveProperty('disabled', true);
    expect(screen.getByText('billing.settings.topupCard.action').closest('button')).toHaveProperty(
      'disabled',
      false,
    );
  });

  it('clears a previously loaded subscription when refresh fails', async () => {
    window.electronAPI.billing.getCurrentSubscription = vi
      .fn()
      .mockResolvedValueOnce({
        subscription: {
          subscriptionId: 'subscription_fixture',
          status: 'ACTIVE' as const,
          currentPeriodStartAt: null,
          currentPeriodEndAt: null,
          entitlementValidUntil: null,
          cancelAtPeriodEnd: false,
          effectivePlan: {
            version: 1 as const,
            product: {
              code: 'plus',
              kind: 'SUBSCRIPTION' as const,
              level: 1,
            },
            offer: {
              code: 'plus_month',
              interval: 'MONTH' as const,
            },
            terms: {
              amount: '9',
              currency: 'usd',
              creditAmount: '100',
              rolloverCap: '0',
            },
            capturedAt: '2026-07-23T12:00:00.000Z',
          },
          purchaseAttemptId: null,
          paymentAction: null,
        },
      })
      .mockRejectedValueOnce(new Error('subscription status unavailable'));

    render(<BillingPage />);

    expect(await screen.findByText('Configured subscription')).toBeTruthy();
    fireEvent.click(screen.getByText('billing.actions.refreshCatalog'));

    expect(await screen.findByText('billing.settings.subscriptionCard.unavailable')).toBeTruthy();
    expect(screen.queryByText('Configured subscription')).toBeNull();
    expect(
      screen.getByText('billing.settings.subscriptionCard.action').closest('button'),
    ).toHaveProperty('disabled', true);
  });

  it('renders subscription Products side by side and chooses their payment channels', async () => {
    window.electronAPI.billing.getCatalog = vi.fn(async () => ({
      products: (['alipay', 'stripe', 'alipay'] as const).map((provider, index) => ({
        code: `plan_${index + 1}`,
        name: `Remote plan ${index + 1}`,
        kind: 'SUBSCRIPTION' as const,
        level: index + 1,
        sortOrder: index + 1,
        offers: [
          {
            code: `plan_${index + 1}_month`,
            interval: 'MONTH' as const,
            currency: 'cny',
            amount: String(index + 1),
            minAmount: null,
            maxAmount: null,
            creditAmount: String((index + 1) * 100),
            rolloverCap: '0',
            purchaseOptions: [
              {
                id: `listing_${provider}_${index + 1}`,
                provider,
                capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                paymentAction: provider === 'alipay' ? ('QR_CODE' as const) : ('REDIRECT' as const),
              },
            ],
          },
        ],
      })),
    }));

    render(<BillingPage />);
    const viewPlans = screen
      .getByText('billing.settings.subscriptionCard.action')
      .closest('button')!;
    await waitFor(() => expect(viewPlans).toHaveProperty('disabled', false));
    fireEvent.click(viewPlans);

    const planButtons = await screen.findAllByRole('button', { name: /Remote plan/ });
    expect(planButtons).toHaveLength(3);
    expect(screen.getByText('billing.comparison.free')).toBeTruthy();
    expect(screen.queryByText('stripe')).toBeNull();
    expect(screen.queryByText('alipay')).toBeNull();
    fireEvent.click(planButtons[1]);
    expect(await screen.findByText('stripe')).toBeTruthy();
    expect(screen.queryByText('alipay')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'billing.planChange.back' }));
    fireEvent.click(screen.getAllByRole('button', { name: /Remote plan/ })[0]);
    expect(screen.getByText('alipay')).toBeTruthy();
    expect(screen.queryByText('stripe')).toBeNull();
  });

  it('allows an uncertain failed checkout to be dismissed for later recovery', async () => {
    Object.assign(checkout.state, {
      open: true,
      kind: 'TOPUP',
      phase: 'FAILED',
      intent: {
        version: 1,
        kind: 'TOPUP',
        idempotencyKey: 'desktop:topup:fixture-0001',
        request: {
          offerCode: 'credit_topup_custom',
          amount: '10',
          purchaseOptionId: 'listing_alipay',
        },
        orderId: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      order: null,
      subscription: null,
      error: true,
    });

    render(<BillingPage />);
    await screen.findByText('billing.checkout.requestFailed');
    fireEvent.click(screen.getByLabelText('billing.actions.close'));

    expect(checkout.close).toHaveBeenCalledTimes(1);
  });
});

describe('BillingPage plan change', () => {
  const subscriptionCatalog = {
    products: [
      {
        code: 'plus',
        name: 'Plus plan',
        kind: 'SUBSCRIPTION' as const,
        level: 1,
        sortOrder: 1,
        offers: [
          {
            code: 'plus_month',
            interval: 'MONTH' as const,
            currency: 'usd',
            amount: '9',
            minAmount: null,
            maxAmount: null,
            creditAmount: '100',
            rolloverCap: '0',
            purchaseOptions: [
              {
                id: 'listing_plus_stripe',
                provider: 'stripe',
                capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                paymentAction: 'REDIRECT' as const,
              },
            ],
          },
          {
            code: 'plus_year',
            interval: 'YEAR' as const,
            currency: 'usd',
            amount: '90',
            minAmount: null,
            maxAmount: null,
            creditAmount: '1200',
            rolloverCap: '0',
            purchaseOptions: [
              {
                id: 'listing_plus_year_stripe',
                provider: 'stripe',
                capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                paymentAction: 'REDIRECT' as const,
              },
            ],
          },
        ],
      },
      {
        code: 'max',
        name: 'Max plan',
        kind: 'SUBSCRIPTION' as const,
        level: 2,
        sortOrder: 2,
        offers: [
          {
            code: 'max_month',
            interval: 'MONTH' as const,
            currency: 'usd',
            amount: '20',
            minAmount: null,
            maxAmount: null,
            creditAmount: '250',
            rolloverCap: '0',
            purchaseOptions: [
              {
                id: 'listing_max_stripe',
                provider: 'stripe',
                capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                paymentAction: 'REDIRECT' as const,
              },
            ],
          },
          {
            code: 'max_year',
            interval: 'YEAR' as const,
            currency: 'usd',
            amount: '200',
            minAmount: null,
            maxAmount: null,
            creditAmount: '3000',
            rolloverCap: '0',
            purchaseOptions: [
              {
                id: 'listing_max_year_stripe',
                provider: 'stripe',
                capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                paymentAction: 'REDIRECT' as const,
              },
            ],
          },
        ],
      },
      {
        code: 'same_level',
        name: 'Same-level plan',
        kind: 'SUBSCRIPTION' as const,
        level: 1,
        sortOrder: 0,
        offers: [
          {
            code: 'same_level_month',
            interval: 'MONTH' as const,
            currency: 'usd',
            amount: '12',
            minAmount: null,
            maxAmount: null,
            creditAmount: '120',
            rolloverCap: '0',
            purchaseOptions: [
              {
                id: 'listing_same_level_stripe',
                provider: 'stripe',
                capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                paymentAction: 'REDIRECT' as const,
              },
            ],
          },
        ],
      },
      {
        code: 'starter',
        name: 'Starter plan',
        kind: 'SUBSCRIPTION' as const,
        level: 0,
        sortOrder: 0,
        offers: [
          {
            code: 'starter_month',
            interval: 'MONTH' as const,
            currency: 'usd',
            amount: '5',
            minAmount: null,
            maxAmount: null,
            creditAmount: '50',
            rolloverCap: '0',
            purchaseOptions: [
              {
                id: 'listing_starter_stripe',
                provider: 'stripe',
                capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                paymentAction: 'REDIRECT' as const,
              },
            ],
          },
        ],
      },
      {
        code: 'cn_max',
        name: 'Alipay-only Max',
        kind: 'SUBSCRIPTION' as const,
        level: 2,
        sortOrder: 3,
        offers: [
          {
            code: 'cn_max_month',
            interval: 'MONTH' as const,
            currency: 'cny',
            amount: '140',
            minAmount: null,
            maxAmount: null,
            creditAmount: '250',
            rolloverCap: '0',
            purchaseOptions: [
              {
                id: 'listing_cn_max_alipay',
                provider: 'alipay',
                capability: 'MERCHANT_INITIATED_MANDATE' as const,
                paymentAction: 'QR_CODE' as const,
              },
            ],
          },
        ],
      },
      {
        code: 'future_max',
        name: 'Coming soon Max',
        kind: 'SUBSCRIPTION' as const,
        level: 3,
        sortOrder: 4,
        offers: [
          {
            code: 'future_max_month',
            salesState: 'COMING_SOON' as const,
            purchasable: false,
            unavailableReason: 'OFFER_COMING_SOON' as const,
            interval: 'MONTH' as const,
            currency: 'usd',
            amount: '30',
            minAmount: null,
            maxAmount: null,
            creditAmount: '500',
            rolloverCap: '0',
            purchaseOptions: [],
          },
        ],
      },
    ],
  };

  const activeSubscription = (
    pendingPlanChange: BillingSubscription['pendingPlanChange'] = null,
    interval: 'MONTH' | 'YEAR' = 'MONTH',
    status: BillingSubscription['status'] = 'ACTIVE',
    cancelAtPeriodEnd = false,
  ): BillingSubscription => ({
    subscriptionId: 'subscription_active',
    status,
    provider: 'stripe',
    currentPeriodStartAt: '2026-07-01T00:00:00.000Z',
    currentPeriodEndAt: '2026-08-01T00:00:00.000Z',
    entitlementValidUntil: '2026-08-02T00:00:00.000Z',
    cancelAtPeriodEnd,
    effectivePlan: {
      version: 1 as const,
      product: { code: 'plus', kind: 'SUBSCRIPTION' as const, level: 1 },
      offer: { code: interval === 'YEAR' ? 'plus_year' : 'plus_month', interval },
      terms: { amount: '9', currency: 'usd', creditAmount: '100', rolloverCap: '0' },
      capturedAt: '2026-07-01T00:00:00.000Z',
    },
    purchaseAttemptId: null,
    paymentAction: null,
    pendingPlanChange,
  });

  const billingMocks = () => ({
    getBalance: vi.fn(async () => ({
      planCredits: '7.000000001',
      purchasedCredits: '5.000000002',
      promotionalCredits: '0.345678898',
      available: '12.345678901',
      scale: 9 as const,
      observedAt: '2026-07-23T12:00:00.000Z',
    })),
    getCatalog: vi.fn(async () => subscriptionCatalog),
    getCurrentSubscription: vi.fn(
      async (): Promise<{ subscription: BillingSubscription | null }> => ({
        subscription: activeSubscription(),
      }),
    ),
    listOrders: vi.fn(async () => ({ orders: [], nextCursor: null })),
    listPaymentHistory: vi.fn(async () => ({ records: [], nextCursor: null })),
    cancelCurrentSubscription: vi.fn(),
    resumeCurrentSubscription: vi.fn(),
    quotePlanChange: vi.fn(),
    confirmPlanChange: vi.fn(),
    refreshPlanChange: vi.fn(),
    cancelPlanChange: vi.fn(),
    openPaymentRedirect: vi.fn(async () => ({ success: true })),
    openSubscriptionPortal: vi.fn(),
  });

  const install = (billing: ReturnType<typeof billingMocks>) => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        billing,
        maker: {
          refreshBuiltinProviderModels: modelCatalogMocks.refreshBuiltinProviderModels,
        },
        openExternal: vi.fn(),
      },
    });
    return billing;
  };

  beforeEach(() => {
    localStorage.clear();
    Object.assign(checkout.state, {
      open: false,
      kind: null,
      phase: 'IDLE',
      intent: null,
      order: null,
      subscription: null,
      error: false,
    });
    vi.stubGlobal('crypto', {
      randomUUID: () => '00000000-0000-4000-8000-000000000042',
    });
  });

  it('refreshes when Cindy regains focus before the Stripe portal launch resolves', async () => {
    const billing = install(billingMocks());
    let resolvePortal!: (result: BillingSubscriptionPortalResult) => void;
    billing.openSubscriptionPortal.mockImplementation(
      () =>
        new Promise<BillingSubscriptionPortalResult>((resolve) => {
          resolvePortal = resolve;
        }),
    );

    render(<BillingPage />);
    await openSubscriptionManagementMenu();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.changeAction' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.portalAction' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.cancelAction' }),
    ).toBeTruthy();
    const portalAction = screen.getByRole('menuitem', {
      name: 'billing.settings.subscriptionCard.portalAction',
    });
    await act(async () => {
      fireEvent.click(portalAction);
      fireEvent.click(portalAction);
    });

    expect(billing.openSubscriptionPortal).toHaveBeenCalledWith();
    expect(billing.openSubscriptionPortal).toHaveBeenCalledTimes(1);

    const catalogCalls = billing.getCatalog.mock.calls.length;
    const subscriptionCalls = billing.getCurrentSubscription.mock.calls.length;
    const balanceCalls = billing.getBalance.mock.calls.length;
    await act(async () => window.dispatchEvent(new Event('focus')));
    await waitFor(() => {
      expect(billing.getCatalog).toHaveBeenCalledTimes(catalogCalls + 1);
      expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(subscriptionCalls + 1);
      expect(billing.getBalance).toHaveBeenCalledTimes(balanceCalls + 1);
      expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledWith('xd');
    });
    expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledTimes(1);

    await act(async () => resolvePortal({ success: true }));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(subscriptionCalls + 1);
    expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledTimes(1);
  });

  it('refreshes billing after a timed-out Stripe portal launch', async () => {
    const billing = install(billingMocks());
    billing.openSubscriptionPortal.mockResolvedValue({ success: false, timedOut: true });

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.portalAction');
    await waitFor(() => {
      expect(uiMocks.toastError).toHaveBeenCalledWith(
        'billing.settings.subscriptionCard.portalFailed',
      );
    });

    const catalogCalls = billing.getCatalog.mock.calls.length;
    const subscriptionCalls = billing.getCurrentSubscription.mock.calls.length;
    const balanceCalls = billing.getBalance.mock.calls.length;
    await act(async () => window.dispatchEvent(new Event('focus')));
    await waitFor(() => {
      expect(billing.getCatalog).toHaveBeenCalledTimes(catalogCalls + 1);
      expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(subscriptionCalls + 1);
      expect(billing.getBalance).toHaveBeenCalledTimes(balanceCalls + 1);
      expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledWith('xd');
    });
    expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledTimes(1);
  });

  it('does not show Stripe management in the menu for an Alipay subscription', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: { ...activeSubscription(), provider: 'alipay' },
    }));
    install(billing);

    render(<BillingPage />);

    await screen.findByText('Plus plan');
    await openSubscriptionManagementMenu();
    expect(
      screen.queryByRole('menuitem', { name: 'billing.settings.subscriptionCard.portalAction' }),
    ).toBeNull();
    expect(billing.openSubscriptionPortal).not.toHaveBeenCalled();
  });

  it('confirms provider-neutral cancellation and keeps credits unchanged until period end', async () => {
    const billing = install(billingMocks());
    billing.cancelCurrentSubscription.mockResolvedValue({
      ...activeSubscription(),
      currentPeriodEndAt: localNoon(2026, 9, 1),
      cancelAtPeriodEnd: true,
    });
    uiMocks.confirm.mockResolvedValueOnce(true);

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.cancelAction');

    await waitFor(() => expect(billing.cancelCurrentSubscription).toHaveBeenCalledWith());
    expect(uiMocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'billing.settings.subscriptionCard.cancelConfirmTitle',
        confirmText: 'billing.settings.subscriptionCard.cancelConfirmAction',
      }),
    );
    expect(billing.getBalance).toHaveBeenCalledTimes(1);
    expect(uiMocks.toastSuccess).toHaveBeenCalledWith(
      expect.stringContaining('"date":"Sep 1, 2026"'),
    );
    expect(
      screen.getByText((text) => text.startsWith('billing.settings.subscriptionCard.endsAt')),
    ).toBeTruthy();
    await openSubscriptionManagementMenu();
    expect(
      screen.queryByRole('menuitem', { name: 'billing.settings.subscriptionCard.cancelAction' }),
    ).toBeNull();
  });

  it.each(['INCOMPLETE', 'CANCELED', 'INCOMPLETE_EXPIRED'] as const)(
    'ignores a non-current %s subscription response',
    async (status) => {
      const billing = billingMocks();
      billing.getCurrentSubscription = vi.fn(async () => ({
        subscription: { ...activeSubscription(), status },
      }));
      install(billing);

      render(<BillingPage />);

      await screen.findByText('billing.settings.subscriptionCard.emptyTitle');
      expect(screen.queryByText(`billing.subscriptionStatus.${status}`)).toBeNull();
      expect(screen.queryByText('billing.settings.subscriptionCard.cancelAction')).toBeNull();
      expect(billing.cancelCurrentSubscription).not.toHaveBeenCalled();
    },
  );

  it('reloads the canonical subscription after checkout instead of keeping a provider-less response', async () => {
    const billing = billingMocks();
    const canonical = { ...activeSubscription(), provider: 'alipay' };
    billing.getCurrentSubscription
      .mockResolvedValueOnce({ subscription: null })
      .mockResolvedValueOnce({ subscription: canonical });
    install(billing);
    const checkoutSubscription: BillingSubscription = { ...canonical };
    delete checkoutSubscription.provider;
    Object.assign(checkout.state, {
      open: true,
      kind: 'SUBSCRIPTION',
      phase: 'AWAITING_PAYMENT',
      subscription: checkoutSubscription,
    });

    const view = render(<BillingPage />);
    await waitFor(() => expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(1));

    Object.assign(checkout.state, { phase: 'COMPLETED' });
    view.rerender(<BillingPage />);

    await waitFor(() => expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(2));
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');
    const alipayTarget = await screen.findByText('Alipay-only Max');
    expect(alipayTarget.closest('section')!.querySelector('button')).toHaveProperty(
      'disabled',
      false,
    );
    expect(screen.queryByText('Max plan')).toBeNull();
    expect(billing.quotePlanChange).not.toHaveBeenCalled();
  });

  it('keeps the completed checkout subscription when the canonical reload temporarily fails', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription
      .mockResolvedValueOnce({ subscription: null })
      .mockRejectedValueOnce(new Error('temporarily unavailable'));
    install(billing);
    const completed = { ...activeSubscription(), provider: 'alipay' };
    Object.assign(checkout.state, {
      open: true,
      kind: 'SUBSCRIPTION',
      phase: 'AWAITING_PAYMENT',
      subscription: { ...completed, status: 'INCOMPLETE' },
    });

    const view = render(<BillingPage />);
    await waitFor(() => expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(1));

    Object.assign(checkout.state, {
      phase: 'COMPLETED',
      subscription: completed,
    });
    view.rerender(<BillingPage />);

    await waitFor(() => expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('billing.subscriptionStatus.ACTIVE')).toBeTruthy();
    expect(screen.queryByText('billing.settings.subscriptionCard.unavailable')).toBeNull();
    await openSubscriptionManagementMenu();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.changeAction' }),
    ).toBeTruthy();
  });

  it('locks cancellation before confirmation resolves', async () => {
    const billing = install(billingMocks());
    let resolveConfirm!: (confirmed: boolean) => void;
    uiMocks.confirm.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    );

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.cancelAction');
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.cancelAction');

    expect(uiMocks.confirm).toHaveBeenCalledTimes(1);
    expect(billing.cancelCurrentSubscription).not.toHaveBeenCalled();

    await act(async () => resolveConfirm(false));
  });

  it('drops a confirmed cancellation when the account changed while confirming', async () => {
    const billing = install(billingMocks());
    let resolveConfirm!: (confirmed: boolean) => void;
    uiMocks.confirm.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    );

    const view = render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.cancelAction');
    expect(uiMocks.confirm).toHaveBeenCalledTimes(1);

    authState.dataOwnerId = 'account-switched';
    view.rerender(<BillingPage />);
    await openSubscriptionManagementMenu();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.cancelAction' }),
    ).toBeTruthy();

    await act(async () => resolveConfirm(true));

    expect(billing.cancelCurrentSubscription).not.toHaveBeenCalled();
  });

  it('disables subscription management while cancellation is pending', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: activeSubscription({
        planChangeId: 'plan_change_pending',
        changeType: 'DOWNGRADE',
        status: 'SCHEDULED',
        quotedAmountMinor: null,
        quotedCurrency: null,
        quoteExpiresAt: null,
        effectiveAt: '2026-08-01T00:00:00.000Z',
        paymentAction: null,
        targetPlan: null,
      }),
    }));
    install(billing);
    const canceled = { ...activeSubscription(), cancelAtPeriodEnd: true };
    let resolveCancellation!: (subscription: BillingSubscription) => void;
    billing.cancelCurrentSubscription.mockReturnValueOnce(
      new Promise<BillingSubscription>((resolve) => {
        resolveCancellation = resolve;
      }),
    );
    uiMocks.confirm.mockResolvedValueOnce(true);

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.cancelAction');

    await waitFor(() => expect(billing.cancelCurrentSubscription).toHaveBeenCalledTimes(1));
    expect(
      screen
        .getByRole('button', { name: 'billing.settings.subscriptionCard.manageAction' })
        .hasAttribute('disabled'),
    ).toBe(true);
    const refreshButton = screen.getByRole('button', { name: 'billing.actions.refreshCatalog' });
    expect(refreshButton.hasAttribute('disabled')).toBe(true);
    fireEvent.click(refreshButton);
    expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(1);
    const undoButton = screen.getByText('billing.planChange.undo').closest('button')!;
    expect(undoButton.hasAttribute('disabled')).toBe(true);
    fireEvent.click(undoButton);
    expect(billing.cancelPlanChange).not.toHaveBeenCalled();

    await act(async () => resolveCancellation(canceled));
  });

  it('shows the server-state rejection without inferring a payment provider', async () => {
    const billing = install(billingMocks());
    billing.cancelCurrentSubscription.mockRejectedValue(
      new Error('[PRECONDITION_FAILED] billing request conflicts with the current state'),
    );
    uiMocks.confirm.mockResolvedValueOnce(true);

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.cancelAction');

    await waitFor(() =>
      expect(uiMocks.toastError).toHaveBeenCalledWith(
        'billing.settings.subscriptionCard.cancelNotSupported',
      ),
    );
    expect(billing.cancelCurrentSubscription).toHaveBeenCalledWith();
    expect(billing.getBalance).toHaveBeenCalledTimes(1);
    await openSubscriptionManagementMenu();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.cancelAction' }),
    ).toBeTruthy();
  });

  it('orders comparison Products by server sortOrder and hides unavailable offers and other providers', async () => {
    const billing = install(billingMocks());
    billing.quotePlanChange.mockResolvedValue({
      planChangeId: 'plan_change_1',
      changeType: 'UPGRADE',
      status: 'QUOTED',
      quotedAmountMinor: 1100,
      quotedCurrency: 'usd',
      quoteExpiresAt: '2099-01-01T00:00:00.000Z',
      effectiveAt: '2026-07-24T00:00:00.000Z',
      paymentAction: null,
    });

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');

    await screen.findByText('billing.planChange.targetTitle');
    const dialog = screen.getByRole('dialog');
    const maxButton = screen.getByText('Max plan').closest('section')!.querySelector('button')!;
    const sameLevelButton = screen
      .getByText('Same-level plan')
      .closest('section')!
      .querySelector('button')!;
    const starterButton = screen
      .getByText('Starter plan')
      .closest('section')!
      .querySelector('button')!;
    expect(
      starterButton.compareDocumentPosition(maxButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(
      sameLevelButton.compareDocumentPosition(starterButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(maxButton.textContent).toContain('billing.comparison.upgrade');
    expect(
      within(dialog).getByRole('button', { name: 'billing.catalog.currentPlan' }),
    ).toBeTruthy();
    expect(
      within(maxButton.closest('section')!).queryByText('billing.comparison.upgradeHint'),
    ).toBeNull();
    expect(sameLevelButton.textContent).toBe('billing.comparison.changeUnavailable');
    expect(sameLevelButton).toHaveProperty('disabled', true);
    expect(starterButton.textContent).toContain('billing.comparison.downgrade');
    expect(screen.queryByText('Alipay-only Max')).toBeNull();
    expect(screen.queryByText('Coming soon Max')).toBeNull();

    fireEvent.click(maxButton);
    await screen.findByText('billing.planChange.quoteTitle');
    expect(billing.quotePlanChange).toHaveBeenCalledTimes(1);
    expect(billing.quotePlanChange).toHaveBeenCalledWith({
      targetOfferCode: 'max_month',
      idempotencyKey: 'desktop:plan-change:00000000-0000-4000-8000-000000000042',
    });
    expect(
      screen.getByText((text) => text.startsWith('billing.planChange.upgradeDueNow')),
    ).toBeTruthy();

    billing.confirmPlanChange.mockResolvedValue({
      planChangeId: 'plan_change_1',
      changeType: 'UPGRADE',
      status: 'APPLIED',
      quotedAmountMinor: 1100,
      quotedCurrency: 'usd',
      quoteExpiresAt: null,
      effectiveAt: '2026-07-24T00:00:00.000Z',
      paymentAction: null,
    });
    fireEvent.click(screen.getByText('billing.planChange.confirm'));
    await screen.findByText('billing.planChange.appliedTitle');
    await waitFor(() => expect(billing.getBalance).toHaveBeenCalledTimes(2));
    expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(2);
    expect(modelCatalogMocks.refreshBuiltinProviderModels).toHaveBeenCalledWith('xd');
  });

  it('opens change plans for a canceled Alipay subscription still in its paid period', async () => {
    routerState.search = 'tab=billing&intent=subscribe';
    const billing = billingMocks();
    const base = activeSubscription(null, 'MONTH', 'ACTIVE', true);
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: {
        ...base,
        provider: 'alipay',
        currentPeriodEndAt: '2099-08-01T00:00:00Z',
        effectivePlan: {
          ...base.effectivePlan!,
          terms: { ...base.effectivePlan!.terms, currency: 'cny' },
        },
      },
    }));
    install(billing);
    render(<BillingPage />);
    await screen.findByText('billing.planChange.targetTitle');
    expect(screen.getByRole('button', { name: 'billing.catalog.currentPlan' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(
      screen.getByText('Alipay-only Max').closest('section')!.querySelector('button'),
    ).toHaveProperty('disabled', false);
    expect(screen.queryByText('billing.comparison.resignUpgradeHint')).toBeNull();
    expect(screen.queryByText('billing.comparison.cancelHint')).toBeNull();
    expect(checkout.startSubscription).not.toHaveBeenCalled();
  });

  it.each([12, 24])('hides canceled WeChat upgrades with %i hours left in the paid period', async (hours) => {
    const billing = install(billingMocks());
    billing.getCurrentSubscription.mockResolvedValue({
      subscription: {
        ...activeSubscription(null, 'MONTH', 'ACTIVE', true),
        provider: 'wechat_pay',
        currentPeriodEndAt: new Date(Date.now() + hours * 3_600_000).toISOString(),
      },
    });

    render(<BillingPage />);
    await openSubscriptionManagementMenu();
    expect(screen.queryByRole('menuitem', { name: 'billing.settings.subscriptionCard.changeAction' })).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.action' })).toBeTruthy();
  });

  it('offers a WeChat Pay upgrade within the paid period after scheduling cancellation', async () => {
    const billing = install(billingMocks());
    const base = activeSubscription(null, 'MONTH', 'ACTIVE', true);
    billing.getCurrentSubscription.mockResolvedValue({
      subscription: { ...base, provider: 'wechat_pay', currentPeriodEndAt: '2099-08-01T00:00:00Z' },
    });
    const alipayProduct = subscriptionCatalog.products.find(({ code }) => code === 'cn_max')!;
    const alipayOffer = alipayProduct.offers[0];
    billing.getCatalog = vi.fn(async () => ({
      products: [
        { ...alipayProduct, offers: [{ ...alipayOffer, amount: '800' }] },
        {
          ...alipayProduct,
          code: 'wechat_max',
          name: 'WeChat Pay Max',
          offers: [{
            ...alipayOffer,
            code: 'wechat_max_month',
            amount: '400',
            purchaseOptions: [{
              id: 'listing_wechat_pay',
              provider: 'wechat_pay',
              capability: 'MERCHANT_INITIATED_MANDATE' as const,
              paymentAction: 'QR_CODE' as const,
            }],
          }],
        },
      ],
    })) as typeof billing.getCatalog;
    billing.quotePlanChange.mockResolvedValue({
      planChangeId: 'plan_change_wechat',
      changeType: 'UPGRADE',
      status: 'QUOTED',
      quotedAmountMinor: 1500,
      quotedCurrency: 'cny',
      quoteExpiresAt: '2099-08-01T00:00:00Z',
      effectiveAt: '2026-07-24T00:00:00Z',
      paymentAction: null,
    });

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText('Alipay-only Max')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /upgrade.*WeChat Pay Max/ }));
    expect(await screen.findByText('billing.planChange.quoteTitle')).toBeTruthy();
    expect(billing.quotePlanChange).toHaveBeenCalledWith(expect.objectContaining({ targetOfferCode: 'wechat_max_month' }));
  });

  it('深链 ?intent=plan-change 在有更改入口时打开目标弹窗并摘掉参数', async () => {
    routerState.search = 'tab=billing&intent=plan-change';
    install(billingMocks());

    render(<BillingPage />);

    expect(await screen.findByText('billing.planChange.targetTitle')).toBeTruthy();
    expect(new URLSearchParams(routerState.search).get('intent')).toBeNull();
    expect(new URLSearchParams(routerState.search).get('tab')).toBe('billing');
  });

  it('深链 ?intent=plan-change 在没有更改入口时只落地计费页、不弹窗', async () => {
    routerState.search = 'tab=billing&intent=plan-change';
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: activeSubscription(null, 'YEAR'),
    }));
    install(billing);

    render(<BillingPage />);

    await screen.findByText('billing.settings.subscriptionCard.manageAction');
    expect(screen.queryByText('billing.planChange.targetTitle')).toBeNull();
    expect(new URLSearchParams(routerState.search).get('intent')).toBeNull();
  });

  it('深链 ?intent=plan-change 在订阅加载失败时保留参数，刷新成功后再打开目标弹窗', async () => {
    routerState.search = 'tab=billing&intent=plan-change';
    const billing = billingMocks();
    billing.getCurrentSubscription = vi
      .fn()
      .mockRejectedValueOnce(new Error('subscription status unavailable'))
      .mockResolvedValueOnce({ subscription: activeSubscription() });
    install(billing);

    render(<BillingPage />);

    expect(await screen.findByText('billing.settings.subscriptionCard.unavailable')).toBeTruthy();
    await waitFor(() =>
      expect(
        screen
          .getByRole('button', { name: 'billing.actions.refreshCatalog' })
          .hasAttribute('disabled'),
      ).toBe(false),
    );
    expect(screen.queryByText('billing.planChange.targetTitle')).toBeNull();
    expect(new URLSearchParams(routerState.search).get('intent')).toBe('plan-change');

    fireEvent.click(screen.getByText('billing.actions.refreshCatalog'));

    expect(await screen.findByText('billing.planChange.targetTitle')).toBeTruthy();
    expect(new URLSearchParams(routerState.search).get('intent')).toBeNull();
  });

  it('keeps the current plan disabled when another Offer belongs to the same Product', async () => {
    const billing = billingMocks();
    billing.getCatalog = vi.fn(async () => ({
      products: [
        {
          code: 'plus',
          name: 'Plus plan',
          kind: 'SUBSCRIPTION' as const,
          level: 1,
          sortOrder: 1,
          offers: [
            {
              code: 'plus_month',
              interval: 'MONTH' as const,
              currency: 'usd',
              amount: '9',
              minAmount: null,
              maxAmount: null,
              creditAmount: '100',
              rolloverCap: '0',
              purchaseOptions: [
                {
                  id: 'listing_plus_stripe',
                  provider: 'stripe',
                  capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                  paymentAction: 'REDIRECT' as const,
                },
              ],
            },
            {
              code: 'plus_month_more',
              interval: 'MONTH' as const,
              currency: 'usd',
              amount: '20',
              minAmount: null,
              maxAmount: null,
              creditAmount: '250',
              rolloverCap: '0',
              purchaseOptions: [
                {
                  id: 'listing_plus_more_stripe',
                  provider: 'stripe',
                  capability: 'PROVIDER_MANAGED_SUBSCRIPTION' as const,
                  paymentAction: 'REDIRECT' as const,
                },
              ],
            },
          ],
        },
      ],
    }));
    billing.quotePlanChange.mockResolvedValue({
      planChangeId: 'plan_change_1',
      changeType: 'UPGRADE',
      status: 'QUOTED',
      quotedAmountMinor: 1100,
      quotedCurrency: 'usd',
      quoteExpiresAt: '2099-01-01T00:00:00.000Z',
      effectiveAt: '2026-07-24T00:00:00.000Z',
      paymentAction: null,
    });
    install(billing);

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    const currentButton = within(dialog).getByRole('button', {
      name: 'billing.catalog.currentPlan',
    });
    expect(currentButton).toHaveProperty('disabled', true);
    fireEvent.click(currentButton);
    expect(billing.quotePlanChange).not.toHaveBeenCalled();
    expect(
      within(dialog).queryByRole('button', {
        name: 'billing.settings.subscriptionCard.changeAction',
      }),
    ).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /\$20\.00/ })).toBeNull();
  });

  it('opens a Stripe plan-change redirect automatically once and keeps the manual fallback', async () => {
    const billing = install(billingMocks());
    const url = 'https://checkout.stripe.com/c/pay/plan_change_fixture';
    billing.quotePlanChange.mockResolvedValue({
      planChangeId: 'plan_change_redirect',
      changeType: 'UPGRADE',
      status: 'QUOTED',
      quotedAmountMinor: 1100,
      quotedCurrency: 'usd',
      quoteExpiresAt: '2099-01-01T00:00:00.000Z',
      effectiveAt: '2026-07-24T00:00:00.000Z',
      paymentAction: null,
    });
    billing.confirmPlanChange.mockResolvedValue({
      planChangeId: 'plan_change_redirect',
      changeType: 'UPGRADE',
      status: 'AWAITING_PAYMENT',
      quotedAmountMinor: 1100,
      quotedCurrency: 'usd',
      quoteExpiresAt: null,
      effectiveAt: '2026-07-24T00:00:00.000Z',
      paymentAction: {
        type: 'REDIRECT',
        url,
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
    });

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');
    fireEvent.click(
      (await screen.findByText('Max plan')).closest('section')!.querySelector('button')!,
    );
    fireEvent.click(await screen.findByText('billing.planChange.confirm'));

    await waitFor(() => expect(billing.openPaymentRedirect).toHaveBeenCalledWith({ url }));
    expect(billing.openPaymentRedirect).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('billing.checkout.openPayment'));
    expect(billing.openPaymentRedirect).toHaveBeenCalledTimes(2);
  });

  it('renders a grandfathered current plan from the captured subscription terms', async () => {
    const billing = billingMocks();
    const grandfathered = activeSubscription();
    grandfathered.effectivePlan = {
      ...grandfathered.effectivePlan!,
      offer: { code: 'plus_legacy', interval: 'MONTH' },
      terms: {
        amount: '7',
        currency: 'usd',
        creditAmount: '80',
        rolloverCap: '0',
      },
    };
    billing.getCurrentSubscription = vi.fn(async () => ({ subscription: grandfathered }));
    install(billing);

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByRole('button', { name: 'billing.catalog.currentPlan' }),
    ).toHaveProperty('disabled', true);
    expect(within(dialog).getByText('$7.00')).toBeTruthy();
    expect(
      within(dialog).getByText('billing.comparison.credits.MONTH:{"amount":"$80.00"}'),
    ).toBeTruthy();
  });

  it('does not expose plan change for yearly subscriptions while server v1 is monthly-only', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: activeSubscription(null, 'YEAR'),
    }));
    install(billing);

    render(<BillingPage />);

    await screen.findByText('Plus plan');
    await openSubscriptionManagementMenu();
    expect(
      screen.queryByRole('menuitem', { name: 'billing.settings.subscriptionCard.changeAction' }),
    ).toBeNull();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.action' }),
    ).toBeTruthy();
    expect(billing.quotePlanChange).not.toHaveBeenCalled();
  });

  it('does not offer cross-provider targets when the current provider is unavailable', async () => {
    const subscription = activeSubscription();
    delete subscription.provider;
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({ subscription }));
    install(billing);

    render(<BillingPage />);

    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');
    expect(
      await screen.findByRole('button', { name: 'billing.catalog.currentPlan' }),
    ).toHaveProperty('disabled', true);
    expect(screen.queryByText('Max plan')).toBeNull();
    expect(billing.quotePlanChange).not.toHaveBeenCalled();
  });

  it.each(['TRIALING', 'PAST_DUE', 'UNPAID', 'PAUSED'] as const)(
    'does not expose plan change for server-ineligible %s subscriptions',
    async (status) => {
      const billing = billingMocks();
      billing.getCurrentSubscription = vi.fn(async () => ({
        subscription: activeSubscription(null, 'MONTH', status),
      }));
      install(billing);

      render(<BillingPage />);

      await screen.findByText('Plus plan');
      await openSubscriptionManagementMenu();
      expect(
        screen.queryByRole('menuitem', { name: 'billing.settings.subscriptionCard.changeAction' }),
      ).toBeNull();
      expect(
        screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.action' }),
      ).toBeTruthy();
    },
  );

  it('does not expose plan change when cancellation is scheduled for period end', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: activeSubscription(null, 'MONTH', 'ACTIVE', true),
    }));
    install(billing);

    render(<BillingPage />);

    await screen.findByText('Plus plan');
    await openSubscriptionManagementMenu();
    expect(
      screen.queryByRole('menuitem', { name: 'billing.settings.subscriptionCard.changeAction' }),
    ).toBeNull();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.action' }),
    ).toBeTruthy();
  });

  it('keeps new selection enabled when no current subscription exists (no INCOMPLETE task)', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: null,
    })) as unknown as typeof billing.getCurrentSubscription;
    install(billing);

    render(<BillingPage />);

    fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /Plus plan/ }),
    );
    fireEvent.click(screen.getAllByText('stripe')[0].closest('button')!);
    const pay = screen.getByText('billing.actions.pay').closest('button')!;
    expect(pay).toHaveProperty('disabled', false);
    fireEvent.click(pay);
    expect(checkout.startSubscription).toHaveBeenCalledWith({
      offerCode: 'plus_month',
      purchaseOptionId: 'listing_plus_stripe',
    });
  });

  it('stops treating the abandoned checkout subscription as current when the dialog closes', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: null,
    })) as unknown as typeof billing.getCurrentSubscription;
    install(billing);
    Object.assign(checkout.state, {
      open: true,
      kind: 'SUBSCRIPTION',
      phase: 'AWAITING_PAYMENT',
      subscription: {
        subscriptionId: 'subscription_incomplete',
        status: 'INCOMPLETE',
        currentPeriodStartAt: null,
        currentPeriodEndAt: null,
        entitlementValidUntil: null,
        cancelAtPeriodEnd: false,
        effectivePlan: null,
        purchaseAttemptId: 'attempt_incomplete',
        paymentAction: null,
      },
    });

    render(<BillingPage />);
    await waitFor(() => {
      expect(screen.getByText('billing.settings.subscriptionCard.emptyTitle')).toBeTruthy();
      expect(screen.queryByText('billing.subscriptionStatus.INCOMPLETE')).toBeNull();
    });
    fireEvent.click(await screen.findByLabelText('billing.actions.close'));

    expect(checkout.close).toHaveBeenCalled();
    await waitFor(() =>
      expect(billing.getCurrentSubscription.mock.calls.length).toBeGreaterThan(1),
    );
    fireEvent.click(await screen.findByText('billing.settings.subscriptionCard.action'));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /Plus plan/ }),
    );
    fireEvent.click(screen.getAllByText('stripe')[0].closest('button')!);
    expect(screen.getByText('billing.actions.pay').closest('button')).toHaveProperty(
      'disabled',
      false,
    );
  });

  it('still blocks a duplicate purchase while a real subscription is live', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: { ...activeSubscription(), effectivePlan: null },
    }));
    install(billing);

    render(<BillingPage />);

    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.action');
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /Plus plan/ }),
    );
    expect(screen.queryByText('billing.actions.pay')).toBeNull();
    expect(checkout.startSubscription).not.toHaveBeenCalled();
    expect(screen.getByText('billing.currentSubscription.purchaseBlocked')).toBeTruthy();
  });

  it('shows the period-end copy in the purchase dialog when the live subscription is scheduled to cancel', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: { ...activeSubscription(null, 'MONTH', 'ACTIVE', true), effectivePlan: null },
    }));
    install(billing);

    render(<BillingPage />);

    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.action');
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /Plus plan/ }),
    );
    expect(screen.queryByText('billing.actions.pay')).toBeNull();
    expect(checkout.startSubscription).not.toHaveBeenCalled();
    expect(
      screen.getByText(/billing\.currentSubscription\.purchaseBlockedUntilPeriodEnd/),
    ).toBeTruthy();
    expect(screen.queryByText('billing.currentSubscription.purchaseBlocked')).toBeNull();
  });

  it('falls back to the generic copy when the scheduled-cancel subscription has an unparseable period end', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: {
        ...activeSubscription(null, 'MONTH', 'ACTIVE', true),
        effectivePlan: null,
        currentPeriodEndAt: 'not-a-valid-date',
      },
    }));
    install(billing);

    render(<BillingPage />);

    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.action');
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /Plus plan/ }),
    );
    expect(screen.getByText('billing.currentSubscription.purchaseBlocked')).toBeTruthy();
    expect(screen.queryByText(/purchaseBlockedUntilPeriodEnd/)).toBeNull();
  });

  it('shows the resume action only for resumable canceled subscriptions', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: { ...activeSubscription(null, 'MONTH', 'ACTIVE', true), resumable: true },
    }));
    install(billing);

    render(<BillingPage />);

    await openSubscriptionManagementMenu();
    expect(screen.getByText('billing.settings.subscriptionCard.resumeAction')).toBeTruthy();
    expect(screen.queryByText('billing.settings.subscriptionCard.cancelAction')).toBeNull();
  });

  it('confirms a provider-neutral resume and replaces the canceled subscription projection', async () => {
    const billing = billingMocks();
    const canceled = {
      ...activeSubscription(null, 'MONTH', 'ACTIVE', true),
      resumable: true,
    };
    billing.getCurrentSubscription = vi.fn(async () => ({ subscription: canceled }));
    billing.resumeCurrentSubscription.mockResolvedValue({
      ...canceled,
      cancelAtPeriodEnd: false,
      resumable: false,
    });
    install(billing);
    uiMocks.confirm.mockResolvedValueOnce(true);

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.resumeAction');

    await waitFor(() => expect(billing.resumeCurrentSubscription).toHaveBeenCalledWith());
    expect(uiMocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'billing.settings.subscriptionCard.resumeConfirmTitle',
        confirmText: 'billing.settings.subscriptionCard.resumeConfirmAction',
      }),
    );
    expect(uiMocks.toastSuccess).toHaveBeenCalledWith(
      'billing.settings.subscriptionCard.resumeSuccess',
    );
    await openSubscriptionManagementMenu();
    expect(
      screen.queryByRole('menuitem', { name: 'billing.settings.subscriptionCard.resumeAction' }),
    ).toBeNull();
    expect(
      screen.getByRole('menuitem', { name: 'billing.settings.subscriptionCard.cancelAction' }),
    ).toBeTruthy();
  });

  it('explains when the server no longer allows subscription resume', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: { ...activeSubscription(null, 'MONTH', 'ACTIVE', true), resumable: true },
    }));
    billing.resumeCurrentSubscription.mockRejectedValue(
      new Error('[RESUME_NOT_AVAILABLE] subscription is not resumable'),
    );
    install(billing);
    uiMocks.confirm.mockResolvedValueOnce(true);

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.resumeAction');

    await waitFor(() =>
      expect(uiMocks.toastError).toHaveBeenCalledWith(
        'billing.settings.subscriptionCard.resumeNotAvailable',
      ),
    );
    await waitFor(() => expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(2));
  });

  it('hides the resume action when the server marks the subscription not resumable', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: { ...activeSubscription(null, 'MONTH', 'ACTIVE', true), resumable: false },
    }));
    install(billing);

    render(<BillingPage />);

    await openSubscriptionManagementMenu();
    expect(screen.queryByText('billing.settings.subscriptionCard.resumeAction')).toBeNull();
    expect(screen.queryByText('billing.settings.subscriptionCard.cancelAction')).toBeNull();
  });

  it('explains a rejected quote and returns to the candidate list', async () => {
    const billing = install(billingMocks());
    billing.quotePlanChange.mockRejectedValue(
      new Error('[PLAN_CHANGE_NOT_AVAILABLE] target offer is not allowed'),
    );

    render(<BillingPage />);
    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');
    fireEvent.click(
      (await screen.findByText('Max plan')).closest('section')!.querySelector('button')!,
    );

    expect(await screen.findByText('billing.planChange.quoteRejected')).toBeTruthy();
    fireEvent.click(screen.getByText('billing.planChange.chooseAnotherPlan'));
    expect(await screen.findByText('billing.planChange.targetTitle')).toBeTruthy();
    expect(screen.getByText('Max plan')).toBeTruthy();
  });

  it('shows a scheduled downgrade banner and undoes it through DELETE', async () => {
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: activeSubscription({
        planChangeId: 'plan_change_down',
        changeType: 'DOWNGRADE',
        status: 'SCHEDULED',
        quotedAmountMinor: null,
        quotedCurrency: null,
        quoteExpiresAt: null,
        effectiveAt: '2026-08-01T00:00:00.000Z',
        paymentAction: null,
        targetPlan: {
          product: { code: 'plus', level: 1 },
          offer: { code: 'plus_month', interval: 'MONTH' },
          terms: { amount: '9', currency: 'usd', creditAmount: '100' },
        },
      }),
    }));
    install(billing);
    billing.cancelPlanChange.mockResolvedValue({
      planChangeId: 'plan_change_down',
      changeType: 'DOWNGRADE',
      status: 'CANCELED',
      quotedAmountMinor: null,
      quotedCurrency: null,
      quoteExpiresAt: null,
      effectiveAt: '2026-08-01T00:00:00.000Z',
      paymentAction: null,
    });

    render(<BillingPage />);
    await screen.findByText((text) => text.startsWith('billing.planChange.pendingDowngrade'));

    fireEvent.click(screen.getByText('billing.planChange.undo'));
    await waitFor(() =>
      expect(billing.cancelPlanChange).toHaveBeenCalledWith({ planChangeId: 'plan_change_down' }),
    );
    await waitFor(() => expect(billing.getCurrentSubscription).toHaveBeenCalledTimes(2));
  });

  it('ignores non-SCHEDULED pending changes and reopens target selection instead', async () => {
    const qr = {
      type: 'QR_CODE' as const,
      value: 'https://qr.alipay.example/plan-change',
      expiresAt: '2099-01-01T00:00:00.000Z',
    };
    const billing = billingMocks();
    billing.getCurrentSubscription = vi.fn(async () => ({
      subscription: {
        ...activeSubscription({
          planChangeId: 'plan_change_up',
          changeType: 'UPGRADE',
          status: 'AWAITING_PAYMENT',
          quotedAmountMinor: 1500,
          quotedCurrency: 'cny',
          quoteExpiresAt: null,
          effectiveAt: '2026-07-24T00:00:00.000Z',
          paymentAction: qr,
          targetPlan: {
            product: { code: 'cn_max', level: 2 },
            offer: { code: 'cn_max_month', interval: 'MONTH' },
            terms: { amount: '140', currency: 'cny', creditAmount: '250' },
          },
        }),
        provider: 'alipay',
      },
    }));
    install(billing);

    render(<BillingPage />);
    await screen.findByText('Plus plan');
    expect(
      screen.queryByText((text) => text.startsWith('billing.planChange.pendingDowngrade')),
    ).toBeNull();
    expect(screen.queryByText('billing.planChange.undo')).toBeNull();

    await selectSubscriptionManagementAction('billing.settings.subscriptionCard.changeAction');
    expect(await screen.findByText('billing.planChange.targetTitle')).toBeTruthy();
    expect(billing.refreshPlanChange).not.toHaveBeenCalled();
  });
});

describe('BillingPage order history', () => {
  const order = (over: Partial<BillingPaymentOrder> = {}): BillingPaymentOrder => ({
    orderId: 'ord_8f21c4de9a',
    productCode: 'credit_topup',
    offerCode: 'credit_topup_custom',
    amount: '33',
    currency: 'cny',
    status: 'SUCCEEDED',
    paymentAction: null,
    createdAt: '2026-08-01T13:07:00.000Z',
    updatedAt: '2026-08-01T13:09:00.000Z',
    ...over,
  });

  const install = (
    orders: BillingPaymentOrder[],
    nextCursor: string | null = null,
  ): ReturnType<typeof vi.fn> => {
    const listOrders = vi.fn(async () => ({ orders, nextCursor }));
    const listPaymentHistory = vi.fn(async () => ({
      records: orders.filter((order) => order.status === 'SUCCEEDED').map((order) => ({
        recordId: `CREDIT_TOPUP:${order.orderId}`, sourceType: 'CREDIT_TOPUP' as const, sourceId: order.orderId,
        subscriptionId: null, productName: null, billingReason: null, amountPaidMinor: Number(order.amount) * 100,
        amount: order.amount, currency: order.currency, provider: null, providerTransactionId: null, paidAt: order.createdAt,
        createdAt: order.createdAt, periodStartAt: null, periodEndAt: null,
        refundSummary: { status: 'UNREFUNDED' as const, refundedMinor: 0, refundedAmount: '0' },
      })), nextCursor,
    }));
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        billing: {
          getCreditUsage: vi.fn(async () => ({
            available: '20',
            plan: { remaining: '0', used: '0', total: '0' },
            purchased: { remaining: '0', used: '0', total: '0' },
            promotional: { remaining: '20', used: '0', total: '20' },
            promotionalGrants: [],
            promotionalGrantsComplete: true,
            promotionalGrantConsistency: 'OBSERVED' as const,
            ledgerUpdatedAt: null,
            scale: 9 as const,
            observedAt: '2026-08-01T00:00:00.000Z',
          })),
          getBalance: vi.fn(),
          getCatalog: vi.fn(async () => ({ products: [] })),
          getCurrentSubscription: vi.fn(async () => ({ subscription: null })),
          listOrders,
          listPaymentHistory,
          listPurchasedGiftCards: vi.fn(async () => ({ cards: [], nextCursor: null, emailSupported: false })),
          openPaymentRedirect: vi.fn(async () => ({ success: true })),
          createRefundRequest: vi.fn(async () => ({ ok: false, reason: 'UNSUPPORTED' })),
          createTaxInvoice: vi.fn(async () => ({ ok: false, reason: 'UNSUPPORTED' })),
          cancelRefundRequest: vi.fn(),
        },
        maker: {
          refreshBuiltinProviderModels: modelCatalogMocks.refreshBuiltinProviderModels,
        },
        openExternal: vi.fn(async () => ({ success: true })),
      },
    });
    return listPaymentHistory;
  };

  const submitRefundReason = async (reason = '买错了') => {
    const dialog = await screen.findByRole('alertdialog');
    const submit = within(dialog).getByRole('button', { name: 'billing.orders.refundRequest.submit' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: reason } });
    fireEvent.click(submit);
  };

  const requestedInvoice = (sourceId: string): BillingTaxInvoice => ({
    id: 'inv_1',
    sourceType: 'CREDIT_TOPUP',
    sourceId,
    status: 'REQUESTED',
    titleType: 'personal',
    title: 'Existing invoice title',
    deliveryEmail: 'user@example.com',
    amount: '33',
    currency: 'cny',
    invoiceNumber: null,
    issuedAt: null,
    createdAt: '2026-08-01T14:00:00.000Z',
    updatedAt: '2026-08-01T14:00:00.000Z',
  });

  const openBillingRequest = async (kind: 'invoice' | 'refund', reason?: string) => {
    fireEvent.click(await screen.findByRole('button', { name: `billing.orders.${kind}.action` }));
    if (kind === 'refund') {
      await submitRefundReason(reason);
      await screen.findByRole('button', { name: 'billing.orders.refund.sendAction' });
    }
  };

  const refundRequest = (status: string, message: string | null = null) => ({
    id: 'rr_1', status, reason: '买错了', message, refundedAmount: null,
    createdAt: '2026-12-02T02:00:00.000Z', updatedAt: '2026-12-02T02:00:00.000Z',
  });

  it('submits an in-app refund request and shows its progress on the order', async () => {
    const history = install([order()]);
    const fixture = (await history()).records[0]!;
    history.mockResolvedValueOnce({ records: [fixture], nextCursor: null })
      .mockResolvedValue({ records: [{ ...fixture, refundRequest: refundRequest('SUBMITTED') }], nextCursor: null });
    const billing = window.electronAPI.billing as unknown as Record<string, ReturnType<typeof vi.fn>>;
    billing.createRefundRequest!.mockResolvedValueOnce({ ok: true, request: refundRequest('SUBMITTED') });

    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.refund.action' }));
    await submitRefundReason('  买错了  ');

    await waitFor(() => expect(billing.createRefundRequest).toHaveBeenCalledWith({
      sourceType: 'CREDIT_TOPUP', sourceId: fixture.sourceId, reason: '买错了',
    }));
    expect(uiMocks.toastSuccess).toHaveBeenCalledWith('billing.orders.refundRequest.submitted');
    expect(await screen.findByText('billing.orders.refundRequest.status.SUBMITTED')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(window.electronAPI.openExternal).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'billing.orders.refundRequest.viewAction' })).toBeTruthy();
  });

  it('shows the submit receipt before history returns, preserves it over stale history, then shows newer progress', async () => {
    const history = install([order()]);
    const [fixture] = (await history()).records;
    const submitted = refundRequest('SUBMITTED');
    let finishRefresh!: (result: unknown) => void;
    history.mockResolvedValueOnce({ records: [fixture], nextCursor: null })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }))
      .mockResolvedValueOnce({ records: [{
        ...fixture, refundRequest: { ...submitted, status: 'REFUNDING', updatedAt: '2026-12-02T03:00:00.000Z' },
      }], nextCursor: null });
    vi.mocked(window.electronAPI.billing.createRefundRequest).mockResolvedValueOnce({
      ok: true, request: { ...submitted, status: 'SUBMITTED' },
    });

    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.refund.action' }));
    await submitRefundReason();
    expect(await screen.findByRole('button', { name: 'billing.orders.refundRequest.viewAction' })).toBeTruthy();
    await act(async () => finishRefresh({ records: [fixture], nextCursor: null }));
    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.refundRequest.viewAction' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText('billing.orders.refundRequest.status.REFUNDING')).toBeTruthy();
  });

  it.each([
    { status: 'SUBMITTED', withdrawable: true },
    { status: 'REFUNDING', withdrawable: false },
  ])('shows $status progress, limits withdrawal, and preserves the receipt if refresh fails', async ({ status, withdrawable }) => {
    const history = install([order()]);
    const fixture = (await history()).records[0]!;
    history.mockResolvedValueOnce({ records: [{ ...fixture, refundRequest: refundRequest(status) }], nextCursor: null })
      .mockResolvedValueOnce({ records: [{ ...fixture, refundRequest: refundRequest(status) }], nextCursor: null })
      .mockRejectedValueOnce(new Error('History unavailable after withdrawal'));
    const billing = window.electronAPI.billing as unknown as Record<string, ReturnType<typeof vi.fn>>;
    billing.cancelRefundRequest!.mockResolvedValueOnce({ ok: true, request: refundRequest('CANCELED') });

    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.refundRequest.viewAction' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(`billing.orders.refundRequest.statusHint.${status}`)).toBeTruthy();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    if (!withdrawable) {
      expect(within(dialog).queryByRole('button', { name: 'billing.orders.refundRequest.cancelAction' })).toBeNull();
      return;
    }
    fireEvent.click(await within(dialog).findByRole('button', { name: 'billing.orders.refundRequest.cancelAction' }));
    await waitFor(() => expect(billing.cancelRefundRequest).toHaveBeenCalledWith({ requestId: 'rr_1' }));
    expect(uiMocks.toastSuccess).toHaveBeenCalledWith('billing.orders.refundRequest.canceled');
    expect(await screen.findByRole('button', { name: 'billing.orders.refund.action' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'billing.orders.history.retry' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'billing.orders.refundRequest.viewAction' })).toBeNull();
  });

  it('refreshes refund progress on the current order page and keeps showing the result when the refund finishes', async () => {
    const history = install([order()], 'older');
    const [first] = (await history()).records;
    const older = { ...first, recordId: 'CREDIT_TOPUP:older', sourceId: 'older', refundRequest: refundRequest('SUBMITTED') };
    let finishRefresh!: (result: unknown) => void;
    history.mockResolvedValueOnce({ records: [first], nextCursor: 'older' })
      .mockResolvedValueOnce({ records: [older], nextCursor: null })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));

    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.history.next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.refundRequest.viewAction' }));

    const dialog = await screen.findByRole('alertdialog');
    expect(history).toHaveBeenCalledTimes(4);
    expect(history).toHaveBeenLastCalledWith({ limit: 10, cursor: 'older' });
    expect(within(dialog).getByText('billing.orders.refundRequest.status.SUBMITTED')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'billing.orders.refundRequest.cancelAction' })).toBeNull();

    await act(async () => finishRefresh({ records: [{
      ...older,
      refundRequest: refundRequest('REFUNDED'),
      refundSummary: { status: 'REFUNDED', refundedMinor: 3300, refundedAmount: '33' },
    }], nextCursor: null }));

    expect(within(dialog).getByText('billing.orders.refundRequest.status.REFUNDED')).toBeTruthy();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'billing.orders.refundRequest.cancelAction' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'billing.actions.close' }));
    expect(await screen.findByText('billing.orders.history.refunded')).toBeTruthy();
  });

  it('shows why the last request was declined and drops the refund entry once fully refunded', async () => {
    const history = install([order()]);
    const fixture = (await history()).records[0]!;
    history.mockResolvedValueOnce({ records: [{ ...fixture, refundRequest: refundRequest('REJECTED', '额度已基本用完') }], nextCursor: null });
    const { unmount } = render(<BillingPage />);
    expect(await screen.findByText('billing.orders.refundRequest.status.REJECTED')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.refund.action' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('额度已基本用完')).toBeTruthy();
    expect(within(dialog).getByRole('textbox')).toBeTruthy();
    unmount();

    history.mockResolvedValueOnce({ records: [{
      ...fixture, refundSummary: { status: 'REFUNDED', refundedMinor: 3300, refundedAmount: '33' },
      refundRequest: refundRequest('REFUNDED'),
    }], nextCursor: null });
    render(<BillingPage />);
    expect(await screen.findByText('billing.orders.history.refunded')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'billing.orders.refund.action' })).toBeNull();
  });

  it('hides new tax invoice requests while a refund request is active, but keeps existing invoice status visible', async () => {
    const history = install([order()]);
    const fixture = (await history()).records[0]!;
    history.mockResolvedValueOnce({
      records: [
        { ...fixture, recordId: 'CREDIT_TOPUP:ord_no_inv', sourceId: 'ord_no_inv', taxInvoice: null, refundRequest: refundRequest('SUBMITTED') },
        { ...fixture, recordId: 'CREDIT_TOPUP:ord_with_inv', sourceId: 'ord_with_inv', taxInvoice: { ...requestedInvoice('ord_with_inv'), status: 'VOID_REQUESTED' }, refundRequest: refundRequest('WAITING_INVOICE_VOID') },
      ],
      nextCursor: null,
      taxInvoiceSupported: true,
    });

    render(<BillingPage />);
    expect(await screen.findByText('billing.orders.refundRequest.status.WAITING_INVOICE_VOID')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'billing.orders.invoice.action' })).toBeNull();
    expect(screen.getByRole('button', { name: 'billing.orders.invoice.selfService.statuses.VOID_REQUESTED' })).toBeTruthy();
  });

  it.each([false, true])('opens feedback email from the page footer (has orders: %s)', async (hasOrders) => {
    await i18n.changeLanguage('zh-CN');
    install(hasOrders ? [order()] : []);

    await act(async () => { render(<BillingPage />); });

    const link = screen.getByRole('link', { name: 'feedback@cindy.app' });
    expect(link.getAttribute('href')).toBe('mailto:feedback@cindy.app');
    expect(link.parentElement?.textContent).toBe('遇到问题？可通过 feedback@cindy.app 寻求帮助。');
    if (hasOrders) {
      const lastOrder = screen.getAllByRole('listitem').at(-1)!;
      expect(lastOrder.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    fireEvent.click(link);
    await waitFor(() => expect(window.electronAPI.openExternal).toHaveBeenCalledWith('mailto:feedback@cindy.app'));
  });

  it.each(['unsuccessful', 'rejected'])('keeps the feedback address available when the email app cannot open (%s)', async (failure) => {
    install([]);
    if (failure === 'rejected') {
      vi.mocked(window.electronAPI.openExternal).mockRejectedValueOnce(new Error('mail app unavailable'));
    } else {
      vi.mocked(window.electronAPI.openExternal).mockResolvedValueOnce({ success: false });
    }
    await act(async () => { render(<BillingPage />); });

    fireEvent.click(screen.getByRole('link', { name: 'feedback@cindy.app' }));

    await waitFor(() => expect(uiMocks.toastError).toHaveBeenCalledWith(
      'billing.orders.invoice.sendFailed:{"email":"feedback@cindy.app"}',
    ));
  });

  it('opens a refund draft for the feedback inbox with the submitted reason', async () => {
    await i18n.changeLanguage('zh-CN');
    const history = install([order()]);
    const fixture = (await history()).records[0]!;
    history.mockResolvedValue({ records: [{ ...fixture, provider: 'alipay', providerTransactionId: 'alipay_refund_fixture' }], nextCursor: null });

    render(<BillingPage />);
    await openBillingRequest('refund', '  重复扣款 & <备注>？\n第二行 + 100%  ');
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('alipay_refund_fixture')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'feedback@cindy.app' })).toBeTruthy();
    expect(within(dialog).queryByText('遇到的问题：请在邮件中简单描述您遇到的情况。')).toBeNull();
    expect(within(dialog).queryByText('billing.orders.invoice.fields.invoiceTitle')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.refund.sendAction' }));

    await waitFor(() => expect(window.electronAPI.openExternal).toHaveBeenCalledTimes(1));
    const mailto = new URL(vi.mocked(window.electronAPI.openExternal).mock.calls[0][0] as string);
    expect(mailto.pathname).toBe('feedback@cindy.app');
    expect(mailto.searchParams.get('subject')).toBe(`Cindy 退款申请 - ${fixture.sourceId}`);
    const body = mailto.searchParams.get('body');
    expect(body).toContain(`订单号：${fixture.sourceId}`);
    expect(body).toContain('渠道交易号：alipay_refund_fixture');
    expect(body).toContain('支付金额：¥33.00');
    expect(body).toContain('遇到的问题：\n重复扣款 & <备注>？\n第二行 + 100%\n\n');
    expect(body).not.toContain('（请简单描述您遇到的情况）');
    expect(body).not.toContain('退款原因');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it.each(Object.entries(billingLocales).map(([locale, resources], index) => ({
    locale, resources,
    provider: index % 3 === 0 ? 'alipay' : 'stripe',
    providerTransactionId: index % 3 === 0 ? '2026110522001400000000123456'
      : index % 3 === 1 ? 'pi_refund_fixture' : 'ch_refund_fixture',
    sourceType: index % 2 === 0 ? 'CREDIT_TOPUP' : 'SUBSCRIPTION_INVOICE',
  })))(
    '$locale: includes the paid $sourceType and $provider transaction in both refund drafts',
    async ({ locale, resources, provider, providerTransactionId, sourceType }) => {
      await i18n.changeLanguage(locale);
      const history = install([order({ currency: 'usd' })]);
      const fixture = (await history()).records[0]!;
      history.mockResolvedValue({ records: [{ ...fixture, sourceType, provider, providerTransactionId }], nextCursor: null });
      const openExternal = vi.mocked(window.electronAPI.openExternal);
      openExternal.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true });
      uiMocks.confirm.mockResolvedValueOnce(true);

      render(<BillingPage />);
      await openBillingRequest('refund');
      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText(providerTransactionId)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole('button', { name: 'feedback@cindy.app' }));
      await waitFor(() => expect(uiMocks.clipboardWriteText).toHaveBeenCalledWith('feedback@cindy.app'));
      fireEvent.click(screen.getByRole('button', { name: 'billing.orders.refund.sendAction' }));

      await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(2));
      const mailto = new URL(openExternal.mock.calls[0][0] as string);
      const gmail = new URL(openExternal.mock.calls[1][0] as string);
      expect(mailto.pathname).toBe('feedback@cindy.app');
      expect(gmail.origin + gmail.pathname).toBe('https://mail.google.com/mail/');
      expect(gmail.searchParams.get('to')).toBe('feedback@cindy.app');
      const body = mailto.searchParams.get('body')!;
      const { fields } = resources.billing.orders.invoice;
      expect(body.split('\n').find((line) => line.startsWith(fields.orderId))).toContain(fixture.sourceId);
      expect(body.split('\n').find((line) => line.startsWith(fields.providerTransactionId))).toContain(providerTransactionId);
      expect(body.split('\n').find((line) => line.startsWith(fields.application))).toContain('Cindy');
      expect(body.split('\n').find((line) => line.startsWith(fields.paymentMethod))).toContain(provider);
      expect(body.split('\n').find((line) => line.startsWith(resources.billing.orders.refund.fields.amount)))
        .toContain(new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol' }).format(33));
      expect(body).toContain('买错了');
      expect(body).not.toMatch(/\{\{|billing\.orders\.|退款原因|Refund reason/);
      expect(body.split('\n').some((line) => line.startsWith(fields.invoiceTitle))).toBe(false);
      expect(mailto.searchParams.get('subject')).toContain(fixture.sourceId);
      expect(gmail.searchParams.get('su')).toBe(mailto.searchParams.get('subject'));
      expect(gmail.searchParams.get('body')).toBe(body);
      expect(uiMocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
        description: 'billing.orders.refund.gmailFallbackDescription',
      }), expect.any(AbortSignal));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    },
  );

  it('shows a paid invoice from an ended subscription even with no current subscription', async () => {
    const history = install([order()]);
    const fixture = (await history()).records[0]!;
    history.mockResolvedValue({ records: [{
      ...fixture, recordId: 'SUBSCRIPTION_INVOICE:old-invoice', sourceType: 'SUBSCRIPTION_INVOICE',
      sourceId: 'old-invoice', subscriptionId: 'ended-subscription', productName: 'Historical Plus',
      billingReason: 'subscription_cycle', periodStartAt: '2026-07-01T00:00:00.000Z',
      periodEndAt: '2026-08-01T00:00:00.000Z', paidAt: '2026-06-29T08:00:00.000Z',
    }], nextCursor: null });
    render(<BillingPage />);
    expect(await screen.findByRole('button', { name: 'billing.orders.copy.action:{"id":"old-i****voice"}' })).toBeTruthy();
    expect(history).toHaveBeenCalledWith({ limit: 10 });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.queryByText(/Historical Plus/)).toBeNull();
    expect(screen.queryByText(/^billing.orders.history.period/)).toBeNull();
  });

  it('loads older successful records and can return to the preceding page', async () => {
    const history = install([order()], 'page_two');
    const first = (await history()).records[0]!;
    history.mockImplementation(async (payload: { cursor?: string }) => ({
      records: [{ ...first, amount: payload.cursor ? '11' : '33', amountPaidMinor: payload.cursor ? 1100 : 3300 }],
      nextCursor: payload.cursor ? null : 'page_two',
    }));
    render(<BillingPage />);
    await screen.findByText('CN¥33.00');
    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.history.next' }));
    await screen.findByText('CN¥11.00');
    expect(history).toHaveBeenLastCalledWith({ limit: 10, cursor: 'page_two' });
    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.history.previous' }));
    await screen.findByText('CN¥33.00');
    expect(history).toHaveBeenLastCalledWith({ limit: 10 });
  });

  it('keeps the invoice draft open when a pending page returns no records', async () => {
    const history = install([order()], 'page_two');
    const [first] = (await history()).records;
    let finishPage!: (value: unknown) => void;
    history.mockResolvedValueOnce({ records: [first], nextCursor: 'page_two', taxInvoiceSupported: true })
      .mockImplementationOnce(() => new Promise((resolve) => { finishPage = resolve; }));
    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.history.next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.invoice.action' }));
    const title = screen.getByLabelText('billing.orders.invoice.fields.invoiceTitle');
    fireEvent.change(title, { target: { value: 'Draft invoice title' } });

    await act(async () => {
      finishPage({ records: [], nextCursor: null });
    });

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('billing.orders.invoice.fields.invoiceTitle')).toHaveProperty(
      'value', 'Draft invoice title',
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'billing.actions.close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'billing.orders.title' })).toBeNull();
  });

  it.each([
    { action: 'submit', readFirst: false, readStatus: null, expectedStatus: 'REQUESTED' },
    { action: 'withdraw', readFirst: false, readStatus: 'REQUESTED', expectedStatus: null },
    { action: 'submit', readFirst: false, readStatus: 'ISSUED', expectedStatus: 'ISSUED' },
    { action: 'submit', readFirst: true, readStatus: 'ISSUED', expectedStatus: 'ISSUED' },
    { action: 'withdraw', readFirst: true, readStatus: 'ISSUED', expectedStatus: 'ISSUED' },
    { action: 'withdraw', readFirst: true, readStatus: 'REQUESTED', expectedStatus: null },
  ] as const)('reconciles a $action receipt and $readStatus history (read first: $readFirst)', async ({
    action, readFirst, readStatus, expectedStatus,
  }) => {
    const history = install([order()]);
    const [first] = (await history()).records;
    history.mockClear();
    const invoice = requestedInvoice(first.sourceId);
    const withdrawing = action === 'withdraw';
    let finishRefresh!: (value: unknown) => void;
    let finishWrite!: (value: { ok: true; invoice: BillingTaxInvoice }) => void;
    history.mockResolvedValueOnce({
      records: [{ ...first, taxInvoice: withdrawing ? invoice : null }],
      nextCursor: null,
      taxInvoiceSupported: true,
    }).mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));
    const write = vi.fn(() => new Promise<{ ok: true; invoice: BillingTaxInvoice }>((resolve) => {
      finishWrite = resolve;
    }));
    if (withdrawing) window.electronAPI.billing.cancelTaxInvoice = write;
    else window.electronAPI.billing.createTaxInvoice = write;

    render(<BillingPage />);
    const invoiceAction = withdrawing ? 'billing.orders.invoice.selfService.statuses.REQUESTED' : 'billing.orders.invoice.action';
    const orderButton = await screen.findByRole('button', { name: invoiceAction });
    fireEvent.click(screen.getByRole('button', { name: 'billing.actions.refreshCatalog' }));
    fireEvent.click(orderButton);
    const dialog = screen.getByRole('dialog');
    if (!withdrawing) {
      fireEvent.change(within(dialog).getByLabelText('billing.orders.invoice.fields.invoiceTitle'), {
        target: { value: 'Invoice title' },
      });
      fireEvent.change(within(dialog).getByLabelText('billing.orders.invoice.selfService.deliveryEmail'), {
        target: { value: 'user@example.com' },
      });
    }
    const submit = withdrawing ? 'cancelAction' : 'submitAction';
    fireEvent.click(within(dialog).getByRole('button', { name: `billing.orders.invoice.selfService.${submit}` }));
    expect(write).toHaveBeenCalledTimes(1);

    const resolveRead = () => act(async () => {
      const taxInvoice = readStatus === 'ISSUED'
        ? { ...invoice, status: readStatus, updatedAt: '2026-08-01T16:00:00.000Z' }
        : readStatus === 'REQUESTED' ? invoice : null;
      finishRefresh({
        records: [{ ...first, amount: '44', amountPaidMinor: 4400, taxInvoice }],
        nextCursor: null,
        taxInvoiceSupported: true,
      });
    });
    const resolveWrite = () => act(async () => {
      const updatedInvoice: BillingTaxInvoice = withdrawing
        ? { ...invoice, status: 'CANCELED', updatedAt: '2026-08-01T15:00:00.000Z' }
        : invoice;
      finishWrite({ ok: true, invoice: updatedInvoice });
    });

    if (readFirst) {
      await resolveRead();
      expect(screen.getByText('CN¥44.00')).toBeTruthy();
      await resolveWrite();
    } else {
      await resolveWrite();
      expect(screen.queryByRole('dialog')).toBeNull();
      await resolveRead();
    }
    expect(screen.getByText('CN¥44.00')).toBeTruthy();
    if (withdrawing && readFirst && readStatus === 'ISSUED') {
      const details = within(screen.getByRole('dialog'));
      expect(details.getByText('billing.orders.invoice.selfService.statuses.ISSUED')).toBeTruthy();
      expect(details.queryByRole('button', { name: 'billing.orders.invoice.selfService.cancelAction' })).toBeNull();
      fireEvent.click(details.getByRole('button', { name: 'billing.actions.close' }));
    }
    expect(screen.getByRole('button', {
      name: expectedStatus ? `billing.orders.invoice.selfService.statuses.${expectedStatus}` : 'billing.orders.invoice.action',
    })).toBeTruthy();
    expect(history).toHaveBeenCalledTimes(2);
  });

  it('keeps the visible invoice version when the same order is refreshed with an older snapshot', async () => {
    const history = install([order()]);
    const [first] = (await history()).records;
    history.mockClear();
    const invoice = requestedInvoice(first.sourceId);
    const issued = { ...invoice, status: 'ISSUED', updatedAt: '2026-08-01T16:00:00.000Z' };
    history.mockResolvedValueOnce({
      records: [{ ...first, taxInvoice: issued }], nextCursor: null, taxInvoiceSupported: true,
    }).mockResolvedValueOnce({
      records: [{ ...first, amount: '44', amountPaidMinor: 4400, taxInvoice: invoice }],
      nextCursor: null,
      taxInvoiceSupported: true,
    });

    render(<BillingPage />);
    const issuedLabel = 'billing.orders.invoice.selfService.statuses.ISSUED';
    await screen.findByRole('button', { name: issuedLabel });
    fireEvent.click(screen.getByRole('button', { name: 'billing.actions.refreshCatalog' }));
    await screen.findByText('CN¥44.00');
    expect(screen.getByRole('button', { name: issuedLabel })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'billing.orders.invoice.selfService.statuses.REQUESTED' })).toBeNull();
    expect(history).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('keeps the draft after a conflict (invoice found for this order: %s)', async (matchesOrder) => {
    const history = install([order(), order({ orderId: 'another_order' })]);
    const [first, second] = (await history()).records;
    history.mockClear();
    const otherOrder = matchesOrder ? first : second;
    const invoice = requestedInvoice(otherOrder.sourceId);
    history.mockResolvedValueOnce({ records: [first, second], nextCursor: null, taxInvoiceSupported: true })
      .mockResolvedValueOnce({
        records: [first, second].map((record) =>
          record.recordId === otherOrder.recordId ? { ...record, taxInvoice: invoice } : record,
        ),
        nextCursor: null,
        taxInvoiceSupported: true,
      });
    const submitRequest = vi.fn().mockResolvedValue({ ok: false, reason: 'NOT_AVAILABLE' });
    window.electronAPI.billing.createTaxInvoice = submitRequest;

    render(<BillingPage />);
    const [firstAction] = await screen.findAllByRole('button', { name: 'billing.orders.invoice.action' });
    fireEvent.click(firstAction);
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('radio', { name: 'billing.orders.invoice.selfService.companyTab' }));
    const title = dialog.getByLabelText('billing.orders.invoice.selfService.companyName');
    fireEvent.change(dialog.getByLabelText('billing.orders.invoice.fields.taxId'), {
      target: { value: '91310000MA1K4ABC2X' },
    });
    fireEvent.change(title, { target: { value: 'Draft invoice title' } });
    fireEvent.change(dialog.getByLabelText('billing.orders.invoice.selfService.deliveryEmail'), {
      target: { value: 'draft@example.com' },
    });
    const submitLabel = 'billing.orders.invoice.selfService.submitAction';
    const detailsLabel = 'billing.orders.invoice.selfService.detailTitle';
    await act(async () => {
      fireEvent.click(dialog.getByRole('button', { name: submitLabel }));
    });
    expect(title).toHaveProperty('value', 'Draft invoice title');
    expect(dialog.getByLabelText('billing.orders.invoice.selfService.companyName')).toBe(title);
    expect(history).toHaveBeenCalledTimes(2);

    if (matchesOrder) {
      const viewInvoice = dialog.getByRole('button', { name: detailsLabel });
      expect(dialog.queryByRole('button', { name: submitLabel })).toBeNull();
      fireEvent.submit(title.closest('form')!);
      expect(submitRequest).toHaveBeenCalledTimes(1);
      fireEvent.click(viewInvoice);
      const details = within(screen.getByRole('dialog'));
      expect(details.getByRole('heading', { name: detailsLabel })).toBeTruthy();
      expect(details.getByRole('button', { name: 'billing.orders.invoice.selfService.cancelAction' })).toBeTruthy();
      const close = details.getByRole('button', { name: 'billing.actions.close' });
      await waitFor(() => expect(document.activeElement).toBe(close));
      fireEvent.click(close);
      const updatedOrderAction = screen.getByRole('button', { name: 'billing.orders.invoice.selfService.statuses.REQUESTED' });
      await waitFor(() => expect(document.activeElement).toBe(updatedOrderAction));
    } else {
      expect(dialog.queryByRole('button', { name: detailsLabel })).toBeNull();
      expect(dialog.getByRole('button', { name: submitLabel })).toBeTruthy();
    }
  });

  it.each([
    ['request', 'billing.orders.invoice.action'],
    ['detail', 'billing.orders.invoice.selfService.statuses.REQUESTED'],
    ['mail', 'billing.orders.invoice.action'],
  ])('returns focus to the order after closing the %s invoice view', async (view, action) => {
    const history = install([order()]);
    const [first] = (await history()).records;
    if (view !== 'mail') {
      history.mockResolvedValueOnce({
        records: [{ ...first, taxInvoice: view === 'detail' ? requestedInvoice(first.sourceId) : null }],
        nextCursor: null,
        taxInvoiceSupported: true,
      });
    }
    render(<BillingPage />);
    const opener = await screen.findByRole('button', { name: action });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole(view === 'mail' ? 'alertdialog' : 'dialog');
    if (view === 'detail') {
      fireEvent.keyDown(dialog, { key: 'Escape' });
    } else {
      fireEvent.click(within(dialog).getByRole('button', { name: 'billing.actions.close' }));
    }
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('retains the visible page when the next page fails and retries that request', async () => {
    const history = install([order()], 'page_two');
    const first = (await history()).records[0]!;
    history.mockResolvedValueOnce({ records: [first], nextCursor: 'page_two' })
      .mockRejectedValueOnce(new Error('UNAVAILABLE'))
      .mockResolvedValue({ records: [{ ...first, amount: '44', amountPaidMinor: 4400 }], nextCursor: null });
    render(<BillingPage />);
    await screen.findByText('CN¥33.00');
    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.history.next' }));
    await screen.findByText('billing.orders.history.loadFailed');
    expect(screen.getByText('CN¥33.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.history.retry' }));
    await screen.findByText('CN¥44.00');
    expect(history).toHaveBeenLastCalledWith({ limit: 10, cursor: 'page_two' });
  });

  it('keeps refreshed history when an earlier pagination request finishes later', async () => {
    const history = install([order()], 'page_two');
    const first = (await history()).records[0]!;
    let finishEarlier!: (value: unknown) => void;
    history.mockResolvedValueOnce({ records: [first], nextCursor: 'page_two' })
      .mockImplementationOnce(() => new Promise((resolve) => { finishEarlier = resolve; }))
      .mockResolvedValue({ records: [{ ...first, amount: '44', amountPaidMinor: 4400 }], nextCursor: null });
    render(<BillingPage />);
    await screen.findByText('CN¥33.00');
    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.history.next' }));
    await waitFor(() => expect(finishEarlier).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: 'billing.actions.refreshCatalog' }));
    await screen.findByText('CN¥44.00');
    await act(async () => {
      finishEarlier({ records: [{ ...first, amount: '55', amountPaidMinor: 5500 }], nextCursor: null });
    });
    expect(screen.queryByText('CN¥55.00')).toBeNull();
    expect(screen.getByText('CN¥44.00')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'billing.orders.history.previous' })).toBeNull();
    expect(history).toHaveBeenLastCalledWith({ limit: 10 });
  });

  it('ignores a previous account’s late history response after switching accounts', async () => {
    const history = install([order()]);
    const first = (await history()).records[0]!;
    let finishOld!: (value: unknown) => void;
    history.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValue({ records: [{ ...first, amount: '44', amountPaidMinor: 4400 }], nextCursor: null });
    const { rerender } = render(<BillingPage />);
    await waitFor(() => expect(finishOld).toBeTypeOf('function'));
    authState.dataOwnerId = 'another-account';
    rerender(<BillingPage />);
    await screen.findByText('CN¥44.00');
    await act(async () => {
      finishOld({ records: [{ ...first, amount: '55', amountPaidMinor: 5500 }], nextCursor: null });
    });
    expect(screen.queryByText('CN¥55.00')).toBeNull();
    expect(screen.getByText('CN¥44.00')).toBeTruthy();
  });

  it('keeps unknown historical money and payment time explicit without offering an incorrect invoice amount', async () => {
    const history = install([order()]);
    const first = (await history()).records[0]!;
    history.mockResolvedValue({ records: [{
      ...first, amount: null, amountPaidMinor: null, paidAt: null,
      refundSummary: { status: null, refundedMinor: 100, refundedAmount: '1.00' },
    }], nextCursor: null });
    render(<BillingPage />);
    await screen.findByText('billing.orders.history.unknownPaidAt');
    expect(screen.getByText('billing.orders.history.unknownAmount')).toBeTruthy();
    expect(screen.getByText('billing.orders.history.unknownAmount').getAttribute('title')).toBe('billing.orders.history.refundedAmount:{"amount":"CN¥1.00"}');
    expect(screen.queryByText('billing.orders.history.partiallyRefunded')).toBeNull();
    expect(screen.queryByText('billing.orders.history.refunded')).toBeNull();
    expect(screen.queryByRole('button', { name: 'billing.orders.invoice.action' })).toBeNull();
  });

  it('lists the most recent orders with amount, masked id and status', async () => {
    const fullOrderId = 'c2309a98-d776-4ad9-99b3-418951f13c7f';
    install([order({ orderId: fullOrderId })]);

    render(<BillingPage />);

    expect(await screen.findByText('billing.orders.title')).toBeTruthy();
    expect(screen.getByText('billing.orders.count:{"count":1}')).toBeTruthy();
    expect(screen.getByText('billing.orders.description')).toBeTruthy();
    const orderIdButton = screen.getByRole('button', {
      name: 'billing.orders.copy.action:{"id":"c2309a98****51f13c7f"}',
    });
    expect(
      within(orderIdButton).getByText('billing.orders.orderId:{"id":"c2309a98****51f13c7f"}'),
    ).toBeTruthy();
    expect(orderIdButton.getAttribute('title')).toBeNull();
    expect(screen.queryByText(`billing.orders.orderId:{"id":"${fullOrderId}"}`)).toBeNull();
    expect(orderIdButton.querySelector('svg')).toBeTruthy();
    expect(
      screen.getByText(
        new Intl.NumberFormat('en', { style: 'currency', currency: 'CNY' }).format(33),
      ),
    ).toBeTruthy();
    expect(screen.getByText('billing.orders.states.completed')).toBeTruthy();
  });

  it('opens a static invoice request prompt with the order details and support email', async () => {
    const fullOrderId = 'c2309a98-d776-4ad9-99b3-418951f13c7f';
    install([
      order({
        orderId: fullOrderId,
        paymentAction: {
          type: 'QR_CODE',
          value: 'https://example.invalid/qr',
          expiresAt: '2026-08-01T14:07:00.000Z',
        },
      }),
    ]);

    render(<BillingPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.invoice.action' }));

    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    const sendButton = screen.getByRole('button', {
      name: 'billing.orders.invoice.sendAction',
    });
    await waitFor(() => expect(document.activeElement).toBe(sendButton));
    expect(screen.getByText('billing.orders.invoice.title')).toBeTruthy();
    const supportEmailButton = screen.getByRole('button', { name: 'xd-billing@xd.com' });
    expect(supportEmailButton.getAttribute('href')).toBeNull();
    expect(screen.getByText(fullOrderId)).toBeTruthy();
    expect(within(await screen.findByRole('alertdialog')).getAllByText('billing.orders.invoice.notAvailable')).toHaveLength(2);
    expect(screen.getByText('billing.orders.invoice.fields.invoiceTitle')).toBeTruthy();
    expect(screen.getByText('billing.orders.invoice.fields.contact')).toBeTruthy();
    expect(screen.getByText('billing.orders.invoice.fields.phone')).toBeTruthy();
    expect(screen.getByText('billing.orders.invoice.fields.email')).toBeTruthy();

    fireEvent.click(supportEmailButton);
    await waitFor(() =>
      expect(uiMocks.clipboardWriteText).toHaveBeenCalledWith('xd-billing@xd.com'),
    );
    expect(uiMocks.toastSuccess).toHaveBeenCalledWith('billing.orders.invoice.emailCopied');

    fireEvent.click(screen.getByRole('button', { name: 'billing.orders.invoice.sendAction' }));
    await waitFor(() => expect(window.electronAPI.openExternal).toHaveBeenCalledTimes(1));
    const mailto = vi.mocked(window.electronAPI.openExternal).mock.calls[0][0] as string;
    expect(mailto).toMatch(/^mailto:xd-billing@xd\.com\?/);
    expect(mailto).toContain('%20');
    expect(mailto).toContain('body=');
    const mailBody = new URLSearchParams(mailto.split('?')[1]).get('body');
    expect(mailBody).toContain('I would like to request an invoice for the following order:');
    expect(mailBody).toContain('────────────────────');
    expect(mailBody).toContain('\n\n');
    expect(mailBody).toContain('Invoice title: ');
  });

  it.each(Object.entries(invoiceLocales).flatMap(([locale, resources]) => [
    { provider: 'alipay', sourceType: 'CREDIT_TOPUP', providerTransactionId: '2026110522001400000000123456' },
    { provider: 'alipay', sourceType: 'SUBSCRIPTION_INVOICE', providerTransactionId: '2026110522001400000000654321' },
    { provider: 'stripe', sourceType: 'CREDIT_TOPUP', providerTransactionId: 'pi_topup_fixture' },
    { provider: 'stripe', sourceType: 'SUBSCRIPTION_INVOICE', providerTransactionId: 'pi_subscription_fixture' },
    { provider: 'stripe', sourceType: 'SUBSCRIPTION_INVOICE', providerTransactionId: 'ch_subscription_fixture' },
  ].map((record) => ({ ...record, locale, fields: resources.billing.orders.invoice.fields }))))(
    '$locale: includes $provider transaction $providerTransactionId for $sourceType in the dialog and both email drafts',
    async ({ locale, fields, provider, sourceType, providerTransactionId }) => {
      await i18n.changeLanguage(locale);
      const history = install([order()]);
      const fixture = (await history()).records[0]!;
      history.mockResolvedValue({ records: [{ ...fixture, recordId: `${sourceType}:${fixture.sourceId}`, provider, sourceType, providerTransactionId }], nextCursor: null });
      const openExternal = vi.mocked(window.electronAPI.openExternal);
      openExternal.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true });
      uiMocks.confirm.mockResolvedValueOnce(true);

      render(<BillingPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.invoice.action' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText('billing.orders.invoice.fields.providerTransactionId')).toBeTruthy();
      expect(within(dialog).getByText(providerTransactionId)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'billing.orders.invoice.sendAction' }));
      await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(2));
      const mailto = new URL(openExternal.mock.calls[0][0] as string);
      const gmail = new URL(openExternal.mock.calls[1][0] as string);
      const body = mailto.searchParams.get('body');
      expect(body?.split('\n').find((line) => line.startsWith(fields.orderId))).toContain(fixture.sourceId);
      expect(body?.split('\n').find((line) => line.startsWith(fields.providerTransactionId))).toContain(providerTransactionId);
      expect(gmail.searchParams.get('body')).toBe(body);
    },
  );

  it.each(Object.entries(invoiceLocales))(
    'identifies the personal edition and includes company address instructions in overseas mail for %s',
    async (locale, resources) => {
      await i18n.changeLanguage(locale);
      install([order({ orderId: 'o-company-reimbursement', currency: 'usd' })]);
      const openExternal = vi.mocked(window.electronAPI.openExternal);
      openExternal
        .mockResolvedValueOnce({ success: false })
        .mockResolvedValueOnce({ success: true });
      uiMocks.confirm.mockResolvedValueOnce(true);
      const { fields, personalApplication, overseasTitleHint, invoiceTitleHint } = resources.billing.orders.invoice;
      render(<BillingPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.invoice.action' }));
      const dialog = within(await screen.findByRole('alertdialog'));
      expect(dialog.getByText(overseasTitleHint)).toBeTruthy();
      expect(dialog.getByText(personalApplication)).toBeTruthy();
      fireEvent.click(dialog.getByRole('button', { name: 'billing.orders.invoice.sendAction' }));

      await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(2));
      const mailto = new URL(openExternal.mock.calls[0][0] as string);
      const gmail = new URL(openExternal.mock.calls[1][0] as string);
      const body = mailto.searchParams.get('body');
      expect(body).toContain(personalApplication);
      expect(body).toContain(`\n${overseasTitleHint}\n\n`);
      expect(body).not.toContain(invoiceTitleHint);
      const titlePosition = body!.indexOf(fields.invoiceTitle);
      const hintPosition = body!.indexOf(overseasTitleHint);
      expect(titlePosition).toBeGreaterThan(body!.indexOf('o-company-reimbursement'));
      expect(hintPosition).toBeGreaterThan(titlePosition);
      expect(hintPosition).toBeLessThan(body!.indexOf(fields.contact));
      expect(body).toContain('o-company-reimbursement');
      expect(body).not.toContain('{{');
      expect(body).not.toContain('<strong>');
      expect(gmail.searchParams.get('body')).toBe(body);
      const subject = mailto.searchParams.get('subject');
      expect(subject).toContain('o-company-reimbursement');
      expect(subject).not.toContain('{{');
      expect(gmail.searchParams.get('su')).toBe(subject);
    },
  );

  it('returns a company top-up to the legacy mail dialog when the create route is unavailable', async () => {
    const history = install([order()]);
    const [record] = (await history()).records;
    history.mockResolvedValueOnce({ records: [{ ...record, taxInvoice: null }], nextCursor: null, taxInvoiceSupported: true });
    const submit = vi.fn().mockResolvedValue({ ok: false, reason: 'UNSUPPORTED' });
    window.electronAPI.billing.createTaxInvoice = submit;

    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.invoice.action' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('radio', { name: 'billing.orders.invoice.selfService.companyTab' }));
    fireEvent.change(dialog.getByLabelText('billing.orders.invoice.selfService.companyName'), {
      target: { value: 'Example Test Company' },
    });
    fireEvent.change(dialog.getByLabelText('billing.orders.invoice.fields.taxId'), {
      target: { value: '91310000MA1K4ABC2X' },
    });
    fireEvent.change(dialog.getByLabelText('billing.orders.invoice.selfService.deliveryEmail'), {
      target: { value: 'invoice@example.com' },
    });
    fireEvent.click(dialog.getByRole('button', { name: 'billing.orders.invoice.selfService.submitAction' }));

    const fallback = within(await screen.findByRole('alertdialog'));
    expect(fallback.getByText(i18n.t('billing.orders.invoice.personalApplication'))).toBeTruthy();
    expect(fallback.getByText(i18n.t('billing.orders.invoice.invoiceTitleHint'))).toBeTruthy();
    expect(window.electronAPI.openExternal).not.toHaveBeenCalled();
  });

  it('opens a prefilled Gmail compose page when the mail app cannot be opened', async () => {
    install([order({ orderId: 'o-gmail-fallback' })]);
    const openExternal = vi.mocked(window.electronAPI.openExternal);
    openExternal.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true });
    uiMocks.confirm.mockResolvedValueOnce(true);

    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.invoice.action' }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'billing.orders.invoice.sendAction' }),
    );

    await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(2));
    const gmailUrl = new URL(openExternal.mock.calls[1][0] as string);
    expect(gmailUrl.origin + gmailUrl.pathname).toBe('https://mail.google.com/mail/');
    expect(gmailUrl.searchParams.get('view')).toBe('cm');
    expect(gmailUrl.searchParams.get('fs')).toBe('1');
    expect(gmailUrl.searchParams.get('to')).toBe('xd-billing@xd.com');
    expect(gmailUrl.searchParams.get('su')).toContain('o-gmail-fallback');
    expect(gmailUrl.searchParams.get('body')).toContain('o-gmail-fallback');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(uiMocks.confirm).toHaveBeenCalledWith({
      title: 'billing.orders.invoice.gmailFallbackTitle',
      description: 'billing.orders.invoice.gmailFallbackDescription',
      confirmText: 'billing.orders.invoice.gmailFallbackConfirm',
      cancelText: 'billing.actions.close',
      autoFocusConfirm: true,
    }, expect.any(AbortSignal));
  });

  it('also tries Gmail when opening the mail app rejects', async () => {
    install([order({ orderId: 'o-gmail-rejected' })]);
    const openExternal = vi.mocked(window.electronAPI.openExternal);
    openExternal
      .mockRejectedValueOnce(new Error('no mail handler'))
      .mockResolvedValueOnce({ success: true });
    uiMocks.confirm.mockResolvedValueOnce(true);

    render(<BillingPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'billing.orders.invoice.action' }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'billing.orders.invoice.sendAction' }),
    );

    await waitFor(() => expect(openExternal).toHaveBeenCalledTimes(2));
    expect(openExternal.mock.calls[1][0]).toContain('https://mail.google.com/mail/?view=cm&fs=1');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it.each(['invoice', 'refund'] as const)('%s: does not open Gmail without explicit consent after the mail app fails', async (kind) => {
    install([order({ orderId: 'o-gmail-no-consent' })]);
    const openExternal = vi.mocked(window.electronAPI.openExternal);
    openExternal.mockResolvedValueOnce({ success: false });
    uiMocks.confirm.mockResolvedValueOnce(false);

    render(<BillingPage />);
    await openBillingRequest(kind);
    fireEvent.click(
      await screen.findByRole('button', { name: `billing.orders.${kind}.sendAction` }),
    );

    await waitFor(() => expect(uiMocks.confirm).toHaveBeenCalledTimes(1));
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(uiMocks.toastError).toHaveBeenCalledWith(
      `billing.orders.invoice.sendFailed:{"email":"${kind === 'invoice' ? 'xd-billing@xd.com' : 'feedback@cindy.app'}"}`,
    );
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(screen.getByText('o-gmail-no-consent')).toBeTruthy();
  });

  it.each(['invoice', 'refund'] as const)('%s: ignores repeated send activations while the mail request is pending', async (kind) => {
    install([order({ orderId: 'o-gmail-double-click' })]);
    const openExternal = vi.mocked(window.electronAPI.openExternal);
    let resolveOpenExternal: ((result: { success: boolean }) => void) | undefined;
    openExternal.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOpenExternal = resolve;
        }),
    );

    render(<BillingPage />);
    await openBillingRequest(kind);
    const sendButton = await screen.findByRole('button', {
      name: `billing.orders.${kind}.sendAction`,
    });
    fireEvent.click(sendButton);
    fireEvent.click(sendButton);

    expect(openExternal).toHaveBeenCalledTimes(1);
    resolveOpenExternal?.({ success: true });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('only offers invoice requests for completed orders', async () => {
    install([
      order({ orderId: 'o-completed', status: 'SUCCEEDED' }),
      order({ orderId: 'o-pending', status: 'PENDING' }),
      order({ orderId: 'o-failed', status: 'FAILED' }),
    ]);

    render(<BillingPage />);

    await screen.findByText('billing.orders.title');
    const invoiceButtons = screen.getAllByRole('button', {
      name: 'billing.orders.invoice.action',
    });
    expect(invoiceButtons).toHaveLength(1);
    expect(invoiceButtons[0].closest('[role="listitem"]')?.textContent).toContain('o-com****leted');
  });

  it('copies the complete order id from both the id text and copy icon', async () => {
    const fullOrderId = 'c2309a98-d776-4ad9-99b3-418951f13c7f';
    install([order({ orderId: fullOrderId })]);

    render(<BillingPage />);

    const orderIdButton = await screen.findByRole('button', {
      name: 'billing.orders.copy.action:{"id":"c2309a98****51f13c7f"}',
    });
    const maskedText = within(orderIdButton).getByText(
      'billing.orders.orderId:{"id":"c2309a98****51f13c7f"}',
    );
    const copyIcon = orderIdButton.querySelector('svg');
    expect(copyIcon).toBeTruthy();

    fireEvent.click(maskedText);
    await waitFor(() => expect(uiMocks.clipboardWriteText).toHaveBeenCalledWith(fullOrderId));
    expect(uiMocks.toastSuccess).toHaveBeenCalledWith('billing.orders.copy.success');

    uiMocks.clipboardWriteText.mockClear();
    fireEvent.click(copyIcon!);
    await waitFor(() => expect(uiMocks.clipboardWriteText).toHaveBeenCalledWith(fullOrderId));
  });

  it('masks short ids, distinguishes copy targets and keeps the truncated hint masked', async () => {
    const shortOrderId = 'ord_8f21c4de9a';
    const otherOrderId = '1234567890abcdefghi';
    install([order({ orderId: shortOrderId }), order({ orderId: otherOrderId })]);

    render(<BillingPage />);

    const shortOrderButton = await screen.findByRole('button', {
      name: 'billing.orders.copy.action:{"id":"ord_8f****c4de9a"}',
    });
    expect(
      within(shortOrderButton).getByText('billing.orders.orderId:{"id":"ord_8f****c4de9a"}'),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'billing.orders.copy.action:{"id":"12345678****bcdefghi"}',
      }),
    ).toBeTruthy();
    expect(shortOrderButton.className).toContain('max-w-full');
    expect(shortOrderButton.querySelector('span')?.getAttribute('title')).toBe(
      'billing.orders.orderId:{"id":"ord_8f****c4de9a"}',
    );
  });

  it('explains how to recover when copying an order id fails', async () => {
    uiMocks.clipboardWriteText.mockRejectedValueOnce(new Error('clipboard denied'));
    install([order()]);

    render(<BillingPage />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'billing.orders.copy.action:{"id":"ord_8f****c4de9a"}',
      }),
    );

    await waitFor(() =>
      expect(uiMocks.toastError).toHaveBeenCalledWith('billing.orders.copy.failed'),
    );
  });

  it('asks the server for exactly the ten most recent orders', async () => {
    const listOrders = install([order()]);

    render(<BillingPage />);
    await screen.findByText('billing.orders.title');
    expect(listOrders).toHaveBeenCalledWith({ limit: 10 });
  });

  it('keeps the existing page layout without an empty order group', async () => {
    const history = install([]);

    await act(async () => { render(<BillingPage />); });
    expect(history).toHaveBeenCalledWith({ limit: 10 });
    expect(screen.queryByText('billing.orders.title')).toBeNull();
    expect(screen.queryByText('billing.orders.history.loadFailed')).toBeNull();
  });

  it('shows a retryable error when history cannot be fetched', async () => {
    install([]);
    window.electronAPI.billing.listPaymentHistory = vi.fn(async () => {
      throw new Error('UNAVAILABLE');
    });

    render(<BillingPage />);
    await screen.findByText('billing.orders.history.loadFailed');
    expect(screen.getByText('billing.orders.title')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'billing.orders.history.retry' })).toBeTruthy();
  });

  it('reloads the order history on every checkout phase landing, not only COMPLETED', async () => {
    const listOrders = install([order()]);
    const initialState = { ...checkout.state };

    const { rerender } = render(<BillingPage />);
    await screen.findByText('billing.orders.title');
    const baseline = listOrders.mock.calls.length;

    checkout.state = {
      ...initialState,
      open: true,
      kind: 'CREDIT_TOPUP',
      phase: 'AWAITING_PAYMENT',
    };
    rerender(<BillingPage />);
    await waitFor(() => expect(listOrders.mock.calls.length).toBe(baseline + 1));

    checkout.state = { ...checkout.state, phase: 'FAILED' };
    rerender(<BillingPage />);
    await waitFor(() => expect(listOrders.mock.calls.length).toBe(baseline + 2));

    rerender(<BillingPage />);
    await screen.findByText('billing.orders.title');
    expect(listOrders.mock.calls.length).toBe(baseline + 2);

    checkout.state = initialState;
  });

  it('retains original payments after refunds and labels settled zero invoices without a charge', async () => {
    const history = install([order()]);
    const first = (await history()).records[0]!;
    history.mockResolvedValue({ records: [
      first,
      { ...first, recordId: 'CREDIT_TOPUP:refunded', sourceId: 'refunded', refundSummary: {
        status: 'REFUNDED', refundedMinor: 3300, refundedAmount: '33',
      } },
      { ...first, recordId: 'SUBSCRIPTION_INVOICE:zero', sourceType: 'SUBSCRIPTION_INVOICE', sourceId: 'zero',
        subscriptionId: 'ended-subscription', amount: '0', amountPaidMinor: 0 },
    ], nextCursor: null });
    render(<BillingPage />);
    await screen.findByText('billing.orders.title');

    expect(screen.getByText('billing.orders.states.completed')).toBeTruthy();
    expect(screen.getByText('billing.orders.history.refunded')).toBeTruthy();
    expect(screen.getByText('billing.orders.history.noPayment')).toBeTruthy();
    expect(screen.getByTitle('billing.orders.history.refundedAmount:{"amount":"CN¥33.00"}').textContent).toBe('CN¥33.00');
    expect(screen.getAllByText('CN¥33.00')).toHaveLength(2);
  });

  it('omits the channel column when historical provider facts are unavailable', async () => {
    install([order({ paymentAction: null })]);

    render(<BillingPage />);
    await screen.findByText('billing.orders.title');
    expect(screen.queryByText('billing.paymentActions.QR_CODE')).toBeNull();
    expect(screen.queryByText('—')).toBeNull();
  });

  it.each([
    ['alipay', 'alipay'],
    ['wechat_pay', 'WeChat Pay'],
  ])('shows the persisted %s channel rather than inferring a channel from payment actions', async (provider, label) => {
    const history = install([order(), order({ orderId: 'another' })]);
    const records = (await history()).records;
    history.mockResolvedValue({ records: [{ ...records[0], provider }, records[1]], nextCursor: null });

    render(<BillingPage />);
    await screen.findByText('billing.orders.title');
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByText('billing.paymentActions.QR_CODE')).toBeNull();
    expect(screen.getByText('—')).toBeTruthy();
  });

  it('offers paging when earlier records exist and disables previous on the first page', async () => {
    install([order()], 'cursor-2');

    render(<BillingPage />);
    const next = await screen.findByRole('button', { name: 'billing.orders.history.next' });
    expect((next as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'billing.orders.history.previous' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('omits paging when the whole history fits on one page', async () => {
    install([order()]);

    render(<BillingPage />);
    await screen.findByText('billing.orders.title');
    expect(screen.queryByRole('button', { name: 'billing.orders.history.next' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'billing.orders.history.previous' })).toBeNull();
  });
});

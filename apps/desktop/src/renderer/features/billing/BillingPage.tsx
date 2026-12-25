import { isMiniMaxPlanProvider } from '../../../shared/minimaxPlanUsage';
import { useProviders } from '@/hooks/useProviders';
import { ProviderAccountUsageModule } from '@/components/settings/ProviderAccountUsageModule';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Check,
  CircleDollarSign,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  CreditCard,
  ExternalLink,
  Gift,
  Mail,
  PackageOpen,
  RefreshCcw,
  X,
} from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { Spinner } from '@/components/ui/spinner';
import { useAuth } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import {
  BILLING_FEEDBACK_EMAIL,
  BILLING_SUPPORT_EMAIL,
  BILLING_SUBSCRIPTION_PURCHASE_BLOCKING_STATUSES,
  type BillingCatalog,
  type BillingCatalogOffer,
  type BillingCatalogOfferUnavailableReason,
  type BillingCatalogProduct,
  type BillingPaymentOrder,
  type BillingPaymentHistory,
  type BillingPaymentHistoryRecord,
  type BillingRefundRequest,
  type BillingPendingPlanChange,
  type BillingPurchasedGiftCard,
  type BillingSubscription,
  type BillingTaxInvoice,
} from '../../../shared/billing';
import type {
  ModelAccessBalance,
  ModelAccessCreditPoolUsage,
  ModelAccessCreditUsage,
  ModelAccessPromotionalGrantState,
} from '../../../shared/modelAccess';
import { CreditPoolRowView } from './CreditPoolRowView';
import { PlanComparison } from './PlanComparison';
import { AlipayIcon } from './AlipayIcon';
import { WechatPayIcon } from './WechatPayIcon';
import { billingApi } from './api';
import {
  isSupportedBillingProvider,
  isSupportedPurchaseOption,
  type SupportedBillingProvider,
  type SupportedPurchaseOption,
} from './purchaseSupport';
import { BillingCheckoutDialog } from './BillingCheckoutDialog';
import { GiftCardPurchaseDialog } from './GiftCardPurchaseDialog';
import { GiftCardEmailDialog } from './GiftCardEmailDialog';
import { GiftCardPurchasedDialog } from './GiftCardPurchasedDialog';
import { GiftCardRedeemDialog } from './GiftCardRedeemDialog';
import { isActiveRefundRequest, RefundRequestDialog } from './RefundRequestDialog';
import { isActiveTaxInvoice, TaxInvoiceDialog } from './TaxInvoiceDialog';
import { giftCardOffersOf } from './giftCardPurchase';
import { PurchasedGiftCardsCard } from './PurchasedGiftCardsCard';
import { usePurchasedGiftCards } from './usePurchasedGiftCards';
import { takePendingGiftCardCode } from './giftCardIntent';
import { BILLING_CURRENCY, formatBillingAmount as formatMoney, formatOutstandingDebt } from './money';
import {
  PlanChangeStatusDialog,
  PlanChangeTargetDialog,
  type PlanChangeCandidate,
} from './PlanChangeDialog';
import { isGiftCardCheckout, useBillingCheckout } from './useBillingCheckout';
import { useBillingRequestEmail } from './useBillingRequestEmail';
import { usePlanChange, type PlanChangeSettledKind } from './usePlanChange';
import { SETTINGS_SECTION_TITLE_CLASS, SettingsPageHeader } from '@/components/ui/settings-rows';
import appI18n from 'i18next';

type CatalogOfferEntry = {
  product: BillingCatalogProduct;
  offer: BillingCatalogOffer;
  purchaseOptions: SupportedPurchaseOption[];
};

type SubscriptionProductEntry = {
  product: BillingCatalogProduct;
  offers: CatalogOfferEntry[];
  defaultOffer: CatalogOfferEntry;
};

type PurchaseKind = BillingCatalogProduct['kind'];
type BalanceIssue = 'NOT_PROVISIONED' | 'NOT_SUPPORTED' | 'UNAVAILABLE' | null;
type CurrentPlanFacts = {
  name: string;
  status: BillingSubscription['status'];
  price: string | null;
  interval: BillingCatalogOffer['interval'];
  includedCredits: string | null;
  periodEndAt: string | null;
  cancelAtPeriodEnd: boolean;
  resumable: boolean;
};

const SUBSCRIPTION_CANCELLABLE_STATUSES = BILLING_SUBSCRIPTION_PURCHASE_BLOCKING_STATUSES;

const PLAN_CHANGE_ENTRY_STATUSES: BillingSubscription['status'][] = ['ACTIVE'];
const INVOICE_REQUIRED_FIELDS = ['invoiceTitle', 'contact', 'phone', 'email'] as const;
const GMAIL_COMPOSE_URL = 'https://mail.google.com/mail/?view=cm&fs=1';

const ORDER_HISTORY_LIMIT = 10;
const PROMOTIONAL_GRANTS_PAGE_SIZE = 10;

function maskedOrderId(orderId: string): string {
  if (orderId.length <= 2) return '*'.repeat(orderId.length);
  const visibleEdgeLength = Math.min(8, Math.floor((orderId.length - 1) / 2));
  return `${orderId.slice(0, visibleEdgeLength)}****${orderId.slice(-visibleEdgeLength)}`;
}

function isCurrentTaxInvoice(
  candidate: BillingTaxInvoice | null | undefined,
  current: BillingTaxInvoice | null | undefined,
): candidate is BillingTaxInvoice {
  return Boolean(candidate && (!current || candidate.updatedAt >= current.updatedAt));
}

function mergeTaxInvoice(order: BillingPaymentHistoryRecord, candidate?: BillingTaxInvoice | null) {
  return isCurrentTaxInvoice(candidate, order.taxInvoice) && candidate !== order.taxInvoice
    ? { ...order, taxInvoice: candidate }
    : order;
}

function latestRefundRequest(
  previous: BillingRefundRequest | null | undefined,
  incoming: BillingRefundRequest | null | undefined,
) {
  if (!previous) return incoming;
  if (!incoming) return previous;
  if (incoming.createdAt !== previous.createdAt) {
    return incoming.createdAt > previous.createdAt ? incoming : previous;
  }
  if (incoming.id !== previous.id) return incoming.id > previous.id ? incoming : previous;
  return incoming.updatedAt >= previous.updatedAt ? incoming : previous;
}

function decimalParts(value: string): { value: bigint; scale: number } | null {
  const match = /^(0|[1-9]\d{0,14})(?:\.(\d{1,9}))?$/.exec(value.trim());
  if (!match) return null;
  const fraction = match[2] ?? '';
  return {
    value: BigInt(`${match[1]}${fraction}`),
    scale: fraction.length,
  };
}

function compareDecimal(left: string, right: string): number | null {
  const a = decimalParts(left);
  const b = decimalParts(right);
  if (!a || !b) return null;
  const scale = Math.max(a.scale, b.scale);
  const av = a.value * 10n ** BigInt(scale - a.scale);
  const bv = b.value * 10n ** BigInt(scale - b.scale);
  return av < bv ? -1 : av > bv ? 1 : 0;
}

function ledgerUnits(value: string): bigint | null {
  const match = /^(-?)(0|[1-9]\d{0,9})(?:\.(\d{1,9}))?$/.exec(value);
  if (!match) return null;
  const fraction = (match[3] ?? '').padEnd(9, '0');
  const units = BigInt(match[2]) * 1_000_000_000n + BigInt(fraction || '0');
  return match[1] === '-' ? -units : units;
}

function remainingPercent(pool: ModelAccessCreditPoolUsage): number | null {
  if (pool.used === null || pool.total === null) return null;
  const remaining = ledgerUnits(pool.remaining);
  const total = ledgerUnits(pool.total);
  if (remaining === null || total === null || remaining < 0n || total < 0n) return null;
  if (total === 0n) return remaining === 0n ? 0 : null;
  const tenths = (remaining * 1_000n) / total;
  return Number(tenths > 1_000n ? 1_000n : tenths) / 10;
}

function formatLedgerTimestamp(value: string, locale: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return value;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(timestamp);
  } catch {
    return value;
  }
}

function formatBillingDate(value: string | null, locale: string): string | null {
  if (!value) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(timestamp);
  } catch {
    return null;
  }
}

function isCustomTopup(offer: BillingCatalogOffer): boolean {
  return offer.amount === null && offer.minAmount !== null && offer.maxAmount !== null;
}

function hasServerAvailabilityProjection(offer: BillingCatalogOffer): boolean {
  return (
    offer.salesState !== undefined &&
    offer.purchasable !== undefined &&
    offer.unavailableReason !== undefined
  );
}

function isCatalogOfferVisible(entry: CatalogOfferEntry): boolean {
  return hasServerAvailabilityProjection(entry.offer) || entry.purchaseOptions.length > 0;
}

function isCatalogOfferPurchasable(entry: CatalogOfferEntry): boolean {
  if (!hasServerAvailabilityProjection(entry.offer)) return entry.purchaseOptions.length > 0;
  return entry.offer.purchasable === true && entry.purchaseOptions.length > 0;
}

function isSubscriptionOfferSelectable(
  entry: CatalogOfferEntry,
  currentSubscriptionOfferCode: string | null,
): boolean {
  return isCatalogOfferPurchasable(entry) && entry.offer.code !== currentSubscriptionOfferCode;
}

function groupSubscriptionProducts(
  entries: CatalogOfferEntry[],
  currentSubscriptionOfferCode: string | null,
): SubscriptionProductEntry[] {
  const groups = new Map<string, { product: BillingCatalogProduct; offers: CatalogOfferEntry[] }>();
  for (const entry of entries) {
    const group = groups.get(entry.product.code);
    if (group) {
      group.offers.push(entry);
    } else {
      groups.set(entry.product.code, { product: entry.product, offers: [entry] });
    }
  }
  return Array.from(groups.values()).flatMap(({ product, offers }) => {
    const selectableOffers = offers.filter((entry) =>
      isSubscriptionOfferSelectable(entry, currentSubscriptionOfferCode),
    );
    const defaultOffer =
      selectableOffers.reduce<CatalogOfferEntry | undefined>((lowest, entry) => {
        if (!lowest) return entry;
        const offer = entry.offer;
        return offer.currency === lowest.offer.currency &&
          offer.interval === lowest.offer.interval &&
          offer.amount !== null &&
          (lowest.offer.amount === null || Number(offer.amount) < Number(lowest.offer.amount))
          ? entry
          : lowest;
      }, undefined) ?? offers[0];
    return defaultOffer ? [{ product, offers, defaultOffer }] : [];
  });
}

function catalogOfferUnavailableReason(
  entry: CatalogOfferEntry,
): BillingCatalogOfferUnavailableReason | null {
  if (isCatalogOfferPurchasable(entry)) return null;
  return entry.offer.unavailableReason ?? 'NO_AVAILABLE_PAYMENT_CHANNEL';
}

function currencyFractionDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat(appI18n.language, {
        style: 'currency',
        currency: currency.toUpperCase(),
      }).resolvedOptions().maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

function balanceIssue(error: unknown): Exclude<BalanceIssue, null> {
  const code = extractIpcError(error)?.code;
  if (code === 'NOT_FOUND') return 'NOT_PROVISIONED';
  if (code === 'UNSUPPORTED_CAPABILITY') return 'NOT_SUPPORTED';
  return 'UNAVAILABLE';
}

export const PURCHASED_CARDS_RETRY_DELAYS_MS = [0, 2_000, 4_000, 8_000, 16_000] as const;

function ThirdPartyPlanUsage() {
  const { t } = useTranslation();
  const { providers } = useProviders();
  const miniMaxProviders = providers.filter(provider => isMiniMaxPlanProvider(provider));
  if (miniMaxProviders.length === 0) return null;
  return (
    <div className="hidden has-[[data-slot=provider-account-usage]]:block">
      <BillingGroup titleId="billing-third-party-plan-title" title={t('providerAccountUsage.minimax.thirdPartyTitle')}>
        {miniMaxProviders.map(provider => <ProviderAccountUsageModule key={provider.id} provider={provider} showProviderName />)}
      </BillingGroup>
    </div>
  );
}

export function BillingPage() {
  const { dataOwnerId, user } = useAuth();
  return (
    <BillingSettingsSection
      key={`billing:${dataOwnerId ?? 'none'}`}
      accountId={dataOwnerId}
      accountName={user?.name ?? null}
      accountEmail={user?.email ?? null}
    />
  );
}

interface BillingSectionSnapshot {
  catalog?: BillingCatalog | null;
  hasCatalog?: boolean;
  currentSubscription?: BillingSubscription | null;
  hasSubscription?: boolean;
  creditUsage?: ModelAccessCreditUsage | null;
  balance?: ModelAccessBalance | null;
  usageDetailsUnavailable?: boolean;
  hasBalance?: boolean;
  firstOrdersPage?: BillingPaymentHistory;
}

const billingSectionCache = createOwnerScopedLruCache<string, BillingSectionSnapshot>(8);

function billingCacheKey(accountId: string | null): string {
  return accountId ?? '__anon__';
}

function patchBillingSectionCache(
  accountId: string | null,
  owner: ReturnType<typeof getDataOwnerGeneration>,
  patch: Partial<BillingSectionSnapshot>,
): void {
  const key = billingCacheKey(accountId);
  const existing = billingSectionCache.get(key, owner) ?? {};
  billingSectionCache.set(key, { ...existing, ...patch }, owner);
}

export function BillingSettingsSection({
  accountId,
  accountName = null,
  accountEmail = null,
}: {
  accountId: string | null;
  accountName?: string | null;
  accountEmail?: string | null;
}) {
  const { t, i18n } = useTranslation();
  const { confirm } = useConfirmDialog();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const cachedBilling = billingSectionCache.get(billingCacheKey(accountId));
  const [catalog, setCatalog] = useState<BillingCatalog | null>(() => cachedBilling?.catalog ?? null);
  const [catalogError, setCatalogError] = useState(false);
  const [loadingCatalog, setLoadingCatalog] = useState(() => !cachedBilling?.hasCatalog);
  const [currentSubscription, setCurrentSubscription] = useState<BillingSubscription | null>(
    () => cachedBilling?.currentSubscription ?? null,
  );
  const [loadingSubscription, setLoadingSubscription] = useState(() => !cachedBilling?.hasSubscription);
  const [subscriptionError, setSubscriptionError] = useState(false);
  const [cancelingSubscription, setCancelingSubscription] = useState(false);
  const [resumingSubscription, setResumingSubscription] = useState(false);
  const [openingSubscriptionPortal, setOpeningSubscriptionPortal] = useState(false);
  const [creditUsage, setCreditUsage] = useState<ModelAccessCreditUsage | null>(
    () => cachedBilling?.creditUsage ?? null,
  );
  const [balance, setBalance] = useState<ModelAccessBalance | null>(
    () => cachedBilling?.balance ?? null,
  );
  const [usageDetailsUnavailable, setUsageDetailsUnavailable] = useState(
    () => cachedBilling?.usageDetailsUnavailable ?? false,
  );
  const [loadingBalance, setLoadingBalance] = useState(() => !cachedBilling?.hasBalance);
  const [balanceError, setBalanceError] = useState<BalanceIssue>(null);
  const [orderHistory, setOrderHistory] = useState<BillingPaymentHistory & {
    cursor?: string;
    previousCursors: (string | undefined)[];
  }>(() => (
    cachedBilling?.firstOrdersPage
      ? { ...cachedBilling.firstOrdersPage, previousCursors: [] }
      : { records: [], nextCursor: null, previousCursors: [] }
  ));
  const [loadingOrders, setLoadingOrders] = useState(() => !cachedBilling?.firstOrdersPage);
  const [ordersError, setOrdersError] = useState(false);
  const ordersRequestRef = useRef<{
    cursor?: string;
    previousCursors: (string | undefined)[];
    invoiceChanges?: Map<string, BillingTaxInvoice>;
  }>({ previousCursors: [] });
  const [subscriptionDialogOpen, setSubscriptionDialogOpen] = useState(false);
  const [topupDialogOpen, setTopupDialogOpen] = useState(false);
  const [giftCardDialog, setGiftCardDialog] = useState<{ open: boolean; code: string | null }>({
    open: false,
    code: null,
  });
  const [giftCardPurchaseOpen, setGiftCardPurchaseOpen] = useState(false);
  const [purchasedDialog, setPurchasedDialog] = useState<{
    open: boolean;
    orderId: string | null;
    cards: BillingPurchasedGiftCard[] | null;
  }>({ open: false, orderId: null, cards: null });
  const giftCards = usePurchasedGiftCards();
  const giftCardsSectionRef = useRef<HTMLDivElement>(null);
  const [emailCardId, setEmailCardId] = useState<string | null>(null);
  const openGiftCardEmail = giftCards.state.emailSupported
    ? (card: BillingPurchasedGiftCard) => setEmailCardId(card.cardId)
    : undefined;
  const latestGiftCard = (card: BillingPurchasedGiftCard) =>
    giftCards.state.cards.find((item) => item.cardId === card.cardId) ?? card;
  const emailCard =
    emailCardId === null
      ? null
      : (giftCards.state.cards.find((card) => card.cardId === emailCardId) ??
        purchasedDialog.cards?.find((card) => card.cardId === emailCardId) ??
        null);
  const [planChangeTargetOpen, setPlanChangeTargetOpen] = useState(false);
  const [selectedProductCode, setSelectedProductCode] = useState<string | null>(null);
  const [selectedOfferCode, setSelectedOfferCode] = useState<string | null>(null);
  const [selectedPurchaseOptionId, setSelectedPurchaseOptionId] = useState<string | null>(null);
  const [customAmount, setCustomAmount] = useState('');
  const checkout = useBillingCheckout(accountId);
  const previousCheckoutPhaseRef = useRef(checkout.state.phase);
  const cancelSubscriptionLockRef = useRef(false);
  const resumeSubscriptionLockRef = useRef(false);
  const subscriptionPortalLockRef = useRef(false);
  const subscriptionPortalRefreshPendingRef = useRef(false);
  const accountIdRef = useRef(accountId);
  const sectionMountedRef = useRef(true);

  useEffect(() => {
    accountIdRef.current = accountId;
  }, [accountId]);

  useEffect(() => {
    sectionMountedRef.current = true;
    return () => {
      sectionMountedRef.current = false;
    };
  }, []);

  const resetSelection = useCallback(() => {
    setSelectedOfferCode(null);
    setSelectedPurchaseOptionId(null);
    setCustomAmount('');
  }, []);

  const resetSubscriptionSelection = useCallback(() => {
    setSelectedProductCode(null);
    resetSelection();
  }, [resetSelection]);

  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    if (searchParams.get('intent') !== 'topup') return;
    const next = new URLSearchParams(searchParams);
    next.delete('intent');
    setSearchParams(next, { replace: true });
    resetSelection();
    setTopupDialogOpen(true);
  }, [resetSelection, searchParams, setSearchParams]);

  useEffect(() => {
    if (searchParams.get('intent') !== 'redeem-gift-card') return;
    const next = new URLSearchParams(searchParams);
    next.delete('intent');
    setSearchParams(next, { replace: true });
    setGiftCardDialog({ open: true, code: takePendingGiftCardCode() });
  }, [searchParams, setSearchParams]);

  const loadBalance = useCallback(async () => {
    const owner = getDataOwnerGeneration();
    if (!billingSectionCache.get(billingCacheKey(accountIdRef.current), owner)?.hasBalance) {
      setLoadingBalance(true);
    }
    setBalanceError(null);
    setUsageDetailsUnavailable(false);
    try {
      const nextCredit = await billingApi.getCreditUsage();
      if (!isDataOwnerGenerationCurrent(owner)) return;
      setCreditUsage(nextCredit);
      setBalance(null);
      patchBillingSectionCache(accountIdRef.current, owner, {
        creditUsage: nextCredit,
        balance: null,
        usageDetailsUnavailable: false,
        hasBalance: true,
      });
    } catch {
      try {
        const nextBalance = await billingApi.getBalance();
        if (!isDataOwnerGenerationCurrent(owner)) return;
        setBalance(nextBalance);
        setCreditUsage(null);
        setUsageDetailsUnavailable(true);
        patchBillingSectionCache(accountIdRef.current, owner, {
          creditUsage: null,
          balance: nextBalance,
          usageDetailsUnavailable: true,
          hasBalance: true,
        });
      } catch (error) {
        if (!isDataOwnerGenerationCurrent(owner)) return;
        setCreditUsage(null);
        setBalance(null);
        setBalanceError(balanceIssue(error));
      }
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) setLoadingBalance(false);
    }
  }, []);

  const loadOrders = useCallback(async (cursor?: string, previousCursors: (string | undefined)[] = []) => {
    const owner = getDataOwnerGeneration();
    const invoiceChanges = new Map<string, BillingTaxInvoice>();
    const request = { cursor, previousCursors, invoiceChanges };
    ordersRequestRef.current = request;
    if (cursor !== undefined || !billingSectionCache.get(billingCacheKey(accountIdRef.current), owner)?.firstOrdersPage) {
      setLoadingOrders(true);
    }
    setOrdersError(false);
    try {
      const list = await billingApi.listPaymentHistory(ORDER_HISTORY_LIMIT, cursor);
      if (ordersRequestRef.current !== request || !isDataOwnerGenerationCurrent(owner)) return;
      if (cursor === undefined) {
        patchBillingSectionCache(accountIdRef.current, owner, { firstOrdersPage: list });
      }
      setOrderHistory((current) => ({
        ...list,
        records: list.records.map((order) => {
          const displayed = current.records.find(({ recordId }) => recordId === order.recordId);
          return mergeTaxInvoice(mergeTaxInvoice({
            ...order,
            refundRequest: latestRefundRequest(displayed?.refundRequest, order.refundRequest),
          }, displayed?.taxInvoice), invoiceChanges.get(order.recordId));
        }),
        ...(invoiceChanges.size > 0 && { taxInvoiceSupported: true }),
        cursor,
        previousCursors,
      }));
    } catch {
      if (ordersRequestRef.current === request && isDataOwnerGenerationCurrent(owner)) setOrdersError(true);
    } finally {
      if (ordersRequestRef.current === request) {
        ordersRequestRef.current = { cursor, previousCursors };
        if (isDataOwnerGenerationCurrent(owner)) setLoadingOrders(false);
      }
    }
  }, []);

  useEffect(() => () => { ordersRequestRef.current = { previousCursors: [] }; }, []);

  const loadSubscription = useCallback(async (fallback: BillingSubscription | null = null) => {
    const owner = getDataOwnerGeneration();
    if (!billingSectionCache.get(billingCacheKey(accountIdRef.current), owner)?.hasSubscription) {
      setLoadingSubscription(true);
    }
    setSubscriptionError(false);
    try {
      const subscription = (await billingApi.getCurrentSubscription()).subscription;
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const next =
        subscription &&
        BILLING_SUBSCRIPTION_PURCHASE_BLOCKING_STATUSES.includes(subscription.status)
          ? subscription
          : null;
      setCurrentSubscription(next);
      patchBillingSectionCache(accountIdRef.current, owner, {
        currentSubscription: next,
        hasSubscription: true,
      });
    } catch {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const completedFallback =
        fallback && BILLING_SUBSCRIPTION_PURCHASE_BLOCKING_STATUSES.includes(fallback.status)
          ? fallback
          : null;
      setCurrentSubscription(completedFallback);
      setSubscriptionError(completedFallback === null);
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) setLoadingSubscription(false);
    }
  }, []);

  const loadBillingState = useCallback(async (options?: { background?: boolean }) => {
    const owner = getDataOwnerGeneration();
    if (!options?.background || !billingSectionCache.get(billingCacheKey(accountIdRef.current), owner)?.hasCatalog) {
      setLoadingCatalog(true);
    }
    setCatalogError(false);
    await Promise.allSettled([
      billingApi
        .getCatalog()
        .then(
          (nextCatalog) => {
            if (!isDataOwnerGenerationCurrent(owner)) return;
            setCatalog(nextCatalog);
            patchBillingSectionCache(accountIdRef.current, owner, {
              catalog: nextCatalog,
              hasCatalog: true,
            });
          },
          () => {
            if (!isDataOwnerGenerationCurrent(owner)) return;
            setCatalog(null);
            setCatalogError(true);
          },
        )
        .finally(() => {
          if (isDataOwnerGenerationCurrent(owner)) setLoadingCatalog(false);
        }),
      loadSubscription(),
      loadBalance(),
      loadOrders(),
      giftCards.reload(),
    ]);
  }, [giftCards.reload, loadBalance, loadOrders, loadSubscription]);

  const refreshXdModelsAfterEntitlementChange = useCallback(async () => {
    await window.electronAPI.maker.refreshBuiltinProviderModels('xd');
  }, []);

  useEffect(() => {
    void loadBillingState({ background: true });
  }, [loadBillingState]);

  useEffect(() => {
    const refreshAfterPortal = () => {
      if (!subscriptionPortalRefreshPendingRef.current) return;
      subscriptionPortalRefreshPendingRef.current = false;
      void Promise.allSettled([loadBillingState(), refreshXdModelsAfterEntitlementChange()]);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshAfterPortal();
    };
    window.addEventListener('focus', refreshAfterPortal);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', refreshAfterPortal);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadBillingState, refreshXdModelsAfterEntitlementChange]);

  const closeCheckout = useCallback(() => {
    const abandonedIncomplete = checkout.state.subscription?.status === 'INCOMPLETE';
    checkout.close();
    if (abandonedIncomplete) {
      setCurrentSubscription(null);
      void loadSubscription();
    }
    void loadOrders();
  }, [checkout, loadOrders, loadSubscription]);

  const purchasedWaitRef = useRef(0);
  useEffect(() => {
    if (!purchasedDialog.open) purchasedWaitRef.current += 1;
  }, [purchasedDialog.open]);
  const waitForOrderCards = useCallback(
    async (orderId: string | null) => {
      const token = ++purchasedWaitRef.current;
      const live = () => sectionMountedRef.current && purchasedWaitRef.current === token;
      for (const delay of PURCHASED_CARDS_RETRY_DELAYS_MS) {
        if (delay > 0) await new Promise((resolve) => window.setTimeout(resolve, delay));
        if (!live()) return;
        const cards = await giftCards.reload();
        if (!live()) return;
        const mine = (cards ?? []).filter((card) => card.orderId === orderId);
        if (mine.length > 0 || orderId === null) {
          setPurchasedDialog((current) =>
            current.open && current.orderId === orderId ? { ...current, cards: mine } : current,
          );
          return;
        }
      }
      setPurchasedDialog((current) =>
        current.open && current.orderId === orderId ? { ...current, cards: [] } : current,
      );
    },
    [giftCards.reload],
  );

  useEffect(() => {
    const previousPhase = previousCheckoutPhaseRef.current;
    previousCheckoutPhaseRef.current = checkout.state.phase;
    if (previousPhase === checkout.state.phase) return;
    if (
      checkout.state.phase === 'AWAITING_PAYMENT' ||
      checkout.state.phase === 'COMPLETED' ||
      checkout.state.phase === 'FAILED' ||
      checkout.state.phase === 'EXPIRED' ||
      checkout.state.phase === 'CANCELED'
    ) {
      void loadOrders();
    }
    if (previousPhase !== 'COMPLETED' && checkout.state.phase === 'COMPLETED') {
      if (isGiftCardCheckout(checkout.state)) {
        const orderId = checkout.state.order?.orderId ?? null;
        checkout.close();
        setPurchasedDialog({ open: true, orderId, cards: null });
        void waitForOrderCards(orderId);
        return;
      }
      void loadBalance();
      if (checkout.state.kind === 'TOPUP' || checkout.state.kind === 'SUBSCRIPTION') {
        void refreshXdModelsAfterEntitlementChange().catch(() => undefined);
      }
      if (checkout.state.kind === 'SUBSCRIPTION') {
        void loadSubscription(checkout.state.subscription);
      }
    }
  }, [
    checkout.close,
    checkout.state,
    checkout.state.kind,
    checkout.state.phase,
    checkout.state.subscription,
    loadBalance,
    loadOrders,
    loadSubscription,
    refreshXdModelsAfterEntitlementChange,
    waitForOrderCards,
  ]);

  const handlePlanChangeSettled = useCallback(
    (kind: PlanChangeSettledKind) => {
      if (kind === 'APPLIED') {
        void loadBillingState();
        void refreshXdModelsAfterEntitlementChange().catch(() => undefined);
      } else void loadSubscription();
    },
    [loadBillingState, loadSubscription, refreshXdModelsAfterEntitlementChange],
  );
  const planChange = usePlanChange(accountId, handlePlanChangeSettled);

  const offers = useMemo<CatalogOfferEntry[]>(() => {
    if (!catalog) return [];
    return catalog.products
      .flatMap((product) =>
        product.offers.map((offer) => ({
          product,
          offer,
          purchaseOptions: Array.isArray(offer.purchaseOptions)
            ? offer.purchaseOptions.filter((option) =>
                isSupportedPurchaseOption(option, product.kind),
              )
            : [],
        })),
      )
      .filter(isCatalogOfferVisible);
  }, [catalog]);

  const subscriptionOffers = useMemo(
    () => offers.filter(({ product }) => product.kind === 'SUBSCRIPTION'),
    [offers],
  );
  const topupOffers = useMemo(
    () => offers.filter(({ product }) => product.kind === 'CREDIT_TOPUP'),
    [offers],
  );
  const giftCardOffers = useMemo(() => giftCardOffersOf(catalog), [catalog]);

  const redeemPurchasedGiftCard = useCallback(
    async (card: BillingPurchasedGiftCard) => {
      const result = await giftCards.reveal(card);
      if (!result) return;
      setPurchasedDialog((current) => ({ ...current, open: false }));
      setGiftCardDialog({ open: true, code: result.code });
    },
    [giftCards],
  );

  const subscriptionPurchaseBlocked =
    currentSubscription !== null &&
    BILLING_SUBSCRIPTION_PURCHASE_BLOCKING_STATUSES.includes(currentSubscription.status);
  const currentSubscriptionOfferCode = subscriptionPurchaseBlocked
    ? (currentSubscription.effectivePlan?.offer.code ?? null)
    : null;
  const subscriptionProducts = useMemo(
    () => groupSubscriptionProducts(subscriptionOffers, currentSubscriptionOfferCode),
    [currentSubscriptionOfferCode, subscriptionOffers],
  );
  const selected = useMemo(() => {
    const entry = offers.find((candidate) => candidate.offer.code === selectedOfferCode) ?? null;
    if (!entry) return null;
    if (entry.product.kind === 'SUBSCRIPTION') {
      return entry.product.code === selectedProductCode ? entry : null;
    }
    return isCatalogOfferPurchasable(entry) ? entry : null;
  }, [offers, selectedOfferCode, selectedProductCode]);
  const selectedOption = useMemo(
    () =>
      selected?.purchaseOptions.find((option) => option.id === selectedPurchaseOptionId) ?? null,
    [selected, selectedPurchaseOptionId],
  );

  const selectSubscriptionOffer = useCallback((entry: CatalogOfferEntry) => {
    setSelectedOfferCode(entry.offer.code);
    setSelectedPurchaseOptionId((currentOptionId) =>
      entry.purchaseOptions.some((option) => option.id === currentOptionId)
        ? currentOptionId
        : (entry.purchaseOptions[0]?.id ?? null),
    );
    setCustomAmount('');
  }, []);

  useEffect(() => {
    if (selectedProductCode) {
      const selectedProduct = subscriptionProducts.find(
        (product) => product.product.code === selectedProductCode,
      );
      if (!selectedProduct) {
        resetSubscriptionSelection();
        return;
      }
      const selectedEntry = selectedProduct.offers.find(
        (entry) => entry.offer.code === selectedOfferCode,
      );
      if (
        !selectedEntry ||
        (!isSubscriptionOfferSelectable(selectedEntry, currentSubscriptionOfferCode) &&
          selectedEntry.offer.code !== selectedProduct.defaultOffer.offer.code)
      ) {
        selectSubscriptionOffer(selectedProduct.defaultOffer);
      }
      return;
    }

    if (!selectedOfferCode) return;
    const selectedEntry = offers.find(({ offer }) => offer.code === selectedOfferCode);
    if (
      !selectedEntry ||
      selectedEntry.product.kind !== 'CREDIT_TOPUP' ||
      !isCatalogOfferPurchasable(selectedEntry)
    ) {
      resetSelection();
    }
  }, [
    currentSubscriptionOfferCode,
    offers,
    resetSelection,
    resetSubscriptionSelection,
    selectSubscriptionOffer,
    selectedOfferCode,
    selectedProductCode,
    subscriptionProducts,
  ]);

  useEffect(() => {
    if (!selectedPurchaseOptionId) return;
    if (!selected?.purchaseOptions.some((option) => option.id === selectedPurchaseOptionId)) {
      setSelectedPurchaseOptionId(null);
    }
  }, [selected, selectedPurchaseOptionId]);

  const amountError = useMemo(() => {
    if (!selected || !isCustomTopup(selected.offer)) return null;
    if (!customAmount) return null;
    const amountParts = decimalParts(customAmount);
    const fractionDigits = currencyFractionDigits(selected.offer.currency);
    if (!amountParts || amountParts.scale > fractionDigits) {
      return t('billing.amount.formatError', { digits: fractionDigits });
    }
    const min = selected.offer.minAmount!;
    const max = selected.offer.maxAmount!;
    const minComparison = compareDecimal(customAmount, min);
    const maxComparison = compareDecimal(customAmount, max);
    if (
      minComparison === null ||
      minComparison < 0 ||
      maxComparison === null ||
      maxComparison > 0
    ) {
      return t('billing.amount.rangeError', {
        min: formatMoney(min, selected.offer.currency, billingLocale),
        max: formatMoney(max, selected.offer.currency, billingLocale),
      });
    }
    return null;
  }, [billingLocale, customAmount, selected, t]);

  const canCheckout =
    !loadingCatalog &&
    !catalogError &&
    selected !== null &&
    isCatalogOfferPurchasable(selected) &&
    selectedOption !== null &&
    !(
      selected.product.kind === 'SUBSCRIPTION' &&
      (loadingSubscription || subscriptionError || subscriptionPurchaseBlocked)
    ) &&
    (!isCustomTopup(selected.offer) || (customAmount.length > 0 && amountError === null));

  const planNameOf = useCallback(
    (productCode: string | null | undefined) => {
      if (!productCode) return null;
      return catalog?.products.find((product) => product.code === productCode)?.name ?? productCode;
    },
    [catalog],
  );

  const currentPlan = currentSubscription?.effectivePlan ?? null;
  const pendingPlanChange = currentSubscription?.pendingPlanChange ?? null;
  const subscriptionProvider = currentSubscription?.provider;
  const currentProvider = isSupportedBillingProvider(subscriptionProvider)
    ? subscriptionProvider
    : null;
  const currentPlanCandidate = useMemo<PlanChangeCandidate | null>(() => {
    if (!currentPlan) return null;
    const catalogProduct = catalog?.products.find(
      (product) => product.code === currentPlan.product.code,
    );
    return {
      product: {
        code: currentPlan.product.code,
        name: catalogProduct?.name ?? currentPlan.product.code,
        kind: 'SUBSCRIPTION',
        level: currentPlan.product.level,
        sortOrder: catalogProduct?.sortOrder ?? 0,
        offers: [],
      },
      offer: {
        code: currentPlan.offer.code,
        interval: currentPlan.offer.interval,
        currency: currentPlan.terms.currency,
        amount: currentPlan.terms.amount,
        minAmount: null,
        maxAmount: null,
        creditAmount: currentPlan.terms.creditAmount,
        rolloverCap: currentPlan.terms.rolloverCap,
        purchaseOptions: [],
      },
      providers: currentProvider ? [currentProvider] : [],
      direction: null,
    };
  }, [catalog, currentPlan, currentProvider]);
  const showPlanChangeEntry =
    currentPlan !== null &&
    currentSubscription !== null &&
    PLAN_CHANGE_ENTRY_STATUSES.includes(currentSubscription.status) &&
    (!currentSubscription.cancelAtPeriodEnd ||
      ((currentProvider === 'alipay' || currentProvider === 'wechat_pay') &&
        currentSubscription.currentPeriodEndAt !== null &&
        Date.parse(currentSubscription.currentPeriodEndAt) >
          Date.now() + (currentProvider === 'wechat_pay' ? 24 * 3_600_000 : 0))) &&
    currentPlan.offer.interval === 'MONTH';
  const currentPlanFacts = useMemo(() => {
    if (!currentSubscription) return null;
    const plan = currentSubscription.effectivePlan;
    return {
      name: planNameOf(plan?.product.code) ?? t('billing.settings.subscriptionCard.unnamedPlan'),
      status: currentSubscription.status,
      price: plan ? formatMoney(plan.terms.amount, plan.terms.currency, billingLocale) : null,
      interval: plan?.offer.interval ?? null,
      includedCredits: plan
        ? formatMoney(plan.terms.creditAmount, plan.terms.currency, billingLocale)
        : null,
      periodEndAt: formatBillingDate(currentSubscription.currentPeriodEndAt, billingLocale),
      cancelAtPeriodEnd: currentSubscription.cancelAtPeriodEnd,
      resumable: currentSubscription.resumable === true,
    };
  }, [billingLocale, currentSubscription, planNameOf, t]);

  const openSubscriptionPortal = useCallback(async () => {
    if (subscriptionPortalLockRef.current || currentSubscription?.provider !== 'stripe') return;
    subscriptionPortalLockRef.current = true;
    setOpeningSubscriptionPortal(true);
    subscriptionPortalRefreshPendingRef.current = true;
    try {
      const result = await billingApi.openSubscriptionPortal();
      if (!result.success && !result.timedOut) {
        subscriptionPortalRefreshPendingRef.current = false;
      }
      if (!result.success) {
        toast.error(t('billing.settings.subscriptionCard.portalFailed'));
      }
    } catch {
      subscriptionPortalRefreshPendingRef.current = false;
      toast.error(t('billing.settings.subscriptionCard.portalFailed'));
    } finally {
      setOpeningSubscriptionPortal(false);
      subscriptionPortalLockRef.current = false;
    }
  }, [currentSubscription?.provider, t]);

  const cancelCurrentSubscription = useCallback(async () => {
    if (
      cancelSubscriptionLockRef.current ||
      !currentSubscription ||
      currentSubscription.cancelAtPeriodEnd ||
      !SUBSCRIPTION_CANCELLABLE_STATUSES.includes(currentSubscription.status)
    ) {
      return;
    }
    cancelSubscriptionLockRef.current = true;
    try {
      const confirmingAccountId = accountIdRef.current;
      const periodEndAt = currentPlanFacts?.periodEndAt ?? null;
      const confirmed = await confirm({
        title: t('billing.settings.subscriptionCard.cancelConfirmTitle'),
        description: periodEndAt
          ? t('billing.settings.subscriptionCard.cancelConfirmDescription', {
              date: periodEndAt,
            })
          : t('billing.settings.subscriptionCard.cancelConfirmDescriptionWithoutDate'),
        confirmText: t('billing.settings.subscriptionCard.cancelConfirmAction'),
        cancelText: t('commonUi.confirmDialog.cancel'),
      });
      if (!confirmed) return;
      if (!sectionMountedRef.current || accountIdRef.current !== confirmingAccountId) return;

      setCancelingSubscription(true);
      try {
        const canceled = await billingApi.cancelCurrentSubscription();
        setCurrentSubscription(canceled);
        setSubscriptionError(false);
        const canceledPeriodEndAt = formatBillingDate(canceled.currentPeriodEndAt, billingLocale);
        toast.success(
          canceledPeriodEndAt
            ? t('billing.settings.subscriptionCard.cancelSuccess', { date: canceledPeriodEndAt })
            : t('billing.settings.subscriptionCard.cancelSuccessWithoutDate'),
        );
      } catch (error) {
        const ipcError = extractIpcError(error);
        toast.error(
          ipcError?.code === 'PRECONDITION_FAILED'
            ? t('billing.settings.subscriptionCard.cancelNotSupported')
            : t('billing.settings.subscriptionCard.cancelFailed'),
        );
      } finally {
        setCancelingSubscription(false);
      }
    } finally {
      cancelSubscriptionLockRef.current = false;
    }
  }, [billingLocale, confirm, currentPlanFacts?.periodEndAt, currentSubscription, t]);

  const resumeCurrentSubscription = useCallback(async () => {
    if (
      resumeSubscriptionLockRef.current ||
      !currentSubscription ||
      !currentSubscription.cancelAtPeriodEnd ||
      currentSubscription.resumable !== true
    ) {
      return;
    }
    resumeSubscriptionLockRef.current = true;
    try {
      const confirmingAccountId = accountIdRef.current;
      const confirmed = await confirm({
        title: t('billing.settings.subscriptionCard.resumeConfirmTitle'),
        description: t('billing.settings.subscriptionCard.resumeConfirmDescription'),
        confirmText: t('billing.settings.subscriptionCard.resumeConfirmAction'),
        cancelText: t('commonUi.confirmDialog.cancel'),
      });
      if (!confirmed) return;
      if (!sectionMountedRef.current || accountIdRef.current !== confirmingAccountId) return;

      setResumingSubscription(true);
      try {
        const resumed = await billingApi.resumeCurrentSubscription();
        setCurrentSubscription(resumed);
        setSubscriptionError(false);
        toast.success(t('billing.settings.subscriptionCard.resumeSuccess'));
      } catch (error) {
        const ipcError = extractIpcError(error);
        if (ipcError?.code === 'RESUME_NOT_AVAILABLE') {
          void loadSubscription();
        }
        toast.error(
          ipcError?.code === 'RESUME_NOT_AVAILABLE'
            ? t('billing.settings.subscriptionCard.resumeNotAvailable')
            : t('billing.settings.subscriptionCard.resumeFailed'),
        );
      } finally {
        setResumingSubscription(false);
      }
    } finally {
      resumeSubscriptionLockRef.current = false;
    }
  }, [confirm, currentSubscription, loadSubscription, t]);

  const planChangeCandidates = useMemo<PlanChangeCandidate[]>(() => {
    if (!showPlanChangeEntry || !currentPlan || !currentProvider) return [];
    return subscriptionOffers
      .filter(
        (entry) =>
          isCatalogOfferPurchasable(entry) &&
          entry.offer.interval === currentPlan.offer.interval &&
          entry.offer.code !== currentPlan.offer.code &&
          entry.purchaseOptions.some((option) => option.provider === currentProvider),
      )
      .map((entry) => ({
        product: entry.product,
        offer: entry.offer,
        unavailableReason: catalogOfferUnavailableReason(entry),
        available:
          entry.product.level !== currentPlan.product.level &&
          (!currentSubscription?.cancelAtPeriodEnd ||
            (entry.product.level !== null && entry.product.level > currentPlan.product.level)),
        providers: [currentProvider],
        direction:
          entry.product.level === null
            ? null
            : entry.product.level > currentPlan.product.level
              ? ('UPGRADE' as const)
              : entry.product.level < currentPlan.product.level
                ? ('DOWNGRADE' as const)
                : ('SAME_LEVEL' as const),
      }));
  }, [
    subscriptionOffers,
    showPlanChangeEntry,
    currentPlan,
    currentProvider,
    currentSubscription?.cancelAtPeriodEnd,
  ]);

  const openPurchaseDialog = useCallback(
    (kind: PurchaseKind) => {
      resetSelection();
      if (kind === 'SUBSCRIPTION') {
        if (showPlanChangeEntry) {
          setPlanChangeTargetOpen(true);
          return;
        }
        const defaultProduct =
          subscriptionProducts.find((product) =>
            isSubscriptionOfferSelectable(product.defaultOffer, currentSubscriptionOfferCode),
          ) ??
          subscriptionProducts[0] ??
          null;
        setSelectedProductCode(defaultProduct?.product.code ?? null);
        if (defaultProduct) {
          selectSubscriptionOffer(defaultProduct.defaultOffer);
        }
        setSubscriptionDialogOpen(true);
      } else {
        setSelectedProductCode(null);
        setTopupDialogOpen(true);
      }
    },
    [
      currentSubscriptionOfferCode,
      resetSelection,
      selectSubscriptionOffer,
      subscriptionProducts,
      showPlanChangeEntry,
    ],
  );

  useEffect(() => {
    const intent = searchParams.get('intent');
    if (intent !== 'subscribe' && intent !== 'plan-change') return;
    if (loadingCatalog || loadingSubscription) return;
    if (catalogError || subscriptionError) return;
    const next = new URLSearchParams(searchParams);
    next.delete('intent');
    setSearchParams(next, { replace: true });
    if (intent === 'subscribe') {
      openPurchaseDialog('SUBSCRIPTION');
      return;
    }
    if (showPlanChangeEntry) {
      setPlanChangeTargetOpen(true);
    }
  }, [
    catalogError,
    loadingCatalog,
    loadingSubscription,
    openPurchaseDialog,
    searchParams,
    setSearchParams,
    showPlanChangeEntry,
    subscriptionError,
  ]);

  const selectOffer = (offerCode: string) => {
    if (selectedOfferCode === offerCode) return;
    const entry = offers.find(({ offer }) => offer.code === offerCode);
    if (!entry) return;
    if (entry.product.kind === 'SUBSCRIPTION') {
      setSelectedProductCode(entry.product.code);
      selectSubscriptionOffer(entry);
      return;
    }
    if (!isCatalogOfferPurchasable(entry)) return;
    setSelectedOfferCode(offerCode);
    setSelectedPurchaseOptionId(
      entry.purchaseOptions.length === 1 ? entry.purchaseOptions[0].id : null,
    );
    setCustomAmount('');
  };

  const submit = () => {
    if (!selected || !selectedOption || !canCheckout) return;
    setSubscriptionDialogOpen(false);
    setTopupDialogOpen(false);
    if (selected.product.kind === 'CREDIT_TOPUP') {
      void checkout.startTopup({
        offerCode: selected.offer.code,
        ...(isCustomTopup(selected.offer) ? { amount: customAmount.trim() } : {}),
        purchaseOptionId: selectedOption.id,
      });
    } else {
      void checkout.startSubscription({
        offerCode: selected.offer.code,
        purchaseOptionId: selectedOption.id,
      });
    }
  };

  const closeSubscriptionDialog = () => {
    setSubscriptionDialogOpen(false);
    resetSubscriptionSelection();
  };
  const closeTopupDialog = () => {
    setTopupDialogOpen(false);
    resetSelection();
  };

  const openPlanChange = () => {
    setPlanChangeTargetOpen(true);
  };

  const selectPlanChangeTarget = (candidate: PlanChangeCandidate) => {
    if (
      candidate.offer.interval === null ||
      candidate.available === false ||
      loadingCatalog ||
      catalogError ||
      loadingSubscription ||
      subscriptionError ||
      !showPlanChangeEntry
    )
      return;
    setPlanChangeTargetOpen(false);
    void planChange.startQuote(candidate.offer.code, {
      product: { code: candidate.product.code, level: candidate.product.level },
      offer: { code: candidate.offer.code, interval: candidate.offer.interval },
      terms: {
        amount: candidate.offer.amount ?? '0',
        currency: candidate.offer.currency,
        creditAmount: candidate.offer.creditAmount ?? '0',
      },
    });
  };

  const closePlanChangeStatus = () => {
    const phase = planChange.state.phase;
    planChange.close();
    if (phase === 'QUOTE_READY' || phase === 'PENDING_PROVIDER' || phase === 'AWAITING_PAYMENT')
      void loadSubscription();
  };

  const reselectPlanChangeTarget = () => {
    planChange.close();
    setPlanChangeTargetOpen(true);
  };

  const contactSupport = async () => {
    let opened = false;
    try {
      opened = (await window.electronAPI.openExternal(`mailto:${BILLING_FEEDBACK_EMAIL}`)).success;
    } catch {
    }
    if (!opened) {
      toast.error(t('billing.orders.invoice.sendFailed', { email: BILLING_FEEDBACK_EMAIL }));
    }
  };
  const [supportHintBeforeEmail, supportHintAfterEmail] = t('billing.settings.supportHint', {
    email: BILLING_FEEDBACK_EMAIL,
  }).split(BILLING_FEEDBACK_EMAIL);

  return (
    <>
      <div>
        <SettingsPageHeader
          title={t('billing.settings.title')}
          action={
            <Button
              variant="secondary"
              size="md"
              compact
              loading={loadingCatalog || loadingSubscription || loadingBalance}
              type="button"
              onClick={() => void loadBillingState()}
              disabled={
                loadingCatalog ||
                loadingSubscription ||
                loadingBalance ||
                cancelingSubscription ||
                resumingSubscription ||
                openingSubscriptionPortal
              }
              className="shrink-0"
            >
              <RefreshCcw size={13} />
              {t('billing.actions.refreshCatalog')}
            </Button>
          }
        />

        <div className="mt-6 flex flex-col gap-8">
          <ThirdPartyPlanUsage />
          <BillingGroup title={t('billing.settings.subscriptionCard.title')}>
            <SubscriptionOverviewCard
              facts={currentPlanFacts}
              loading={loadingSubscription}
              error={subscriptionError}
              showPlanChangeEntry={showPlanChangeEntry}
              showPortalEntry={currentSubscription?.provider === 'stripe'}
              canceling={cancelingSubscription}
              resuming={resumingSubscription}
              openingPortal={openingSubscriptionPortal}
              actionDisabled={
                loadingSubscription ||
                subscriptionError ||
                cancelingSubscription ||
                resumingSubscription ||
                openingSubscriptionPortal
              }
              pendingPlanChange={pendingPlanChange}
              pendingTargetName={planNameOf(pendingPlanChange?.targetPlan?.product.code)}
              onCancelSubscription={() => void cancelCurrentSubscription()}
              onResumeSubscription={() => void resumeCurrentSubscription()}
              onOpenPortal={() => void openSubscriptionPortal()}
              onChangePlan={openPlanChange}
              onPurchase={() => openPurchaseDialog('SUBSCRIPTION')}
              onCancelPending={() => {
                if (pendingPlanChange) void planChange.cancelChange(pendingPlanChange.planChangeId);
              }}
            />
          </BillingGroup>

          <BillingGroup titleId="billing-balance-title" title={t('billing.balance.title')}>
            <BalanceOverviewCard
              usage={creditUsage}
              balance={balance}
              issue={balanceError}
              loading={loadingBalance}
              onPurchase={() => openPurchaseDialog('CREDIT_TOPUP')}
              onRedeemGiftCard={() => setGiftCardDialog({ open: true, code: null })}
              onBuyGiftCard={
                giftCardOffers.length > 0 ? () => setGiftCardPurchaseOpen(true) : undefined
              }
            />
          </BillingGroup>

          {(giftCards.state.cards.length > 0 || giftCards.state.error) && (
            <div ref={giftCardsSectionRef}>
              <BillingGroup
                titleId="billing-gift-cards-title"
                title={t('billing.giftCardPurchase.list.title')}
                description={t('billing.giftCardPurchase.list.description')}
                badge={
                  giftCards.state.nextCursor === null ? (
                    <Badge size="xs">
                      {t('billing.giftCardPurchase.list.count', { count: giftCards.state.cards.length })}
                    </Badge>
                  ) : undefined
                }
              >
                <PurchasedGiftCardsCard
                  giftCards={giftCards}
                  onRedeemSelf={(card) => void redeemPurchasedGiftCard(card)}
                  onSendEmail={openGiftCardEmail}
                />
              </BillingGroup>
            </div>
          )}

          {(creditUsage || balance) && (
            <BillingGroup
              title={t('billing.usage.title')}
              action={
                <Button
                  variant="secondary"
                  tone="quiet"
                  size="xs"
                  compact
                  onClick={() => setSearchParams(new URLSearchParams({ tab: 'usage' }))}
                >
                  {t('billing.usage.viewUsage')}
                  <ChevronRight size={12} aria-hidden="true" />
                </Button>
              }
              description={
                usageDetailsUnavailable ? t('billing.usage.detailsUnavailable') : undefined
              }
            >
              <UsageBreakdownCard
                usage={creditUsage}
                balance={balance}
                hasNoActiveSubscription={
                  !loadingSubscription && !subscriptionError && currentSubscription === null
                }
              />
            </BillingGroup>
          )}

          {creditUsage && <PromotionalGrantsCard usage={creditUsage} />}

          <OrderHistoryCard
            showHeading
            orders={orderHistory.records}
            taxInvoiceSupported={Boolean(orderHistory.taxInvoiceSupported)}
            defaultInvoiceEmail={accountEmail ?? ''}
            hasMore={orderHistory.nextCursor !== null}
            page={orderHistory.previousCursors.length + 1}
            loading={loadingOrders}
            error={ordersError}
            onTaxInvoiceChange={(recordId, invoice) => {
              const pendingChanges = ordersRequestRef.current.invoiceChanges;
              if (pendingChanges && isCurrentTaxInvoice(invoice, pendingChanges.get(recordId))) {
                pendingChanges.set(recordId, invoice);
              }
              setOrderHistory((current) => ({
                ...current,
                records: current.records.map((item) =>
                  item.recordId === recordId ? mergeTaxInvoice(item, invoice) : item,
                ),
              }));
            }}
            onRefundRequestChange={(recordId, request) => {
              setOrderHistory((current) => ({
                ...current,
                records: current.records.map((order) => order.recordId === recordId
                  ? { ...order, refundRequest: latestRefundRequest(order.refundRequest, request) }
                  : order),
              }));
            }}
            onRetry={() => void loadOrders(ordersRequestRef.current.cursor, ordersRequestRef.current.previousCursors)}
            onRefresh={() => void loadOrders(orderHistory.cursor, orderHistory.previousCursors)}
            onNext={() => {
              if (orderHistory.nextCursor) void loadOrders(orderHistory.nextCursor, [...orderHistory.previousCursors, orderHistory.cursor]);
            }}
            onPrevious={orderHistory.previousCursors.length > 0 ? () => {
              void loadOrders(orderHistory.previousCursors.at(-1), orderHistory.previousCursors.slice(0, -1));
            } : undefined}
          />
        </div>

        <p className="mt-6 text-12 leading-5 text-[var(--text-secondary)]">
          {supportHintBeforeEmail}
          <a
            href={`mailto:${BILLING_FEEDBACK_EMAIL}`}
            onClick={(event) => {
              event.preventDefault();
              void contactSupport();
            }}
            className="break-all underline underline-offset-2 transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            {BILLING_FEEDBACK_EMAIL}
          </a>
          {supportHintAfterEmail}
        </p>
      </div>

      <BillingOfferDialog
        open={subscriptionDialogOpen}
        kind="SUBSCRIPTION"
        offers={subscriptionOffers}
        subscriptionProducts={subscriptionProducts}
        selectedProductCode={selectedProductCode}
        loading={loadingCatalog || loadingSubscription}
        catalogError={catalogError}
        subscriptionError={subscriptionError}
        selected={selected?.product.kind === 'SUBSCRIPTION' ? selected : null}
        selectedPurchaseOptionId={selectedPurchaseOptionId}
        customAmount={customAmount}
        amountError={amountError}
        subscriptionPurchaseBlocked={subscriptionPurchaseBlocked}
        currentSubscriptionOfferCode={currentSubscriptionOfferCode}
        subscriptionCancelAtPeriodEnd={currentSubscription?.cancelAtPeriodEnd ?? false}
        subscriptionPeriodEndAt={currentSubscription?.currentPeriodEndAt ?? null}
        canCheckout={canCheckout}
        onClose={closeSubscriptionDialog}
        onRetry={() => void loadBillingState()}
        onSelectOffer={selectOffer}
        onSelectPurchaseOption={setSelectedPurchaseOptionId}
        onCustomAmountChange={setCustomAmount}
        onSubmit={submit}
        onTopup={() => {
          closeSubscriptionDialog();
          openPurchaseDialog('CREDIT_TOPUP');
        }}
      />

      <BillingOfferDialog
        open={topupDialogOpen}
        kind="CREDIT_TOPUP"
        offers={topupOffers}
        subscriptionProducts={[]}
        selectedProductCode={null}
        loading={loadingCatalog}
        catalogError={catalogError}
        selected={selected?.product.kind === 'CREDIT_TOPUP' ? selected : null}
        selectedPurchaseOptionId={selectedPurchaseOptionId}
        customAmount={customAmount}
        amountError={amountError}
        subscriptionPurchaseBlocked={false}
        currentSubscriptionOfferCode={null}
        subscriptionCancelAtPeriodEnd={false}
        subscriptionPeriodEndAt={null}
        canCheckout={canCheckout}
        onClose={closeTopupDialog}
        onRetry={() => void loadBillingState()}
        onSelectOffer={selectOffer}
        onSelectPurchaseOption={setSelectedPurchaseOptionId}
        onCustomAmountChange={setCustomAmount}
        onSubmit={submit}
      />

      <GiftCardRedeemDialog
        open={giftCardDialog.open}
        initialCode={giftCardDialog.code}
        onClose={() => setGiftCardDialog({ open: false, code: null })}
        onCodeUnusable={(code) => {
          giftCards.forgetCode(code);
          void giftCards.reload();
        }}
        onRedeemed={(code) => {
          void loadBalance();
          giftCards.forgetCode(code);
          void giftCards.reload();
          void refreshXdModelsAfterEntitlementChange().catch(() => undefined);
        }}
      />

      <GiftCardPurchaseDialog
        open={giftCardPurchaseOpen}
        offers={giftCardOffers}
        accountName={accountName}
        onClose={() => setGiftCardPurchaseOpen(false)}
        onSubmit={(request, unitAmount) => {
          setGiftCardPurchaseOpen(false);
          void checkout.startGiftCard(request, unitAmount);
        }}
      />

      <GiftCardPurchasedDialog
        open={purchasedDialog.open}
        cards={purchasedDialog.cards?.map(latestGiftCard) ?? null}
        giftCards={giftCards}
        onRedeemSelf={(card) => void redeemPurchasedGiftCard(card)}
        onSendEmail={openGiftCardEmail}
        onViewAll={() => {
          setPurchasedDialog({ open: false, orderId: null, cards: null });
          window.requestAnimationFrame(() =>
            giftCardsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
          );
        }}
        onClose={() => setPurchasedDialog({ open: false, orderId: null, cards: null })}
      />

      <GiftCardEmailDialog
        card={emailCard}
        onClose={() => setEmailCardId(null)}
        onSend={async (card, email) => {
          const result = await giftCards.sendEmail(card, email);
          if (result.ok && sectionMountedRef.current) {
            toast.success(t('billing.giftCardPurchase.toasts.emailQueued', { email: result.card.email?.recipient ?? email }));
          }
          return result;
        }}
      />

      <BillingCheckoutDialog
        state={checkout.state}
        onClose={closeCheckout}
        onRefresh={() => void checkout.refreshActive()}
        onRetry={() => void checkout.retry()}
      />

      <PlanChangeTargetDialog
        open={planChangeTargetOpen}
        currentPlan={currentPlanCandidate}
        disabled={
          loadingCatalog ||
          catalogError ||
          loadingSubscription ||
          subscriptionError ||
          !showPlanChangeEntry ||
          cancelingSubscription ||
          resumingSubscription ||
          openingSubscriptionPortal
        }
        candidates={planChangeCandidates}
        topupDisabled={loadingCatalog || catalogError}
        onTopup={() => {
          setPlanChangeTargetOpen(false);
          openPurchaseDialog('CREDIT_TOPUP');
        }}
        onClose={() => setPlanChangeTargetOpen(false)}
        onSelect={selectPlanChangeTarget}
      />

      <PlanChangeStatusDialog
        state={planChange.state}
        targetName={planNameOf(planChange.state.targetPlan?.product.code)}
        onClose={closePlanChangeStatus}
        onConfirm={() => void planChange.confirm()}
        onRefresh={() => void planChange.refresh()}
        onReselect={reselectPlanChangeTarget}
        onAbandon={() => {
          const change = planChange.state.planChange;
          if (change) void planChange.cancelChange(change.planChangeId);
        }}
      />
    </>
  );
}

function SubscriptionOverviewCard({
  facts,
  loading,
  error,
  showPlanChangeEntry,
  showPortalEntry,
  canceling,
  resuming,
  openingPortal,
  actionDisabled,
  pendingPlanChange,
  pendingTargetName,
  onCancelSubscription,
  onResumeSubscription,
  onOpenPortal,
  onChangePlan,
  onPurchase,
  onCancelPending,
}: {
  facts: CurrentPlanFacts | null;
  loading: boolean;
  error: boolean;
  showPlanChangeEntry: boolean;
  showPortalEntry: boolean;
  canceling: boolean;
  resuming: boolean;
  openingPortal: boolean;
  actionDisabled: boolean;
  pendingPlanChange: BillingPendingPlanChange | null;
  pendingTargetName: string | null;
  onCancelSubscription: () => void;
  onResumeSubscription: () => void;
  onOpenPortal: () => void;
  onChangePlan: () => void;
  onPurchase: () => void;
  onCancelPending: () => void;
}) {
  const { t } = useTranslation();
  const showPeriodDate =
    facts?.periodEndAt &&
    (facts.cancelAtPeriodEnd || facts.status === 'ACTIVE' || facts.status === 'TRIALING');

  return (
    <section className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      <div className="flex min-h-[72px] flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4">
        <div className="min-w-0 flex-1">
          {loading ? (
            <Spinner size={15} />
          ) : error ? (
            <p className="text-12 leading-5 text-[var(--text-secondary)]">
              {t('billing.settings.subscriptionCard.unavailable')}
            </p>
          ) : facts ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-14 font-medium text-[var(--text-primary)]">{facts.name}</h4>
                <Badge size="xs">
                  {t(`billing.subscriptionStatus.${facts.status}`)}
                </Badge>
              </div>
              {(facts.price || facts.includedCredits) && facts.interval && (
                <p className="mt-1.5 text-12 text-[var(--text-secondary)]">
                  {facts.price && (
                    <span>
                      {t('billing.settings.subscriptionCard.priceInterval', {
                        price: facts.price,
                        interval: t(`billing.intervals.${facts.interval}`),
                      })}
                    </span>
                  )}
                  {facts.price && facts.includedCredits && <span aria-hidden> · </span>}
                  {facts.includedCredits && (
                    <span>
                      {t('billing.settings.subscriptionCard.includedCredits', {
                        amount: facts.includedCredits,
                        interval: t(`billing.intervals.${facts.interval}`),
                      })}
                    </span>
                  )}
                </p>
              )}
              {showPeriodDate && (
                <p className="mt-1 text-12 text-[var(--text-tertiary)]">
                  {facts.cancelAtPeriodEnd
                    ? t('billing.settings.subscriptionCard.endsAt', {
                        date: facts.periodEndAt,
                      })
                    : t('billing.settings.subscriptionCard.renewsAt', {
                        date: facts.periodEndAt,
                      })}
                </p>
              )}
            </>
          ) : (
            <>
              <h4 className="text-14 font-medium text-[var(--text-primary)]">
                {t('billing.settings.subscriptionCard.emptyTitle')}
              </h4>
              <p className="mt-1 text-12 leading-5 text-[var(--text-secondary)]">
                {t('billing.settings.subscriptionCard.empty')}
              </p>
            </>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {facts ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="primary"
                  size="md"
                  compact
                  loading={canceling || resuming || openingPortal}
                  type="button"
                  disabled={actionDisabled}
                  className="group min-w-[9.5rem] select-none data-[state=open]:[--button-face-bg:var(--surface-chip)]"
                >
                  {t('billing.settings.subscriptionCard.manageAction')}
                    <ChevronDown
                      size={13}
                      strokeWidth={1.75}
                      className="transition-transform duration-150 group-data-[state=open]:rotate-180 motion-reduce:transition-none"
                      aria-hidden="true"
                    />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                sideOffset={8}
                className="w-[var(--radix-dropdown-menu-trigger-width)] p-1.5"
              >
                <DropdownMenuItem
                  onSelect={showPlanChangeEntry ? onChangePlan : onPurchase}
                  disabled={actionDisabled}
                >
                  {showPlanChangeEntry
                    ? t('billing.settings.subscriptionCard.changeAction')
                    : t('billing.settings.subscriptionCard.action')}
                </DropdownMenuItem>
                {showPortalEntry && (
                  <DropdownMenuItem
                    onSelect={onOpenPortal}
                    disabled={actionDisabled}
                    className="gap-2"
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    {t('billing.settings.subscriptionCard.portalAction')}
                  </DropdownMenuItem>
                )}
                {!facts.cancelAtPeriodEnd &&
                  SUBSCRIPTION_CANCELLABLE_STATUSES.includes(facts.status) && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        onSelect={onCancelSubscription}
                        disabled={actionDisabled}
                        variant="danger"
                      >
                        {canceling ? (
                          <Spinner size={13} />
                        ) : (
                          t('billing.settings.subscriptionCard.cancelAction')
                        )}
                      </DropdownMenuItem>
                    </>
                  )}
                {facts.cancelAtPeriodEnd && facts.resumable && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={onResumeSubscription}
                      disabled={actionDisabled}
                    >
                      {resuming ? (
                        <Spinner size={13} />
                      ) : (
                        t('billing.settings.subscriptionCard.resumeAction')
                      )}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button
              variant="secondary"
              size="md"
              compact
              type="button"
              onClick={onPurchase}
              disabled={actionDisabled}
              className="select-none"
            >
              {t('billing.settings.subscriptionCard.action')}
            </Button>
          )}
        </div>
      </div>
      {pendingPlanChange?.status === 'SCHEDULED' && (
        <PendingPlanChangeBanner
          pending={pendingPlanChange}
          targetName={pendingTargetName}
          disabled={actionDisabled}
          onUndo={onCancelPending}
        />
      )}
    </section>
  );
}

function PendingPlanChangeBanner({
  pending,
  targetName,
  disabled,
  onUndo,
}: {
  pending: BillingPendingPlanChange;
  targetName: string | null;
  disabled: boolean;
  onUndo: () => void;
}) {
  const { t, i18n } = useTranslation();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const effectiveDate = useMemo(
    () => formatBillingDate(pending.effectiveAt, billingLocale) ?? pending.effectiveAt,
    [billingLocale, pending.effectiveAt],
  );
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border-default)] px-5 py-3">
      <p className="min-w-0 flex-1 text-12 leading-5 text-[var(--text-secondary)]">
        {t('billing.planChange.pendingDowngrade', {
          name: targetName ?? t('billing.settings.subscriptionCard.unnamedPlan'),
          date: effectiveDate,
        })}
      </p>
      <Button
        variant="secondary"
        size="md"
        compact
        type="button"
        onClick={onUndo}
        disabled={disabled}
        className="shrink-0 select-none"
      >
        {t('billing.planChange.undo')}
      </Button>
    </div>
  );
}

function BillingGroup({
  title,
  titleId,
  description,
  badge,
  action,
  children,
}: {
  title: string;
  titleId?: string;
  description?: string;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <h3 id={titleId} className={SETTINGS_SECTION_TITLE_CLASS}>
          {title}
        </h3>
        {action ?? badge}
      </div>
      {description && (
        <p className="mt-1 max-w-[620px] text-12 leading-5 text-[var(--text-secondary)]">
          {description}
        </p>
      )}
      <div className="mt-3">{children}</div>
    </section>
  );
}

function BalanceOverviewCard({
  usage,
  balance,
  issue,
  loading,
  onPurchase,
  onRedeemGiftCard,
  onBuyGiftCard,
}: {
  usage: ModelAccessCreditUsage | null;
  balance: ModelAccessBalance | null;
  issue: BalanceIssue;
  loading: boolean;
  onPurchase: () => void;
  onRedeemGiftCard: () => void;
  onBuyGiftCard?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const available = usage?.available ?? balance?.available ?? null;
  const debt = formatOutstandingDebt(usage ?? balance, billingLocale);
  const observedAt = usage?.observedAt ?? balance?.observedAt ?? null;
  const issueDescription =
    issue === 'NOT_PROVISIONED'
      ? t('billing.balance.notProvisioned')
      : issue === 'NOT_SUPPORTED'
        ? t('billing.balance.notSupported')
        : t('billing.balance.unavailable');

  return (
    <section
      aria-live="polite"
      aria-busy={loading}
      className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
    >
      <div className="flex min-h-[72px] flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4">
        <div className="min-w-0 flex-1">
          {loading ? (
            <Spinner size={15} />
          ) : available !== null ? (
            <>
              <p className="text-20 font-medium leading-7 tracking-[-0.02em] tabular-nums text-[var(--text-primary)]">
                {debt ?? formatMoney(available, BILLING_CURRENCY, billingLocale)}
              </p>
              {observedAt && (
                <p className="mt-1 text-11 text-[var(--text-tertiary)]">
                  {t('billing.usage.observedAt', {
                    date: formatLedgerTimestamp(observedAt, billingLocale),
                  })}
                </p>
              )}
            </>
          ) : (
            <p role="status" className="text-12 leading-5 text-[var(--text-secondary)]">
              {issueDescription}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="md"
            compact
            type="button"
            onClick={onRedeemGiftCard}
            className="shrink-0 select-none"
          >
            {t('billing.giftCard.action')}
          </Button>
          {onBuyGiftCard && (
            <Button
              variant="secondary"
              size="md"
              compact
              type="button"
              onClick={onBuyGiftCard}
              className="shrink-0 select-none"
            >
              <Gift size={13} aria-hidden="true" />
              {t('billing.giftCardPurchase.action')}
            </Button>
          )}
          <Button
            variant="secondary"
            size="md"
            compact
            type="button"
            onClick={onPurchase}
            className="shrink-0 select-none"
          >
            {t('billing.settings.topupCard.action')}
          </Button>
        </div>
      </div>
    </section>
  );
}

function UsageBreakdownCard({
  usage,
  balance,
  hasNoActiveSubscription,
}: {
  usage: ModelAccessCreditUsage | null;
  balance: ModelAccessBalance | null;
  hasNoActiveSubscription: boolean;
}) {
  const { t, i18n } = useTranslation();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const poolLabels = {
    plan: t('billing.balance.plan'),
    purchased: t('billing.balance.purchased'),
    promotional: t('billing.balance.promotional'),
  };
  return (
    <section className="divide-y divide-[var(--border-default)] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      {usage
        ? (
            [
              ['plan', usage.plan],
              ['purchased', usage.purchased],
              ['promotional', usage.promotional],
            ] as const
          ).map(([key, pool]) => (
            <CreditPoolRow
              key={key}
              label={poolLabels[key]}
              pool={pool}
              noActiveSubscription={key === 'plan' && hasNoActiveSubscription}
            />
          ))
        : balance
          ? (
              [
                ['plan', balance.planCredits],
                ['purchased', balance.purchasedCredits],
                ['promotional', balance.promotionalCredits],
              ] as const
            ).map(([key, amount]) => (
              <div
                key={key}
                className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 px-5 py-3.5"
              >
                <p className="text-13 font-medium text-[var(--text-primary)]">{poolLabels[key]}</p>
                <p className="text-13 font-medium tabular-nums text-[var(--text-primary)]">
                  {formatMoney(amount, BILLING_CURRENCY, billingLocale)}
                </p>
              </div>
            ))
          : null}
    </section>
  );
}

function isZeroCreditAmount(amount: string): boolean {
  return /^[+-]?0+(?:\.0+)?$/.test(amount.trim());
}

function CreditPoolRow({
  label,
  pool,
  noActiveSubscription,
}: {
  label: string;
  pool: ModelAccessCreditPoolUsage;
  noActiveSubscription: boolean;
}) {
  const { t, i18n } = useTranslation();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const percent = remainingPercent(pool);
  const detail =
    pool.used !== null && pool.total !== null
      ? t('billing.usage.poolDetail', {
          used: formatMoney(pool.used, BILLING_CURRENCY, billingLocale),
          total: formatMoney(pool.total, BILLING_CURRENCY, billingLocale),
        })
      : noActiveSubscription && isZeroCreditAmount(pool.remaining)
        ? t('billing.usage.noPlanCredits')
        : t('billing.usage.historyUnavailable');
  return (
    <CreditPoolRowView
      label={label}
      remaining={formatMoney(pool.remaining, BILLING_CURRENCY, billingLocale)}
      detail={detail}
      percent={percent}
    />
  );
}

function PromotionalGrantsCard({ usage }: { usage: ModelAccessCreditUsage }) {
  const { t, i18n } = useTranslation();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const [requestedPage, setPage] = useState(1);
  const pageCount = Math.max(
    1,
    Math.ceil(usage.promotionalGrants.length / PROMOTIONAL_GRANTS_PAGE_SIZE),
  );
  const page = Math.min(requestedPage, pageCount);
  const grants = [...usage.promotionalGrants].sort((left, right) => {
    const leftExpiry = Date.parse(left.expiresAt);
    const rightExpiry = Date.parse(right.expiresAt);
    return Number(right.state === 'active') - Number(left.state === 'active') || leftExpiry - rightExpiry;
  });
  const pageGrants = grants.slice(
    (page - 1) * PROMOTIONAL_GRANTS_PAGE_SIZE,
    page * PROMOTIONAL_GRANTS_PAGE_SIZE,
  );

  const listRef = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  const grantCount = usage.promotionalGrants.length;
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => setScrolls(list.scrollHeight > list.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [grantCount, page]);

  return (
    <BillingGroup
      title={t('billing.usage.promotionalDetails.title')}
      badge={
        <div className="flex flex-wrap items-center gap-2">
          <Badge size="xs">
            {t('billing.usage.promotionalDetails.count', { count: usage.promotionalGrants.length })}
          </Badge>
          {pageCount > 1 && (
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                compact
                disabled={page === 1}
                onClick={() => setPage(page - 1)}
              >
                {t('billing.orders.history.previous')}
              </Button>
              <span aria-live="polite" className="text-11 tabular-nums text-[var(--text-secondary)]">
                {page}/{pageCount}
              </span>
              <Button
                variant="secondary"
                size="sm"
                compact
                disabled={page === pageCount}
                onClick={() => setPage(page + 1)}
              >
                {t('billing.orders.history.next')}
              </Button>
            </div>
          )}
        </div>
      }
    >
      <section className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
        {!usage.promotionalGrantsComplete && (
          <p className="border-b border-[var(--border-default)] px-5 py-3 text-11 leading-4 text-[var(--text-tertiary)]">
            {t('billing.usage.promotionalDetails.incomplete', { count: usage.promotionalGrants.length })}
          </p>
        )}
        {grants.length === 0 ? (
          <p className="px-5 py-4 text-12 text-[var(--text-secondary)]">
            {t('billing.usage.promotionalDetails.empty')}
          </p>
        ) : (
          <div
            key={page}
            ref={listRef}
            className="max-h-[360px] divide-y divide-[var(--border-default)] overflow-y-auto"
            role="list"
          >
            {pageGrants.map((grant) => (
              <div
                key={grant.grantId}
                role="listitem"
                className={cn(
                  'grid grid-cols-3 gap-x-3 gap-y-2 py-3 pl-5 lg:grid-cols-[minmax(0,1.5fr)_repeat(3,minmax(80px,0.7fr))] lg:items-center',
                  scrolls ? 'pr-2' : 'pr-5',
                )}
              >
                <div className="col-span-3 min-w-0 lg:col-span-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <p className="truncate text-12 font-medium text-[var(--text-primary)]">
                      {grant.source?.type === 'subscription_rollover'
                        ? t('billing.usage.promotionalDetails.rolloverName')
                        : grant.source?.type === 'gift_card'
                          ? t('billing.usage.promotionalDetails.giftCard', {
                              sender: grant.source.senderName,
                            })
                          : grant.displayName ?? t('billing.usage.promotionalDetails.unnamed')}
                    </p>
                    <PromotionalGrantStatus state={grant.state} />
                  </div>
                  <p className="mt-1 truncate text-10 text-[var(--text-tertiary)]">
                    {t('billing.usage.promotionalDetails.expiresAt', {
                      date: formatLedgerTimestamp(grant.expiresAt, billingLocale),
                    })}
                  </p>
                </div>
                <GrantAmount
                  label={t('billing.usage.promotionalDetails.original')}
                  amount={grant.originalAmount}
                />
                <GrantAmount
                  label={t('billing.usage.promotionalDetails.used')}
                  amount={grant.usedAmount}
                />
                <GrantAmount
                  label={t('billing.usage.promotionalDetails.remaining')}
                  amount={grant.remainingAmount}
                />
              </div>
            ))}
          </div>
        )}
      </section>
    </BillingGroup>
  );
}

function PromotionalGrantStatus({ state }: { state: ModelAccessPromotionalGrantState }) {
  const { t } = useTranslation();
  return (
    <Badge size="xs">
      {t(`billing.usage.promotionalDetails.states.${state}`)}
    </Badge>
  );
}

type BillingRequest = {
  order: Pick<BillingPaymentHistoryRecord, 'amount' | 'currency' | 'provider' | 'providerTransactionId' | 'sourceType'> & {
    orderId: string;
  };
} & ({ kind: 'invoice' } | { kind: 'refund'; reason: string });

export function OrderHistoryCard({
  orders,
  showHeading = false,
  taxInvoiceSupported = false,
  defaultInvoiceEmail = '',
  hasMore,
  page,
  loading,
  error,
  onTaxInvoiceChange,
  onRefundRequestChange,
  onNext,
  onPrevious,
  onRetry,
  onRefresh,
}: {
  orders: readonly BillingPaymentHistoryRecord[];
  showHeading?: boolean;
  taxInvoiceSupported?: boolean;
  defaultInvoiceEmail?: string;
  hasMore: boolean;
  page: number;
  loading: boolean;
  error: boolean;
  onTaxInvoiceChange?: (recordId: string, invoice: BillingTaxInvoice) => void;
  onRefundRequestChange?: (recordId: string, request: BillingRefundRequest) => void;
  onNext: () => void;
  onPrevious?: () => void;
  onRetry: () => void;
  onRefresh?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const [request, setRequest] = useState<BillingRequest | null>(null);
  const [refundSelection, setRefundSelection] = useState<{
    order: BillingPaymentHistoryRecord;
    viewingProgress: boolean;
  } | null>(null);
  const [selectedInvoiceOrder, setSelectedInvoiceOrder] = useState<BillingPaymentHistoryRecord | null>(null);
  const orderHistoryRef = useRef<HTMLElement>(null);
  const invoiceOpenerRef = useRef<string | null>(null);
  const orderDialogOpen = selectedInvoiceOrder !== null || refundSelection !== null || request !== null;
  const orderDialogOpenRef = useRef(orderDialogOpen);
  useLayoutEffect(() => {
    orderDialogOpenRef.current = orderDialogOpen;
  }, [orderDialogOpen]);

  const invoiceReturnFocus = () => {
    if (orderDialogOpenRef.current || invoiceOpenerRef.current === null) return null;
    const recordId = invoiceOpenerRef.current;
    invoiceOpenerRef.current = null;
    const history = orderHistoryRef.current;
    if (!history) return null;
    return Array.from(history.querySelectorAll<HTMLButtonElement>('[data-invoice-opener]'))
      .find((button) => button.dataset.invoiceOpener === recordId) ?? history;
  };

  const latestInvoiceOrder = selectedInvoiceOrder
    ? orders.find((order) => order.recordId === selectedInvoiceOrder.recordId)
    : undefined;
  const viewingInvoice = isActiveTaxInvoice(selectedInvoiceOrder?.taxInvoice);
  const activeTaxInvoiceOrder = viewingInvoice ? latestInvoiceOrder ?? selectedInvoiceOrder : selectedInvoiceOrder;
  const existingInvoiceOrder = !viewingInvoice && latestInvoiceOrder && isActiveTaxInvoice(latestInvoiceOrder.taxInvoice)
    ? latestInvoiceOrder
    : undefined;
  const refreshRefundStatus = onRefresh ?? onRetry;
  const refundOrder = refundSelection
    ? orders.find((order) => order.recordId === refundSelection.order.recordId) ?? refundSelection.order
    : null;
  const openRefundAction = (order: BillingPaymentHistoryRecord) => {
    invoiceOpenerRef.current = null;
    const viewingProgress = isActiveRefundRequest(order.refundRequest);
    setRefundSelection({ order, viewingProgress });
    if (viewingProgress) refreshRefundStatus();
  };
  const openRequest = (
    order: BillingPaymentHistoryRecord,
    draft: { kind: 'invoice' } | { kind: 'refund'; reason: string },
  ) => {
    setRequest({
      ...draft,
      order: {
        orderId: order.sourceId, sourceType: order.sourceType, amount: order.amount, currency: order.currency,
        provider: order.provider, providerTransactionId: order.providerTransactionId,
      },
    });
  };
  const openInvoiceAction = (order: BillingPaymentHistoryRecord) => {
    invoiceOpenerRef.current = order.recordId;
    if (taxInvoiceSupported || isActiveTaxInvoice(order.taxInvoice)) {
      setSelectedInvoiceOrder(order);
      return;
    }
    openRequest(order, { kind: 'invoice' });
  };
  const copyOrderId = async (orderId: string) => {
    try {
      await navigator.clipboard.writeText(orderId);
      toast.success(t('billing.orders.copy.success'));
    } catch {
      toast.error(t('billing.orders.copy.failed'));
    }
  };
  const showPaymentMethod = orders.some((order) => isSupportedBillingProvider(order.provider ?? undefined));
  const history = (
    <section
      ref={orderHistoryRef}
      tabIndex={-1}
      className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
    >
      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3">
          <p className="text-12 text-[var(--text-secondary)]">{t('billing.orders.history.loadFailed')}</p>
          <Button variant="secondary" disabled={loading} onClick={onRetry}>{t('billing.orders.history.retry')}</Button>
        </div>
      )}
      {orders.length > 0 && <div
        className={cn(
          'grid gap-x-3 divide-y divide-[var(--border-default)]',
          showPaymentMethod
            ? 'grid-cols-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(80px,0.7fr)_minmax(80px,0.8fr)_max-content]'
            : 'grid-cols-2 lg:grid-cols-[minmax(0,1.4fr)_minmax(80px,0.7fr)_max-content]',
        )}
        role="list"
      >
        {orders.map((order) => (
          <div
            key={order.recordId}
            role="listitem"
            className="col-span-full grid grid-cols-subgrid gap-y-2 px-5 py-3.5 lg:items-center"
          >
            <div
              className={cn(
                'min-w-0 lg:col-span-1',
                showPaymentMethod ? 'col-span-3' : 'col-span-2',
              )}
            >
              <p className="truncate text-12 font-medium tabular-nums text-[var(--text-primary)]">
                {order.paidAt ? formatLedgerTimestamp(order.paidAt, billingLocale) : t('billing.orders.history.unknownPaidAt')}
                {order.sourceType === 'GIFT_CARD' && (
                  <span className="font-normal text-[var(--text-secondary)]">
                    {' · '}
                    {t('billing.orders.history.giftCard', { count: order.quantity })}
                  </span>
                )}
              </p>
              <button
                type="button"
                onClick={() => void copyOrderId(order.sourceId)}
                aria-label={t('billing.orders.copy.action', {
                  id: maskedOrderId(order.sourceId),
                })}
                className={cn(
                  '-ml-1.5 mt-0.5 inline-flex max-w-full cursor-pointer select-none items-center gap-1 rounded-full px-1.5 py-0.5 text-left',
                  'font-mono text-10 text-[var(--text-tertiary)] transition-colors',
                  'hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-secondary)]',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                )}
              >
                <span className="min-w-0 truncate" title={t('billing.orders.orderId', { id: maskedOrderId(order.sourceId) })}>
                  {t('billing.orders.orderId', { id: maskedOrderId(order.sourceId) })}
                </span>
                <Copy aria-hidden="true" size={11} className="shrink-0" />
              </button>
            </div>
            <p
              className="min-w-0 truncate text-right text-12 font-medium tabular-nums text-[var(--text-primary)]"
              title={order.refundSummary.refundedMinor > 0
                ? t('billing.orders.history.refundedAmount', { amount: formatMoney(order.refundSummary.refundedAmount, order.currency, billingLocale) })
                : undefined}
            >
              {order.amount === null ? t('billing.orders.history.unknownAmount') : formatMoney(order.amount, order.currency, billingLocale)}
            </p>
            {showPaymentMethod && (
              <p className="min-w-0 truncate text-11 text-[var(--text-secondary)]">
                {isSupportedBillingProvider(order.provider ?? undefined)
                  ? t(`billing.providers.${order.provider}`)
                  : '—'}
              </p>
            )}
            <div className={cn(
              'flex flex-wrap items-center justify-end gap-x-3 gap-y-2 lg:col-span-1 lg:flex-nowrap',
              showPaymentMethod ? 'col-span-3' : 'col-span-2',
            )}>
              <span
                className="shrink-0 whitespace-nowrap text-11 text-[var(--text-secondary)]"
              >
                {t(orderStatusKey(order))}
              </span>
              {isActiveTaxInvoice(order.taxInvoice) ? (
                <Button
                  variant="secondary"
                  data-invoice-opener={order.recordId}
                  onClick={() => openInvoiceAction(order)}
                  className="whitespace-nowrap px-3"
                >
                  {t(`billing.orders.invoice.selfService.statuses.${order.taxInvoice.status}`)}
                </Button>
              ) : order.amount !== null && (!taxInvoiceSupported || (order.amountPaidMinor !== 0 && order.refundSummary.status !== 'REFUNDED' && !isActiveRefundRequest(order.refundRequest))) ? (
                <Button
                  variant="secondary"
                  data-invoice-opener={order.recordId}
                  onClick={() => openInvoiceAction(order)}
                  className="whitespace-nowrap px-3"
                >
                  {t('billing.orders.invoice.action')}
                </Button>
              ) : null}
              {canRequestRefund(order) ? (
                <Button
                  variant="secondary"
                  onClick={() => openRefundAction(order)}
                  className="whitespace-nowrap px-3"
                >
                  <RefundActionLabel viewing={isActiveRefundRequest(order.refundRequest)} />
                </Button>
              ) : (
                <span aria-hidden="true" className="invisible hidden lg:inline-flex">
                  <Button variant="secondary" tabIndex={-1} className="whitespace-nowrap px-3">
                    <RefundActionLabel viewing={false} />
                  </Button>
                </span>
              )}
            </div>
          </div>
        ))}
      </div>}
      {(hasMore || page > 1) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] px-5 py-3">
          <span className="text-11 text-[var(--text-secondary)]">{t('billing.orders.history.page', { page })}</span>
          <div className="flex gap-2">
            <Button variant="secondary" disabled={loading || !onPrevious} onClick={onPrevious}>{t('billing.orders.history.previous')}</Button>
            <Button variant="secondary" disabled={loading || !hasMore} onClick={onNext}>{t('billing.orders.history.next')}</Button>
          </div>
        </div>
      )}
    </section>
  );

  const showHistory = orders.length > 0 || error;
  return (
    <>
      {showHeading ? (
        showHistory && (
          <BillingGroup
            title={t('billing.orders.title')}
            description={t('billing.orders.description')}
            badge={<Badge size="xs">{t('billing.orders.count', { count: orders.length })}</Badge>}
          >
            {history}
          </BillingGroup>
        )
      ) : history}
      <TaxInvoiceDialog
        order={activeTaxInvoiceOrder}
        defaultEmail={defaultInvoiceEmail}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          invoiceReturnFocus()?.focus({ preventScroll: true });
        }}
        onViewExistingInvoice={existingInvoiceOrder ? () => setSelectedInvoiceOrder(existingInvoiceOrder) : undefined}
        onClose={() => setSelectedInvoiceOrder(null)}
        onInvoiceChange={(recordId, invoice) => {
          onTaxInvoiceChange?.(recordId, invoice);
        }}
        onRefresh={onRetry}
        onFallbackToMail={(fallbackOrder) => {
          setSelectedInvoiceOrder(null);
          openRequest(fallbackOrder, { kind: 'invoice' });
        }}
      />
      <BillingRequestDialog request={request} onClose={() => setRequest(null)} restoreFocusTarget={invoiceReturnFocus} />
      <RefundRequestDialog
        order={refundOrder}
        viewingProgress={refundSelection?.viewingProgress ?? false}
        refreshing={loading}
        onClose={() => setRefundSelection(null)}
        onChanged={(recordId, request) => {
          if (request) onRefundRequestChange?.(recordId, request);
          refreshRefundStatus();
        }}
        onUnsupported={(order, reason) => openRequest(order, { kind: 'refund', reason })}
      />
    </>
  );
}

function RefundActionLabel({ viewing }: { viewing: boolean }) {
  const { t } = useTranslation();
  const labels = [t('billing.orders.refund.action'), t('billing.orders.refundRequest.viewAction')];
  const shown = viewing ? 1 : 0;
  return (
    <span className="grid">
      {labels.map((label, index) => (
        <span
          key={index}
          aria-hidden={index === shown ? undefined : true}
          className={cn('col-start-1 row-start-1 text-center', index !== shown && 'invisible')}
        >
          {label}
        </span>
      ))}
    </span>
  );
}

function orderStatusKey(order: BillingPaymentHistoryRecord): string {
  const refundRequest = order.refundRequest ?? null;
  if (refundRequest && isActiveRefundRequest(refundRequest)) return `billing.orders.refundRequest.status.${refundRequest.status}`;
  if (order.refundSummary.status === 'REFUNDED') return 'billing.orders.history.refunded';
  if (order.refundSummary.status === 'PARTIALLY_REFUNDED') return 'billing.orders.history.partiallyRefunded';
  if (order.amountPaidMinor === 0) return 'billing.orders.history.noPayment';
  if (refundRequest?.status === 'REJECTED') return 'billing.orders.refundRequest.status.REJECTED';
  return 'billing.orders.states.completed';
}

function canRequestRefund(order: BillingPaymentHistoryRecord): boolean {
  if (isActiveRefundRequest(order.refundRequest)) return true;
  return order.refundSummary.status !== 'REFUNDED' && order.amountPaidMinor !== 0;
}

function BillingRequestDialog({
  request,
  onClose,
  restoreFocusTarget,
}: {
  request: BillingRequest | null;
  onClose: () => void;
  restoreFocusTarget: () => HTMLElement | null;
}) {
  const { t, i18n } = useTranslation();
  const { confirm } = useConfirmDialog();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const { send, isSending } = useBillingRequestEmail();
  const order = request?.order;
  const isRefund = request?.kind === 'refund';
  const isTopUpInvoice = request?.kind === 'invoice' && order?.sourceType === 'CREDIT_TOPUP';
  const application = isTopUpInvoice ? t('billing.orders.invoice.topUpApplication') : 'Cindy';
  const translationPrefix = isRefund ? 'billing.orders.refund' : 'billing.orders.invoice';
  const recipient = isRefund ? BILLING_FEEDBACK_EMAIL : BILLING_SUPPORT_EMAIL;
  const paymentMethod = isSupportedBillingProvider(order?.provider ?? undefined)
    ? t(`billing.providers.${order?.provider}`) : t('billing.orders.invoice.notAvailable');
  const providerTransactionId = order?.providerTransactionId ?? t('billing.orders.invoice.notAvailable');
  const amount = order?.amount == null
    ? t('billing.orders.history.unknownAmount')
    : formatMoney(order.amount, order.currency, billingLocale);
  const buildRequestEmail = () => {
    if (!request || !order) return null;
    const subject = t(`${translationPrefix}.emailSubject`, { orderId: order.orderId });
    const body = t(`${translationPrefix}.emailBody`, {
      orderId: order.orderId,
      providerTransactionId,
      application,
      paymentMethod,
      amount,
      ...(request.kind === 'refund'
        ? { reason: request.reason }
        : { invoiceTitleHint: t(isTopUpInvoice
          ? 'billing.orders.invoice.topUpTitleHint'
          : 'billing.orders.invoice.invoiceTitleHint') }),
    });
    return { subject, body };
  };
  const requestEmail = buildRequestEmail();
  const requestMailto =
    requestEmail === null
      ? ''
      : `mailto:${recipient}?subject=${encodeURIComponent(
          requestEmail.subject,
        )}&body=${encodeURIComponent(requestEmail.body)}`;
  const gmailComposeUrl =
    requestEmail === null
      ? ''
      : `${GMAIL_COMPOSE_URL}&${new URLSearchParams({
          to: recipient,
          su: requestEmail.subject,
          body: requestEmail.body,
        }).toString()}`;
  const description = t(`${translationPrefix}.description`, {
    email: recipient,
  });
  const [descriptionBeforeEmail, descriptionAfterEmail] = description.split(recipient);
  const copySupportEmail = async () => {
    try {
      await navigator.clipboard.writeText(recipient);
      toast.success(t('billing.orders.invoice.emailCopied'));
    } catch {
      toast.error(t('billing.orders.invoice.emailCopyFailed'));
    }
  };
  const sendRequest = () => {
    if (!requestMailto) return;
    void send({
      mailto: requestMailto,
      gmailComposeUrl,
      confirmGmail: (signal) => confirm({
        title: t('billing.orders.invoice.gmailFallbackTitle'),
        description: t(`${translationPrefix}.gmailFallbackDescription`),
        confirmText: t('billing.orders.invoice.gmailFallbackConfirm'),
        cancelText: t('billing.actions.close'),
        autoFocusConfirm: true,
      }, signal),
      onOpened: onClose,
      onFailed: () => toast.error(t('billing.orders.invoice.sendFailed', { email: recipient })),
    });
  };

  const requestContent = order ? (
    <div>
      <p className="text-12 leading-5 text-[var(--confirm-desc)]">
        {descriptionBeforeEmail}
        <button
          type="button"
          onClick={() => void copySupportEmail()}
          className="font-mono text-[var(--text-primary)] underline decoration-[var(--border-default)] underline-offset-2 transition-colors hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {recipient}
        </button>
        {descriptionAfterEmail}
      </p>

      {!isRefund && <p className="mt-3 text-12 leading-5 text-[var(--confirm-desc)]">
        {isTopUpInvoice ? t('billing.orders.invoice.topUpTitleHint') : (
          <Trans
            i18n={i18n}
            t={t}
            i18nKey="billing.orders.invoice.personalInvoicePolicy"
            components={{
              strong: <strong className="font-semibold text-[var(--confirm-title)]" />,
            }}
          />
        )}
      </p>}

      <div className="mt-4 divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--border-default)]">
        <BillingRequestInfoRow
          label={t('billing.orders.invoice.fields.orderId')}
          value={order.orderId}
          mono
        />
        <BillingRequestInfoRow
          label={t('billing.orders.invoice.fields.providerTransactionId')}
          value={providerTransactionId}
          mono
        />
        <BillingRequestInfoRow label={t('billing.orders.invoice.fields.application')} value={application} />
        <BillingRequestInfoRow
          label={t('billing.orders.invoice.fields.paymentMethod')}
          value={paymentMethod}
        />
        <BillingRequestInfoRow
          label={t(`${translationPrefix}.fields.amount`)}
          value={amount}
        />
      </div>

      {!isRefund && (
        <div className="mt-4 py-3">
          <p className="text-12 leading-5 text-[var(--confirm-title)]">
            {t('billing.orders.invoice.requiredInfo')}
          </p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-12 leading-5 text-[var(--confirm-desc)]">
            {INVOICE_REQUIRED_FIELDS.map((field) => (
              <li key={field}>{t(`billing.orders.invoice.fields.${field}`)}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  ) : null;

  return (
    <ConfirmDialog
      open={request !== null}
      restoreFocusTarget={restoreFocusTarget}
      onOpenChange={(open) => {
        if (open || isSending()) return;
        onClose();
      }}
      title={t(`${translationPrefix}.title`)}
      content={requestContent}
      maxWidth={460}
      confirmText={t(`${translationPrefix}.sendAction`)}
      cancelText={t('billing.actions.close')}
      autoFocusConfirm
      confirmIcon={<Mail className="h-3.5 w-3.5" strokeWidth={1.8} />}
      onConfirm={sendRequest}
    />
  );
}

function BillingRequestInfoRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)] gap-3 px-3.5 py-2.5 text-12">
      <span className="text-[var(--text-primary)]">{label}</span>
      <span
        className={cn(
          'min-w-0 break-all text-right text-[var(--text-primary)]',
          mono && 'font-mono text-11',
        )}
      >
        {value}
      </span>
    </div>
  );
}
function GrantAmount({ label, amount }: { label: string; amount: string }) {
  const { i18n } = useTranslation();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  return (
    <div className="min-w-0 text-left lg:text-right">
      <p className="truncate text-10 text-[var(--text-tertiary)]">{label}</p>
      <p className="mt-0.5 truncate text-11 font-medium tabular-nums text-[var(--text-primary)]">
        {formatMoney(amount, BILLING_CURRENCY, billingLocale)}
      </p>
    </div>
  );
}

function BillingOfferDialog({
  open,
  kind,
  offers,
  subscriptionProducts,
  selectedProductCode,
  loading,
  catalogError,
  selected,
  selectedPurchaseOptionId,
  customAmount,
  amountError,
  subscriptionPurchaseBlocked,
  currentSubscriptionOfferCode,
  subscriptionCancelAtPeriodEnd,
  subscriptionPeriodEndAt,
  canCheckout,
  onClose,
  onRetry,
  onSelectOffer,
  onSelectPurchaseOption,
  onCustomAmountChange,
  onSubmit,
  onTopup,
  subscriptionError = false,
}: {
  open: boolean;
  kind: PurchaseKind;
  offers: CatalogOfferEntry[];
  subscriptionProducts: SubscriptionProductEntry[];
  selectedProductCode: string | null;
  loading: boolean;
  catalogError: boolean;
  selected: CatalogOfferEntry | null;
  selectedPurchaseOptionId: string | null;
  customAmount: string;
  amountError: string | null;
  subscriptionPurchaseBlocked: boolean;
  currentSubscriptionOfferCode: string | null;
  subscriptionCancelAtPeriodEnd: boolean;
  subscriptionPeriodEndAt: string | null;
  canCheckout: boolean;
  onClose: () => void;
  onRetry: () => void;
  onSelectOffer: (offerCode: string) => void;
  onSelectPurchaseOption: (optionId: string) => void;
  onCustomAmountChange: (amount: string) => void;
  onSubmit: () => void;
  onTopup?: () => void;
  subscriptionError?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const formattedSubscriptionPeriodEndAt = formatBillingDate(
    subscriptionPeriodEndAt,
    billingLocale,
  );
  const title =
    kind === 'SUBSCRIPTION'
      ? t('billing.dialogs.subscription.title')
      : t('billing.dialogs.topup.title');
  const selectedSubscriptionProduct =
    kind === 'SUBSCRIPTION'
      ? (subscriptionProducts.find((product) => product.product.code === selectedProductCode) ??
        null)
      : null;
  const displayedOffers = selectedSubscriptionProduct?.offers ?? offers;
  const initialTopupOfferCode =
    kind === 'CREDIT_TOPUP'
      ? (displayedOffers.find(isCatalogOfferPurchasable)?.offer.code ?? null)
      : null;
  const selectedOfferCanChooseChannel =
    selected !== null &&
    isCatalogOfferPurchasable(selected) &&
    !(kind === 'SUBSCRIPTION' && selected.offer.code === currentSubscriptionOfferCode);
  const [choosingChannel, setChoosingChannel] = useState(false);
  useEffect(() => {
    if (!open) setChoosingChannel(false);
  }, [open]);
  const comparingPlans =
    kind === 'SUBSCRIPTION' && (!choosingChannel || !selected || subscriptionPurchaseBlocked);
  const selectedProductOffers =
    subscriptionProducts.find(({ product }) => product.code === selected?.product.code)?.offers ??
    [];
  const primaryFocusRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (choosingChannel && (!selected || !isCatalogOfferPurchasable(selected)))
      setChoosingChannel(false);
  }, [choosingChannel, selected]);
  useEffect(() => {
    if (open && !loading && !catalogError && !subscriptionError) {
      (primaryFocusRef.current ?? closeButtonRef.current)?.focus();
    }
  }, [choosingChannel, open, loading, catalogError, subscriptionError]);

  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          aria-describedby={undefined}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[min(720px,calc(100vh-48px))]',
            'w-[calc(100vw-48px)] -translate-x-1/2 -translate-y-1/2 flex-col',
            comparingPlans ? 'max-w-[1120px]' : 'max-w-[600px]',
            'overflow-hidden',
            'text-[var(--text-primary)] focus:outline-none',
          )}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (primaryFocusRef.current ?? closeButtonRef.current)?.focus();
          }}
        >
          <div
            className={cn(
              'flex items-center justify-between gap-4 py-4',
              comparingPlans ? 'px-6' : 'px-4',
            )}
          >
            <div className="flex min-w-0 items-center gap-2">
              {kind === 'SUBSCRIPTION' && !comparingPlans && (
                <button
                  type="button"
                  aria-label={t('billing.planChange.back')}
                  onClick={() => setChoosingChannel(false)}
                  className="grid size-8 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover-soft)] active:bg-[var(--surface-chip)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <ChevronLeft size={16} aria-hidden />
                </button>
              )}
              <Dialog.Title className="text-16 font-medium">
                {kind === 'SUBSCRIPTION' && !comparingPlans
                  ? t('billing.dialogs.subscription.confirmTitle')
                  : title}
              </Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <button
                ref={closeButtonRef}
                type="button"
                className="grid size-8 shrink-0 place-items-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover-soft)] hover:text-[var(--text-primary)]"
                aria-label={t('billing.actions.close')}
              >
                <X size={16} />
              </button>
            </Dialog.Close>
          </div>

          <div
            className={cn(
              'min-h-0 flex-1 overflow-y-auto border-t border-[var(--border-default)] py-4 [scrollbar-gutter:stable]',
              comparingPlans ? 'px-6' : 'px-4',
            )}
          >
            {loading ? (
              <CatalogSkeleton />
            ) : catalogError || subscriptionError ? (
              <StateCard
                icon={<RefreshCcw size={22} />}
                title={t(
                  subscriptionError
                    ? 'billing.settings.subscriptionCard.unavailable'
                    : 'billing.catalog.errorTitle',
                )}
                description={subscriptionError ? undefined : t('billing.catalog.errorDescription')}
                action={
                  <Button
                    variant="secondary"
                    size="lg"
                    ref={primaryFocusRef}
                    type="button"
                    onClick={onRetry}
                    className="mt-4"
                  >
                    {t('billing.actions.retry')}
                  </Button>
                }
              />
            ) : offers.length === 0 ? (
              <StateCard icon={<PackageOpen size={22} />} title={t('billing.catalog.emptyTitle')} />
            ) : (
              <>
                {comparingPlans && (
                  <PlanComparison
                    plans={subscriptionProducts.map(
                      ({ product, offers: productOffers, defaultOffer }) => ({
                        product,
                        purchasableOffers: productOffers
                          .filter(isCatalogOfferPurchasable)
                          .map((entry) => entry.offer),
                        defaultOfferCode: defaultOffer.offer.code,
                        offers: productOffers.map((entry) => {
                          const unavailable = catalogOfferUnavailableReason(entry);
                          const current = entry.offer.code === currentSubscriptionOfferCode;
                          return {
                            offer: entry.offer,
                            current,
                            actionRef:
                              product.code === selectedProductCode &&
                              !current &&
                              unavailable === null &&
                              !subscriptionPurchaseBlocked
                                ? primaryFocusRef
                                : undefined,
                            disabled: unavailable !== null || subscriptionPurchaseBlocked,
                            action: current
                              ? t('billing.catalog.currentPlan')
                              : unavailable
                                ? t(`billing.catalog.unavailableReasons.${unavailable}`)
                                : t('billing.comparison.select', { name: product.name }),
                            onSelect: () => {
                              if (unavailable !== null || subscriptionPurchaseBlocked || current)
                                return;
                              onSelectOffer(entry.offer.code);
                              setChoosingChannel(true);
                            },
                          };
                        }),
                      }),
                    )}
                    freeAction={t('billing.comparison.topup')}
                    onViewModels={onClose}
                    onFreeAction={() => onTopup?.()}
                  />
                )}
                {kind === 'SUBSCRIPTION' && !comparingPlans && selected && (
                  <div className="space-y-1" aria-live="polite">
                    <p className="break-words text-14 font-medium">{selected.product.name}</p>
                    {selected.offer.creditAmount !== null && (
                      <p className="text-13">
                        {t(
                          selected.offer.interval
                            ? `billing.comparison.credits.${selected.offer.interval}`
                            : 'billing.credits',
                          {
                            amount: formatMoney(
                              selected.offer.creditAmount,
                              selected.offer.currency,
                              billingLocale,
                            ),
                          },
                        )}
                      </p>
                    )}
                    {selected.offer.rolloverCap !== null && (
                      <p
                        className={cn(
                          'text-12 text-[var(--text-secondary)]',
                          selected.offer.interval === 'MONTH' && 'whitespace-pre-line',
                        )}
                      >
                        {t(
                          selected.offer.interval === 'MONTH'
                            ? 'billing.comparison.rolloverMonthly'
                            : 'billing.comparison.rollover',
                          {
                            amount: formatMoney(
                              selected.offer.rolloverCap,
                              selected.offer.currency,
                              billingLocale,
                            ),
                            period: t(
                              `billing.comparison.nextPeriod.${selected.offer.interval ?? 'OTHER'}`,
                            ),
                          },
                        )}
                      </p>
                    )}
                  </div>
                )}

                <div className={kind === 'SUBSCRIPTION' ? 'mt-4' : undefined}>
                  {kind !== 'SUBSCRIPTION' && (
                    <div className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--border-default)]">
                      {displayedOffers.map((entry) => {
                        const { product, offer } = entry;
                        const active = selected?.offer.code === offer.code;
                        const unavailableReason = catalogOfferUnavailableReason(entry);
                        const currentPlan = false;
                        return (
                          <button
                            key={offer.code}
                            ref={offer.code === initialTopupOfferCode ? primaryFocusRef : undefined}
                            type="button"
                            onClick={() => onSelectOffer(offer.code)}
                            disabled={currentPlan || unavailableReason !== null}
                            aria-pressed={active}
                            aria-current={currentPlan ? 'true' : undefined}
                            className={cn(
                              'flex min-h-[52px] w-full items-center justify-between gap-4 px-4 py-3',
                              'text-left transition-colors',
                              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset',
                              'focus-visible:ring-[var(--focus-ring)]',
                              'disabled:cursor-not-allowed disabled:hover:bg-transparent',
                              currentPlan
                                ? 'bg-[var(--surface-chip)]'
                                : unavailableReason
                                  ? 'bg-[var(--surface-elevated)] opacity-55'
                                  : active
                                    ? 'bg-[var(--surface-hover-soft)]'
                                    : 'bg-[var(--surface-elevated)] enabled:hover:bg-[var(--surface-hover-soft)]',
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div
                                className={cn(
                                  'grid items-center gap-2',
                                  currentPlan || unavailableReason
                                    ? 'grid-cols-[6rem_minmax(0,1fr)]'
                                    : 'grid-cols-[minmax(0,1fr)]',
                                )}
                              >
                                <p className="truncate text-13 font-medium text-[var(--text-primary)]">
                                  {product.name}
                                </p>
                                {(currentPlan || unavailableReason) && (
                                  <div className="min-w-0">
                                    {currentPlan && (
                                      <Badge size="xs" className="bg-[var(--surface)]">
                                        {t('billing.catalog.currentPlan')}
                                      </Badge>
                                    )}
                                    {unavailableReason && (
                                      <Badge size="xs">
                                        {t(
                                          `billing.catalog.unavailableReasons.${unavailableReason}`,
                                        )}
                                      </Badge>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-3">
                              <div className="text-right">
                                <p className="text-12 font-medium tabular-nums text-[var(--text-primary)]">
                                  {offer.amount
                                    ? formatMoney(offer.amount, offer.currency, billingLocale)
                                    : t('billing.amount.custom')}
                                  {offer.interval && (
                                    <span className="ml-1 text-11 font-normal text-[var(--text-tertiary)]">
                                      / {t(`billing.intervals.${offer.interval}`)}
                                    </span>
                                  )}
                                </p>
                                {offer.creditAmount && (
                                  <p className="mt-0.5 text-11 text-[var(--text-tertiary)]">
                                    {t('billing.credits', {
                                      amount: formatMoney(
                                        offer.creditAmount,
                                        offer.currency,
                                        billingLocale,
                                      ),
                                    })}
                                  </p>
                                )}
                              </div>
                              {!currentPlan && unavailableReason === null && (
                                <SelectionMark active={active} />
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {selectedOfferCanChooseChannel && !comparingPlans && (
                    <div className="mt-5">
                      <h3 className="text-13 font-medium text-[var(--text-primary)]">
                        {t('billing.steps.channel.title')}
                      </h3>
                      <div className="mt-3 divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--border-default)]">
                        {kind === 'SUBSCRIPTION'
                          ? selectedProductOffers.map((entry) => {
                              const unavailable = catalogOfferUnavailableReason(entry);
                              const current = entry.offer.code === currentSubscriptionOfferCode;
                              const disabled = unavailable !== null || current;
                              const detail = current
                                ? t('billing.catalog.currentPlan')
                                : unavailable
                                  ? t(`billing.catalog.unavailableReasons.${unavailable}`)
                                  : entry.offer.name?.trim();
                              const price =
                                entry.offer.amount !== null
                                  ? formatMoney(
                                      entry.offer.amount,
                                      entry.offer.currency,
                                      billingLocale,
                                    )
                                  : '—';
                              const period = entry.offer.interval
                                ? ` / ${t(`billing.intervals.${entry.offer.interval}`)}`
                                : '';
                              if (entry.purchaseOptions.length === 0) {
                                return (
                                  <div
                                    key={entry.offer.code}
                                    className="flex items-center justify-between gap-3 px-4 py-3 text-12 text-[var(--text-secondary)]"
                                  >
                                    <span>
                                      {entry.offer.name?.trim() || entry.product.name} · {detail}
                                    </span>
                                    <span className="shrink-0 tabular-nums">
                                      {price}
                                      {period}
                                    </span>
                                  </div>
                                );
                              }
                              return entry.purchaseOptions.map((option) => (
                                <PaymentOptionRow
                                  key={`${entry.offer.code}:${option.id}`}
                                  option={option}
                                  price={`${price}${period}`}
                                  detail={detail}
                                  disabled={disabled}
                                  active={
                                    selected?.offer.code === entry.offer.code &&
                                    selectedPurchaseOptionId === option.id
                                  }
                                  onSelect={() => {
                                    if (disabled) return;
                                    onSelectOffer(entry.offer.code);
                                    onSelectPurchaseOption(option.id);
                                  }}
                                />
                              ));
                            })
                          : selected!.purchaseOptions.map((option) => (
                              <PaymentOptionRow
                                key={option.id}
                                option={option}
                                active={selectedPurchaseOptionId === option.id}
                                onSelect={() => onSelectPurchaseOption(option.id)}
                              />
                            ))}
                      </div>

                      {kind === 'CREDIT_TOPUP' && isCustomTopup(selected!.offer) && (
                        <label className="mt-5 block">
                          <span className="text-13 font-medium text-[var(--text-primary)]">
                            {t('billing.amount.label')}
                          </span>
                          <div className="mt-2 flex h-10 items-center rounded-full border border-[var(--border-default)] bg-[var(--surface)] px-4 focus-within:border-[var(--text-primary)]">
                            <span className="mr-2 text-13 text-[var(--text-tertiary)]">
                              {selected!.offer.currency.toUpperCase()}
                            </span>
                            <input
                              value={customAmount}
                              onChange={(event) => onCustomAmountChange(event.target.value)}
                              inputMode="decimal"
                              placeholder={t('billing.amount.placeholder')}
                              className="min-w-0 flex-1 bg-transparent text-13 outline-none placeholder:text-[var(--text-placeholder)]"
                            />
                          </div>
                          <p
                            className={cn(
                              'mt-2 text-11',
                              amountError
                                ? 'text-[var(--text-primary)]'
                                : 'text-[var(--text-tertiary)]',
                            )}
                          >
                            {amountError ??
                              t('billing.amount.rangeHint', {
                                min: formatMoney(
                                  selected!.offer.minAmount!,
                                  selected!.offer.currency,
                                  billingLocale,
                                ),
                                max: formatMoney(
                                  selected!.offer.maxAmount!,
                                  selected!.offer.currency,
                                  billingLocale,
                                ),
                              })}
                          </p>
                        </label>
                      )}
                    </div>
                  )}

                  {kind === 'SUBSCRIPTION' && selected && subscriptionPurchaseBlocked && (
                    <p className="mt-4 text-12 leading-5 text-[var(--text-secondary)]">
                      {subscriptionCancelAtPeriodEnd && formattedSubscriptionPeriodEndAt
                        ? t('billing.currentSubscription.purchaseBlockedUntilPeriodEnd', {
                            date: formattedSubscriptionPeriodEndAt,
                          })
                        : t('billing.currentSubscription.purchaseBlocked')}
                    </p>
                  )}
                </div>
              </>
            )}
          </div>

          {!comparingPlans && (
            <div className="flex justify-end border-t border-[var(--border-default)] p-4">
              <Button
                variant="cta"
                size="lg"
                ref={primaryFocusRef}
                onClick={onSubmit}
                disabled={loading || catalogError || subscriptionError || !canCheckout}
                className="max-w-full gap-1.5"
              >
                <span>{t('billing.actions.pay')}</span>
                {kind === 'SUBSCRIPTION' &&
                  selected?.offer.amount !== null &&
                  selected?.offer.amount !== undefined && (
                    <span className="tabular-nums">
                      {formatMoney(selected.offer.amount, selected.offer.currency, billingLocale)}
                    </span>
                  )}
              </Button>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function CatalogSkeleton() {
  return (
    <div
      className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--border-default)]"
      aria-hidden
    >
      {[0, 1, 2].map((item) => (
        <div
          key={item}
          className="h-[52px] animate-pulse bg-[var(--surface-chip)] motion-reduce:animate-none"
        />
      ))}
    </div>
  );
}

function StateCard({
  icon,
  title,
  description,
  action,
}: {
  icon: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-[184px] flex-col items-center justify-center rounded-xl border border-[var(--border-default)] px-6 text-center">
      <div className="grid size-11 place-items-center rounded-full bg-[var(--surface-chip)]">
        {icon}
      </div>
      <p className="mt-4 text-sm font-medium">{title}</p>
      {description && <p className="mt-1 text-12 text-[var(--text-secondary)]">{description}</p>}
      {action}
    </div>
  );
}

function PaymentOptionRow({
  option,
  active,
  onSelect,
  price,
  detail,
  disabled = false,
}: {
  option: SupportedPurchaseOption;
  active: boolean;
  onSelect: () => void;
  price?: string;
  detail?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const Icon = {
    alipay: AlipayIcon,
    stripe: option.paymentAction === 'QR_CODE' ? CircleDollarSign : CreditCard,
    wechat_pay: WechatPayIcon,
  }[option.provider];
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      aria-pressed={active}
      className={cn(
        'flex w-full items-center gap-3 px-4 py-3 text-left transition-colors disabled:opacity-60 disabled:cursor-not-allowed enabled:active:bg-[var(--surface-chip)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset',
        'focus-visible:ring-[var(--focus-ring)]',
        active
          ? 'bg-[var(--surface-hover-soft)]'
          : 'bg-[var(--surface-elevated)] enabled:hover:bg-[var(--surface-hover-soft)]',
      )}
    >
      <Icon className="size-4 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <p className="break-words text-13 font-medium text-[var(--text-primary)]">
            {providerLabel(option.provider, t)}
          </p>
          <p className="text-12 text-[var(--text-secondary)]">
            {option.paymentAction === 'QR_CODE'
              ? t('billing.paymentActions.QR_CODE')
              : t('billing.paymentActions.REDIRECT')}
          </p>
        </div>
        {detail && (
          <p className="mt-1 break-words text-12 text-[var(--text-secondary)]">{detail}</p>
        )}
      </div>
      {price && <span className="shrink-0 text-13 font-medium tabular-nums">{price}</span>}
      <SelectionMark active={active} />
    </button>
  );
}

function SelectionMark({ active }: { active: boolean }) {
  return (
    <span
      className={cn(
        'grid size-5 shrink-0 place-items-center rounded-full border',
        active
          ? 'border-[var(--text-primary)] bg-[var(--text-primary)] text-[var(--surface)]'
          : 'border-[var(--border-default)]',
      )}
    >
      {active && <Check size={12} strokeWidth={2.5} />}
    </span>
  );
}

function providerLabel(
  provider: SupportedBillingProvider,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  return t(`billing.providers.${provider}`);
}

import type {
  GiftCard,
  GiftCardCredit,
  GiftCardFaceStyle,
  GiftCardFailure,
  GiftCardStatus,
} from '@cindy/maker-shared/gift-card';

import type { ModelAccessBalance, ModelAccessCreditUsage } from './modelAccess';

export const BILLING_SUPPORT_EMAIL = 'xd-billing@xd.com';
export const BILLING_FEEDBACK_EMAIL = 'feedback@cindy.app';

export function isAllowedBillingMailto(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    const recipient = decodeURIComponent(parsed.pathname).toLowerCase();
    const queryKeys = [...parsed.searchParams.keys()];
    const hasDuplicateQueryKey = new Set(queryKeys).size !== queryKeys.length;
    const subject = parsed.searchParams.get('subject');
    const hasSubjectControlCharacter =
      subject !== null && /[\u0000-\u001f\u007f-\u009f]/u.test(subject);
    return (
      parsed.protocol === 'mailto:' &&
      (recipient === BILLING_SUPPORT_EMAIL || recipient === BILLING_FEEDBACK_EMAIL) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.host &&
      !parsed.hash &&
      !hasDuplicateQueryKey &&
      !hasSubjectControlCharacter &&
      queryKeys.every((key) => key === 'subject' || key === 'body')
    );
  } catch {
    return false;
  }
}

export function isAllowedBillingMailtoRequest(
  value: unknown,
  isTrustedSender: boolean,
): value is string {
  return isTrustedSender && isAllowedBillingMailto(value);
}

export const BILLING_INVOKE = {
  GET_BALANCE: 'billing:get-balance',
  GET_CREDIT_USAGE: 'billing:get-credit-usage',
  GET_CATALOG: 'billing:get-catalog',
  LIST_ORDERS: 'billing:list-orders',
  LIST_PAYMENT_HISTORY: 'billing:list-payment-history',
  GET_ORDER: 'billing:get-order',
  CREATE_TOPUP: 'billing:create-topup',
  REFRESH_TOPUP: 'billing:refresh-topup',
  CANCEL_TOPUP: 'billing:cancel-topup',
  RETRY_TOPUP: 'billing:retry-topup',
  CREATE_SUBSCRIPTION: 'billing:create-subscription',
  GET_CURRENT_SUBSCRIPTION: 'billing:get-current-subscription',
  CANCEL_CURRENT_SUBSCRIPTION: 'billing:cancel-current-subscription',
  RESUME_CURRENT_SUBSCRIPTION: 'billing:resume-current-subscription',
  REFRESH_SUBSCRIPTION_PURCHASE: 'billing:refresh-subscription-purchase',
  QUOTE_PLAN_CHANGE: 'billing:quote-plan-change',
  CONFIRM_PLAN_CHANGE: 'billing:confirm-plan-change',
  REFRESH_PLAN_CHANGE: 'billing:refresh-plan-change',
  CANCEL_PLAN_CHANGE: 'billing:cancel-plan-change',
  OPEN_SUBSCRIPTION_PORTAL: 'billing:open-subscription-portal',
  OPEN_PAYMENT_REDIRECT: 'billing:open-payment-redirect',
  PREVIEW_GIFT_CARD: 'billing:preview-gift-card',
  REDEEM_GIFT_CARD: 'billing:redeem-gift-card',
  GET_GIFT_CARD_PURCHASE_POLICY: 'billing:get-gift-card-purchase-policy',
  CREATE_GIFT_CARD_ORDER: 'billing:create-gift-card-order',
  LIST_PURCHASED_GIFT_CARDS: 'billing:list-purchased-gift-cards',
  REVEAL_PURCHASED_GIFT_CARD: 'billing:reveal-purchased-gift-card',
  SEND_PURCHASED_GIFT_CARD_EMAIL: 'billing:send-purchased-gift-card-email',
  CREATE_REFUND_REQUEST: 'billing:create-refund-request',
  CANCEL_REFUND_REQUEST: 'billing:cancel-refund-request',
  CREATE_TAX_INVOICE: 'billing:create-tax-invoice',
  CANCEL_TAX_INVOICE: 'billing:cancel-tax-invoice',
} as const;

export type BillingGiftCardStatus = GiftCardStatus;
export type BillingGiftCard = GiftCard;
export type BillingGiftCardCredit = GiftCardCredit;
export type BillingGiftCardFailure = GiftCardFailure;
export type BillingGiftCardFaceStyle = GiftCardFaceStyle;

export type BillingGiftCardPreviewResult =
  { ok: true; card: BillingGiftCard } | { ok: false; reason: BillingGiftCardFailure };

export type BillingGiftCardRedeemResult =
  | { ok: true; card: BillingGiftCard; credit: BillingGiftCardCredit }
  | { ok: false; reason: BillingGiftCardFailure };

export type BillingPaymentAction =
  | { type: 'QR_CODE'; value: string; expiresAt: string }
  | { type: 'REDIRECT'; url: string; expiresAt: string };

export type BillingSubscriptionPortalResult =
  { success: true } | { success: false; timedOut?: true };

export type BillingFulfillmentStatus = 'NOT_STARTED' | 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type BillingPurchaseOption = {
  id: string;
  provider: string;
  capability: 'ONE_TIME_PAYMENT' | 'MERCHANT_INITIATED_MANDATE' | 'PROVIDER_MANAGED_SUBSCRIPTION';
  paymentAction: BillingPaymentAction['type'];
};

export type BillingCatalogOfferSalesState = 'COMING_SOON' | 'AVAILABLE';
export type BillingCatalogOfferUnavailableReason =
  'OFFER_COMING_SOON' | 'NO_AVAILABLE_PAYMENT_CHANNEL';

export type BillingCatalogOffer = {
  code: string;
  name?: string;
  salesState?: BillingCatalogOfferSalesState;
  purchasable?: boolean;
  unavailableReason?: BillingCatalogOfferUnavailableReason | null;
  interval: 'MONTH' | 'YEAR' | null;
  currency: string;
  amount: string | null;
  minAmount: string | null;
  maxAmount: string | null;
  creditAmount: string | null;
  rolloverCap: string | null;
  purchaseOptions: BillingPurchaseOption[];
};

export type BillingProductKind = 'CREDIT_TOPUP' | 'SUBSCRIPTION' | 'GIFT_CARD';

export type BillingCatalogProduct = {
  code: string;
  name: string;
  kind: BillingProductKind;
  level: number | null;
  sortOrder: number;
  offers: BillingCatalogOffer[];
};

export type BillingCatalog = {
  products: BillingCatalogProduct[];
};

export type BillingPaymentOrderStatus =
  'CREATED' | 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED' | 'EXPIRED';

export type BillingPaymentOrder = {
  orderId: string;
  productCode: string;
  offerCode: string;
  amount: string;
  currency: string;
  status: BillingPaymentOrderStatus;
  paymentAction: BillingPaymentAction | null;
  productKind?: 'CREDIT_TOPUP' | 'GIFT_CARD';
  quantity?: number;
  fulfillmentStatus?: BillingFulfillmentStatus;
  createdAt: string;
  updatedAt: string;
};

export type BillingSubscriptionStatus =
  | 'INCOMPLETE'
  | 'INCOMPLETE_EXPIRED'
  | 'TRIALING'
  | 'ACTIVE'
  | 'PAST_DUE'
  | 'UNPAID'
  | 'CANCELED'
  | 'PAUSED';

export const BILLING_SUBSCRIPTION_PURCHASE_BLOCKING_STATUSES: readonly BillingSubscriptionStatus[] =
  ['TRIALING', 'ACTIVE', 'PAST_DUE', 'UNPAID', 'PAUSED'];

export type BillingPlanChangeType = 'UPGRADE' | 'DOWNGRADE';

export type BillingPlanChangeStatus =
  | 'QUOTED'
  | 'PENDING_PROVIDER'
  | 'AWAITING_PAYMENT'
  | 'SCHEDULED'
  | 'APPLIED'
  | 'CANCELED'
  | 'FAILED'
  | 'EXPIRED';

export type BillingPlanChange = {
  planChangeId: string;
  changeType: BillingPlanChangeType;
  status: BillingPlanChangeStatus;
  quotedAmountMinor: number | null;
  quotedCurrency: string | null;
  quoteExpiresAt: string | null;
  effectiveAt: string;
  paymentAction: BillingPaymentAction | null;
};

export type BillingPlanChangeTargetPlan = {
  product: { code: string; level: number };
  offer: { code: string; interval: 'MONTH' | 'YEAR' };
  terms: { amount: string; currency: string; creditAmount: string };
};

export type BillingPendingPlanChange = BillingPlanChange & {
  targetPlan: BillingPlanChangeTargetPlan | null;
};

export type BillingSubscription = {
  subscriptionId: string;
  status: BillingSubscriptionStatus;
  provider?: string;
  entitlementStatus?: BillingFulfillmentStatus;
  currentPeriodStartAt: string | null;
  currentPeriodEndAt: string | null;
  entitlementValidUntil: string | null;
  cancelAtPeriodEnd: boolean;
  resumable?: boolean;
  effectivePlan: {
    version: 1;
    product: {
      code: string;
      kind: 'SUBSCRIPTION';
      level: number;
    };
    offer: {
      code: string;
      interval: 'MONTH' | 'YEAR';
    };
    terms: {
      amount: string;
      currency: string;
      creditAmount: string;
      rolloverCap: string;
    };
    capturedAt: string;
  } | null;
  purchaseAttemptId: string | null;
  paymentAction: BillingPaymentAction | null;
  pendingPlanChange?: BillingPendingPlanChange | null;
};

export type BillingOrderList = {
  orders: BillingPaymentOrder[];
  nextCursor: string | null;
};

export type BillingTaxInvoiceStatus =
  | 'REQUESTED'
  | 'SENT'
  | 'ISSUED'
  | 'VOID_REQUESTED'
  | 'VOIDED'
  | 'REJECTED'
  | 'CANCELED';

export type BillingTaxInvoiceTitleType = 'personal' | 'company';

export type BillingTaxInvoice = {
  id: string;
  sourceType: 'CREDIT_TOPUP' | 'SUBSCRIPTION_INVOICE' | 'GIFT_CARD';
  sourceId: string;
  status: BillingTaxInvoiceStatus;
  titleType: BillingTaxInvoiceTitleType;
  title: string;
  deliveryEmail: string | null;
  amount: string;
  currency: string;
  invoiceNumber: string | null;
  issuedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export const BILLING_CNY_TAX_ID_PATTERN = /^[0-9A-Z]{15,20}$/i;
export const BILLING_MAX_INVOICE_TAX_ID_LENGTH = 64;
export const BILLING_MAX_INVOICE_COMPANY_ADDRESS_LENGTH = 1000;

export function cleanBillingInvoiceField(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

export type CreateBillingTaxInvoiceRequest = {
  sourceType: 'CREDIT_TOPUP' | 'SUBSCRIPTION_INVOICE' | 'GIFT_CARD';
  sourceId: string;
  titleType: BillingTaxInvoiceTitleType;
  title: string;
  taxId?: string | null;
  deliveryEmail: string;
  contactName?: string | null;
  contactPhone?: string | null;
  extra?: { companyAddress: string };
};

export type BillingCreateTaxInvoiceResult =
  | { ok: true; invoice: BillingTaxInvoice }
  | { ok: false; reason: 'INVALID_PARAMS' | 'NOT_AVAILABLE' | 'UNSUPPORTED' };

export type BillingCancelTaxInvoiceResult =
  | { ok: true; invoice: BillingTaxInvoice }
  | { ok: false; reason: 'NOT_ALLOWED' | 'NOT_FOUND' | 'CHANGED' };

export type BillingPaymentHistoryRecord = {
  recordId: string;
  sourceType: 'CREDIT_TOPUP' | 'SUBSCRIPTION_INVOICE' | 'GIFT_CARD';
  quantity: number;
  sourceId: string;
  subscriptionId: string | null;
  productName: string | null;
  billingReason: string | null;
  amountPaidMinor: number | null;
  amount: string | null;
  currency: string;
  provider: string | null;
  providerTransactionId: string | null;
  paidAt: string | null;
  createdAt: string;
  periodStartAt: string | null;
  periodEndAt: string | null;
  refundSummary: {
    status: 'UNREFUNDED' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | null;
    refundedMinor: number;
    refundedAmount: string;
  };
  refundRequest?: BillingRefundRequest | null;
  taxInvoice?: BillingTaxInvoice | null;
};

export type BillingRefundRequestStatus =
  | 'SUBMITTED'
  | 'WAITING_INVOICE_VOID'
  | 'REFUNDING'
  | 'REFUNDED'
  | 'REJECTED'
  | 'ESCALATED'
  | 'CANCELED';

export type BillingRefundRequest = {
  id: string;
  status: BillingRefundRequestStatus;
  reason: string;
  message: string | null;
  refundedAmount: string | null;
  createdAt: string;
  updatedAt: string;
};

export const CANCELABLE_REFUND_REQUEST_STATUSES: readonly BillingRefundRequestStatus[] = [
  'SUBMITTED',
  'WAITING_INVOICE_VOID',
  'ESCALATED',
];

export const MAX_REFUND_REASON_LENGTH = 1000;

export type BillingCreateRefundRequestResult =
  | { ok: true; request: BillingRefundRequest }
  | { ok: false; reason: 'UNSUPPORTED' | 'NOT_AVAILABLE' };

export type BillingCancelRefundRequestResult =
  | { ok: true; request: BillingRefundRequest }
  | { ok: false; reason: 'NOT_AVAILABLE' };

export type BillingPaymentHistory = {
  records: BillingPaymentHistoryRecord[];
  nextCursor: string | null;
  taxInvoiceSupported?: boolean;
};

export type BillingCurrentSubscription = {
  subscription: BillingSubscription | null;
};

export type CreateBillingTopupRequest = {
  offerCode: string;
  amount?: string;
  purchaseOptionId: string;
};

export type CreateBillingGiftCardOrderRequest = {
  offerCode: string;
  amount?: string;
  quantity: number;
  faceCode: string;
  senderName: string;
  message: string | null;
  purchaseOptionId: string;
};

export type BillingGiftCardPurchasePolicy = {
  currency: string;
  dailyLimit: number;
  windowHours: number;
  remaining: number;
  maxQuantityPerOrder: number;
  maxOrderAmount: string | null;
  minFaceValue: string | null;
  maxFaceValue: string | null;
  faces: string[];
  faceCatalog: BillingGiftCardFaceStyle[];
  maxSenderNameLength: number;
  maxMessageLength: number;
  emailCooldownSeconds: number | null;
};

export type BillingPurchasedGiftCardStatus =
  'UNCLAIMED' | 'CLAIMED' | 'REDEEMED_BY_YOU' | 'REFUNDED' | 'ON_HOLD';

export type BillingPurchasedGiftCard = {
  cardId: string;
  orderId: string;
  faceCode: string;
  face: BillingGiftCardFaceStyle | null;
  amount: string;
  currency: string;
  senderName: string;
  message: string | null;
  codeTail: string;
  status: BillingPurchasedGiftCardStatus;
  claimedAt: string | null;
  claimedByName: string | null;
  purchasedAt: string;
  email: BillingPurchasedGiftCardEmail | null;
};

export type BillingPurchasedGiftCardEmail = {
  recipient: string;
  status: 'PENDING' | 'SENDING' | 'SENT' | 'FAILED';
  updatedAt: string;
  nextAvailableAt: string;
};

export type BillingSendGiftCardEmailResult =
  | { ok: true; card: BillingPurchasedGiftCard }
  | { ok: false; reason: 'INVALID_EMAIL' | 'NOT_AVAILABLE' }
  | { ok: false; reason: 'COOLDOWN'; retryAt: number | null };

export type BillingPurchasedGiftCardList = {
  cards: BillingPurchasedGiftCard[];
  nextCursor: string | null;
  emailSupported: boolean;
};

export type BillingPurchasedGiftCardCode = {
  code: string;
  claimUrl: string | null;
};

export type CreateBillingSubscriptionRequest = {
  offerCode: string;
  purchaseOptionId: string;
};

export interface BillingRendererApi {
  getBalance: () => Promise<ModelAccessBalance>;
  getCreditUsage: () => Promise<ModelAccessCreditUsage>;
  getCatalog: () => Promise<BillingCatalog>;
  listOrders: (payload: { limit: number }) => Promise<BillingOrderList>;
  listPaymentHistory: (payload: { limit: number; cursor?: string }) => Promise<BillingPaymentHistory>;
  getOrder: (payload: { orderId: string }) => Promise<BillingPaymentOrder>;
  createTopup: (payload: {
    request: CreateBillingTopupRequest;
    idempotencyKey: string;
  }) => Promise<BillingPaymentOrder>;
  refreshTopup: (payload: { orderId: string }) => Promise<BillingPaymentOrder>;
  cancelTopup: (payload: { orderId: string }) => Promise<BillingPaymentOrder>;
  retryTopup: (payload: {
    orderId: string;
    idempotencyKey: string;
  }) => Promise<BillingPaymentOrder>;
  createSubscription: (payload: {
    request: CreateBillingSubscriptionRequest;
    idempotencyKey: string;
  }) => Promise<BillingSubscription>;
  getCurrentSubscription: () => Promise<BillingCurrentSubscription>;
  cancelCurrentSubscription: () => Promise<BillingSubscription>;
  resumeCurrentSubscription: () => Promise<BillingSubscription>;
  refreshSubscriptionPurchase: (payload: {
    purchaseAttemptId: string;
  }) => Promise<BillingSubscription>;
  quotePlanChange: (payload: {
    targetOfferCode: string;
    idempotencyKey: string;
  }) => Promise<BillingPlanChange>;
  confirmPlanChange: (payload: { planChangeId: string }) => Promise<BillingPlanChange>;
  refreshPlanChange: (payload: { planChangeId: string }) => Promise<BillingPlanChange>;
  cancelPlanChange: (payload: { planChangeId: string }) => Promise<BillingPlanChange>;
  openSubscriptionPortal: () => Promise<BillingSubscriptionPortalResult>;
  openPaymentRedirect: (payload: { url: string }) => Promise<{ success: boolean }>;
  previewGiftCard: (payload: { code: string }) => Promise<BillingGiftCardPreviewResult>;
  redeemGiftCard: (payload: { code: string }) => Promise<BillingGiftCardRedeemResult>;
  getGiftCardPurchasePolicy: () => Promise<BillingGiftCardPurchasePolicy>;
  createGiftCardOrder: (payload: {
    request: CreateBillingGiftCardOrderRequest;
    idempotencyKey: string;
  }) => Promise<BillingPaymentOrder>;
  listPurchasedGiftCards: (payload: {
    limit: number;
    cursor?: string;
  }) => Promise<BillingPurchasedGiftCardList>;
  revealPurchasedGiftCard: (payload: {
    cardId: string;
    faceCode: string;
  }) => Promise<BillingPurchasedGiftCardCode>;
  sendPurchasedGiftCardEmail: (payload: {
    cardId: string;
    email: string;
  }) => Promise<BillingSendGiftCardEmailResult>;
  createRefundRequest: (payload: {
    sourceType: BillingPaymentHistoryRecord['sourceType'];
    sourceId: string;
    reason: string;
  }) => Promise<BillingCreateRefundRequestResult>;
  cancelRefundRequest: (payload: { requestId: string }) => Promise<BillingCancelRefundRequestResult>;
  createTaxInvoice: (
    payload: CreateBillingTaxInvoiceRequest,
  ) => Promise<BillingCreateTaxInvoiceResult>;
  cancelTaxInvoice: (payload: { invoiceId: string }) => Promise<BillingCancelTaxInvoiceResult>;
}

import type {
  BillingCancelRefundRequestResult,
  BillingCancelTaxInvoiceResult,
  BillingCatalog,
  BillingCreateRefundRequestResult,
  BillingCreateTaxInvoiceResult,
  BillingCurrentSubscription,
  BillingGiftCardPurchasePolicy,
  BillingGiftCardPreviewResult,
  BillingGiftCardRedeemResult,
  BillingOrderList,
  BillingPaymentHistory,
  BillingPaymentHistoryRecord,
  BillingPaymentOrder,
  BillingPlanChange,
  BillingPurchasedGiftCardCode,
  BillingSendGiftCardEmailResult,
  BillingPurchasedGiftCardList,
  BillingSubscriptionPortalResult,
  BillingSubscription,
  CreateBillingGiftCardOrderRequest,
  CreateBillingSubscriptionRequest,
  CreateBillingTaxInvoiceRequest,
  CreateBillingTopupRequest,
} from '../../../shared/billing';
import type { ModelAccessBalance, ModelAccessCreditUsage } from '../../../shared/modelAccess';

export const billingApi = {
  getBalance(): Promise<ModelAccessBalance> {
    return window.electronAPI.billing.getBalance();
  },
  getCreditUsage(): Promise<ModelAccessCreditUsage> {
    return window.electronAPI.billing.getCreditUsage();
  },
  getCatalog(): Promise<BillingCatalog> {
    return window.electronAPI.billing.getCatalog();
  },
  listOrders(limit = 20): Promise<BillingOrderList> {
    return window.electronAPI.billing.listOrders({ limit });
  },
  listPaymentHistory(limit = 10, cursor?: string): Promise<BillingPaymentHistory> {
    return window.electronAPI.billing.listPaymentHistory({ limit, ...(cursor ? { cursor } : {}) });
  },
  createRefundRequest(
    source: Pick<BillingPaymentHistoryRecord, 'sourceType' | 'sourceId'>,
    reason: string,
  ): Promise<BillingCreateRefundRequestResult> {
    return window.electronAPI.billing.createRefundRequest({
      sourceType: source.sourceType,
      sourceId: source.sourceId,
      reason,
    });
  },
  cancelRefundRequest(requestId: string): Promise<BillingCancelRefundRequestResult> {
    return window.electronAPI.billing.cancelRefundRequest({ requestId });
  },
  getOrder(orderId: string): Promise<BillingPaymentOrder> {
    return window.electronAPI.billing.getOrder({ orderId });
  },
  createTopup(
    request: CreateBillingTopupRequest,
    idempotencyKey: string,
  ): Promise<BillingPaymentOrder> {
    return window.electronAPI.billing.createTopup({ request, idempotencyKey });
  },
  refreshTopup(orderId: string): Promise<BillingPaymentOrder> {
    return window.electronAPI.billing.refreshTopup({ orderId });
  },
  cancelTopup(orderId: string): Promise<BillingPaymentOrder> {
    return window.electronAPI.billing.cancelTopup({ orderId });
  },
  retryTopup(orderId: string, idempotencyKey: string): Promise<BillingPaymentOrder> {
    return window.electronAPI.billing.retryTopup({ orderId, idempotencyKey });
  },
  createSubscription(
    request: CreateBillingSubscriptionRequest,
    idempotencyKey: string,
  ): Promise<BillingSubscription> {
    return window.electronAPI.billing.createSubscription({ request, idempotencyKey });
  },
  getCurrentSubscription(): Promise<BillingCurrentSubscription> {
    return window.electronAPI.billing.getCurrentSubscription();
  },
  cancelCurrentSubscription(): Promise<BillingSubscription> {
    return window.electronAPI.billing.cancelCurrentSubscription();
  },
  resumeCurrentSubscription(): Promise<BillingSubscription> {
    return window.electronAPI.billing.resumeCurrentSubscription();
  },
  refreshSubscriptionPurchase(purchaseAttemptId: string): Promise<BillingSubscription> {
    return window.electronAPI.billing.refreshSubscriptionPurchase({ purchaseAttemptId });
  },
  quotePlanChange(targetOfferCode: string, idempotencyKey: string): Promise<BillingPlanChange> {
    return window.electronAPI.billing.quotePlanChange({ targetOfferCode, idempotencyKey });
  },
  confirmPlanChange(planChangeId: string): Promise<BillingPlanChange> {
    return window.electronAPI.billing.confirmPlanChange({ planChangeId });
  },
  refreshPlanChange(planChangeId: string): Promise<BillingPlanChange> {
    return window.electronAPI.billing.refreshPlanChange({ planChangeId });
  },
  cancelPlanChange(planChangeId: string): Promise<BillingPlanChange> {
    return window.electronAPI.billing.cancelPlanChange({ planChangeId });
  },
  openSubscriptionPortal(): Promise<BillingSubscriptionPortalResult> {
    return window.electronAPI.billing.openSubscriptionPortal();
  },
  openPaymentRedirect(url: string): Promise<{ success: boolean }> {
    return window.electronAPI.billing.openPaymentRedirect({ url });
  },
  previewGiftCard(code: string): Promise<BillingGiftCardPreviewResult> {
    return window.electronAPI.billing.previewGiftCard({ code });
  },
  redeemGiftCard(code: string): Promise<BillingGiftCardRedeemResult> {
    return window.electronAPI.billing.redeemGiftCard({ code });
  },
  getGiftCardPurchasePolicy(): Promise<BillingGiftCardPurchasePolicy> {
    return window.electronAPI.billing.getGiftCardPurchasePolicy();
  },
  createGiftCardOrder(
    request: CreateBillingGiftCardOrderRequest,
    idempotencyKey: string,
  ): Promise<BillingPaymentOrder> {
    return window.electronAPI.billing.createGiftCardOrder({ request, idempotencyKey });
  },
  listPurchasedGiftCards(limit = 20, cursor?: string): Promise<BillingPurchasedGiftCardList> {
    return window.electronAPI.billing.listPurchasedGiftCards({ limit, ...(cursor ? { cursor } : {}) });
  },
  revealPurchasedGiftCard(cardId: string, faceCode: string): Promise<BillingPurchasedGiftCardCode> {
    return window.electronAPI.billing.revealPurchasedGiftCard({ cardId, faceCode });
  },
  sendPurchasedGiftCardEmail(cardId: string, email: string): Promise<BillingSendGiftCardEmailResult> {
    return window.electronAPI.billing.sendPurchasedGiftCardEmail({ cardId, email });
  },
  createTaxInvoice(
    request: CreateBillingTaxInvoiceRequest,
  ): Promise<BillingCreateTaxInvoiceResult> {
    return window.electronAPI.billing.createTaxInvoice(request);
  },
  cancelTaxInvoice(invoiceId: string): Promise<BillingCancelTaxInvoiceResult> {
    return window.electronAPI.billing.cancelTaxInvoice({ invoiceId });
  },
};

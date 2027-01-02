import type { AppActionArgs, AppActionHandlers } from '../../shared/appActions/define';
import type { accountActions } from '../../shared/appActions/account';
import type { AccountLeavePreview, SharedExecutionConfirmation } from '../../shared/authIpc';
import type { BillingPaymentHistoryRecord, BillingPaymentOrder, BillingSubscription } from '../../shared/billing';
import { canAccessBillingSettings } from '@/components/settings/billingVisibility';
import { getAccountActions, type AccountActions } from '@/contexts/accountActions';
import { isDataOwnerGenerationCurrent, getDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { hostProfileHoldI18nKey, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { AppActionError, requireApplied, unavailable } from './error';

const LEAVE_DELAY_MS = 3_000;
const api = () => window.electronAPI;

function signedIn(): AccountActions {
  const account = getAccountActions();
  return account?.mode === 'cloud' ? account : unavailable('请先登录 Cindy。');
}

async function readAccount() {
  const { mode, user } = getAccountActions() ?? unavailable();
  if (mode !== 'cloud' || !user) return { mode };
  const profile = await api().profileGetState();
  return { mode, name: profile.name, hasAvatar: Boolean(profile.avatarUrl), email: user.email,
    accountType: user.membershipKind, role: user.membershipRole, organization: user.orgName };
}

async function listAccounts() {
  const { accounts, mutationAllowed } = await signedIn().listAccounts();
  return { switchingAllowed: mutationAllowed, accounts: accounts.map(account => ({
    accountKey: account.accountKey, name: account.displayName, email: account.email, accountType: account.kind,
    organization: account.orgName, current: account.isCurrent,
  })) };
}

let leaving = false;
function startLeaving(owner: DataOwnerGeneration, leave: () => Promise<void>, failureKey: (error: unknown) => string) {
  if (!isDataOwnerGenerationCurrent(owner)) throw new AppActionError('OWNER_CHANGED', '账号已切换，没有开始退出或切换。');
  if (leaving) throw new AppActionError('BUSY', '正在退出或切换账号。');
  leaving = true;
  setTimeout(() => {
    const run = async () => {
      if (isDataOwnerGenerationCurrent(owner)) await leave();
    };
    void run()
      .catch(error => toast.error(i18n.t(failureKey(error))))
      .finally(() => { leaving = false; });
  }, LEAVE_DELAY_MS);
  return { status: 'starting', note: '即将开始，当前任务会随之中断，这里等不到最终结果。' };
}

async function sharedUse(action: AccountLeavePreview, interrupt = false): Promise<SharedExecutionConfirmation | undefined> {
  const { hasSharedExecution, sharedExecutionReceipt } = await api().authListAccounts(action);
  if (!hasSharedExecution) return undefined;
  if (!interrupt || !sharedExecutionReceipt) throw new AppActionError('SHARED_USE_ACTIVE', i18n.t('sidebar.accountSwitcher.sharedExecution'));
  return { sharedExecutionConfirmed: true, sharedExecutionReceipt };
}

async function switchAccount({ accountKey, interruptSharedUse }: AppActionArgs<typeof accountActions['account.switch']>) {
  const account = signedIn();
  const owner = getDataOwnerGeneration();
  const { accounts, mutationAllowed } = await account.listAccounts();
  if (!mutationAllowed) unavailable(i18n.t('sidebar.accountSwitcher.sharedDataRestriction'));
  const target = accounts.find(item => item.accountKey === accountKey);
  if (!target) throw new AppActionError('NOT_FOUND', '没有找到这个已登录账号。');
  if (target.isCurrent) return { status: 'already-current' };
  const shared = await sharedUse({ leaveAction: 'switch', accountKey }, interruptSharedUse);
  return startLeaving(owner, () => account.switchAccount(accountKey, { ...shared, interruptConfirmed: true }),
    error => hostProfileHoldI18nKey(error) ?? 'sidebar.accountSwitcher.switchFailed');
}

function billing() {
  const { mode, user } = signedIn();
  if (!canAccessBillingSettings({ mode, membershipKind: user?.membershipKind ?? null })) unavailable('组织账号没有个人账单。');
  return api().billing;
}

function planView({ paymentAction, purchaseAttemptId: _attempt, pendingPlanChange, ...plan }: BillingSubscription) {
  return { ...plan, needsPayment: Boolean(paymentAction), pendingPlanChange: pendingPlanChange
    && { status: pendingPlanChange.status, targetPlan: pendingPlanChange.targetPlan } };
}

function orderView({ paymentAction, ...order }: BillingPaymentOrder) {
  return { ...order, needsPayment: Boolean(paymentAction) };
}

function paymentView(record: BillingPaymentHistoryRecord) {
  return {
    recordId: record.recordId, type: record.sourceType, product: record.productName, quantity: record.quantity,
    amount: record.amount, currency: record.currency, paidAt: record.paidAt, createdAt: record.createdAt,
    periodStartAt: record.periodStartAt, periodEndAt: record.periodEndAt, refund: record.refundSummary,
    refundRequestStatus: record.refundRequest?.status, invoiceStatus: record.taxInvoice?.status,
  };
}

export const accountHandlers: AppActionHandlers<typeof accountActions> = {
  'account.read': readAccount,
  'account.list': listAccounts,
  'account.rename': async ({ name }) => {
    signedIn();
    await api().profileUpdate({ name, avatar: { type: 'keep' } });
    const profile = await api().profileGetState();
    requireApplied(profile.name === name);
    return { name: profile.name };
  },
  'account.reset-avatar': async () => {
    signedIn();
    await api().profileUpdate({ name: null, avatar: { type: 'reset' } });
    return readAccount();
  },
  'account.sign-out': async ({ interruptSharedUse }) => {
    const account = signedIn();
    const owner = getDataOwnerGeneration();
    const shared = await sharedUse({ leaveAction: 'logout' }, interruptSharedUse);
    return startLeaving(owner, () => account.logout(shared), error => mapIpcErrorToI18nKey(error, { fallback: 'ipcError.INTERNAL' }));
  },
  'account.switch': switchAccount,
  'billing.read-balance': async () => {
    const [balance, usage] = await Promise.all([billing().getBalance(), billing().getCreditUsage()]);
    return { balance, usage };
  },
  'billing.read-plan': async () => {
    const { subscription } = await billing().getCurrentSubscription();
    return { subscription: subscription && planView(subscription) };
  },
  'billing.list-orders': async ({ limit }) => {
    const { orders, nextCursor } = await billing().listOrders({ limit });
    return { orders: orders.map(orderView), hasMore: nextCursor !== null };
  },
  'billing.list-payments': async ({ limit, cursor }) => {
    const { records, nextCursor } = await billing().listPaymentHistory({ limit, ...(cursor ? { cursor } : {}) });
    return { records: records.map(paymentView), nextCursor };
  },
};

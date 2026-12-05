import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import {
  CANCELABLE_REFUND_REQUEST_STATUSES,
  MAX_REFUND_REASON_LENGTH,
  type BillingPaymentHistoryRecord,
  type BillingRefundRequest,
} from '../../../shared/billing';
import { billingApi } from './api';

/** 进行中的申请：显示进度，不能再提交新的。 */
const ACTIVE_STATUSES: readonly BillingRefundRequest['status'][] = [
  'SUBMITTED',
  'WAITING_INVOICE_VOID',
  'REFUNDING',
  'ESCALATED',
];

export function isActiveRefundRequest(request: BillingRefundRequest | null | undefined): boolean {
  return Boolean(request && ACTIVE_STATUSES.includes(request.status));
}

/**
 * 应用内退款申请（服务端由 AI 运营核查处理）。有进行中的申请时显示进度，可撤回尚未开始退钱的；
 * 否则填写原因提交。服务端还没上线该接口时调用 onUnsupported，退回原来的邮件申请。
 */
export function RefundRequestDialog({
  order,
  viewingProgress,
  refreshing,
  onClose,
  onChanged,
  onUnsupported,
}: {
  order: BillingPaymentHistoryRecord | null;
  viewingProgress: boolean;
  refreshing: boolean;
  onClose: () => void;
  onChanged: (recordId: string, request?: BillingRefundRequest) => void;
  onUnsupported: (order: BillingPaymentHistoryRecord, reason: string) => void;
}) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  // 主按钮/取消按钮由 Radix 在 onClick 后同步关闭弹窗；state 来不及生效，用 ref 拦住。
  const busyRef = useRef(false);
  const orderKey = order?.recordId ?? null;
  useEffect(() => {
    setReason('');
  }, [orderKey]);
  const current = order?.refundRequest ?? null;
  const progress = viewingProgress || isActiveRefundRequest(current);
  const cancelable = !refreshing && Boolean(current && CANCELABLE_REFUND_REQUEST_STATUSES.includes(current.status));
  const trimmed = reason.trim();

  const run = (task: () => Promise<void>) => {
    busyRef.current = true;
    setBusy(true);
    void task().finally(() => {
      busyRef.current = false;
      setBusy(false);
    });
  };

  const submit = () => {
    if (!order || busyRef.current || !trimmed) return;
    const submittedReason = trimmed.slice(0, MAX_REFUND_REASON_LENGTH);
    run(async () => {
      try {
        const result = await billingApi.createRefundRequest(order, submittedReason);
        if (result.ok) {
          toast.success(t('billing.orders.refundRequest.submitted'));
          onChanged(order.recordId, result.request);
          onClose();
        } else if (result.reason === 'UNSUPPORTED') {
          onClose();
          onUnsupported(order, submittedReason);
        } else {
          toast.error(t('billing.orders.refundRequest.notAvailable'));
          onChanged(order.recordId);
          onClose();
        }
      } catch {
        toast.error(t('billing.orders.refundRequest.submitFailed'));
      }
    });
  };

  const cancel = () => {
    if (!order || !current || !cancelable || busyRef.current) return;
    run(async () => {
      try {
        const result = await billingApi.cancelRefundRequest(current.id);
        if (result.ok) toast.success(t('billing.orders.refundRequest.canceled'));
        else toast.error(t('billing.orders.refundRequest.cancelFailed'));
        onChanged(order.recordId, result.ok ? result.request : undefined);
        onClose();
      } catch {
        toast.error(t('billing.orders.refundRequest.cancelFailed'));
      }
    });
  };

  const statusBlock = current ? (
    <div className="rounded-lg border border-[var(--border-default)] px-3.5 py-3">
      <p className="text-12 font-medium leading-[1.667] text-[var(--confirm-title)]">
        {t(`billing.orders.refundRequest.status.${current.status}`)}
      </p>
      <p className="mt-0.5 text-12 leading-[1.667] text-[var(--confirm-desc)]">
        {current.message || t(`billing.orders.refundRequest.statusHint.${current.status}`)}
      </p>
    </div>
  ) : null;

  const content = progress ? statusBlock : (
    <div className="grid gap-3">
      {current?.status === 'REJECTED' && statusBlock}
      <p className="text-12 leading-[1.667] text-[var(--confirm-desc)]">
        {t('billing.orders.refundRequest.description')}
      </p>
      <label className="grid gap-1.5">
        <span className="text-12 font-medium leading-[1.667] text-[var(--confirm-title)]">
          {t('billing.orders.refundRequest.reasonLabel')}
        </span>
        <Textarea
          value={reason}
          onChange={setReason}
          rows={4}
          maxLength={MAX_REFUND_REASON_LENGTH}
          placeholder={t('billing.orders.refundRequest.reasonPlaceholder')}
          disabled={busy}
          className="resize-none leading-[1.54]"
        />
      </label>
    </div>
  );

  return (
    <ConfirmDialog
      open={order !== null}
      onOpenChange={(open) => {
        if (open || busyRef.current) return;
        onClose();
      }}
      title={t(progress ? 'billing.orders.refundRequest.progressTitle' : 'billing.orders.refundRequest.title')}
      content={content}
      contentSelectable
      maxWidth={460}
      loading={busy}
      confirmText={t(progress ? 'billing.actions.close' : 'billing.orders.refundRequest.submit')}
      confirmDisabled={!progress && !trimmed}
      showCancel={!progress || cancelable}
      cancelText={t(progress ? 'billing.orders.refundRequest.cancelAction' : 'billing.actions.close')}
      autoFocusConfirm={progress}
      onConfirm={progress ? undefined : submit}
      onCancel={cancelable ? cancel : undefined}
    />
  );
}

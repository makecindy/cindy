import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  BILLING_CNY_TAX_ID_PATTERN,
  BILLING_MAX_INVOICE_COMPANY_ADDRESS_LENGTH,
  BILLING_MAX_INVOICE_TAX_ID_LENGTH,
  cleanBillingInvoiceField,
  type BillingPaymentHistoryRecord,
  type BillingTaxInvoice,
  type BillingTaxInvoiceStatus,
  type BillingTaxInvoiceTitleType,
} from '../../../shared/billing';
import { billingApi } from './api';
import { formatBillingAmount as formatMoney } from './money';
import { isSupportedBillingProvider } from './purchaseSupport';

const SINGLE_EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const ACTIVE_TAX_INVOICE_STATUSES = new Set<BillingTaxInvoiceStatus>([
  'REQUESTED',
  'SENT',
  'ISSUED',
  'VOID_REQUESTED',
]);

export function isActiveTaxInvoice(
  invoice: BillingTaxInvoice | null | undefined,
): invoice is BillingTaxInvoice {
  return Boolean(invoice && ACTIVE_TAX_INVOICE_STATUSES.has(invoice.status));
}

function maskedOrderId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

function formatDate(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

interface TaxInvoiceDialogProps {
  order: BillingPaymentHistoryRecord | null;
  defaultEmail: string;
  onCloseAutoFocus?: (event: Event) => void;
  onViewExistingInvoice?: () => void;
  onClose: () => void;
  onInvoiceChange: (recordId: string, invoice: BillingTaxInvoice) => void;
  onRefresh: () => void;
  onFallbackToMail: (order: BillingPaymentHistoryRecord) => void;
}

export function TaxInvoiceDialog({
  order,
  defaultEmail,
  onCloseAutoFocus,
  onViewExistingInvoice,
  onClose,
  onInvoiceChange,
  onRefresh,
  onFallbackToMail,
}: TaxInvoiceDialogProps) {
  return (
    <Dialog.Root open={order !== null} onOpenChange={(next) => !next && onClose()}>
      {order && (
        <TaxInvoiceDialogContent
          key={`${order.recordId}:${order.taxInvoice?.id ?? 'new'}:${order.taxInvoice?.status ?? 'none'}`}
          order={order}
          defaultEmail={defaultEmail}
          onCloseAutoFocus={onCloseAutoFocus}
          onViewExistingInvoice={onViewExistingInvoice}
          onClose={onClose}
          onInvoiceChange={onInvoiceChange}
          onRefresh={onRefresh}
          onFallbackToMail={onFallbackToMail}
        />
      )}
    </Dialog.Root>
  );
}

function TaxInvoiceDialogContent({
  order,
  defaultEmail,
  onCloseAutoFocus,
  onViewExistingInvoice,
  onClose,
  onInvoiceChange,
  onRefresh,
  onFallbackToMail,
}: {
  order: BillingPaymentHistoryRecord;
  defaultEmail: string;
  onCloseAutoFocus?: (event: Event) => void;
  onViewExistingInvoice?: () => void;
  onClose: () => void;
  onInvoiceChange: (recordId: string, invoice: BillingTaxInvoice) => void;
  onRefresh: () => void;
  onFallbackToMail: (order: BillingPaymentHistoryRecord) => void;
}) {
  const activeInvoice = isActiveTaxInvoice(order.taxInvoice) ? order.taxInvoice : null;
  if (activeInvoice) {
    return (
      <TaxInvoiceDetailView
        order={order}
        invoice={activeInvoice}
        onCloseAutoFocus={onCloseAutoFocus}
        onClose={onClose}
        onInvoiceChange={onInvoiceChange}
        onRefresh={onRefresh}
      />
    );
  }
  return (
    <TaxInvoiceRequestForm
      order={order}
      defaultEmail={defaultEmail}
      onCloseAutoFocus={onCloseAutoFocus}
      onViewExistingInvoice={onViewExistingInvoice}
      onClose={onClose}
      onInvoiceChange={onInvoiceChange}
      onRefresh={onRefresh}
      onFallbackToMail={onFallbackToMail}
    />
  );
}

function TaxInvoiceDialogHeader({ title, description }: { title: string; description: string }) {
  return (
    <div className="shrink-0 px-6 pb-1 pt-5">
      <Dialog.Title className="text-lg font-medium text-[var(--confirm-title)]">{title}</Dialog.Title>
      <p className="mt-1 text-12 leading-[1.5] text-[var(--confirm-desc)]">{description}</p>
    </div>
  );
}

function TaxInvoiceRequestForm({
  order,
  defaultEmail,
  onCloseAutoFocus,
  onViewExistingInvoice,
  onClose,
  onInvoiceChange,
  onRefresh,
  onFallbackToMail,
}: {
  order: BillingPaymentHistoryRecord;
  defaultEmail: string;
  onCloseAutoFocus?: (event: Event) => void;
  onViewExistingInvoice?: () => void;
  onClose: () => void;
  onInvoiceChange: (recordId: string, invoice: BillingTaxInvoice) => void;
  onRefresh: () => void;
  onFallbackToMail: (order: BillingPaymentHistoryRecord) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const titleInputRef = useRef<HTMLInputElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [titleType, setTitleType] = useState<BillingTaxInvoiceTitleType>('personal');
  const isCompany = titleType === 'company';
  const isDomestic = order.currency?.toUpperCase() === 'CNY';
  const needsCompanyAddress = isCompany && !isDomestic;
  const [personalTitle, setPersonalTitle] = useState('');
  const [companyTitle, setCompanyTitle] = useState('');
  const [taxId, setTaxId] = useState('');
  const [companyAddress, setCompanyAddress] = useState('');
  const [taxIdError, setTaxIdError] = useState<string | undefined>();
  const taxIdInputRef = useRef<HTMLInputElement>(null);
  const title = isCompany ? companyTitle : personalTitle;
  const setTitle = isCompany ? setCompanyTitle : setPersonalTitle;
  const [deliveryEmail, setDeliveryEmail] = useState(() => defaultEmail.trim());
  const [contactName, setContactName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [emailError, setEmailError] = useState<string | undefined>();
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const amount = order.amount == null
    ? t('billing.orders.history.unknownAmount')
    : formatMoney(order.amount, order.currency, locale);
  const paymentMethod = isSupportedBillingProvider(order.provider ?? undefined)
    ? t(`billing.providers.${order.provider}`)
    : t('billing.orders.invoice.notAvailable');

  const reportSubmitError = (message: string, refreshOrder = false) => {
    if (!mountedRef.current) return;
    setSubmitError(message);
    toast.error(message);
    if (refreshOrder) onRefresh();
  };

  const cleanedTaxId = cleanBillingInvoiceField(taxId);
  const cleanedCompanyAddress = cleanBillingInvoiceField(companyAddress);
  const canSubmitInvoice = Boolean(
    title.trim() && deliveryEmail.trim() && !submitting &&
    (!isCompany || (isDomestic ? cleanedTaxId : cleanedCompanyAddress)),
  );

  const submitInvoice = async () => {
    if (!canSubmitInvoice) return;
    const trimmedTitle = title.trim();
    const trimmedEmail = deliveryEmail.trim();
    const trimmedTaxId = cleanedTaxId;
    let hasError = false;
    if (isCompany && isDomestic && !BILLING_CNY_TAX_ID_PATTERN.test(trimmedTaxId)) {
      setTaxIdError(t('billing.orders.invoice.selfService.errors.taxIdInvalid'));
      if (!hasError) taxIdInputRef.current?.focus();
      hasError = true;
    }
    if (!trimmedEmail || trimmedEmail.length > 254 || !SINGLE_EMAIL_PATTERN.test(trimmedEmail)) {
      setEmailError(t('billing.orders.invoice.selfService.errors.emailInvalid'));
      if (!hasError) emailInputRef.current?.focus();
      hasError = true;
    } else {
      setEmailError(undefined);
    }
    if (hasError) return;

    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await billingApi.createTaxInvoice({
        sourceType: order.sourceType,
        sourceId: order.sourceId,
        titleType,
        title: trimmedTitle,
        ...(isCompany && trimmedTaxId ? { taxId: trimmedTaxId } : {}),
        ...(needsCompanyAddress ? { extra: { companyAddress: cleanedCompanyAddress } } : {}),
        deliveryEmail: trimmedEmail,
        contactName: contactName.trim() || null,
        contactPhone: contactPhone.trim() || null,
      });
      if (result.ok) {
        onInvoiceChange(order.recordId, result.invoice);
        if (mountedRef.current) {
          toast.success(t('billing.orders.invoice.selfService.toasts.submitted'));
          onClose();
        }
        return;
      }
      if (result.reason === 'UNSUPPORTED') {
        if (mountedRef.current) onFallbackToMail(order);
        return;
      }
      if (result.reason === 'INVALID_PARAMS') {
        reportSubmitError(t('billing.orders.invoice.selfService.errors.invalidParams'));
        return;
      }
      reportSubmitError(t('billing.orders.invoice.selfService.errors.notAvailable'), true);
    } catch {
      reportSubmitError(t('billing.orders.invoice.selfService.errors.submitFailed'));
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  return (
    <Dialog.Portal>
      <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
      <Dialog.Content
        onCloseAutoFocus={onCloseAutoFocus}
        onPointerDownOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          if (submitting) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleInputRef.current?.focus();
        }}
        className={cn(
          'modal-panel fixed left-1/2 top-1/2 z-modal flex max-h-[calc(100dvh-40px)] w-[calc(100vw-40px)] max-w-[460px] flex-col',
          '-translate-x-1/2 -translate-y-1/2 overflow-hidden',
          'text-[var(--text-primary)] focus:outline-none',
        )}
        aria-describedby={undefined}
      >
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (onViewExistingInvoice) return;
            void submitInvoice();
          }}
        >
          <TaxInvoiceDialogHeader
            title={t('billing.orders.invoice.title')}
            description={t('billing.orders.invoice.selfService.subtitle')}
          />

          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-1 pt-3.5">
            <section
              aria-label={t('billing.orders.invoice.selfService.orderSummaryLabel')}
              className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-hover-soft)] px-3.5 py-2.5"
            >
              <div className="min-w-0">
                <p className="truncate text-12 font-medium text-[var(--text-primary)]">
                  {order.paidAt ? formatDate(order.paidAt, locale) : t('billing.orders.history.unknownPaidAt')}
                  <span className="font-normal text-[var(--text-secondary)]">
                    {' · '}
                    {paymentMethod}
                  </span>
                </p>
                <p className="mt-0.5 truncate font-mono text-11 text-[var(--text-tertiary)]">
                  {maskedOrderId(order.sourceId)}
                </p>
              </div>
              <p className="shrink-0 text-right text-14 font-medium tabular-nums text-[var(--text-primary)]">
                {amount}
              </p>
            </section>

            <SegmentedControl
              value={titleType}
              onValueChange={(next) => {
                setTitleType(next);
                setTaxIdError(undefined);
                setSubmitError(null);
              }}
              aria-label={t('billing.orders.invoice.selfService.titleTypeLabel')}
              density="md"
              fullWidth
              disabled={submitting}
              options={[
                { value: 'personal', label: t('billing.orders.invoice.selfService.personalTab') },
                { value: 'company', label: t('billing.orders.invoice.selfService.companyTab') },
              ]}
            />

            <FormField
              label={t(isCompany
                ? 'billing.orders.invoice.selfService.companyName'
                : 'billing.orders.invoice.fields.invoiceTitle')}
              required
            >
              {(control) => (
                <Input
                  id={control.id}
                  aria-required={control['aria-required']}
                  inputRef={titleInputRef}
                  maxLength={200}
                  value={title}
                  disabled={submitting}
                  placeholder={isCompany ? undefined : t('billing.orders.invoice.selfService.titlePlaceholder')}
                  onChange={(value) => {
                    setTitle(value);
                    if (submitError) setSubmitError(null);
                  }}
                />
              )}
            </FormField>

            {isCompany && (
              <FormField
                label={t(isDomestic ? 'billing.orders.invoice.fields.taxId' : 'billing.orders.invoice.selfService.taxIdOptional')}
                required={isDomestic}
                error={taxIdError}
              >
                {(control) => (
                  <Input
                    id={control.id}
                    aria-describedby={control['aria-describedby']}
                    aria-invalid={control['aria-invalid']}
                    aria-required={control['aria-required']}
                    error={control.error}
                    inputRef={taxIdInputRef}
                    maxLength={isDomestic ? 20 : BILLING_MAX_INVOICE_TAX_ID_LENGTH}
                    autoComplete="off"
                    spellCheck={false}
                    value={taxId}
                    disabled={submitting}
                    onChange={(value) => {
                      setTaxId(value);
                      if (taxIdError) setTaxIdError(undefined);
                      if (submitError) setSubmitError(null);
                    }}
                  />
                )}
              </FormField>
            )}

            {needsCompanyAddress && (
              <FormField label={t('billing.orders.invoice.fields.companyAddress')} required>
                {(control) => (
                  <Input
                    id={control.id}
                    aria-required={control['aria-required']}
                    maxLength={BILLING_MAX_INVOICE_COMPANY_ADDRESS_LENGTH}
                    autoComplete="street-address"
                    value={companyAddress}
                    disabled={submitting}
                    onChange={(value) => {
                      setCompanyAddress(value);
                      if (submitError) setSubmitError(null);
                    }}
                  />
                )}
              </FormField>
            )}

            <FormField
              label={t('billing.orders.invoice.selfService.deliveryEmail')}
              required
              error={emailError}
            >
              {(control) => (
                <Input
                  id={control.id}
                  aria-describedby={control['aria-describedby']}
                  aria-invalid={control['aria-invalid']}
                  aria-required={control['aria-required']}
                  error={control.error}
                  inputRef={emailInputRef}
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  spellCheck={false}
                  maxLength={254}
                  value={deliveryEmail}
                  disabled={submitting}
                  placeholder={t('billing.orders.invoice.selfService.emailPlaceholder')}
                  onChange={(value) => {
                    setDeliveryEmail(value);
                    if (emailError) setEmailError(undefined);
                    if (submitError) setSubmitError(null);
                  }}
                />
              )}
            </FormField>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField label={t('billing.orders.invoice.selfService.contactOptional')}>
                {(control) => (
                  <Input
                    id={control.id}
                    maxLength={100}
                    value={contactName}
                    disabled={submitting}
                    placeholder={t('billing.orders.invoice.selfService.contactPlaceholder')}
                    onChange={setContactName}
                  />
                )}
              </FormField>
              <FormField label={t('billing.orders.invoice.selfService.phoneOptional')}>
                {(control) => (
                  <Input
                    id={control.id}
                    type="tel"
                    maxLength={40}
                    value={contactPhone}
                    disabled={submitting}
                    placeholder={t('billing.orders.invoice.selfService.phonePlaceholder')}
                    onChange={setContactPhone}
                  />
                )}
              </FormField>
            </div>

            <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">
              {isDomestic && <>{t('billing.orders.invoice.selfService.domesticInvoiceOnly')}{' '}</>}
              {t('billing.orders.invoice.selfService.holdHint')}
            </p>
          </div>

          <div className="sr-only" role="alert">{submitError}</div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-6 pb-5 pt-4">
            <Button
              type="button"
              variant="secondary"
              palette="confirmation"
              disabled={submitting}
              onClick={onClose}
            >
              {t('billing.actions.close')}
            </Button>
            {onViewExistingInvoice ? (
              <Button
                type="button"
                variant="primary"
                palette="confirmation"
                disabled={submitting}
                onClick={onViewExistingInvoice}
              >
                {t('billing.orders.invoice.selfService.detailTitle')}
              </Button>
            ) : (
              <Button
                type="submit"
                variant="primary"
                palette="confirmation"
                disabled={!canSubmitInvoice}
              >
                {submitting
                  ? t('billing.orders.invoice.selfService.submitting')
                  : t('billing.orders.invoice.selfService.submitAction')}
              </Button>
            )}
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  );
}

function TaxInvoiceDetailView({
  order,
  invoice,
  onCloseAutoFocus,
  onClose,
  onInvoiceChange,
  onRefresh,
}: {
  order: BillingPaymentHistoryRecord;
  invoice: BillingTaxInvoice;
  onCloseAutoFocus?: (event: Event) => void;
  onClose: () => void;
  onInvoiceChange: (recordId: string, invoice: BillingTaxInvoice) => void;
  onRefresh: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const [canceling, setCanceling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const amount = formatMoney(invoice.amount, invoice.currency, locale);
  const titleLabel = invoice.titleType === 'company'
    ? t('billing.orders.invoice.selfService.companyTab')
    : t('billing.orders.invoice.selfService.personalTab');
  const copyNumberLabel = t('billing.orders.invoice.selfService.copyNumber');

  const copyInvoiceNumber = async () => {
    if (!invoice.invoiceNumber) return;
    try {
      await navigator.clipboard.writeText(invoice.invoiceNumber);
      toast.success(t('billing.orders.invoice.selfService.toasts.numberCopied'));
    } catch {
      toast.error(t('billing.orders.invoice.selfService.toasts.numberCopyFailed'));
    }
  };

  const reportCancelError = (message: string, refreshOrder = false) => {
    if (!mountedRef.current) return;
    setError(message);
    toast.error(message);
    if (refreshOrder) onRefresh();
  };

  const handleCancel = async () => {
    if (canceling) return;
    setCanceling(true);
    setError(null);
    try {
      const result = await billingApi.cancelTaxInvoice(invoice.id);
      if (result.ok) {
        onInvoiceChange(order.recordId, result.invoice);
        if (mountedRef.current) {
          toast.success(t('billing.orders.invoice.selfService.toasts.canceled'));
          onClose();
        }
        return;
      }
      reportCancelError(t(result.reason === 'NOT_ALLOWED'
        ? 'billing.orders.invoice.selfService.errors.cancelNotAllowed'
        : 'billing.orders.invoice.selfService.errors.cancelFailed'), true);
    } catch {
      reportCancelError(t('billing.orders.invoice.selfService.errors.cancelFailed'));
    } finally {
      if (mountedRef.current) setCanceling(false);
    }
  };

  return (
    <Dialog.Portal>
      <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
      <Dialog.Content
        onCloseAutoFocus={onCloseAutoFocus}
        onPointerDownOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          if (canceling) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          closeButtonRef.current?.focus();
        }}
        className={cn(
          'modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[calc(100dvh-40px)] w-[calc(100vw-40px)] max-w-[460px] flex-col',
          '-translate-x-1/2 -translate-y-1/2 overflow-hidden',
          'text-[var(--text-primary)] focus:outline-none',
        )}
        aria-describedby={undefined}
      >
        <TaxInvoiceDialogHeader
          title={t('billing.orders.invoice.selfService.detailTitle')}
          description={t(`billing.orders.invoice.selfService.statusHints.${invoice.status}`)}
        />

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-1 pt-3.5">
          <div className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--border-default)]">
            <InvoiceInfoRow
              label={t('billing.orders.invoice.selfService.statusLabel')}
              value={t(`billing.orders.invoice.selfService.statuses.${invoice.status}`)}
            />
            <InvoiceInfoRow
              label={t('billing.orders.invoice.fields.invoiceTitle')}
              value={`${invoice.title} (${titleLabel})`}
            />
            <InvoiceInfoRow
              label={t('billing.orders.invoice.fields.amount')}
              value={amount}
              tabular
            />
            {invoice.deliveryEmail && (
              <InvoiceInfoRow
                label={t('billing.orders.invoice.selfService.deliveryEmail')}
                value={invoice.deliveryEmail}
              />
            )}
            {invoice.invoiceNumber && (
              <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.45fr)] items-center gap-3 px-3.5 py-2.5 text-12">
                <span className="text-[var(--text-secondary)]">
                  {t('billing.orders.invoice.selfService.invoiceNumber')}
                </span>
                <div className="flex min-w-0 items-center justify-end gap-1.5">
                  <span className="min-w-0 break-all text-right font-mono text-11 text-[var(--text-primary)]">
                    {invoice.invoiceNumber}
                  </span>
                  <Tip text={copyNumberLabel}>
                    <Button
                      type="button"
                      variant="secondary"
                      tone="quiet"
                      className="w-8 px-0"
                      onClick={() => void copyInvoiceNumber()}
                      aria-label={copyNumberLabel}
                    >
                      <Copy size={14} aria-hidden />
                    </Button>
                  </Tip>
                </div>
              </div>
            )}
            {invoice.issuedAt && (
              <InvoiceInfoRow
                label={t('billing.orders.invoice.selfService.issuedAt')}
                value={formatDate(invoice.issuedAt, locale)}
                tabular
              />
            )}
          </div>
        </div>

        <div className="sr-only" role="alert">{error}</div>
        <div className="flex shrink-0 items-center justify-between gap-2 px-6 pb-5 pt-4">
          <div>
            {invoice.status === 'REQUESTED' && (
              <Button
                type="button"
                variant="secondary"
                palette="confirmation"
                disabled={canceling}
                onClick={() => void handleCancel()}
              >
                {canceling
                  ? t('billing.orders.invoice.selfService.canceling')
                  : t('billing.orders.invoice.selfService.cancelAction')}
              </Button>
            )}
          </div>
          <Button
            ref={closeButtonRef}
            type="button"
            variant="primary"
            palette="confirmation"
            disabled={canceling}
            onClick={onClose}
          >
            {t('billing.actions.close')}
          </Button>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}

function InvoiceInfoRow({
  label,
  value,
  mono = false,
  tabular = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
  tabular?: boolean;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.45fr)] gap-3 px-3.5 py-2.5 text-12">
      <span className="text-[var(--text-secondary)]">{label}</span>
      <span
        className={cn(
          'min-w-0 break-all text-right text-[var(--text-primary)]',
          mono && 'font-mono text-11',
          tabular && 'tabular-nums',
        )}
      >
        {value}
      </span>
    </div>
  );
}

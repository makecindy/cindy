import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import type {
  BillingGiftCard,
  BillingGiftCardCredit,
  BillingGiftCardFailure,
} from '../../../shared/billing';
import {
  formatGiftCardCode,
  giftCardCodeFromInput,
  giftCardCodeRegion,
} from '../../../shared/giftCard';
import { billingApi } from './api';
import { GiftCardFace, giftCardFaceShowsAmount } from './GiftCardFace';
import { BILLING_CURRENCY, formatBillingAmount as formatMoney } from './money';

type Step =
  | { kind: 'input' }
  | { kind: 'confirm'; code: string; card: BillingGiftCard }
  | { kind: 'done'; card: BillingGiftCard; credit: BillingGiftCardCredit | null };

type Failure = { reason: BillingGiftCardFailure | 'FAILED'; code: string | null; purchased?: boolean };

interface GiftCardRedeemDialogProps {
  open: boolean;
  initialCode?: string | null;
  onClose: () => void;
  onRedeemed: (code: string) => void;
  onCodeUnusable?: (code: string) => void;
}

const UNUSABLE_FAILURES = new Set<BillingGiftCardFailure | 'FAILED'>(['ALREADY_CLAIMED', 'EXPIRED', 'VOIDED']);

function cardFailure(card: BillingGiftCard): BillingGiftCardFailure | null {
  if (card.status === 'CLAIMED') return 'ALREADY_CLAIMED';
  if (card.status === 'EXPIRED') return 'EXPIRED';
  if (card.status === 'VOIDED') return 'VOIDED';
  return null;
}

function formatDate(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value));
}

export function GiftCardRedeemDialog({
  open,
  initialCode,
  onClose,
  onRedeemed,
  onCodeUnusable,
}: GiftCardRedeemDialogProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [value, setValue] = useState('');
  const [step, setStep] = useState<Step>({ kind: 'input' });
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const holdOpenRef = useRef(false);
  const requestRef = useRef(0);
  const onCodeUnusableRef = useRef(onCodeUnusable);
  onCodeUnusableRef.current = onCodeUnusable;
  const redeemingRef = useRef<number | null>(null);

  const preview = useCallback(async (input: string) => {
    const code = giftCardCodeFromInput(input);
    if (!code) {
      setFailure({ reason: 'NOT_FOUND', code: null });
      return;
    }
    const request = ++requestRef.current;
    setBusy(true);
    setFailure(null);
    try {
      const result = await billingApi.previewGiftCard(code);
      if (request !== requestRef.current) return;
      if (!result.ok) {
        setFailure({ reason: result.reason, code });
        if (UNUSABLE_FAILURES.has(result.reason)) onCodeUnusableRef.current?.(code);
        return;
      }
      if (result.card.status === 'CLAIMED_BY_YOU') {
        setStep({ kind: 'done', card: result.card, credit: null });
        onCodeUnusableRef.current?.(code);
        return;
      }
      const unavailable = cardFailure(result.card);
      if (unavailable) onCodeUnusableRef.current?.(code);
      if (unavailable) {
        setFailure({ reason: unavailable, code, purchased: result.card.destination === 'PURCHASED' });
      }
      else setStep({ kind: 'confirm', code, card: result.card });
    } catch {
      if (request === requestRef.current) setFailure({ reason: 'FAILED', code });
    } finally {
      if (request === requestRef.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (open && redeemingRef.current !== null) return;
    redeemingRef.current = null;
    requestRef.current += 1;
    holdOpenRef.current = false;
    setBusy(false);
    setFailure(null);
    setStep({ kind: 'input' });
    if (!open) {
      setValue('');
      return;
    }
    const code = initialCode ? giftCardCodeFromInput(initialCode) : null;
    setValue(code ? formatGiftCardCode(code) : '');
    if (code) void preview(code);
  }, [initialCode, open, preview]);

  const redeem = async (code: string, card: BillingGiftCard) => {
    const request = ++requestRef.current;
    redeemingRef.current = request;
    setBusy(true);
    setFailure(null);
    try {
      const result = await billingApi.redeemGiftCard(code);
      if (request !== requestRef.current) return;
      if (!result.ok) {
        setStep({ kind: 'input' });
        setFailure({ reason: result.reason, code, purchased: card.destination === 'PURCHASED' });
        if (UNUSABLE_FAILURES.has(result.reason)) onCodeUnusable?.(code);
        return;
      }
      setStep({ kind: 'done', card: result.card, credit: result.credit });
      onRedeemed(code);
    } catch {
      if (request === requestRef.current) {
        setStep({ kind: 'confirm', code, card });
        setFailure({ reason: 'FAILED', code });
      }
    } finally {
      if (redeemingRef.current === request) redeemingRef.current = null;
      if (request === requestRef.current) setBusy(false);
    }
  };

  const failureText = (() => {
    if (!failure) return null;
    if (failure.reason === 'WRONG_REGION') {
      const region = failure.code ? giftCardCodeRegion(failure.code) : null;
      return t(
        region === 'cn'
          ? 'billing.giftCard.errors.wrongRegionCn'
          : 'billing.giftCard.errors.wrongRegionGlobal',
      );
    }
    const keys: Record<Exclude<Failure['reason'], 'WRONG_REGION'>, string> = {
      NOT_FOUND: 'billing.giftCard.errors.notFound',
      ALREADY_CLAIMED: 'billing.giftCard.errors.alreadyClaimed',
      EXPIRED: 'billing.giftCard.errors.expired',
      VOIDED: 'billing.giftCard.errors.voided',
      RATE_LIMITED: 'billing.giftCard.errors.rateLimited',
      PERSONAL_REQUIRED: 'billing.giftCard.errors.personalRequired',
      FAILED: 'billing.giftCard.errors.failed',
    };
    if (failure.reason === 'VOIDED' && failure.purchased) {
      return t('billing.giftCard.errors.voidedPurchased');
    }
    return t(keys[failure.reason]);
  })();

  const amountOf = (amount: string) => formatMoney(amount, BILLING_CURRENCY, locale);
  const handleOpenChange = (next: boolean) => {
    if (next) return;
    if (holdOpenRef.current) {
      holdOpenRef.current = false;
      return;
    }
    if (busy) return;
    onClose();
  };
  const hold = () => {
    holdOpenRef.current = true;
  };

  if (step.kind === 'done') {
    const { card, credit } = step;
    const purchased = card.destination === 'PURCHASED';
    const description =
      credit === null
        ? t('billing.giftCard.alreadyYours')
        : credit.state === 'APPLIED'
          ? purchased
            ? t('billing.giftCard.doneDescriptionPurchased')
            : credit.expiresAt
              ? t('billing.giftCard.doneDescription', { date: formatDate(credit.expiresAt, locale) })
              : t('billing.giftCard.doneDescriptionNoDate')
          : t(
              purchased
                ? 'billing.giftCard.pendingDescriptionPurchased'
                : 'billing.giftCard.pendingDescription',
              { amount: amountOf(credit.amount) },
            );
    return (
      <ConfirmDialog
        open={open}
        onOpenChange={handleOpenChange}
        title={
          credit?.state === 'APPLIED'
            ? t('billing.giftCard.doneTitle', { amount: amountOf(credit.amount) })
            : t('billing.giftCard.pendingTitle')
        }
        description={description}
        content={<GiftCardHero card={card} amount={amountOf(card.amount)} />}
        maxWidth={420}
        confirmText={t('billing.giftCard.done')}
        showCancel={false}
        autoFocusConfirm
      />
    );
  }

  if (step.kind === 'confirm') {
    const { code, card } = step;
    return (
      <ConfirmDialog
        open={open}
        onOpenChange={handleOpenChange}
        title={t('billing.giftCard.confirmTitle')}
        content={
          <div>
            <GiftCardHero card={card} amount={amountOf(card.amount)} />
            <GiftCardTerms card={card} locale={locale} />
            {failureText && (
              <p role="alert" className="mt-3 text-12 leading-[1.667] text-[var(--error-fg)]">
                {failureText}
              </p>
            )}
          </div>
        }
        maxWidth={420}
        confirmText={t('billing.giftCard.confirmAction')}
        cancelText={t('billing.actions.close')}
        autoFocusConfirm
        loading={busy}
        onConfirm={() => {
          hold();
          void redeem(code, card);
        }}
      />
    );
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={handleOpenChange}
      title={t('billing.giftCard.title')}
      content={
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && value.trim()) void preview(value);
          }}
        >
          <FormField
            label={t('billing.giftCard.inputLabel')}
            hint={failureText ? undefined : t('billing.giftCard.inputHint')}
            error={failureText ?? undefined}
            reserveFeedback
          >
            {(control) => (
              <Input
                id={control.id}
                aria-describedby={control['aria-describedby']}
                aria-invalid={control['aria-invalid']}
                error={control.error}
                value={value}
                onChange={(next) => {
                  setValue(next);
                  if (failure) setFailure(null);
                }}
                placeholder="XXXX-XXXX-XXXX-XXXX"
                mono
                autoFocus
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                disabled={busy}
              />
            )}
          </FormField>
        </form>
      }
      maxWidth={420}
      confirmText={t('billing.giftCard.continue')}
      cancelText={t('billing.actions.close')}
      confirmDisabled={!value.trim()}
      loading={busy}
      onConfirm={() => {
        hold();
        void preview(value);
      }}
    />
  );
}

function GiftCardHero({ card, amount }: { card: BillingGiftCard; amount: string }) {
  const { t } = useTranslation();
  const printed = giftCardFaceShowsAmount(card.faceCode, card.amount, BILLING_CURRENCY, card.face);
  return (
    <div>
      <GiftCardFace
        faceCode={card.faceCode}
        face={card.face}
        amount={card.amount}
        currency={BILLING_CURRENCY}
        label={t('billing.giftCard.cardLabel', { amount })}
      />
      <div className="mt-3 text-center">
        {!printed && (
          <p className="text-28 font-semibold leading-[1.286] tracking-[-0.02em] tabular-nums text-[var(--text-primary)]">
            {amount}
          </p>
        )}
        <p className="text-12 leading-[1.667] text-[var(--text-secondary)]">
          {t('billing.giftCard.from', { sender: card.senderName })}
        </p>
        {card.message && (
          <p className="mt-2 text-13 leading-[1.54] text-[var(--text-primary)] [overflow-wrap:anywhere]">
            {card.message}
          </p>
        )}
      </div>
    </div>
  );
}

function GiftCardTerms({ card, locale }: { card: BillingGiftCard; locale: string }) {
  const { t } = useTranslation();
  if (card.destination === 'PURCHASED') {
    return (
      <div className="mt-4 divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--border-default)]">
        <SummaryRow
          label={t('billing.giftCard.fields.destination')}
          value={t('billing.balance.purchased')}
        />
        <SummaryRow
          label={t('billing.giftCard.fields.validity')}
          value={t('billing.giftCard.fields.validityPermanent')}
        />
      </div>
    );
  }
  return (
    <div className="mt-4 divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--border-default)]">
      {card.validityDays !== null && (
        <SummaryRow
          label={t('billing.giftCard.fields.validity')}
          value={t('billing.giftCard.fields.validityValue', { count: card.validityDays })}
        />
      )}
      {card.claimDeadline !== null && (
        <SummaryRow
          label={t('billing.giftCard.fields.claimBy')}
          value={formatDate(card.claimDeadline, locale)}
        />
      )}
      <SummaryRow
        label={t('billing.giftCard.fields.destination')}
        value={t('billing.balance.promotional')}
      />
    </div>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] gap-3 px-3.5 py-2.5 text-12">
      <span className="text-[var(--text-secondary)]">{label}</span>
      <span className="min-w-0 text-right text-[var(--text-primary)] [overflow-wrap:anywhere]">
        {value}
      </span>
    </div>
  );
}

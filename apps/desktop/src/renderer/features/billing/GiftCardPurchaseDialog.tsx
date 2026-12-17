import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CircleDollarSign, CreditCard, Minus, Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { giftCardFaceName } from '@cindy/maker-shared/gift-card';

import { parseLegalSegments } from '@/components/login/LoginControls';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import type {
  BillingGiftCardPurchasePolicy,
  CreateBillingGiftCardOrderRequest,
} from '../../../shared/billing';
import { AlipayIcon } from './AlipayIcon';
import { billingApi } from './api';
import { GiftCardFace } from './GiftCardFace';
import { GiftCardStack } from './GiftCardStack';
import type { SupportedBillingProvider } from './purchaseSupport';
import { WechatPayIcon } from './WechatPayIcon';
import {
  GIFT_CARD_FACES,
  customGiftCardRange,
  defaultGiftCardSender,
  formatGiftCardAmount,
  giftCardOrderTotal,
  maxGiftCardQuantity,
  parseCustomGiftCardAmount,
  type GiftCardOfferEntry,
} from './giftCardPurchase';
import { BILLING_CURRENCY } from './money';
import { LEGAL_LINKS } from '../../../shared/legalLinks';

type PolicyState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; policy: BillingGiftCardPurchasePolicy };

interface GiftCardPurchaseDialogProps {
  open: boolean;
  offers: GiftCardOfferEntry[];
  accountName: string | null;
  onClose: () => void;
  onSubmit: (request: CreateBillingGiftCardOrderRequest, unitAmount: string) => void;
}

export function GiftCardPurchaseDialog({
  open,
  offers,
  accountName,
  onClose,
  onSubmit,
}: GiftCardPurchaseDialogProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [policyState, setPolicyState] = useState<PolicyState>({ kind: 'loading' });
  const [faceCode, setFaceCode] = useState<string | null>(null);
  const [offerCode, setOfferCode] = useState<string | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [sender, setSender] = useState('');
  const [message, setMessage] = useState('');
  const [purchaseOptionId, setPurchaseOptionId] = useState<string | null>(null);
  const [preferredProvider, setPreferredProvider] = useState<SupportedBillingProvider | null>(null);
  const [customAmount, setCustomAmount] = useState('');
  const customInputRef = useRef<HTMLInputElement>(null);
  const focusCustomRef = useRef(false);
  const requestRef = useRef(0);
  const senderEditedRef = useRef(false);

  const policy = policyState.kind === 'ready' ? policyState.policy : null;
  const faceStyles = useMemo(
    () => new Map((policy?.faceCatalog ?? []).map((face) => [face.code, face])),
    [policy],
  );
  const faces = useMemo<string[]>(() => {
    if (!policy) return [...GIFT_CARD_FACES];
    const bundled = new Set<string>(GIFT_CARD_FACES);
    return policy.faces.filter((face) => faceStyles.has(face) || bundled.has(face));
  }, [policy, faceStyles]);
  const selectedFace = faceCode !== null && faces.includes(faceCode) ? faceCode : faces[0] ?? null;
  const previewFace = selectedFace ?? GIFT_CARD_FACES[0];

  const loadPolicy = async () => {
    const request = ++requestRef.current;
    setPolicyState({ kind: 'loading' });
    try {
      const next = await billingApi.getGiftCardPurchasePolicy();
      if (request !== requestRef.current) return;
      setPolicyState(next.currency.toLowerCase() === BILLING_CURRENCY ? { kind: 'ready', policy: next } : { kind: 'error' });
    } catch {
      if (request === requestRef.current) setPolicyState({ kind: 'error' });
    }
  };

  useEffect(() => {
    if (!open) {
      requestRef.current += 1;
      return;
    }
    senderEditedRef.current = false;
    setFaceCode(null);
    setOfferCode(null);
    setQuantity(1);
    setMessage('');
    setPurchaseOptionId(null);
    setPreferredProvider(null);
    setCustomAmount('');
    void loadPolicy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (open && policy && !senderEditedRef.current) {
      setSender(defaultGiftCardSender(accountName, policy.maxSenderNameLength));
    }
  }, [accountName, open, policy]);

  const customEntry = offers.find((entry) => entry.kind === 'custom') ?? null;
  const customRange = customEntry ? customGiftCardRange(customEntry.offer, policy) : null;
  const customParsed = customRange ? parseCustomGiftCardAmount(customAmount, customRange) : null;
  const customValue = customParsed && 'amount' in customParsed ? customParsed.amount : null;
  const unitOf = (entry: GiftCardOfferEntry) =>
    entry.kind === 'fixed' ? entry.offer.amount : customValue;
  const capOf = (entry: GiftCardOfferEntry) => {
    if (!policy) return 0;
    if (entry.kind === 'custom' && !customRange) return 0;
    return maxGiftCardQuantity(policy, unitOf(entry) ?? customRange?.min ?? entry.offer.minAmount ?? '0');
  };
  const selected =
    offers.find((entry) => entry.offer.code === offerCode) ??
    offers.find((entry) => capOf(entry) > 0) ??
    offers[0] ??
    null;
  const maxQuantity = selected ? capOf(selected) : 0;
  const effectiveQuantity = Math.max(1, Math.min(quantity, Math.max(1, maxQuantity)));
  const option =
    selected?.purchaseOptions.find((item) => item.id === purchaseOptionId) ??
    (preferredProvider
      ? selected?.purchaseOptions.find((item) => item.provider === preferredProvider)
      : undefined) ??
    selected?.purchaseOptions[0] ??
    null;
  const showPaymentMethod = offers.some((entry) =>
    entry.purchaseOptions.some((item) => item.provider !== option?.provider),
  );
  const senderName = sender.trim();
  const unitAmount = selected ? unitOf(selected) : null;
  const total = unitAmount === null ? null : giftCardOrderTotal(unitAmount, effectiveQuantity);
  const amountOf = (value: string) => formatGiftCardAmount(value, BILLING_CURRENCY, locale);
  const senderTooLong = policy !== null && senderName.length > policy.maxSenderNameLength;
  const messageTooLong = policy !== null && message.trim().length > policy.maxMessageLength;
  const canPay = Boolean(
    policy && selected && option && senderName && unitAmount !== null && selectedFace !== null &&
    maxQuantity >= effectiveQuantity && maxQuantity > 0 && !senderTooLong && !messageTooLong,
  );
  const customIssue =
    selected?.kind === 'custom' && customParsed && 'issue' in customParsed && customParsed.issue !== 'empty'
      ? customParsed.issue
      : null;
  const customHint = customRange
    ? customIssue === 'format'
      ? t('billing.amount.formatError', { digits: 2 })
      : t(customIssue === 'range' ? 'billing.amount.rangeError' : 'billing.amount.rangeHint', {
          min: amountOf(customRange.min),
          max: amountOf(customRange.max),
        })
    : null;

  useEffect(() => {
    if (focusCustomRef.current && selected?.kind === 'custom') {
      focusCustomRef.current = false;
      customInputRef.current?.focus();
    }
  });

  const submit = () => {
    if (!canPay || !selected || !option || unitAmount === null || selectedFace === null) return;
    const text = message.trim();
    onSubmit(
      {
        offerCode: selected.offer.code,
        ...(selected.kind === 'custom' ? { amount: unitAmount } : {}),
        quantity: effectiveQuantity,
        faceCode: selectedFace,
        senderName,
        message: text ? text : null,
        purchaseOptionId: option.id,
      },
      unitAmount,
    );
  };

  const quantityHint = (() => {
    if (!policy) return null;
    if (policy.remaining === 0) {
      return t('billing.giftCardPurchase.quantityLimitReached', {
        limit: policy.dailyLimit,
        hours: policy.windowHours,
      });
    }
    const hint = t('billing.giftCardPurchase.quantityHint', {
      limit: policy.dailyLimit,
      hours: policy.windowHours,
      remaining: policy.remaining,
    });
    if (
      policy.maxOrderAmount !== null &&
      selected &&
      maxQuantity < Math.min(policy.maxQuantityPerOrder, policy.remaining)
    ) {
      return `${hint} · ${t('billing.giftCardPurchase.orderAmountCap', { amount: amountOf(policy.maxOrderAmount) })}`;
    }
    return hint;
  })();

  const faceName = (face: string) => {
    const style = faceStyles.get(face);
    return (style && giftCardFaceName(style.names, locale)) ??
      t(`billing.giftCardPurchase.faces.${face}`, { defaultValue: face });
  };
  const cardLabel = unitAmount === null
    ? t('billing.giftCardPurchase.previewLabel')
    : t('billing.giftCard.cardLabel', { amount: amountOf(unitAmount) });

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[calc(100dvh-40px)] w-[calc(100vw-40px)] max-w-[780px] flex-col',
            '-translate-x-1/2 -translate-y-1/2 overflow-hidden',
            'text-[var(--text-primary)] focus:outline-none',
          )}
          aria-describedby={undefined}
        >
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[var(--border-default)] px-6 py-5">
            <div>
              <Dialog.Title className="text-lg font-medium">
                {t('billing.giftCardPurchase.title')}
              </Dialog.Title>
              <p className="mt-1 text-12 leading-[1.667] text-[var(--text-secondary)]">
                {t('billing.giftCardPurchase.subtitle')}
              </p>
            </div>
            <Dialog.Close asChild>
              <Button
                variant="secondary"
                size="md"
                className="w-8 shrink-0 border-transparent bg-transparent px-0 text-[var(--text-tertiary)]"
                aria-label={t('billing.actions.close')}
              >
                <X size={16} aria-hidden />
              </Button>
            </Dialog.Close>
          </div>

          <div className="grid min-h-0 flex-1 overflow-y-auto md:grid-cols-[340px_minmax(0,1fr)]">
            <div className="border-b border-[var(--border-default)] bg-[var(--surface-hover-soft)] px-6 py-5 md:border-b-0 md:border-r">
              <p className="text-12 text-[var(--text-secondary)]">
                {t('billing.giftCardPurchase.previewLabel')}
              </p>
              <GiftCardStack
                className="mt-2.5"
                faceCode={previewFace}
                face={faceStyles.get(previewFace) ?? null}
                amount={unitAmount ?? ''}
                currency={BILLING_CURRENCY}
                count={effectiveQuantity}
                label={cardLabel}
              />
              <div className="mt-3 text-center">
                <p className="text-12 leading-[1.667] text-[var(--text-secondary)]">
                  {t('billing.giftCard.from', { sender: senderName || '—' })}
                </p>
                {message.trim() && (
                  <p className="mt-1.5 text-13 leading-[1.54] text-[var(--text-primary)] [overflow-wrap:anywhere]">
                    {message.trim()}
                  </p>
                )}
              </div>
              {effectiveQuantity > 1 && (
                <p className="mt-3.5 text-center text-11 leading-[1.455] text-[var(--text-tertiary)]">
                  {t('billing.giftCardPurchase.sameCards', { count: effectiveQuantity })}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-5 px-6 py-5">
              <section aria-labelledby="gift-card-face-label">
                <div className="flex items-center justify-between gap-2">
                  <p id="gift-card-face-label" className="text-12 text-[var(--text-secondary)]">
                    {t('billing.giftCardPurchase.fields.face')}
                  </p>
                  <span className="text-12 text-[var(--text-tertiary)]">{faceName(previewFace)}</span>
                </div>
                <div className="mt-2 grid grid-cols-4 gap-2.5" role="group" aria-labelledby="gift-card-face-label">
                  {faces.map((face) => (
                    <button
                      key={face}
                      type="button"
                      aria-pressed={face === selectedFace}
                      aria-label={faceName(face)}
                      onClick={() => setFaceCode(face)}
                      className={cn(
                        'rounded-xl border-[1.5px] p-0.5 transition-colors',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                        face === selectedFace
                          ? 'border-[var(--text-primary)]'
                          : 'border-transparent hover:border-[var(--border-default)]',
                      )}
                    >
                      <GiftCardFace faceCode={face} face={faceStyles.get(face) ?? null} className="rounded-lg" />
                    </button>
                  ))}
                </div>
              </section>

              <section aria-labelledby="gift-card-amount-label">
                <p id="gift-card-amount-label" className="text-12 text-[var(--text-secondary)]">
                  {t('billing.giftCardPurchase.fields.amount')}
                </p>
                <div className="mt-2 grid grid-cols-3 gap-2" role="group" aria-labelledby="gift-card-amount-label">
                  {offers.map((entry) => {
                    const active = entry.offer.code === selected?.offer.code;
                    const unavailable = policy !== null && capOf(entry) === 0 && policy.remaining > 0;
                    return (
                      <button
                        key={entry.offer.code}
                        type="button"
                        aria-pressed={active}
                        disabled={unavailable}
                        onClick={() => {
                          if (entry.kind === 'custom') focusCustomRef.current = true;
                          setOfferCode(entry.offer.code);
                          setPurchaseOptionId(null);
                        }}
                        className={cn(
                          'h-[52px] rounded-lg transition-colors',
                          entry.kind === 'fixed'
                            ? 'text-16 font-semibold tabular-nums tracking-[-0.01em]'
                            : 'px-2 text-13 font-medium leading-[1.25]',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                          active
                            ? 'border-[1.5px] border-[var(--text-primary)] bg-[var(--surface-chip)]'
                            : 'border border-[var(--border-default)] bg-[var(--surface-elevated)] hover:bg-[var(--surface-hover-soft)]',
                          'disabled:cursor-not-allowed disabled:opacity-50',
                        )}
                      >
                        {entry.kind === 'fixed' ? amountOf(entry.offer.amount) : t('billing.amount.custom')}
                      </button>
                    );
                  })}
                </div>
                {selected?.kind === 'custom' && (
                  <div className="mt-2.5">
                    <Input
                      inputRef={customInputRef}
                      size="lg"
                      value={customAmount}
                      onChange={setCustomAmount}
                      inputMode="decimal"
                      autoComplete="off"
                      ariaLabel={t('billing.amount.custom')}
                      aria-describedby="gift-card-custom-amount-hint"
                      placeholder={t('billing.amount.placeholder')}
                      error={customIssue !== null}
                      inputClassName="pr-14 text-14 tabular-nums"
                      trailing={
                        <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-12 text-[var(--text-tertiary)]">
                          {BILLING_CURRENCY.toUpperCase()}
                        </span>
                      }
                    />
                    {customHint && (
                      <p
                        id="gift-card-custom-amount-hint"
                        className={cn(
                          'mt-1.5 text-12 leading-[1.667]',
                          customIssue ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]',
                        )}
                      >
                        {customHint}
                      </p>
                    )}
                  </div>
                )}
              </section>

              <section aria-labelledby="gift-card-quantity-label">
                <p id="gift-card-quantity-label" className="text-12 text-[var(--text-secondary)]">
                  {t('billing.giftCardPurchase.fields.quantity')}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-3">
                  <div className="inline-flex h-9 items-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)]">
                    <Button
                      variant="secondary"
                      tone="quiet"
                      size="lg"
                      className="w-9 px-0"
                      aria-label={t('billing.giftCardPurchase.decrease')}
                      disabled={effectiveQuantity <= 1}
                      onClick={() => setQuantity(effectiveQuantity - 1)}
                    >
                      <Minus size={14} aria-hidden />
                    </Button>
                    <span
                      aria-live="polite"
                      aria-labelledby="gift-card-quantity-label"
                      className="min-w-[30px] text-center text-14 font-semibold tabular-nums"
                    >
                      {effectiveQuantity}
                    </span>
                    <Button
                      variant="secondary"
                      tone="quiet"
                      size="lg"
                      className="w-9 px-0"
                      aria-label={t('billing.giftCardPurchase.increase')}
                      disabled={effectiveQuantity >= maxQuantity}
                      onClick={() => setQuantity(effectiveQuantity + 1)}
                    >
                      <Plus size={14} aria-hidden />
                    </Button>
                  </div>
                  {policyState.kind === 'loading' && <Spinner size={14} className="text-[var(--text-tertiary)]" />}
                  {quantityHint && (
                    <span className="min-w-0 text-12 leading-[1.667] text-[var(--text-tertiary)]">{quantityHint}</span>
                  )}
                </div>
              </section>

              <FormField
                label={t('billing.giftCardPurchase.fields.sender')}
                error={senderTooLong
                  ? t('billing.giftCardPurchase.fields.tooLong', { max: policy?.maxSenderNameLength })
                  : undefined}
                labelAction={
                  senderName ? (
                    <span className="truncate text-12 text-[var(--text-tertiary)]">
                      {t('billing.giftCardPurchase.fields.senderHint', { sender: senderName })}
                    </span>
                  ) : undefined
                }
              >
                {(control) => (
                  <Input
                    id={control.id}
                    aria-describedby={control['aria-describedby']}
                    aria-invalid={control['aria-invalid']}
                    value={sender}
                    onChange={(value) => {
                      senderEditedRef.current = true;
                      setSender(value);
                    }}
                    maxLength={policy?.maxSenderNameLength ?? 40}
                    placeholder={t('billing.giftCardPurchase.fields.senderPlaceholder')}
                    autoComplete="off"
                  />
                )}
              </FormField>

              <FormField
                label={t('billing.giftCardPurchase.fields.message')}
                error={messageTooLong
                  ? t('billing.giftCardPurchase.fields.tooLong', { max: policy?.maxMessageLength })
                  : undefined}
                labelAction={
                  <span className="text-12 tabular-nums text-[var(--text-tertiary)]">
                    {message.length} / {policy?.maxMessageLength ?? 120}
                  </span>
                }
              >
                {(control) => (
                  <Textarea
                    id={control.id}
                    aria-describedby={control['aria-describedby']}
                    aria-invalid={control['aria-invalid']}
                    value={message}
                    onChange={setMessage}
                    rows={2}
                    maxLength={policy?.maxMessageLength ?? 120}
                    placeholder={t('billing.giftCardPurchase.fields.messagePlaceholder')}
                    className="resize-none"
                  />
                )}
              </FormField>

              {selected && showPaymentMethod && (
                <section aria-labelledby="gift-card-payment-label">
                  <p id="gift-card-payment-label" className="text-12 text-[var(--text-secondary)]">
                    {t('billing.giftCardPurchase.fields.paymentMethod')}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2" role="group" aria-labelledby="gift-card-payment-label">
                    {selected.purchaseOptions.map((item) => {
                      const Icon = {
                        alipay: AlipayIcon,
                        stripe: item.paymentAction === 'QR_CODE' ? CircleDollarSign : CreditCard,
                        wechat_pay: WechatPayIcon,
                      }[item.provider];
                      return (
                        <Button
                          key={item.id}
                          variant="secondary"
                          aria-pressed={item.id === option?.id}
                          className={cn(item.id === option?.id && '[--button-face-border:var(--text-primary)]')}
                          onClick={() => {
                            setPurchaseOptionId(item.id);
                            setPreferredProvider(item.provider);
                          }}
                        >
                          <Icon className="size-4 shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
                          {t(`billing.providers.${item.provider}`)}
                        </Button>
                      );
                    })}
                  </div>
                </section>
              )}

              {policyState.kind === 'error' && (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] px-3.5 py-2.5">
                  <p className="text-12 text-[var(--text-secondary)]">
                    {t('billing.giftCardPurchase.loadFailed')}
                  </p>
                  <Button variant="secondary" size="sm" compact onClick={() => void loadPolicy()}>
                    {t('billing.actions.retry')}
                  </Button>
                </div>
              )}

              <div className="space-y-1 text-12 text-[var(--text-secondary)]">
                <p>{t('billing.giftCardPurchase.refundNote')}</p>
                <p>
                  {parseLegalSegments(t('billing.giftCardPurchase.termsNote')).map((segment, index) =>
                    segment.kind === 'text' ? (
                      <span key={index}>{segment.text}</span>
                    ) : (
                      <a
                        key={index}
                        href={LEGAL_LINKS.giftCardTerms}
                        onClick={(event) => {
                          event.preventDefault();
                          void window.electronAPI?.openExternal?.(LEGAL_LINKS.giftCardTerms).catch(() => undefined);
                        }}
                        className="text-[var(--text-primary)] underline underline-offset-2 hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                      >
                        {segment.text}
                      </a>
                    ),
                  )}
                </p>
              </div>
            </div>
          </div>

          <div className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] px-6 py-3">
            <div className="flex items-baseline gap-2.5" aria-live="polite">
              <span
                className={cn(
                  'text-24 font-semibold tracking-[-0.02em] tabular-nums',
                  total === null && 'text-[var(--text-tertiary)]',
                )}
              >
                {total === null ? '—' : amountOf(total)}
              </span>
              {unitAmount !== null && (
                <span className="text-12 text-[var(--text-secondary)]">
                  {t('billing.giftCardPurchase.totalDetail', {
                    count: effectiveQuantity,
                    amount: amountOf(unitAmount),
                  })}
                </span>
              )}
            </div>
            <div className="flex gap-2.5">
              <Button variant="secondary" size="lg" onClick={onClose}>
                {t('billing.giftCardPurchase.cancel')}
              </Button>
              <Button variant="cta" size="lg" disabled={!canPay} onClick={submit}>
                {t('billing.giftCardPurchase.pay')}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

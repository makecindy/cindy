import { Button } from '@/components/ui/button';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { AgentKind, ProviderView } from '@cindy/model-providers';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';

import type {
  ModelPriceOverrideDesiredQuote,
  ModelPriceOverrideTarget,
  ModelPriceOverrideView,
} from '../../../shared/modelPriceOverride';
import type { UnionModelRow } from './UnifiedModelList';
import { providersSettings } from './ProvidersSection.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useModelSettingsSource } from './modelSettingsSource';

const AGENT_LABEL: Record<AgentKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

interface Props {
  provider: ProviderView;
  row: UnionModelRow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  presentation?: 'dialog' | 'inline';
  referenceDetails?: ReactNode | ((agent: AgentKind) => ReactNode);
  subscriptionPricing?: (agent: AgentKind) => boolean;
  onPendingChange?: (pending: boolean) => void;
}

interface FormState {
  currency: 'USD' | 'CNY';
  input: string;
  output: string;
  cacheRead: string;
  cacheCreate: string;
}

const EMPTY_FORM: FormState = {
  currency: 'USD',
  input: '',
  output: '',
  cacheRead: '',
  cacheCreate: '',
};

function formFromView(view: ModelPriceOverrideView | null | undefined): FormState {
  const quote = view?.effective ?? view?.reference;
  const empty = { ...EMPTY_FORM, currency: view?.allowedCurrencies?.[0] ?? EMPTY_FORM.currency };
  return quote
    ? {
        currency: quote.currency ?? empty.currency,
        input: quote.inputPerMtok?.toString() ?? '',
        output: quote.outputPerMtok?.toString() ?? '',
        cacheRead: quote.cacheReadPerMtok?.toString() ?? '',
        cacheCreate: quote.cacheCreatePerMtok?.toString() ?? '',
      }
    : empty;
}

const DECIMAL_PRICE = /^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseOptionalPrice(value: string): number | null | 'invalid' {
  const text = value.trim().replace(/[０-９．]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
  if (!text) return null;
  const match = DECIMAL_PRICE.exec(text);
  if (!match) return 'invalid';
  if (!/[1-9]/.test(match[2])) return 0;
  const parsed = match[1] === '-' ? Number.NaN : Number(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 'invalid';
}

function parseRequiredPrice(value: string): number | null {
  const parsed = parseOptionalPrice(value);
  return parsed === 'invalid' ? null : parsed;
}

export function ModelPriceOverrideDialog({ provider, row, open, onOpenChange, presentation = 'dialog', referenceDetails, subscriptionPricing, onPendingChange }: Props) {
  const inline = presentation === 'inline';
  const { t, i18n } = useTranslation();
  const pricingSetting = useSettingDefinition(providersSettings.modelPricing, t);
  const [agent, setAgent] = useState<AgentKind>(row.avail[0]);
  const [loadedQuote, setLoadedQuote] = useState<{
    target: ModelPriceOverrideTarget;
    view: ModelPriceOverrideView;
  } | null>(null);
  const [draft, setForm] = useState<FormState>(EMPTY_FORM);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const loadedTarget = loadedQuote?.target;
  const matchesRow = loadedTarget?.providerId === provider.id &&
    row.avail.includes(loadedTarget.agent) && row.byAgent[loadedTarget.agent]?.id === loadedTarget.modelId;
  const view = inline && !matchesRow ? null : loadedQuote?.view ?? null;
  const displayedAgent = inline && matchesRow ? loadedTarget.agent : agent;
  const pricingPending = loading || displayedAgent !== agent;
  const form = view ? draft : EMPTY_FORM;
  const isSubscription =
    (subscriptionPricing?.(displayedAgent) ?? false) ||
    provider.access?.kind === 'subscription' ||
    view?.effective?.source === 'subscription-reference' ||
    view?.reference?.source === 'subscription-reference';
  const writableCurrencies = view?.allowedCurrencies ?? [];
  const referenceCurrency = (view?.effective ?? view?.reference)?.currency;
  const currencies = referenceCurrency && !writableCurrencies.includes(referenceCurrency)
    ? [...writableCurrencies, referenceCurrency] : writableCurrencies;
  const canWriteCurrency = writableCurrencies.includes(form.currency);
  const changeCurrency = (currency: FormState['currency']) => {
    if (!view || currency === form.currency) return;
    const baseline = formFromView(view);
    if (!writableCurrencies.includes(baseline.currency)) {
      setForm(currency === baseline.currency ? baseline : { ...EMPTY_FORM, currency });
    } else {
      setForm(current => ({ ...current, currency }));
    }
  };
  const pendingRef = useRef(false);
  const currencyOpenRef = useRef(false);
  const setPending = (pending: boolean) => {
    pendingRef.current = pending;
    setSaving(pending);
    onPendingChange?.(pending);
  };
  const source = useModelSettingsSource();
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const maker = () => sourceRef.current?.maker ?? window.electronAPI.maker;

  const model = row.byAgent[agent];
  const target = useMemo(
    () => (model ? { providerId: provider.id, agent, modelId: model.id } : null),
    [agent, model, provider.id],
  );

  const primaryInputRef = useRef<HTMLInputElement | null>(null);
  const resetButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreResetFocus = () => {
    if (inline && document.activeElement === resetButtonRef.current) primaryInputRef.current?.focus();
  };

  const mutationEpochRef = useRef(0);
  useEffect(() => {
    mutationEpochRef.current += 1;
    if (inline) setPending(false);
  }, [open, target]);
  useEffect(
    () => () => {
      mutationEpochRef.current += 1;
      onPendingChange?.(false);
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    if (!row.avail.includes(agent)) setAgent(row.avail[0]);
  }, [agent, open, row]);

  useEffect(() => {
    if (!open || !target) return;
    let cancelled = false;
    setLoading(true);
    if (!inline) setLoadedQuote(null);
    void maker()
      .getModelPriceOverride(target)
      .then((next) => {
        if (cancelled) return;
        setLoadedQuote({ target, view: next });
        setForm(formFromView(next));
      })
      .catch(() => {
        if (cancelled) return;
        setLoadedQuote(null);
        toast.error(t('settings.providers.models.priceOverride.loadFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, target, t, inline]);

  const save = async () => {
    if (!target || !view || !canWriteCurrency || pricingPending || (inline && (pendingRef.current || !view.editable))) return false;
    const inputPerMtok = parseRequiredPrice(form.input);
    const outputPerMtok = parseRequiredPrice(form.output);
    const cacheReadPerMtok = parseOptionalPrice(form.cacheRead);
    const cacheCreatePerMtok = parseOptionalPrice(form.cacheCreate);
    if (
      inputPerMtok === null ||
      outputPerMtok === null ||
      cacheReadPerMtok === 'invalid' ||
      cacheCreatePerMtok === 'invalid'
    ) {
      if (inline) setForm(formFromView(view));
      const invalidLabels = [
        inputPerMtok === null && ['input', form.input],
        outputPerMtok === null && ['output', form.output],
        cacheReadPerMtok === 'invalid' && ['cacheRead', form.cacheRead],
        cacheCreatePerMtok === 'invalid' && ['cacheWrite', form.cacheCreate],
      ].filter((entry): entry is [string, string] => Boolean(entry));
      const fields = (labels: string[]) => ({
        fields: new Intl.ListFormat(i18n?.resolvedLanguage ?? i18n?.language, { style: 'short', type: 'conjunction' })
          .format(labels.map(label => t('settings.providers.models.priceOverride.' + label))),
      });
      const commaLabels = invalidLabels.filter(([, text]) => /[,，]/.test(text)).map(([label]) => label);
      const otherLabels = invalidLabels.filter(([, text]) => !/[,，]/.test(text)).map(([label]) => label);
      if (commaLabels.length) toast.error(t('settings.providers.models.priceOverride.invalidSeparator', fields(commaLabels)));
      if (otherLabels.length) toast.error(otherLabels.join() === 'input,output'
        ? t('settings.providers.models.priceOverride.invalid')
        : t('settings.providers.models.priceOverride.invalidFields', fields(otherLabels)));
      return false;
    }
    const desired: ModelPriceOverrideDesiredQuote = {
      currency: form.currency,
      inputPerMtok,
      outputPerMtok,
      cacheReadPerMtok,
      cacheCreatePerMtok,
    };
    if (inline) {
      const previous = formFromView(view);
      if (desired.currency === previous.currency && inputPerMtok === parseRequiredPrice(previous.input) &&
          outputPerMtok === parseRequiredPrice(previous.output) && cacheReadPerMtok === parseOptionalPrice(previous.cacheRead) &&
          cacheCreatePerMtok === parseOptionalPrice(previous.cacheCreate)) {
        setForm(previous);
        return true;
      }
    }
    setPending(true);
    const epoch = mutationEpochRef.current;
    try {
      const next = await maker().setModelPriceOverride(target, desired);
      if (mutationEpochRef.current !== epoch) return false;
      setLoadedQuote({ target, view: next });
      setForm(formFromView(next));
      toast.success(t('settings.providers.models.priceOverride.saved'));
      if (!inline) onOpenChange(false);
      return true;
    } catch {
      if (mutationEpochRef.current !== epoch) return false;
      toast.error(t('settings.providers.models.priceOverride.saveFailed'));
      return false;
    } finally {
      if (!inline || mutationEpochRef.current === epoch) setPending(false);
    }
  };

  const reset = async () => {
    if (!target || (inline && (pricingPending || pendingRef.current || !view?.editable))) return;
    if (inline && view && !view.override) {
      restoreResetFocus();
      setForm(formFromView(view));
      return;
    }
    setPending(true);
    const epoch = mutationEpochRef.current;
    try {
      const next = await maker().resetModelPriceOverride(target);
      if (mutationEpochRef.current !== epoch) return;
      setLoadedQuote({ target, view: next });
      setForm(formFromView(next));
      restoreResetFocus();
      toast.success(t('settings.providers.models.priceOverride.resetDone'));
    } catch {
      if (mutationEpochRef.current !== epoch) return;
      toast.error(t('settings.providers.models.priceOverride.saveFailed'));
    } finally {
      if (!inline || mutationEpochRef.current === epoch) setPending(false);
    }
  };

  const fieldClass = cn(
    'h-9 w-full rounded-full border px-3 text-13 tabular-nums outline-none',
    'border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
    'text-[var(--settings-section-title)] focus:border-[var(--focus-ring)]',
  );

  if (inline) {
    const unavailable = pricingPending || !view?.editable;
    const dirty = view && JSON.stringify(form) !== JSON.stringify(formFromView(view));
    const details = !isSubscription && (typeof referenceDetails === 'function' ? referenceDetails(displayedAgent) : referenceDetails);
    return (
      <section {...pricingSetting.anchorProps} data-model-price-editor className="pt-5" aria-busy={saving || pricingPending}
        aria-label={t('settings.providers.models.advanced.pricing')}
        onBlur={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
          if (currencyOpenRef.current) return;
          if (dirty) void save();
        }}
        onKeyDown={(event) => {
          if (!(event.target instanceof HTMLElement)) return;
          if (event.nativeEvent.isComposing || event.repeat || event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            event.target.blur();
          } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
        }}>
        <div className="flex min-h-8 items-center justify-between gap-2">
          <h4 className="text-12 font-medium text-[var(--text-secondary)]">{t('settings.providers.models.advanced.pricing')}</h4>
          <Button ref={resetButtonRef} variant="secondary" compact type="button" disabled={unavailable || (!view?.override && !dirty)}
            aria-disabled={saving || undefined} onClick={() => void reset()}
            data-settings-search-action="Reset this model quote using its existing reset API">
            {t('settings.providers.models.priceOverride.resetShort')}
          </Button>
        </div>
        {isSubscription && <p className="mt-2 text-12 text-[var(--text-secondary)]">
          {t(
            view?.reference
              ? 'settings.providers.models.priceOverride.subscriptionEstimateHint'
              : 'settings.providers.models.subscription',
          )}
        </p>}
        {row.avail.length > 1 && <SegmentedControl className="mt-1.5" value={displayedAgent} disabled={saving || pricingPending}
          aria-label={t('settings.providers.custom.fields.protocols')}
          data-settings-search-action="Choose which engine quote to edit"
          onValueChange={(next) => {
            if (!dirty) setAgent(next);
            else void save().then((saved) => { if (saved) setAgent(next); });
          }} options={row.avail.map(candidate => ({ value: candidate, label: AGENT_LABEL[candidate] }))} />}
        {currencies.length > 1 && <div className="mt-2 flex items-center justify-between gap-4 text-12 text-[var(--text-secondary)]">
          {t('settings.providers.models.priceOverride.currency')}
          <Select {...pricingSetting.controlProps} label={t('settings.providers.models.priceOverride.currency')}
            size="compact" value={form.currency} disabled={unavailable}
            onOpenChange={(open) => { currencyOpenRef.current = open; }}
            onValueChange={(value) => { if (!pendingRef.current) changeCurrency(value as FormState['currency']); }}
            options={currencies.map(currency => ({ value: currency, label: currency }))} />
        </div>}
        {([['input', 'input'], ['output', 'output'], ['cacheRead', 'cacheRead'], ['cacheCreate', 'cacheWrite']] as const).map(([field, label]) => (
          <label key={field} className="flex min-h-[34px] flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-[var(--settings-theme-card-border)] py-2 last:border-b-0">
            <span className="shrink-0 text-13 text-[var(--text-secondary)]">{t('settings.providers.models.priceOverride.' + label)}</span>
            <span className="ml-auto inline-flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1 text-13 text-[var(--text-primary)]">
              <span aria-hidden className="shrink-0">{form.currency === 'CNY' ? '¥' : '$'}</span>
              <input ref={field === 'input' ? primaryInputRef : undefined} {...pricingSetting.controlProps} data-model-price-input type="text" inputMode="decimal"
                value={form[field]} placeholder="—" disabled={unavailable} readOnly={saving || !canWriteCurrency}
                aria-label={t('settings.providers.models.priceOverride.' + label)}
                onChange={(event) => setForm(current => ({ ...current, [field]: event.target.value }))}
                style={{ width: `calc(${Math.max(4, form[field].length + 1)}ch + var(--space-2) + 2px)`, maxWidth: '100%' }}
                className="h-8 min-w-0 shrink-0 rounded-full border border-transparent bg-transparent px-1 text-right text-13 tabular-nums text-[var(--text-primary)] outline-none hover:border-[var(--border-default)] focus:border-[var(--settings-input-border-focus)] focus:ring-2 focus:ring-[var(--focus-ring-soft)] placeholder:text-[var(--text-placeholder)] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" />
              <span className="shrink-0 whitespace-nowrap text-11 text-[var(--text-tertiary)]">{t('settings.providers.models.advanced.perMtok')}</span>
            </span>
          </label>
        ))}
        {details && <details className="mt-2 text-12 text-[var(--text-secondary)]">
          <summary className="cursor-pointer">{t('settings.providers.models.priceOverride.referenceDetails')}</summary>
          {details}
        </details>}
        {view?.conflict && <p className="mt-2 text-12 text-[var(--warning-fg)]">{t('settings.providers.models.priceOverride.conflict')}</p>}
        <p className="mt-2 text-11 text-[var(--text-tertiary)]">{t('settings.providers.models.priceOverride.description')}</p>
        {view?.registryUpdatedAt && view?.reference && <p className="mt-1 text-11 text-[var(--text-tertiary)]">
          {t('settings.providers.models.priceOverride.registryDate', { date: view.registryUpdatedAt.slice(0, 10) })}
        </p>}
      </section>
    );
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal-raised" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal-raised w-[520px] max-w-[92vw]',
            '-translate-x-1/2 -translate-y-1/2 overflow-hidden',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            primaryInputRef.current?.focus();
          }}
        >
          <header className="flex items-start justify-between gap-4 px-5 pb-3 pt-4">
            <div className="min-w-0">
              <Dialog.Title className="truncate text-15 font-medium text-[var(--settings-section-title)]">
                {t('settings.providers.models.priceOverride.title', { model: row.name })}
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-12 leading-[1.45] text-[var(--settings-section-desc)]">
                {t('settings.providers.models.priceOverride.description')}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                data-settings-search-action="Close the model price editor"
                type="button"
                aria-label={t('settings.providers.models.priceOverride.close')}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]"
              >
                <X size={15} />
              </button>
            </Dialog.Close>
          </header>

          <div className="flex flex-col gap-4 px-5 pb-5">
            {row.avail.length > 1 && (
              <SegmentedControl
                data-settings-search-action="Choose which engine quote to edit"
                aria-label={t('settings.providers.custom.fields.protocols')}
                value={agent}
                onValueChange={setAgent}
                disabled={saving}
                fullWidth
                options={row.avail.map((candidate) => ({
                  value: candidate,
                  label: AGENT_LABEL[candidate],
                }))}
              />
            )}

            {isSubscription && (
              <p className="text-12 text-[var(--text-secondary)]">
                {t(
                  view?.reference
                    ? 'settings.providers.models.priceOverride.subscriptionEstimateHint'
                    : 'settings.providers.models.subscription',
                )}
              </p>
            )}

            {view?.conflict && (
              <div className="flex gap-2 rounded-lg bg-[var(--warning-bg-soft)] px-3 py-2.5">
                <AlertTriangle size={15} className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
                <span className="text-12 leading-[1.45] text-[var(--text-secondary)]">
                  {t('settings.providers.models.priceOverride.conflict')}
                </span>
              </div>
            )}

            <div
              {...pricingSetting.anchorProps}
              className={cn('grid grid-cols-2 gap-3', loading && 'pointer-events-none opacity-60')}
            >
              <div className="col-span-2 flex flex-col gap-1.5">
                <span className="text-12 font-medium text-[var(--text-secondary)]">
                  {t('settings.providers.models.priceOverride.currency')}
                </span>
                <Select
                  {...pricingSetting.controlProps}
                  label={t('settings.providers.models.priceOverride.currency')}
                  width="full"
                  value={form.currency}
                  onValueChange={value => changeCurrency(value as FormState['currency'])}
                  options={currencies.map((currency) => ({
                    value: currency,
                    label: currency,
                  }))}
                />
              </div>
              {(
                [
                  ['input', 'input'],
                  ['output', 'output'],
                  ['cacheRead', 'cacheRead'],
                  ['cacheCreate', 'cacheWrite'],
                ] as const
              ).map(([field, label]) => (
                <label key={field} className="flex flex-col gap-1.5">
                  <span className="text-12 font-medium text-[var(--text-secondary)]">
                    {t(`settings.providers.models.priceOverride.${label}`)}
                  </span>
                  <input
                    {...pricingSetting.controlProps}
                    ref={field === 'input' ? primaryInputRef : undefined}
                    type="text"
                    inputMode="decimal"
                    value={form[field]}
                    readOnly={!canWriteCurrency}
                    placeholder={field.startsWith('cache') ? '—' : '0'}
                    onChange={(event) =>
                      setForm((current) => ({ ...current, [field]: event.target.value }))
                    }
                    className={fieldClass}
                  />
                </label>
              ))}
            </div>

            <p className="text-11 leading-[1.45] text-[var(--text-tertiary)]">
              {t('settings.providers.models.priceOverride.unit')}
              {view?.registryUpdatedAt
                ? ` · ${t('settings.providers.models.priceOverride.registryDate', {
                    date: view.registryUpdatedAt.slice(0, 10),
                  })}`
                : ''}
            </p>

            <footer className="flex items-center justify-between border-t border-[var(--border-default)] pt-3">
              <div>
                {view?.override && (
                  <Button
                    data-settings-search-action="Reset this model quote using its existing reset API"
                    variant="secondary"
                    size="md"
                    tone="quiet"
                    compact
                    type="button"
                    onClick={() => void reset()}
                    disabled={saving}
                  >
                    {t('settings.providers.models.priceOverride.reset')}
                  </Button>
                )}
              </div>
              <div className="flex gap-2">
                <Dialog.Close asChild>
                  <Button data-settings-search-action="Cancel editing the model quote" variant="secondary" size="md" compact type="button">
                    {t('settings.providers.models.priceOverride.cancel')}
                  </Button>
                </Dialog.Close>
                <Button
                  data-settings-search-action="Save the entered model quote"
                  variant="cta"
                  size="md"
                  compact
                  loading={saving}
                  type="button"
                  onClick={() => void save()}
                  disabled={loading || saving || !view || !canWriteCurrency}
                >
                  {t('settings.providers.models.priceOverride.save')}
                </Button>
              </div>
            </footer>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

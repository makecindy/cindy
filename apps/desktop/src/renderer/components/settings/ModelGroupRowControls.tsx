import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Pencil } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { sourceCreditsAmountText } from '@/features/model-groups/creditsBackup';
import { QUOTA_TEXT_COLOR_CLASSES } from '@/components/status/QuotaBar';
import { sourceQuotaTone } from '@/features/model-groups/sourceQuotaTone';
import type { sourceQuotaStatus } from '@/features/model-groups/sourceAvailability';
import type { CreditsBackup } from '@/features/model-groups/creditsBackup';

import {
  MODEL_GROUP_LIMITS,
  MODEL_GROUP_RESERVE_PERCENTS,
  MODEL_GROUP_TIERS,
  RECOMMENDED_MODEL_GROUP_RESERVE_PERCENT,
  modelGroupWeight,
  sanitizeModelGroupNote,
  sanitizeModelGroupReservePercent,
  type ModelGroupTier,
} from '../../../shared/modelGroups';
import { SettingsTextInput } from './SettingsTextInput';
import { modelGroupsSettings } from './ModelGroupsSection.settings-search';

export function sourceRowClassName(off: boolean | undefined, unavailable: boolean) {
  if (off) return '[&>span:nth-child(-n+2)]:opacity-60';
  if (unavailable) return '[&>span:first-child]:opacity-60 [&>span:nth-child(2)>span:first-child>span:first-child]:opacity-60';
}

export function sourceRowHint(hint: ReactNode, reason: string | false | null | undefined) {
  if (!reason) return hint;
  return (
    <span className="whitespace-normal [overflow-wrap:anywhere]">
      {hint}{hint && ' · '}<span className="text-[var(--form-field-hint)]">{reason}</span>
    </span>
  );
}

export function SourceQuotaBalance({ left, credits, usingCredits, creditsDisabled = false, className }: {
  left: number | null;
  credits: CreditsBackup | null;
  usingCredits: boolean;
  creditsDisabled?: boolean;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  return (
    <span data-source-quota-balance className={cn('tabular-nums', className)}>
      {left !== null && <span data-source-quota-percent className={sourceQuotaTone(left)}>{left}%</span>}
      {credits && <>
        {left !== null && ' · '}
        <span data-source-credits-balance className={usingCredits ? QUOTA_TEXT_COLOR_CLASSES.warn : 'text-[var(--text-secondary)]'}>
          {sourceCreditsAmountText(credits, t, i18n?.resolvedLanguage ?? i18n?.language, creditsDisabled)}
        </span>
      </>}
    </span>
  );
}

export function SourceCreditsControl({ status, checked, onChange }: {
  status: NonNullable<ReturnType<typeof sourceQuotaStatus>>;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  if (!status.credits) return <SourceQuotaBalance {...status} />;
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 align-middle">
      <SourceQuotaBalance {...status} />
      <label className="inline-flex cursor-pointer items-center gap-1.5">
        <Checkbox data-settings-search-action="Allows this route to use this source's credits after its subscription quota runs out"
          className="size-3" checked={checked} onChange={(event) => onChange(event.currentTarget.checked)} />
        <span>{t('modelGroups.settings.allowCredits')}</span>
      </label>
    </span>
  );
}

export function SourcePoolCreditsNote() {
  const { t } = useTranslation();
  return <span className="block text-[var(--text-secondary)]">{t('modelGroups.settings.poolCreditsNote')}</span>;
}

export type RouteKind = 'model' | 'provider';

export function RouteTypeSection({
  value,
  disabled = false,
  focusSelected = false,
  onSelect,
}: {
  value: RouteKind;
  disabled?: boolean;
  focusSelected?: boolean;
  onSelect(next: RouteKind, fromKeyboard: boolean): void;
}) {
  const { t } = useTranslation();
  const selectedButton = useRef<HTMLButtonElement>(null);
  const handedOffFocus = useRef(false);
  useLayoutEffect(() => {
    if (!focusSelected || disabled || handedOffFocus.current) return;
    selectedButton.current?.focus({ preventScroll: true });
    handedOffFocus.current = true;
  }, [focusSelected, disabled]);
  const options: { kind: RouteKind; title: string; description: string }[] = [
    {
      kind: 'model',
      title: t('modelGroups.settings.routeTypeModel'),
      description: t('modelGroups.sources.addModelHint'),
    },
    {
      kind: 'provider',
      title: t('modelGroups.settings.routeTypeProvider'),
      description: t('modelGroups.sources.addWholeHint'),
    },
  ];
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if (!forward && !backward) return;
    const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])')];
    if (radios.length < 2) return;
    const current = radios.indexOf(document.activeElement as HTMLButtonElement);
    const from = current >= 0 ? current : Math.max(0, radios.findIndex((item) => item.getAttribute('aria-checked') === 'true'));
    const next = radios[(from + (forward ? 1 : -1) + radios.length) % radios.length];
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.click();
  };
  return (
    <SettingsSection title={t('modelGroups.settings.routeType')}>
      <div
        role="radiogroup"
        aria-label={t('modelGroups.settings.routeType')}
        onKeyDown={handleKeyDown}
        className="grid grid-cols-1 gap-3 sm:grid-cols-2"
      >
        {options.map((option) => {
          const selected = value === option.kind;
          return (
            <button
              key={option.kind}
              type="button"
              role="radio"
              aria-checked={selected}
              ref={selected ? selectedButton : undefined}
              disabled={disabled}
              tabIndex={selected ? 0 : -1}
              data-route-type={option.kind}
              data-settings-search-action="Switches whether this route picks individual models or combines whole providers"
              onClick={(event) => { if (!selected && !disabled) onSelect(option.kind, event.detail === 0); }}
              className={cn(
                'flex items-start gap-3 rounded-xl border px-[18px] py-4 text-left outline-none transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] disabled:cursor-not-allowed disabled:opacity-60',
                selected
                  ? 'border-[var(--settings-menu-border-selected)] bg-[var(--settings-menu-bg-selected)]'
                  : 'border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] hover:bg-[var(--settings-menu-bg-hover)]',
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full border-2 transition-colors duration-[var(--motion-fast)]',
                  selected
                    ? 'border-[var(--accent-emphasis)]'
                    : 'border-[var(--text-tertiary)]',
                )}
              >
                {selected && <span className="size-2 rounded-full bg-[var(--accent-emphasis)]" />}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-13 font-medium leading-[1.5] text-[var(--settings-section-sublabel)]">
                  {option.title}
                </span>
                <span className="text-12 leading-[1.45] text-[var(--text-secondary)] [text-wrap:pretty]">
                  {option.description}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </SettingsSection>
  );
}

export function RouteTypeSelect({
  value,
  disabled = false,
  onSelect,
}: {
  value: RouteKind;
  disabled?: boolean;
  onSelect(next: RouteKind, fromKeyboard: boolean): void;
}) {
  const { t } = useTranslation();
  return (
    <Select
      label={t('modelGroups.settings.routeType')}
      value={value}
      disabled={disabled}
      size="compact"
      contentClassName="w-[280px]"
      data-settings-search-action="Switches whether this route picks individual models or combines whole providers"
      options={[
        {
          value: 'model',
          label: t('modelGroups.settings.routeTypeModel'),
          description: t('modelGroups.sources.addModelHint'),
        },
        {
          value: 'provider',
          label: t('modelGroups.settings.routeTypeProvider'),
          description: t('modelGroups.sources.addWholeHint'),
        },
      ]}
      onValueChange={(next) => {
        if ((next === 'model' || next === 'provider') && next !== value && !disabled) {
          onSelect(next, false);
        }
      }}
    />
  );
}

export function EditableRouteTitle({ value, label, hint, onCommit }: {
  value: string;
  label: string;
  hint: string;
  onCommit(next: string): Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const sent = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) {
      setDraft(value);
      sent.current = null;
    }
  }, [value, editing]);

  useLayoutEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  const cancel = () => {
    sent.current = null;
    setDraft(value);
    setEditing(false);
  };

  const commit = () => {
    const next = draft.trim().slice(0, MODEL_GROUP_LIMITS.name);
    if (!next || next === value) {
      cancel();
      return;
    }
    if (next === sent.current) return;
    sent.current = next;
    void onCommit(next).then((ok) => {
      if (sent.current === next) sent.current = null;
      if (ok) setEditing(false);
    });
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        aria-label={label}
        data-model-group-title-input
        data-settings-search-action="Renames one route; the routes list is indexed by its section entry"
        value={draft}
        maxLength={MODEL_GROUP_LIMITS.name}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }
        }}
        className="-my-0.5 w-80 max-w-full min-w-0 rounded-lg border border-[var(--accent-emphasis)] bg-[var(--settings-theme-card-bg)] px-2 py-0.5 text-20 font-medium leading-[1.3] text-[var(--settings-section-title)] outline-none ring-2 ring-[var(--focus-ring-soft)]"
      />
    );
  }

  return (
    <button
      type="button"
      aria-label={label}
      title={hint}
      data-model-group-title-edit
      data-settings-search-action="Renames one route; the routes list is indexed by its section entry"
      onClick={() => {
        setDraft(value);
        sent.current = null;
        setEditing(true);
      }}
      className="group -my-0.5 inline-flex max-w-full min-w-0 items-center gap-2 rounded-lg border border-transparent px-2 py-0.5 text-left text-20 font-medium leading-[1.3] text-[var(--settings-section-title)] outline-none transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] hover:border-[var(--settings-theme-card-border)] hover:bg-[var(--surface-chip)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
    >
      <span className="min-w-0 truncate">{value}</span>
      <Pencil
        size={14}
        aria-hidden="true"
        className="shrink-0 text-[var(--text-tertiary)] transition-colors duration-[var(--motion-fast)] group-hover:text-[var(--text-secondary)] group-focus-visible:text-[var(--text-secondary)]"
      />
    </button>
  );
}

export function RouteNoteRow({ value, label, hint, placeholder, onCommit }: {
  value: string;
  label: string;
  hint: string;
  placeholder: string;
  onCommit(next: string | undefined): Promise<boolean>;
}) {
  const [draft, setDraft] = useState(value);
  const sent = useRef<string | null>(null);
  useEffect(() => {
    setDraft(value);
    sent.current = null;
  }, [value]);
  const commit = () => {
    const next = sanitizeModelGroupNote(draft);
    const nextValue = next ?? '';
    setDraft(nextValue);
    if (nextValue === value) {
      sent.current = null;
      return;
    }
    if (nextValue === sent.current) return;
    sent.current = nextValue;
    void onCommit(next).then((ok) => {
      if (!ok && sent.current === nextValue) {
        sent.current = null;
        setDraft(value);
      }
    });
  };
  return (
    <SettingsRow
      title={label}
      hint={hint}
      wrap
      trailing={
        <div className="w-[320px] max-w-full">
          <Textarea
            aria-label={label}
            data-model-group-note
            data-settings-search-action="Sets a usage note for this custom route so AI knows when to pick it"
            rows={2}
            maxLength={MODEL_GROUP_LIMITS.note}
            placeholder={placeholder}
            value={draft}
            onChange={setDraft}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                commit();
              }
            }}
            className="min-h-[60px] resize-y leading-[1.45]"
          />
        </div>
      }
    />
  );
}

export function RowIconButton({ label, onClick, disabled, children }: {
  label: string;
  onClick(): unknown;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <Tip text={label} disabled={disabled}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={() => void onClick()}
        data-settings-search-action="Removes one source from a route"
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] outline-none transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] enabled:hover:bg-[var(--surface-chip)] enabled:hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] disabled:opacity-40"
      >
        {children}
      </button>
    </Tip>
  );
}

export function WeightInput({ value, label, onCommit }: { value: number; label: string; onCommit(next: number): Promise<boolean> }) {
  const [draft, setDraft] = useState(String(value));
  const sent = useRef<number | null>(null);
  const commit = () => {
    const parsed = Number(draft.trim());
    if (!draft.trim() || !Number.isFinite(parsed)) { setDraft(String(value)); return; }
    const next = modelGroupWeight(parsed);
    setDraft(String(next));
    if (next === value || next === sent.current) return;
    sent.current = next;
    void onCommit(next).then((saved) => { if (!saved) { sent.current = null; setDraft(String(value)); } });
  };
  return (
    <SettingsTextInput
      aria-label={label}
      data-settings-search-action="Sets how many new tasks one source gets when a route picks by weight"
      data-model-group-weight
      value={draft}
      size="sm"
      inputMode="numeric"
      maxLength={4}
      onChange={(next) => setDraft(next.replace(/[^0-9]/g, ''))}
      onBlur={commit}
      onKeyDown={(event) => { if (event.key === 'Enter') commit(); }}
      className="w-[64px] shrink-0"
      inputClassName="text-right tabular-nums"
    />
  );
}

export function TierSelect({ value, label, onChange }: {
  value: ModelGroupTier;
  label: string;
  onChange(next: ModelGroupTier): void;
}) {
  const { t } = useTranslation();
  const options = useMemo(() => MODEL_GROUP_TIERS.map((tier) => ({
    value: tier, label: t(`modelGroups.settings.tierOptions.${tier}`),
  })), [t]);
  return (
    <Select
      data-setting-id={modelGroupsSettings.routes.id}
      label={label}
      value={value}
      options={options}
      width="xs"
      onValueChange={(next) => onChange(next as ModelGroupTier)}
    />
  );
}

const NO_RESERVE_VALUE = '0';

export function ReservePercentRow({ value, onChange }: {
  value: number | undefined;
  onChange(next: number | undefined): void;
}) {
  const { t } = useTranslation();
  const normalized = sanitizeModelGroupReservePercent(value);
  const options = useMemo(() => {
    const presets: number[] = [...MODEL_GROUP_RESERVE_PERCENTS];
    if (normalized !== undefined && !presets.includes(normalized)) {
      presets.push(normalized);
      presets.sort((a, b) => a - b);
    }
    return [
      { value: NO_RESERVE_VALUE, label: t('modelGroups.settings.reservePercent.off') },
      ...presets.map((percent) => ({
        value: String(percent),
        label: percent === RECOMMENDED_MODEL_GROUP_RESERVE_PERCENT
          ? t('modelGroups.settings.reservePercent.optionRecommended', { percent })
          : t('modelGroups.settings.reservePercent.option', { percent }),
      })),
    ];
  }, [normalized, t]);
  return (
    <SettingsRow
      title={t('modelGroups.settings.reservePercent.title')}
      hint={t('modelGroups.settings.reservePercent.hint')}
      wrap
      trailing={
        <Select
          data-setting-id={modelGroupsSettings.routes.id}
          data-model-group-reserve-percent
          data-settings-search-action="Sets the minimum remaining quota percentage that stops this route from using a source"
          label={t('modelGroups.settings.reservePercent.title')}
          value={normalized !== undefined ? String(normalized) : NO_RESERVE_VALUE}
          options={options}
          width="sm"
          onValueChange={(next) => onChange(sanitizeModelGroupReservePercent(Number(next)))}
        />
      }
    />
  );
}

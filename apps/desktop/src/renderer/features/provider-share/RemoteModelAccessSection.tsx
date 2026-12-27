import { MemberBudgetEditor, parseBudgetPercent, type MemberBudgetDraft } from './MemberBudgetEditor';
import { isProviderShareMemberBudget } from '../../../shared/providerShareBudget';
import { useEffect, useId, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { unifiedModelKeyId } from '@cindy/model-providers';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Checkbox } from '@/components/ui/checkbox';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SettingsCard, SettingsField, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';
import { isProviderManagementOutdated, providerShareManagementCommand } from '../provider-group/providerManagement';
import {
  MAX_SHARE_RESERVE_PERCENT,
  type RemoteModelAccessView,
  type RemoteModelSelection,
} from '../../../shared/remoteModelAccess';
import { ProviderShareDialog, ProviderShareDialogFooter, ProviderShareDialogTitle } from './ProviderShareDialog';

const key = 'providerShare.modelAccess.';
const SHARE_RESERVE_PRESETS = [0, 10, 20, 30, 50] as const;

function clampShareReserve(value: number): number {
  return Math.max(0, Math.min(MAX_SHARE_RESERVE_PERCENT, Math.round(value)));
}

function ShareReserveRow({
  value,
  inherited,
  disabled,
  onChange,
}: {
  value: number | null;
  inherited: number;
  disabled: boolean;
  onChange(next: number | null): void;
}) {
  const { t } = useTranslation();
  const inputId = useId();
  const hintId = useId();
  const effective = value === null ? inherited : value;
  const [draft, setDraft] = useState(String(effective));
  const [editing, setEditing] = useState(false);
  const skipBlurCommit = useRef(false);
  const dirty = useRef(false);

  useEffect(() => {
    if (!editing && !disabled) setDraft(String(effective));
  }, [disabled, effective, editing]);

  const parsed = draft.trim() === '' ? null : /^\d+$/.test(draft.trim()) ? Number(draft.trim()) : Number.NaN;
  const outOfRange = parsed !== null && (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_SHARE_RESERVE_PERCENT);

  const commit = (next: number | null) => {
    const normalized = next === null ? null : clampShareReserve(next);
    setDraft(String(normalized === null ? inherited : normalized));
    if (normalized !== value) onChange(normalized);
  };

  const commitDraft = () => {
    if (parsed === null || !Number.isFinite(parsed)) {
      setDraft(String(effective));
      return;
    }
    commit(clampShareReserve(parsed));
  };

  const hintText = value === null
    ? (inherited > 0
        ? t(`${key}shareReserve.hintFollowActive`, { percent: inherited })
        : t(`${key}shareReserve.hintFollowOff`))
    : value === 0
      ? t(`${key}shareReserve.hintOff`)
      : t(`${key}shareReserve.hintCustom`, { percent: value });

  return (
    <div className="border-t border-[var(--settings-theme-card-border)]" data-testid="remote-share-reserve-row">
      <SettingsField
        title={<label htmlFor={inputId} className="cursor-pointer">{t(`${key}shareReserve.title`)}</label>}
        hint={<span id={hintId} className="tabular-nums">{hintText}</span>}
        action={
          <div
            className={cn(
              'inline-flex h-8 shrink-0 items-center overflow-hidden rounded-lg border bg-[var(--settings-input-bg)] transition-colors duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] focus-within:ring-2',
              outOfRange
                ? 'border-[var(--error-border)] focus-within:border-[var(--error-fg)] focus-within:ring-[var(--error-fg)]'
                : 'border-[var(--settings-input-border)] focus-within:border-[var(--text-tertiary-stone)] focus-within:ring-[var(--focus-ring-soft)]',
            )}
          >
            <button
              type="button"
              aria-label={t('modelGroups.settings.reservePercent.decrease')}
              disabled={disabled || effective <= 0}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { dirty.current = false; setEditing(false); commit(effective - 1); }}
              className="flex h-full w-7 items-center justify-center border-r border-[var(--border-default)] text-[var(--text-secondary)] outline-none transition-colors enabled:hover:bg-[var(--surface-chip)] enabled:hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Minus size={12} aria-hidden />
            </button>
            <input
              id={inputId}
              type="text"
              inputMode="numeric"
              maxLength={3}
              disabled={disabled}
              data-testid="remote-share-reserve-input"
              aria-invalid={outOfRange || undefined}
              aria-describedby={hintId}
              value={draft}
              onFocus={() => { skipBlurCommit.current = false; dirty.current = false; setEditing(true); }}
              onChange={(event) => { dirty.current = true; setDraft(event.currentTarget.value); }}
              onBlur={() => {
                setEditing(false);
                const wasDirty = dirty.current;
                dirty.current = false;
                if (skipBlurCommit.current) {
                  skipBlurCommit.current = false;
                  return;
                }
                if (!wasDirty) {
                  setDraft(String(effective));
                  return;
                }
                commitDraft();
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  skipBlurCommit.current = true;
                  const wasDirty = dirty.current;
                  dirty.current = false;
                  setEditing(false);
                  if (wasDirty) commitDraft();
                  else setDraft(String(effective));
                  event.currentTarget.blur();
                }
                if (event.key === 'Escape') {
                  skipBlurCommit.current = true;
                  dirty.current = false;
                  setEditing(false);
                  setDraft(String(effective));
                  event.currentTarget.blur();
                }
              }}
              className="h-full w-10 bg-transparent pr-0.5 pl-1 text-right text-13 font-medium tabular-nums text-[var(--text-primary)] outline-none disabled:opacity-50"
            />
            <span aria-hidden className="pr-2 pl-0.5 text-12 text-[var(--text-secondary)] select-none">%</span>
            <button
              type="button"
              aria-label={t('modelGroups.settings.reservePercent.increase')}
              disabled={disabled || effective >= MAX_SHARE_RESERVE_PERCENT}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { dirty.current = false; setEditing(false); commit(effective + 1); }}
              className="flex h-full w-7 items-center justify-center border-l border-[var(--border-default)] text-[var(--text-secondary)] outline-none transition-colors enabled:hover:bg-[var(--surface-chip)] enabled:hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Plus size={12} aria-hidden />
            </button>
          </div>
        }
      >
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t(`${key}shareReserve.presetsAria`)}>
          <button
            type="button"
            disabled={disabled}
            aria-pressed={value === null}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => { dirty.current = false; setEditing(false); commit(null); }}
            className={cn(
              'h-7 rounded-full border px-2.5 text-12 font-medium tabular-nums transition-colors disabled:opacity-50',
              value === null
                ? 'border-[var(--text-primary)] bg-[var(--text-primary)] text-[var(--bg-primary)]'
                : 'border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            )}
          >
            {inherited > 0
              ? t(`${key}shareReserve.followRoutingValue`, { percent: inherited })
              : t(`${key}shareReserve.followRouting`)}
          </button>
          {SHARE_RESERVE_PRESETS.map((preset) => {
            const active = value === preset;
            return (
              <button
                key={preset}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => { dirty.current = false; setEditing(false); commit(preset); }}
                className={cn(
                  'h-7 rounded-full border px-2.5 text-12 font-medium tabular-nums transition-colors disabled:opacity-50',
                  active
                    ? 'border-[var(--text-primary)] bg-[var(--text-primary)] text-[var(--bg-primary)]'
                    : 'border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                {preset === 0 ? t('modelGroups.settings.reservePercent.presetOff') : `${preset}%`}
              </button>
            );
          })}
        </div>
      </SettingsField>
    </div>
  );
}

function modelAccessRows(models: RemoteModelAccessView['availableModels']) {
  const rows = new Map<string, { id: string; name: string; ids: string[] }>();
  for (const model of models) {
    const id = unifiedModelKeyId(model.id);
    const row = rows.get(id);
    if (row) {
      if (!row.ids.includes(model.id)) row.ids.push(model.id);
    } else rows.set(id, { id, name: model.name, ids: [model.id] });
  }
  return [...rows.values()];
}

export function RemoteModelAccessSection({ providerId, deviceId, poolName }: {
  providerId: string; deviceId?: string;
  poolName?: string;
}) {
  const { t } = useTranslation();
  useOptionalAuthUser();
  const owner = getDataOwnerGeneration();
  const [view, setView] = useState<RemoteModelAccessView | null>(null);
  const [viewOwner, setViewOwner] = useState(owner);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [reserveSaving, setReserveSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const reserveSeq = useRef(0);
  useEffect(() => {
    let active = true;
    let sequence = 0;
    setView(null);
    setSaveError(null);
    const load = async () => {
      const request = ++sequence;
      try {
        const next = await providerShareManagementCommand({ action: 'get-model-access', providerId }, deviceId);
        if (!active || request !== sequence || !isDataOwnerGenerationCurrent(owner)) return;
        if (next?.version !== 1) { setError(key + 'needsUpdate'); setSaveError(null); return; }
        setView(next); setViewOwner(owner); setError(null); setSaveError(null);
      } catch (reason) {
        if (active && request === sequence && isDataOwnerGenerationCurrent(owner)) {
          setView(null); setError(key + (isProviderManagementOutdated(reason) ? 'needsUpdate' : 'loadFailed')); setSaveError(null);
        }
      }
    };
    void load();
    const off = window.electronAPI.providerShare.onOwnedChanged(() => { void load(); });
    return () => { active = false; off(); };
  }, [providerId, deviceId, owner]);
  const currentView = isDataOwnerGenerationCurrent(viewOwner) ? view : null;
  const selectedIds = new Set(currentView?.models);
  const excludesModels = !deviceId && poolName === undefined && !error && currentView?.models != null
    && currentView.availableModels.some(({ id }) => !selectedIds.has(id));
  const saveShareReserve = async (nextReserve: number | null) => {
    if (!currentView || reserveSaving) return;
    const request = ++reserveSeq.current;
    setReserveSaving(true);
    setSaveError(null);
    try {
      const next = await providerShareManagementCommand({
        action: 'set-model-access',
        providerId,
        models: currentView.models,
        shareReservePercent: nextReserve,
      }, deviceId);
      if (request === reserveSeq.current && isDataOwnerGenerationCurrent(owner)) {
        if (next?.version !== 1) { setError(key + 'needsUpdate'); setSaveError(null); return; }
        setView(next); setViewOwner(owner); setError(null); setSaveError(null);
      }
    } catch (reason) {
      if (request === reserveSeq.current && isDataOwnerGenerationCurrent(owner)) {
        if (isProviderManagementOutdated(reason)) {
          setError(key + 'needsUpdate');
          setSaveError(null);
        } else {
          setSaveError(key + 'saveFailed');
        }
      }
    } finally {
      if (request === reserveSeq.current) setReserveSaving(false);
    }
  };
  const visibleError = error ?? saveError;
  return (
    <SettingsSection className="mt-6 shrink-0" testId="remote-model-access" headingLevel={3}
      title={t(key + 'title')} description={poolName !== undefined ? t(key + 'followsPool', { pool: poolName }) : t(key + 'description')}>
      <SettingsCard>
        <SettingsRow
          title={currentView ? t(key + (currentView.models === null ? 'all' : 'selected'), { count: new Set(currentView.models?.map(unifiedModelKeyId)).size }) : t(key + 'loading')}
          hint={excludesModels ? t(key + 'selectionExcludesModels') : undefined}
          trailing={<Button ref={trigger} variant="secondary" size="sm" disabled={!currentView || Boolean(error) || poolName !== undefined} onClick={() => setOpen(true)}>{t(key + 'choose')}</Button>}
        />
        {currentView?.shareReserveSupported && poolName === undefined && (
          <ShareReserveRow
            value={currentView.shareReservePercent ?? null}
            inherited={currentView.inheritedReservePercent ?? 0}
            disabled={reserveSaving || Boolean(error)}
            onChange={(next) => { void saveShareReserve(next); }}
          />
        )}
      </SettingsCard>
      {visibleError && <ErrorNotice role="alert" message={t(visibleError)} />}
      {open && currentView && <RemoteModelAccessDialog providerId={providerId} deviceId={deviceId} returnFocusTo={trigger.current}
        onClose={() => setOpen(false)} onSaved={(next) => { setView(next); setOpen(false); }} />}
    </SettingsSection>
  );
}

export function RemoteModelAccessDialog({ providerId, deviceId, memberId, memberName, returnFocusTo, onClose, onSaved }: {
  providerId: string; deviceId?: string; memberId?: string; memberName?: string;
  returnFocusTo?: HTMLElement | null; onClose(): void; onSaved?(view: RemoteModelAccessView): void;
}) {
  const { t } = useTranslation();
  const [storedView, setView] = useState<RemoteModelAccessView | null>(null);
  const loadedOwner = useRef<ReturnType<typeof getDataOwnerGeneration> | null>(null);
  const [models, setModels] = useState<RemoteModelSelection>(null);
  const [budgetDraft, setBudgetDraft] = useState<MemberBudgetDraft | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const sequence = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  useOptionalAuthUser();
  const owner = getDataOwnerGeneration();
  useEffect(() => {
    const request = ++sequence.current;
    setView(null);
    void providerShareManagementCommand({ action: 'get-model-access', providerId, memberId }, deviceId).then((next) => {
      if (request !== sequence.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (next?.version !== 1) { setError(key + 'needsUpdate'); return; }
      loadedOwner.current = owner;
      setView(next); setModels(next.models); setBudgetDraft(next.memberBudget ?? null); setError(null);
    }, (reason) => {
      if (request === sequence.current && isDataOwnerGenerationCurrent(owner)) setError(key + (isProviderManagementOutdated(reason) ? 'needsUpdate' : 'loadFailed'));
    });
    return () => { sequence.current++; };
  }, [providerId, memberId, deviceId, owner]);
  const view = loadedOwner.current && isDataOwnerGenerationCurrent(loadedOwner.current) ? storedView : null;
  const providerAllows = (id: string) => !memberId || view?.providerModels === null || view?.providerModels.includes(id) === true;
  const available = view?.availableModels ?? [];
  const missing = (view ? models ?? [] : []).filter((id) => !available.some((model) => model.id === id)).map((id) => ({ id, name: id }));
  const availableIds = new Set(available.map(model => model.id));
  const rows = modelAccessRows([...available, ...missing]).filter((model) => `${model.name} ${model.ids.join(' ')}`.toLowerCase().includes(search.toLowerCase()));
  const save = async () => {
    if (inFlight.current || !view) return;
    const memberBudget = budgetDraft && {
      ...budgetDraft,
      rules: budgetDraft.rules.map(rule => ({ ...rule, maxPercent: parseBudgetPercent(rule.maxPercent) })),
    };
    if (memberBudget && !isProviderShareMemberBudget(memberBudget)) { setError('providerShare.memberBudget.invalid'); return; }
    inFlight.current = true; setSaving(true); setError(null);
    const request = ++sequence.current;
    try {
      const next = await providerShareManagementCommand({ action: 'set-model-access', providerId, memberId, models, ...(memberId && view.budgetSupported ? { memberBudget } : {}) }, deviceId);
      if (request === sequence.current && isDataOwnerGenerationCurrent(owner)) {
        if (next?.version !== 1) { setError(key + 'needsUpdate'); return; }
        if (onSaved) onSaved(next); else onClose();
      }
    } catch (reason) {
      if (request === sequence.current && isDataOwnerGenerationCurrent(owner)) setError(key + (isProviderManagementOutdated(reason) ? 'needsUpdate' : 'saveFailed'));
    } finally { inFlight.current = false; setSaving(false); }
  };
  return (
    <ProviderShareDialog open busy={saving} returnFocusTo={returnFocusTo} initialFocusRef={searchRef} onOpenChange={(next) => { if (!next) onClose(); }} maxWidth={520}>
      <ProviderShareDialogTitle className="shrink-0">{view?.providerName ? `${view.providerName} · ` : ''}{t(key + (memberId ? 'memberTitle' : 'choose'))}</ProviderShareDialogTitle>
      <div className="min-h-0 overflow-y-auto overscroll-contain">
      <p className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">{t(key + (memberId ? 'memberDescription' : 'description'), { name: memberName })}</p>
      <label className="mt-4 flex min-h-8 items-center gap-2 text-13 leading-[1.5] text-[var(--text-primary)]">
        <Checkbox checked={models === null} disabled={!view || saving} onChange={(event) => setModels(event.target.checked ? null : [])} />
        {t(key + (memberId ? 'inherit' : 'allFuture'))}
      </label>
      <div className="mt-3"><SearchInput inputRef={searchRef} value={search} onChange={setSearch} placeholder={t(key + 'search')} aria-label={t(key + 'search')} disabled={!view || saving} /></div>
      <div className="mt-2 max-h-72 shrink-0 overflow-y-auto overscroll-contain rounded-lg border border-[var(--border-default)] p-2" aria-busy={!view}>
        {rows.map((model) => {
          const allowedIds = model.ids.filter(id => availableIds.has(id) && providerAllows(id));
          const selectedIds = models === null ? allowedIds : model.ids.filter(id => models.includes(id));
          const allowed = allowedIds.length > 0;
          const checked = selectedIds.length > 0 && allowedIds.every(id => selectedIds.includes(id));
          const partial = selectedIds.length > 0 && !checked;
          return <label key={model.id} className="flex min-h-9 items-center gap-3 rounded-lg px-2 py-2 text-13 leading-[1.5] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]">
            <Checkbox aria-label={model.name} indeterminate={partial}
              checked={checked} disabled={!view || saving || (!allowed && selectedIds.length === 0)} onChange={(event) => {
              const current = models ?? available.filter((entry) => providerAllows(entry.id)).map((entry) => entry.id);
              setModels(event.target.checked ? [...new Set([...current, ...allowedIds])] : current.filter((id) => !model.ids.includes(id)));
            }} />
            <span className="min-w-0 flex-1 break-words">{model.name}{model.name !== model.id && <span className="block text-11 leading-[1.5] text-[var(--text-tertiary)]">{model.id}</span>}</span>
            {!allowed && <span className="text-11 leading-[1.5] text-[var(--text-secondary)]">{t(key + 'notOpen')}</span>}
          </label>;
        })}
        {rows.length === 0 && <p role="status" className="p-2 text-12 leading-[1.5] text-[var(--text-secondary)]">{t(key + (view ? 'empty' : 'loading'))}</p>}
      </div>
      {memberId && view?.budgetSupported && <MemberBudgetEditor value={budgetDraft} onChange={setBudgetDraft}
        budgetModelIds={view.budgetModelIds} recommendationModelIds={view.recommendationModelIds}
        models={available.filter(model => providerAllows(model.id) && (models === null || models.includes(model.id)))}
        disabled={saving} canAddRules={view.budgetAvailable === true} status={view.budgetStatus} />}
      {models?.length === 0 && <p className="mt-2 text-12 leading-[1.5] text-[var(--text-secondary)]">{t(key + 'none')}</p>}
      {error && <ErrorNotice role="alert" className="mt-3" message={t(error)} />}
      </div>
      <ProviderShareDialogFooter>
        <Button variant="secondary" disabled={saving} onClick={onClose}>{t('settings.providers.button.cancel')}</Button>
        <Button variant="primary" disabled={!view || saving} onClick={() => { void save(); }}>{t('settings.providers.custom.save')}</Button>
      </ProviderShareDialogFooter>
    </ProviderShareDialog>
  );
}

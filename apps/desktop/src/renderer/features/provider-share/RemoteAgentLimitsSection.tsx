import { useCallback, useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { startUnlockedInterval } from '@/hooks/screenLock';
import {
  isGuestHomeRetentionDays,
  isRemoteAgentLimits,
  isRemoteAgentLimitsPatch,
  REMOTE_AGENT_GUEST_RETENTION_DAYS_MAX,
  REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS,
  REMOTE_AGENT_IDLE_MINUTES_MAX,
  REMOTE_AGENT_LIMIT_MAX,
  type RemoteAgentLimits,
  type RemoteAgentLimitsView,
} from '../../../shared/remoteAgentLimits';
import { providerManagementErrorKey, providerShareManagementCommand } from '../provider-group/providerManagement';
import { SETTINGS_SECTION_TITLE_CLASS } from '@/components/ui/settings-rows';
import { ResetGroupButton } from '@/components/ui/reset-buttons';

type NumericLimitKey = 'perDevice' | 'total' | 'idleMinutes';
interface LimitsDraft {
  perDevice?: string;
  total?: string;
  idleMinutes?: string;
  guestHomeRetentionEnabled?: boolean;
  guestHomeRetentionDays?: string;
}

export type RemoteAgentLimitsDrafts = Readonly<Record<string, LimitsDraft | undefined>>;
export type RemoteAgentLimitsDraftsState = [RemoteAgentLimitsDrafts, Dispatch<SetStateAction<RemoteAgentLimitsDrafts>>];

function withoutWritten(current: LimitsDraft | undefined, sent: LimitsDraft, written: (key: string) => boolean): LimitsDraft | undefined {
  const left = Object.entries(current ?? {}).filter(([key, value]) => !written(key) || sent[key as keyof LimitsDraft] !== value);
  return left.length > 0 ? Object.fromEntries(left) : undefined;
}

export function RemoteAgentLimitsSection({
  deviceId,
  drafts: sharedDrafts,
  remoteInvocationEnabled = true,
}: {
  deviceId?: string;
  drafts?: RemoteAgentLimitsDraftsState;
  remoteInvocationEnabled?: boolean;
}) {
  const { t } = useTranslation();
  const retentionCheckboxId = useId();
  const [view, setView] = useState<RemoteAgentLimitsView | null>(null);
  const draftKey = deviceId ?? '';
  const ownDrafts = useState<RemoteAgentLimitsDrafts>({});
  const [drafts, setDrafts] = sharedDrafts ?? ownDrafts;
  const draft = drafts[draftKey];
  const setDraft = (update: (previous: LimitsDraft | undefined) => LimitsDraft | undefined) =>
    setDrafts(current => ({ ...current, [draftKey]: update(current[draftKey]) }));
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const reading = useRef<number | null>(null);
  const sequence = useRef(0);

  const load = useCallback(async () => {
    if (saving.current || reading.current !== null) return;
    const seq = ++sequence.current;
    reading.current = seq;
    const owner = getDataOwnerGeneration();
    try {
      const next = await providerShareManagementCommand({ action: 'get-run-limits' }, deviceId);
      if (seq !== sequence.current || !isDataOwnerGenerationCurrent(owner)) return;
      setView(next);
      setErrorKey(null);
    } catch (error) {
      if (seq !== sequence.current || !isDataOwnerGenerationCurrent(owner)) return;
      setErrorKey(providerManagementErrorKey(error, Boolean(deviceId)));
    } finally {
      if (reading.current === seq) reading.current = null;
    }
  }, [deviceId]);

  useEffect(() => {
    void load();
    const stopRefreshing = startUnlockedInterval(() => {
      if (document.visibilityState !== 'hidden') void load();
    }, 5_000);
    return () => { sequence.current += 1; reading.current = null; stopRefreshing(); };
  }, [load]);

  const separateOwnerLimits = view !== null && (view.value.ownerPerDevice !== undefined || view.value.ownerTotal !== undefined);
  const idleSupported = typeof view?.value.idleMinutes === 'number';
  const retentionSupported = typeof view?.value.guestHomeRetentionEnabled === 'boolean'
    && typeof view?.value.guestHomeRetentionDays === 'number';
  const showRetention = remoteInvocationEnabled && retentionSupported;
  const numericKeys: NumericLimitKey[] = idleSupported ? ['perDevice', 'total', 'idleMinutes'] : ['perDevice', 'total'];
  const values: Record<NumericLimitKey, string> = {
    perDevice: draft?.perDevice ?? String(view?.value.perDevice ?? ''),
    total: draft?.total ?? String(view?.value.total ?? ''),
    idleMinutes: draft?.idleMinutes ?? String(view?.value.idleMinutes ?? ''),
  };
  const limits: Record<NumericLimitKey, number> = {
    perDevice: Number(values.perDevice), total: Number(values.total), idleMinutes: Number(values.idleMinutes),
  };
  const retentionEnabled = draft?.guestHomeRetentionEnabled ?? view?.value.guestHomeRetentionEnabled ?? false;
  const retentionDaysText = draft?.guestHomeRetentionDays
    ?? String(view?.value.guestHomeRetentionDays ?? REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS);
  const retentionDays = retentionDaysText.trim() === '' ? Number.NaN : Number(retentionDaysText);
  const countsValid = isRemoteAgentLimits({ perDevice: limits.perDevice, total: limits.total });
  const idleValid = !idleSupported || (values.idleMinutes.trim() !== '' && isRemoteAgentLimitsPatch({ idleMinutes: limits.idleMinutes }));
  const retentionValid = !showRetention || (retentionEnabled
    ? isGuestHomeRetentionDays(retentionDays)
    : retentionDays === REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS || isGuestHomeRetentionDays(retentionDays));
  const valid = countsValid && idleValid && retentionValid;
  const numericChanged = Boolean(view && numericKeys.some(key =>
    draft?.[key] !== undefined && (limits[key] !== view.value[key] || !view.customizedKeys.includes(key))));
  const retentionChanged = Boolean(view && showRetention && (
    (draft?.guestHomeRetentionEnabled !== undefined
      && (retentionEnabled !== view.value.guestHomeRetentionEnabled || !view.customizedKeys.includes('guestHomeRetentionEnabled')))
    || (draft?.guestHomeRetentionDays !== undefined
      && (retentionDays !== view.value.guestHomeRetentionDays || !view.customizedKeys.includes('guestHomeRetentionDays')))
  ));
  const changed = numericChanged || retentionChanged;

  const save = async (reset: boolean) => {
    if (saving.current || (!reset && !valid)) return;
    saving.current = true;
    setBusy(true);
    const seq = ++sequence.current;
    const owner = getDataOwnerGeneration();
    const sent = draft ?? {};
    try {
      const patch: Partial<RemoteAgentLimits> = {};
      if (!reset) {
        for (const key of numericKeys) {
          if (draft?.[key] !== undefined) patch[key] = limits[key];
        }
        if (showRetention) {
          if (draft?.guestHomeRetentionEnabled !== undefined) patch.guestHomeRetentionEnabled = retentionEnabled;
          if (draft?.guestHomeRetentionDays !== undefined) patch.guestHomeRetentionDays = retentionDays;
        }
      }
      const next = await providerShareManagementCommand(reset
        ? { action: 'reset-run-limits' } : { action: 'set-run-limits', limits: patch }, deviceId);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      setDraft(current => withoutWritten(current, sent, key => reset || key in patch));
      if (seq !== sequence.current) return;
      setView(next);
      setErrorKey(null);
      toast.success(t('providerShare.runLimits.saved'));
    } catch (error) {
      if (seq !== sequence.current || !isDataOwnerGenerationCurrent(owner)) return;
      toast.error(t(providerManagementErrorKey(error, Boolean(deviceId))));
    } finally {
      saving.current = false;
      if (seq === sequence.current) setBusy(false);
    }
  };

  return (
    <section className="mt-8 shrink-0" data-testid="remote-agent-limits" aria-labelledby="remote-agent-limits-title">
      <h3 id="remote-agent-limits-title" className={SETTINGS_SECTION_TITLE_CLASS}>
        {t('providerShare.runLimits.title')}
      </h3>
      <p className="mt-1 text-12 leading-[1.5] text-[var(--settings-section-desc)]">{t(separateOwnerLimits ? 'providerShare.runLimits.descriptionOwner' : 'providerShare.runLimits.description')}</p>
      {errorKey && <p role="alert" className="mt-3 text-12 leading-[1.5] text-[var(--text-danger)]">{t(errorKey)}</p>}
      {!view ? (
        <Button variant="secondary" size="sm" onClick={() => void load()}>{t(errorKey ? 'providerShare.runLimits.retry' : 'providerShare.runLimits.loading')}</Button>
      ) : (
        <form className="mt-4 flex flex-col gap-3" onSubmit={event => { event.preventDefault(); void save(false); }}>
          <div className="grid grid-cols-1 gap-4 [@container(min-width:480px)]:grid-cols-2">
            {(['perDevice', 'total'] as const).map(key => (
              <FormField key={key} label={t(`providerShare.runLimits.${key}`)}>
                {control => <Input {...control} type="number" min={1} max={REMOTE_AGENT_LIMIT_MAX} step={1}
                  disabled={busy || Boolean(errorKey)} value={values[key]} data-testid={`remote-agent-limit-${key}`}
                  onChange={value => setDraft(previous => ({ ...previous, [key]: value }))} />}
              </FormField>
            ))}
          </div>
          {(draft?.perDevice !== undefined || draft?.total !== undefined) && !countsValid && <p role="alert" className="text-12 leading-[1.5] text-[var(--text-danger)]">{t('providerShare.runLimits.invalid', { max: REMOTE_AGENT_LIMIT_MAX })}</p>}
          <p className="text-12 leading-[1.5] text-[var(--settings-section-desc)]" aria-live="polite">
            {t('providerShare.runLimits.usage', { used: view.usage.total, total: view.value.total, devices: view.usage.devices, largest: view.usage.largestDevice })}
          </p>
          {idleSupported && (
            <div className="grid grid-cols-1 gap-4 [@container(min-width:480px)]:grid-cols-2">
              <FormField label={t('providerShare.runLimits.idleMinutes')} hint={t('providerShare.runLimits.idleHint')}
                error={draft?.idleMinutes !== undefined && !idleValid
                  ? t('providerShare.runLimits.idleInvalid', { max: REMOTE_AGENT_IDLE_MINUTES_MAX }) : undefined}>
                {control => <Input {...control} type="number" min={0} max={REMOTE_AGENT_IDLE_MINUTES_MAX} step={1}
                  disabled={busy || Boolean(errorKey)} value={values.idleMinutes} data-testid="remote-agent-limit-idleMinutes"
                  onChange={value => setDraft(previous => ({ ...previous, idleMinutes: value }))} />}
              </FormField>
            </div>
          )}
          {showRetention && (
            <div className="flex flex-col gap-2 pt-1">
              <label
                htmlFor={retentionCheckboxId}
                className="inline-flex min-h-6 cursor-pointer items-center gap-2 text-13 font-medium text-[var(--settings-section-title)]"
              >
                <Checkbox
                  id={retentionCheckboxId}
                  data-testid="remote-agent-limit-guestHomeRetentionEnabled"
                  checked={retentionEnabled}
                  disabled={busy || Boolean(errorKey)}
                  onChange={event => {
                    const checked = event.target.checked;
                    setDraft(previous => ({
                      ...previous,
                      guestHomeRetentionEnabled: checked,
                      ...(checked ? {} : { guestHomeRetentionDays: String(REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS) }),
                    }));
                  }}
                />
                <span>{t('providerShare.runLimits.guestHomeRetentionEnabled')}</span>
              </label>
              <div className="grid grid-cols-1 gap-4 [@container(min-width:480px)]:grid-cols-2">
                <FormField
                  label={t('providerShare.runLimits.guestHomeRetentionDays')}
                  hint={t('providerShare.runLimits.guestHomeRetentionHint')}
                  error={retentionEnabled && !isGuestHomeRetentionDays(retentionDays)
                    ? t('providerShare.runLimits.guestHomeRetentionInvalid', { max: REMOTE_AGENT_GUEST_RETENTION_DAYS_MAX })
                    : undefined}
                >
                  {control => (
                    <Input
                      {...control}
                      type="number"
                      min={retentionEnabled ? 1 : REMOTE_AGENT_GUEST_RETENTION_DISABLED_DAYS}
                      max={REMOTE_AGENT_GUEST_RETENTION_DAYS_MAX}
                      step={1}
                      disabled={busy || Boolean(errorKey) || !retentionEnabled}
                      value={retentionDaysText}
                      data-testid="remote-agent-limit-guestHomeRetentionDays"
                      onChange={value => setDraft(previous => ({ ...previous, guestHomeRetentionDays: value }))}
                    />
                  )}
                </FormField>
              </div>
            </div>
          )}
          <p className="text-12 leading-[1.5] text-[var(--settings-section-desc)]">{t('providerShare.runLimits.applyHint')}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="cta" size="sm" disabled={busy || !valid || !changed || Boolean(errorKey)}>{t('providerShare.runLimits.save')}</Button>
            <ResetGroupButton disabled={busy || !view.isCustomized || Boolean(errorKey)} onClick={() => void save(true)}
              label={t('providerShare.runLimits.reset')} />
          </div>
        </form>
      )}
    </section>
  );
}

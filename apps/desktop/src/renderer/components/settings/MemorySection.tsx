import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { bootstrapMemorySettingsFromMain, writeMakerMemorySettings } from '@/lib/memorySettingsStore';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { useAppSettingsRevision } from '@/hooks/useAppSettingsRevision';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Eraser, RefreshCw, Sparkles } from 'lucide-react';
import { localizeSubscriptionAccountError, parseAgentErrorCode, redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { SettingsBlock, SettingsCard, SettingsRow, SETTINGS_HINT, SettingsSection } from '@/components/ui/settings-rows';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { ClaudeMark } from '@/components/icons/ClaudeMark';
import { CodexMark } from '@/components/icons/CodexMark';
import { createLogger } from '@/lib/logger';
import { useMemorySettings } from '@/hooks/useMemorySettings';
import { DefaultOverrideControls } from './DefaultOverrideControls';

const log = createLogger('MemorySection');

type AgentKind = 'claude-code' | 'codex';

interface AgentDescriptor {
  kind: AgentKind;
  Mark: () => ReactNode;
}

const AGENTS: readonly AgentDescriptor[] = [
  {
    kind: 'claude-code',
    Mark: () => <ClaudeMark size={18} className="text-[var(--settings-section-title)]" />,
  },
  {
    kind: 'codex',
    Mark: () => <CodexMark size={18} className="text-[var(--settings-section-title)]" />,
  },
] as const;

interface MemorySlotState {
  enabled: boolean | null | undefined;
  pending: boolean;
}

const INITIAL: MemorySlotState = { enabled: undefined, pending: false };

type MemoryTidyCadence = 'weekly' | 'biweekly' | 'monthly' | 'off';

type MemoryTidyStatus = Awaited<ReturnType<typeof window.electronAPI.maker.memoryTidyStatus>>;
type MemoryTidyRun = NonNullable<MemoryTidyStatus['recentRuns']>[number] & { summary?: string };

function getTidyRuns({ recentRuns, lastRunAt, lastOutcome, lastSummary }: MemoryTidyStatus): MemoryTidyRun[] | undefined {
  if (!recentRuns || lastOutcome !== 'updated' || !lastSummary.trim()) return recentRuns;
  const updated = recentRuns.findIndex((run) => run.outcome === 'updated' && run.finishedAt === lastRunAt);
  return recentRuns.map((run, index) => index === updated ? { ...run, summary: redactSensitiveText(lastSummary) } : run);
}

interface MemoryTidyControl {
  recentRuns: readonly MemoryTidyRun[] | undefined;
  onHistoryOpen: () => void;
  cadence: MemoryTidyCadence;
  cadencePending: boolean;
  running: boolean;
  onCadenceChange: (next: MemoryTidyCadence) => Promise<void>;
  onRunNow: () => Promise<void>;
}

interface MemorySectionProps {
  openEntries: () => void;
}

export function MemorySection(props: MemorySectionProps) {
  const ownerGeneration = useOptionalDataOwnerGeneration();
  return <MemorySectionForOwner key={ownerGeneration} {...props} />;
}

function MemorySectionForOwner({ openEntries }: MemorySectionProps) {
  const settingsRevision = useAppSettingsRevision('memory');
  const { confirm } = useConfirmDialog();
  const { t, i18n } = useTranslation();
  const { makerEnabled } = useMemorySettings();
  const [settingsCustomized, setSettingsCustomized] = useState(false);
  const [settingsRead, setSettingsRead] = useState<'loading' | 'ready' | 'pending' | 'failed'>('loading');
  const [settingsRetry, setSettingsRetry] = useState(0);
  const [tidyCadence, setTidyCadence] = useState<MemoryTidyCadence>('weekly');
  const [tidyCustomized, setTidyCustomized] = useState(false);
  const [tidyCadencePending, setTidyCadencePending] = useState(false);
  const [tidyRunning, setTidyRunning] = useState(false);
  const [tidyRuns, setTidyRuns] = useState<readonly MemoryTidyRun[]>();
  const tidyRunsRequest = useRef(0);
  const [slots, setSlots] = useState<Record<AgentKind, MemorySlotState>>({
    'claude-code': INITIAL,
    codex: INITIAL,
  });
  const slotsRef = useRef(slots);
  slotsRef.current = slots;

  const reloadSlots = useCallback(async () => {
    if (Object.values(slotsRef.current).some((s) => s.pending)) return;
    const results = await Promise.allSettled(
      AGENTS.map((a) => window.electronAPI.maker.memoryGet(a.kind)),
    );
    setSlots((prev) => {
      if (Object.values(prev).some((s) => s.pending)) return prev;
      const next = { ...prev };
      AGENTS.forEach((a, i) => {
        const r = results[i];
        if (r.status === 'fulfilled') {
          next[a.kind] = { enabled: r.value.enabled, pending: false };
        } else {
          log.warn(`memoryGet(${a.kind}) failed`, r.reason);
          next[a.kind] = { enabled: null, pending: false };
        }
      });
      return next;
    });
  }, []);

  const reloadTidyRuns = useCallback(() => {
    const request = ++tidyRunsRequest.current;
    void window.electronAPI.maker.memoryTidyStatus?.()
      .then((status) => {
        if (request === tidyRunsRequest.current) setTidyRuns(getTidyRuns(status));
      })
      .catch((err) => log.warn('memoryTidyStatus failed', err));
  }, []);

  useEffect(() => {
    void reloadSlots();
    const runsRequest = ++tidyRunsRequest.current;
    void window.electronAPI.maker.memoryTidyStatus?.()
      .then((status) => {
        setTidyCadence(status.cadence);
        setTidyCustomized(Boolean(status.isCustomCadence));
        setTidyRunning(status.running);
        if (runsRequest === tidyRunsRequest.current) setTidyRuns(getTidyRuns(status));
      })
      .catch(() => undefined);
    const onFocus = () => void reloadSlots();
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, [reloadSlots, settingsRevision]);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.maker.memoryGetSettingsState().then(settings => {
      if (cancelled) return;
      setSettingsCustomized(settings.isCustomized);
      setSettingsRead(settings.legacyMigrationPending ? 'pending' : 'ready');
    }).catch(() => {
      if (!cancelled) setSettingsRead('failed');
    });
    return () => { cancelled = true; };
  }, [settingsRevision, settingsRetry]);

  useEffect(() => {
    if (!tidyRunning) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void window.electronAPI.maker.memoryTidyStatus?.()
        .then((status) => {
          if (cancelled) return;
          setTidyCadence(status.cadence);
          setTidyCustomized(Boolean(status.isCustomCadence));
          if (!status.running) {
            setTidyRunning(false);
            reloadTidyRuns();
          }
        })
        .catch(() => {
          if (!cancelled) setTidyRunning(false);
        });
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tidyRunning, reloadTidyRuns]);

  const handleTidyCadenceChange = useCallback(async (next: MemoryTidyCadence) => {
    setTidyCadencePending(true);
    try {
      const status = await window.electronAPI.maker.memoryTidySetCadence(next);
      setTidyCadence(status.cadence);
      setTidyCustomized(Boolean(status.isCustomCadence));
      toast.success(t('settings.memory.tidy.toast.cadenceSaved'));
    } catch (err) {
      log.warn('memoryTidySetCadence failed', err);
      toast.error(err instanceof Error ? err.message : t('settings.memory.tidy.toast.cadenceFailed'));
    } finally {
      setTidyCadencePending(false);
    }
  }, [t]);

  const handleTidyRunNow = useCallback(async () => {
    setTidyRunning(true);
    try {
      const result = await window.electronAPI.maker.memoryTidyRun();
      if (result.outcome === 'updated') {
        toast.success(t('settings.memory.tidy.toast.updated', { count: result.touchedBots.length }));
      } else if (result.outcome === 'idle') {
        toast.success(t('settings.memory.tidy.toast.idle'));
      } else if (result.outcome === 'skipped') {
        toast.success(t('settings.memory.tidy.toast.skipped'));
      } else {
        const { summary } = result;
        const guidance = parseAgentErrorCode(summary)?.code === 'SUBSCRIPTION_POOL_MODEL_LIMITED'
          ? localizeSubscriptionAccountError(
              summary,
              (key, options) => key === 'chat.subscriptionAccountError.poolModelLimited'
                ? t('subscriptionAccounts.quotaExhausted')
                : t(key, options),
              i18n.resolvedLanguage ?? i18n.language,
            )
          : null;
        toast.error(guidance || summary || t('settings.memory.tidy.toast.failed'));
      }
    } catch (err) {
      log.warn('memoryTidyRun failed', err);
      toast.error(err instanceof Error ? err.message : t('settings.memory.tidy.toast.failed'));
    } finally {
      setTidyRunning(false);
      reloadTidyRuns();
    }
  }, [t, i18n, reloadTidyRuns]);

  const handleResetSettings = useCallback(async () => {
    setMakerTogglePending(true);
    try {
      const settings = await writeMakerMemorySettings(
        () => window.electronAPI.maker.memoryResetSettings(), result => result.maker,
      );
      setSettingsCustomized(settings.isCustomized);
      if (window.electronAPI.maker.memoryTidySetCadence) {
        const tidyStatus = await window.electronAPI.maker.memoryTidySetCadence(null);
        setTidyCadence(tidyStatus.cadence);
        setTidyCustomized(Boolean(tidyStatus.isCustomCadence));
      }
      await reloadSlots();
      const suffix = settings.codexRestartDeferred
        ? t('settings.memory.maker.toast.deferredSuffix')
        : '';
      toast.success(`${t('settings.defaults.restored')}${suffix}`);
    } catch (err) {
      log.warn('memoryResetSettings failed', err);
      toast.error(err instanceof Error ? err.message : t('settings.defaults.restoreFailed'));
    } finally {
      setMakerTogglePending(false);
    }
  }, [reloadSlots, t]);

  const handleToggle = useCallback(
    async (kind: AgentKind, next: boolean, label: string) => {
      setSlots((prev) => ({ ...prev, [kind]: { enabled: prev[kind].enabled, pending: true } }));
      try {
        const result = await window.electronAPI.maker.memorySet(kind, next);
        setSlots((prev) => ({ ...prev, [kind]: { enabled: next, pending: false } }));
        setSettingsCustomized(result.isCustomized);
        const suffix =
          result.effective === 'next-session' ? t('settings.memory.agent.toast.takesEffectSuffix') : '';
        const baseKey = next
          ? 'settings.memory.agent.toast.enabled'
          : 'settings.memory.agent.toast.disabled';
        toast.success(`${t(baseKey, { label })}${suffix}`);
      } catch (err) {
        log.warn(`memorySet(${kind}) failed`, err);
        toast.error(
          err instanceof Error ? err.message : t('settings.memory.agent.toast.toggleFailed'),
        );
        setSlots((prev) => ({ ...prev, [kind]: { ...prev[kind], pending: false } }));
      }
    },
    [t],
  );

  const [makerTogglePending, setMakerTogglePending] = useState(false);
  const handleMakerToggle = useCallback(
    async (next: boolean) => {
      setMakerTogglePending(true);
      try {
        const result = await writeMakerMemorySettings(
          () => window.electronAPI.maker.makerMemorySetEnabled(next), () => next, next,
        );
        setSettingsCustomized(result.isCustomized);
        await reloadSlots();
        const suffix = result.codexRestartDeferred
          ? t('settings.memory.maker.toast.deferredSuffix')
          : '';
        toast.success(
          `${t(next ? 'settings.memory.maker.toast.enabled' : 'settings.memory.maker.toast.disabled')}${suffix}`,
        );
      } catch (err) {
        log.warn('makerMemorySetEnabled failed', err);
        toast.error(
          err instanceof Error ? err.message : t('settings.memory.maker.toast.toggleFailed'),
        );
      } finally {
        setMakerTogglePending(false);
      }
    },
    [reloadSlots, t],
  );

  const [makerResetPending, setMakerResetPending] = useState(false);
  const handleMakerReset = useCallback(async () => {
    const ok = await confirm({
      title: t('settings.memory.maker.resetConfirm.title'),
      description: t('settings.memory.maker.resetConfirm.description'),
      confirmText: t('settings.memory.maker.resetConfirm.confirm'),
      cancelText: t('settings.memory.maker.resetConfirm.cancel'),
    });
    if (!ok) return;
    setMakerResetPending(true);
    try {
      const result = await window.electronAPI.maker.makerMemoryReset();
      toast.success(t('settings.memory.maker.toast.resetSuccess', { count: result.removedCount }));
    } catch (err) {
      log.warn('makerMemoryReset failed', err);
      toast.error(
        err instanceof Error ? err.message : t('settings.memory.maker.toast.resetFailed'),
      );
    } finally {
      setMakerResetPending(false);
    }
  }, [confirm, t]);

  const handleReset = useCallback(
    async (kind: AgentKind, label: string) => {
      const ok = await confirm({
        title: t('settings.memory.agent.resetConfirm.title', { label }),
        description: t('settings.memory.agent.resetConfirm.description', { label }),
        confirmText: t('settings.memory.agent.resetConfirm.confirm'),
        cancelText: t('settings.memory.agent.resetConfirm.cancel'),
      });
      if (!ok) return;
      setSlots((prev) => ({ ...prev, [kind]: { ...prev[kind], pending: true } }));
      try {
        const result = await window.electronAPI.maker.memoryReset(kind);
        setSlots((prev) => ({ ...prev, [kind]: { ...prev[kind], pending: false } }));
        if (typeof result.removedEntries === 'number') {
          toast.success(
            t('settings.memory.agent.toast.resetSuccess', {
              label,
              count: result.removedEntries,
            }),
          );
        } else {
          toast.success(t('settings.memory.agent.toast.resetSuccessGeneric', { label }));
        }
      } catch (err) {
        log.warn(`memoryReset(${kind}) failed`, err);
        toast.error(
          err instanceof Error ? err.message : t('settings.memory.agent.toast.resetFailed'),
        );
        setSlots((prev) => ({ ...prev, [kind]: { ...prev[kind], pending: false } }));
      }
    },
    [confirm, t],
  );

  if (settingsRead !== 'ready') {
    return (
      <SettingsSection title={t('settings.memory.title')}>
        <SettingsCard>
          <SettingsRow
            title={settingsRead === 'failed' ? t('cloudSettings.readFailed')
              : settingsRead === 'pending' ? t('settings.memory.migrationPending') : t('cloudSettings.loading')}
            trailing={settingsRead !== 'loading' && <Button size="sm" data-settings-search-action="retry loading memory settings" onClick={() => {
              setSettingsRead('loading');
              void bootstrapMemorySettingsFromMain().then(() => setSettingsRetry(value => value + 1));
            }}>{t('commonUi.retry')}</Button>}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }
  return (
    <MemorySectionView
      openEntries={openEntries}
      settingsCustomized={settingsCustomized || tidyCustomized}
      makerEnabled={makerEnabled}
      makerTogglePending={makerTogglePending}
      makerResetPending={makerResetPending}
      slots={slots}
      handleResetSettings={handleResetSettings}
      handleMakerToggle={handleMakerToggle}
      handleMakerReset={handleMakerReset}
      handleToggle={handleToggle}
      handleReset={handleReset}
      tidyControl={{
        cadence: tidyCadence,
        cadencePending: tidyCadencePending,
        running: tidyRunning,
        recentRuns: tidyRuns,
        onHistoryOpen: reloadTidyRuns,
        onCadenceChange: handleTidyCadenceChange,
        onRunNow: handleTidyRunNow,
      }}
    />
  );
}

export function MemorySectionView({
  settingsCustomized,
  makerEnabled,
  makerTogglePending,
  makerResetPending,
  slots,
  handleResetSettings,
  handleMakerToggle,
  handleMakerReset,
  handleToggle,
  handleReset,
  openEntries,
  agentRows = true,
  headingStatus,
  tidyControl,
}: {
  settingsCustomized: boolean;
  makerEnabled: boolean;
  makerTogglePending: boolean;
  makerResetPending: boolean;
  slots: Record<AgentKind, MemorySlotState>;
  handleResetSettings: () => Promise<void>;
  handleMakerToggle: (next: boolean) => Promise<void>;
  handleMakerReset: (() => Promise<void>) | undefined;
  handleToggle: (kind: AgentKind, next: boolean, label: string) => Promise<void>;
  handleReset: ((kind: AgentKind, label: string) => Promise<void>) | undefined;
  agentRows?: boolean;
  openEntries?: () => void;
  headingStatus?: ReactNode;
  tidyControl?: MemoryTidyControl;
}) {
  const { t } = useTranslation();
  const tidyCadenceOptions = useMemo(() => ([
    { value: 'weekly', label: t('settings.memory.tidy.cadences.weekly') },
    { value: 'biweekly', label: t('settings.memory.tidy.cadences.biweekly') },
    { value: 'monthly', label: t('settings.memory.tidy.cadences.monthly') },
    { value: 'off', label: t('settings.memory.tidy.cadences.off') },
  ]), [t]);

  return (
    <SettingsSection
      title={t('settings.memory.title')}
      description={t('settings.memory.description')}
      action={
        headingStatus ?? <DefaultOverrideControls
          isCustomized={settingsCustomized}
          disabled={makerTogglePending}
          onReset={() => void handleResetSettings()}
        />
      }
    >
      <SettingsCard>
        <SettingsRow
          lead={
            <span
              className={cn(
                'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                'bg-[var(--settings-input-bg)]',
              )}
            >
              <Sparkles size={18} className="text-[var(--settings-section-title)]" />
            </span>
          }
          title={t(personalizationDetailsSettings.memoryMakerLabel.titleKey)}
          hint={t(personalizationDetailsSettings.memoryMakerLabel.descriptionKey)}
          trailing={
            <div className="flex items-center gap-2">
              {openEntries && <Button data-setting-id={personalizationDetailsSettings.memoryEntriesTitle.id}
                variant="secondary"
                size="sm"
                type="button"
                onClick={openEntries}
              >
                {t('settings.memory.entries.open')}
              </Button>}
              <Switch data-setting-id={personalizationDetailsSettings.memoryMakerLabel.id}
                checked={makerEnabled}
                disabled={makerResetPending || makerTogglePending}
                onCheckedChange={(v) => void handleMakerToggle(v)}
                aria-label={t('settings.memory.maker.toggleAria')}
              />
              {handleMakerReset && (
                <Tip text={t('settings.memory.maker.resetAria')}>
                  <Button data-setting-id={personalizationDetailsSettings.memoryMakerLabel.id}
                    variant="secondary"
                    tone="danger"
                    size="sm"
                    type="button"
                    className="w-7 px-0"
                    onClick={() => void handleMakerReset()}
                    disabled={makerResetPending || makerTogglePending}
                    aria-label={t('settings.memory.maker.resetAria')}
                  >
                    <Eraser size={15} aria-hidden />
                  </Button>
                </Tip>
              )}
            </div>
          }
        />

        {agentRows && !makerEnabled && AGENTS.map((agent) => {
          const slot = slots[agent.kind];
          const supported = slot.enabled !== null;
          const loading = slot.enabled === undefined;
          const checked = slot.enabled === true;
          const disabled = !supported || slot.pending || loading;
          const definition = agent.kind === 'claude-code' ? personalizationDetailsSettings.memoryAgentsClaudeCodeLabel : personalizationDetailsSettings.memoryAgentsCodexLabel;
          const label = t(definition.titleKey);
          const description = t(definition.descriptionKey);
          return (
            <SettingsRow
              key={agent.kind}
              lead={
                <span
                  className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                    'bg-[var(--settings-input-bg)]',
                  )}
                >
                  <agent.Mark />
                </span>
              }
              title={label}
              hint={description}
              trailing={
                <div className="flex items-center gap-2">
                  <Switch data-setting-id={definition.id}
                    checked={checked}
                    disabled={disabled}
                    onCheckedChange={(v) => void handleToggle(agent.kind, v, label)}
                    aria-label={t('settings.memory.agent.toggleAria', { label })}
                  />
                  {handleReset && (
                    <Tip text={t('settings.memory.agent.resetAria', { label })}>
                      <Button data-settings-search-action="Restore the selected memory preference"
                        variant="secondary"
                        tone="danger"
                        size="sm"
                        type="button"
                        className="w-7 px-0"
                        onClick={() => void handleReset(agent.kind, label)}
                        disabled={disabled}
                        aria-label={t('settings.memory.agent.resetAria', { label })}
                      >
                        <Eraser size={15} aria-hidden />
                      </Button>
                    </Tip>
                  )}
                </div>
              }
            />
          );
        })}

        {tidyControl && (
          <SettingsRow
            lead={
              <span
                className={cn(
                  'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                  'bg-[var(--settings-input-bg)]',
                )}
              >
                <RefreshCw size={17} className="text-[var(--settings-section-title)]" aria-hidden />
              </span>
            }
            title={t(personalizationDetailsSettings.memoryTidyLabel.titleKey)}
            hint={t(personalizationDetailsSettings.memoryTidyLabel.descriptionKey)}
            wrap
            trailing={
              <div className="flex items-center gap-2">
                <Select
                  data-setting-id={personalizationDetailsSettings.memoryTidyLabel.id}
                  label={t('settings.memory.tidy.cadenceLabel')}
                  value={tidyControl.cadence}
                  options={tidyCadenceOptions}
                  width="sm"
                  disabled={tidyControl.cadencePending || tidyControl.running}
                  onValueChange={(value) => void tidyControl.onCadenceChange(value as MemoryTidyCadence)}
                />
                <Button
                  data-settings-search-action="Run global memory and skill tidying now"
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={tidyControl.running || tidyControl.cadencePending}
                  onClick={() => void tidyControl.onRunNow()}
                >
                  {tidyControl.running ? <Spinner size={14} /> : null}
                  {t(tidyControl.running ? 'settings.memory.tidy.running' : 'settings.memory.tidy.runNow')}
                </Button>
              </div>
            }
          />
        )}
        {tidyControl?.recentRuns && (
          <MemoryTidyHistory runs={tidyControl.recentRuns} onOpen={tidyControl.onHistoryOpen} />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

const TIDY_REASON_KEYS = {
  'usage-limited': 'settings.memory.tidy.history.reasons.usageLimited',
  timeout: 'settings.memory.tidy.history.reasons.timeout',
  'not-ready': 'settings.memory.tidy.history.reasons.notReady',
  'no-model': 'settings.memory.tidy.history.reasons.noModel',
  failed: 'settings.memory.tidy.history.reasons.failed',
} as const;

function MemoryTidyHistory({ runs, onOpen }: { runs: readonly MemoryTidyRun[]; onOpen: () => void }) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const time = useMemo(
    () => new Intl.DateTimeFormat(i18n.resolvedLanguage ?? i18n.language, { dateStyle: 'medium', timeStyle: 'medium' }),
    [i18n.resolvedLanguage, i18n.language],
  );
  return (
    <SettingsBlock className="flex flex-col">
      <Button
        data-settings-search-action="Expand or collapse recent memory and skill tidying runs"
        variant="secondary"
        tone="quiet"
        size="xs"
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        className="-ml-1 self-start gap-1 px-1 text-left"
        onClick={() => {
          if (!open) onOpen();
          setOpen(!open);
        }}
      >
        <ChevronRight
          size={12}
          aria-hidden
          className={cn('shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-90')}
        />
        {t('settings.memory.tidy.history.title')}
      </Button>
      <div id={listId} inert={!open}>
        <Collapse open={open}>
          {runs.length === 0 ? (
            <p className={cn('pt-2', SETTINGS_HINT)}>{t('settings.memory.tidy.history.empty')}</p>
          ) : (
            <ul className="flex flex-col gap-3 pt-2">
              {runs.map((run, index) => (
                <li key={`${run.startedAt}:${run.finishedAt}:${index}`} className="flex flex-col gap-0.5">
                  <span className="text-13 text-[var(--text-primary)]">
                    {t(`settings.memory.tidy.history.triggers.${run.trigger}`)}
                    {' · '}
                    {t(`settings.memory.tidy.history.outcomes.${run.outcome}`)}
                  </span>
                  <span className={SETTINGS_HINT}>
                    {t('settings.memory.tidy.history.period', {
                      start: time.format(run.startedAt),
                      end: time.format(run.finishedAt),
                    })}
                  </span>
                  {run.summary && (
                    <span className={cn(SETTINGS_HINT, 'select-text whitespace-pre-wrap [overflow-wrap:anywhere]')}>{run.summary}</span>
                  )}
                  {run.outcome === 'error' && (
                    <span className={SETTINGS_HINT}>{t(TIDY_REASON_KEYS[run.reason ?? 'failed'])}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Collapse>
      </div>
    </SettingsBlock>
  );
}

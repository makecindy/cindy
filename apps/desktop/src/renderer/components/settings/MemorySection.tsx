import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { bootstrapMemorySettingsFromMain, writeMakerMemorySettings } from '@/lib/memorySettingsStore';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { useAppSettingsRevision } from '@/hooks/useAppSettingsRevision';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Eraser, ListChecks, RefreshCw, Sparkles, Undo2 } from 'lucide-react';
import { localizeSubscriptionAccountError, parseAgentErrorCode, redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Badge } from '@/components/ui/badge';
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
import {
  MemoryTidyRunDiff,
  MemoryTidyUndoSummary,
  type MemoryTidyRunDetailData,
  type MemoryTidyRunUndoData,
} from './MemoryTidyRunDiff';

import { CindyMemoryTidyRecord } from './CindyMemoryTidyRecord';
import type { CindyMemoryTidyResult, CindyMemoryTidyStatus } from '../../../shared/cindyMemoryTidy';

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
  undoingRunId: string | null;
  onCadenceChange: (next: MemoryTidyCadence) => Promise<void>;
  onRunNow: () => Promise<void>;
  onLoadRunDetail?: (runId: string) => Promise<MemoryTidyRunDetailData | null>;
  onUndoRun?: (runId: string) => Promise<MemoryTidyRunUndoData | null>;
}

interface CindyMemoryControl {
  status: CindyMemoryTidyStatus;
  switching: boolean;
  undoingId: string | null;
  onEnabledChange: (enabled: boolean) => Promise<void>;
  onUndo: (id: string) => Promise<void>;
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
  const [tidyUndoingRunId, setTidyUndoingRunId] = useState<string | null>(null);
  const [tidyRuns, setTidyRuns] = useState<readonly MemoryTidyRun[]>();
  const [cindyMemory, setCindyMemory] = useState<CindyMemoryTidyStatus | null>(null);
  const [cindyMemorySwitching, setCindyMemorySwitching] = useState(false);
  const [cindyMemoryUndoingId, setCindyMemoryUndoingId] = useState<string | null>(null);
  const tidyRunsRequest = useRef(0);
  const tidyUndoingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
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
    if (!mountedRef.current) return;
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
        if (!mountedRef.current) return;
        setTidyRunning(status.running);
        if (request === tidyRunsRequest.current) setTidyRuns(getTidyRuns(status));
      })
      .catch((err) => log.warn('memoryTidyStatus failed', err));
  }, []);

  const reloadCindyMemory = useCallback(() => {
    void window.electronAPI.maker.cindyMemoryTidy?.status()
      .then((status) => { if (mountedRef.current) setCindyMemory(status); })
      .catch((err) => log.warn('cindyMemoryTidy.status failed', err));
  }, []);

  useEffect(() => {
    reloadCindyMemory();
    window.addEventListener('focus', reloadCindyMemory);
    return () => window.removeEventListener('focus', reloadCindyMemory);
  }, [reloadCindyMemory, settingsRevision]);

  const handleCindyMemoryEnabled = useCallback(async (enabled: boolean) => {
    setCindyMemorySwitching(true);
    try {
      const status = await window.electronAPI.maker.cindyMemoryTidy!.setEnabled(enabled);
      if (mountedRef.current) setCindyMemory(status);
    } catch (err) {
      log.warn('cindyMemoryTidy.setEnabled failed', err);
      toast.error(t('settings.memory.cindyTidy.toast.saveFailed'));
    } finally {
      if (mountedRef.current) setCindyMemorySwitching(false);
    }
  }, [t]);

  const handleCindyMemoryUndo = useCallback(async (id: string) => {
    setCindyMemoryUndoingId(id);
    try {
      const { outcome, status } = await window.electronAPI.maker.cindyMemoryTidy!.undo(id);
      if (!mountedRef.current) return;
      setCindyMemory(status);
      if (outcome !== 'done') toast.error(t('settings.memory.cindyTidy.toast.undoChanged'));
    } catch (err) {
      log.warn('cindyMemoryTidy.undo failed', err);
      toast.error(t('settings.memory.cindyTidy.toast.saveFailed'));
      reloadCindyMemory();
    } finally {
      if (mountedRef.current) setCindyMemoryUndoingId(null);
    }
  }, [reloadCindyMemory, t]);

  useEffect(() => {
    void reloadSlots();
    const runsRequest = ++tidyRunsRequest.current;
    void window.electronAPI.maker.memoryTidyStatus?.()
      .then((status) => {
        if (!mountedRef.current) return;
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
    if (tidyUndoingRef.current) return;
    setTidyRunning(true);
    const tidyingCindy: Promise<CindyMemoryTidyResult | null> = makerEnabled && cindyMemory?.enabled
      ? window.electronAPI.maker.cindyMemoryTidy!.run().catch((err) => {
          log.warn('cindyMemoryTidy.run failed', err);
          return null;
        })
      : Promise.resolve(null);
    try {
      const [result, cindy] = await Promise.all([window.electronAPI.maker.memoryTidyRun(), tidyingCindy]);
      if (!mountedRef.current) return;
      if (cindy?.outcome === 'updated') toast.success(t('settings.memory.cindyTidy.toast.tidied', { count: cindy.changed }));
      const buddiesUntouched = result.outcome === 'idle' || result.outcome === 'skipped';
      if (buddiesUntouched && (cindy?.outcome === 'updated' || cindy?.outcome === 'failed')) return;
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
      if (!mountedRef.current) return;
      log.warn('memoryTidyRun failed', err);
      toast.error(err instanceof Error ? err.message : t('settings.memory.tidy.toast.failed'));
    } finally {
      await tidyingCindy;
      if (mountedRef.current) {
        setTidyRunning(false);
        reloadTidyRuns();
        reloadCindyMemory();
      }
    }
  }, [t, i18n, makerEnabled, cindyMemory?.enabled, reloadTidyRuns, reloadCindyMemory]);

  const handleLoadTidyRunDetail = useCallback(async (runId: string): Promise<MemoryTidyRunDetailData | null> => {
    const loader = window.electronAPI.maker.memoryTidyRunDetail;
    if (!loader) return null;
    const detail = await loader(runId);
    if (!mountedRef.current) return null;
    return detail;
  }, []);

  const handleUndoTidyRun = useCallback(async (runId: string): Promise<MemoryTidyRunUndoData | null> => {
    const undoFn = window.electronAPI.maker.memoryTidyRunUndo;
    if (!undoFn || tidyUndoingRef.current || tidyRunning) return null;
    tidyUndoingRef.current = true;
    try {
      const ok = await confirm({
        title: t('settings.memory.tidy.history.undoConfirm.title'),
        description: t('settings.memory.tidy.history.undoConfirm.description'),
        confirmText: t('settings.memory.tidy.history.undoConfirm.confirm'),
        cancelText: t('settings.memory.tidy.history.undoConfirm.cancel'),
      });
      if (!ok || !mountedRef.current) return null;
      setTidyUndoingRunId(runId);
      const result = await undoFn(runId);
      if (!mountedRef.current) return null;
      if (result.status === 'undone') {
        if (result.skippedCount === 0) {
          toast.success(t('settings.memory.tidy.history.undoResult.allRestored', { restored: result.restoredCount }));
        } else {
          toast.success(t('settings.memory.tidy.history.undoResult.partial', {
            restored: result.restoredCount,
            skipped: result.skippedCount,
          }));
        }
      } else if (result.status === 'already-undone') {
        toast.success(t('settings.memory.tidy.history.undoResult.alreadyUndone'));
      } else if (result.status === 'none-restored') {
        if (result.blockedReason === 'bot-missing') {
          toast.error(t('settings.memory.tidy.history.undoResult.botMissing'));
        } else if (result.blockedReason === 'workspace-missing') {
          toast.error(t('settings.memory.tidy.history.undoResult.workspaceMissing'));
        } else {
          toast.error(t('settings.memory.tidy.history.undoResult.noneRestored', { skipped: result.skippedCount }));
        }
      } else if (result.status === 'busy') {
        toast.error(t(
          result.blockedReason === 'tidy-running'
            ? 'settings.memory.tidy.history.undoResult.tidyRunning'
            : 'settings.memory.tidy.history.undoResult.undoRunning',
        ));
      } else if (result.status === 'not-undoable') {
        toast.error(t('settings.memory.tidy.history.undoResult.notUndoable'));
      } else {
        toast.error(t('settings.memory.tidy.history.undoResult.notFound'));
      }
      reloadTidyRuns();
      return result;
    } catch (err) {
      if (!mountedRef.current) return null;
      log.warn('memoryTidyRunUndo failed', err);
      toast.error(err instanceof Error ? err.message : t('settings.memory.tidy.history.undoResult.failed'));
      return null;
    } finally {
      tidyUndoingRef.current = false;
      if (mountedRef.current) setTidyUndoingRunId(null);
    }
  }, [confirm, reloadTidyRuns, t, tidyRunning]);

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
      if (cindyMemory?.enabled === false) setCindyMemory(await window.electronAPI.maker.cindyMemoryTidy!.setEnabled(true));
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
  }, [reloadSlots, cindyMemory?.enabled, t]);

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
      reloadCindyMemory();
    } catch (err) {
      log.warn('makerMemoryReset failed', err);
      toast.error(
        err instanceof Error ? err.message : t('settings.memory.maker.toast.resetFailed'),
      );
    } finally {
      setMakerResetPending(false);
    }
  }, [confirm, reloadCindyMemory, t]);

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
      settingsCustomized={settingsCustomized || tidyCustomized || cindyMemory?.enabled === false}
      makerEnabled={makerEnabled}
      makerTogglePending={makerTogglePending}
      makerResetPending={makerResetPending}
      slots={slots}
      handleResetSettings={handleResetSettings}
      handleMakerToggle={handleMakerToggle}
      handleMakerReset={handleMakerReset}
      handleToggle={handleToggle}
      handleReset={handleReset}
      cindyMemoryControl={cindyMemory && makerEnabled ? {
        status: cindyMemory,
        switching: cindyMemorySwitching,
        undoingId: cindyMemoryUndoingId,
        onEnabledChange: handleCindyMemoryEnabled,
        onUndo: handleCindyMemoryUndo,
      } : undefined}
      tidyControl={{
        cadence: tidyCadence,
        cadencePending: tidyCadencePending,
        running: tidyRunning,
        undoingRunId: tidyUndoingRunId,
        recentRuns: tidyRuns,
        onHistoryOpen: reloadTidyRuns,
        onCadenceChange: handleTidyCadenceChange,
        onRunNow: handleTidyRunNow,
        ...(window.electronAPI.maker.memoryTidyRunDetail ? { onLoadRunDetail: handleLoadTidyRunDetail } : {}),
        ...(window.electronAPI.maker.memoryTidyRunUndo ? { onUndoRun: handleUndoTidyRun } : {}),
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
  cindyMemoryControl,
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
  cindyMemoryControl?: CindyMemoryControl;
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
                  disabled={tidyControl.cadencePending || tidyControl.running || tidyControl.undoingRunId !== null}
                  onValueChange={(value) => void tidyControl.onCadenceChange(value as MemoryTidyCadence)}
                />
                <Button
                  data-settings-search-action="Run global memory and skill tidying now"
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={tidyControl.running || tidyControl.cadencePending || tidyControl.undoingRunId !== null}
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
          <MemoryTidyHistory
            runs={tidyControl.recentRuns}
            running={tidyControl.running}
            undoingRunId={tidyControl.undoingRunId}
            onOpen={tidyControl.onHistoryOpen}
            onLoadRunDetail={tidyControl.onLoadRunDetail}
            onUndoRun={tidyControl.onUndoRun}
          />
        )}
        {cindyMemoryControl && (
          <>
            <SettingsRow
              lead={
                <span
                  className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                    'bg-[var(--settings-input-bg)]',
                  )}
                >
                  <ListChecks size={17} className="text-[var(--settings-section-title)]" aria-hidden />
                </span>
              }
              title={t(personalizationDetailsSettings.cindyMemoryTidyLabel.titleKey)}
              hint={t(personalizationDetailsSettings.cindyMemoryTidyLabel.descriptionKey)}
              trailing={
                <Switch data-setting-id={personalizationDetailsSettings.cindyMemoryTidyLabel.id}
                  checked={cindyMemoryControl.status.enabled}
                  disabled={cindyMemoryControl.switching}
                  onCheckedChange={(next) => void cindyMemoryControl.onEnabledChange(next)}
                  aria-label={t('settings.memory.cindyTidy.toggleAria')}
                />
              }
            />
            <CindyMemoryTidyRecord
              status={cindyMemoryControl.status}
              undoingId={cindyMemoryControl.undoingId}
              disabled={Boolean(tidyControl?.running)}
              onUndo={(id) => void cindyMemoryControl.onUndo(id)}
            />
          </>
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

interface RunDetailEntry {
  loading: boolean;
  error: boolean;
  detail: MemoryTidyRunDetailData | null | undefined;
}

function MemoryTidyHistory({
  runs,
  running,
  undoingRunId,
  onOpen,
  onLoadRunDetail,
  onUndoRun,
}: {
  runs: readonly MemoryTidyRun[];
  running: boolean;
  undoingRunId: string | null;
  onOpen: () => void;
  onLoadRunDetail?: (runId: string) => Promise<MemoryTidyRunDetailData | null>;
  onUndoRun?: (runId: string) => Promise<MemoryTidyRunUndoData | null>;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
  const [details, setDetails] = useState<Record<string, RunDetailEntry>>({});
  const [undoResults, setUndoResults] = useState<Record<string, MemoryTidyRunUndoData>>({});
  const detailRequestsRef = useRef<Record<string, number>>({});
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const listId = useId();
  const time = useMemo(
    () => new Intl.DateTimeFormat(i18n.resolvedLanguage ?? i18n.language, { dateStyle: 'medium', timeStyle: 'medium' }),
    [i18n.resolvedLanguage, i18n.language],
  );

  const fetchDetail = useCallback((runId: string) => {
    if (!onLoadRunDetail) return;
    const req = (detailRequestsRef.current[runId] ?? 0) + 1;
    detailRequestsRef.current[runId] = req;
    setDetails((prev) => ({
      ...prev,
      [runId]: { loading: true, error: false, detail: prev[runId]?.detail },
    }));
    void onLoadRunDetail(runId)
      .then((detail) => {
        if (!mountedRef.current || detailRequestsRef.current[runId] !== req) return;
        setDetails((prev) => ({ ...prev, [runId]: { loading: false, error: false, detail } }));
      })
      .catch(() => {
        if (!mountedRef.current || detailRequestsRef.current[runId] !== req) return;
        setDetails((prev) => ({ ...prev, [runId]: { loading: false, error: true, detail: null } }));
      });
  }, [onLoadRunDetail]);

  const toggleRun = useCallback((runId: string) => {
    const nextOpen = !expandedRuns[runId];
    setExpandedRuns((prev) => ({ ...prev, [runId]: nextOpen }));
    if (nextOpen) fetchDetail(runId);
  }, [expandedRuns, fetchDetail]);

  const triggerUndo = useCallback(async (runId: string) => {
    if (!onUndoRun) return;
    const result = await onUndoRun(runId);
    if (!mountedRef.current || !result) return;
    setUndoResults((prev) => ({ ...prev, [runId]: result }));
    if (result.skippedCount > 0 || expandedRuns[runId]) {
      setExpandedRuns((prev) => ({ ...prev, [runId]: true }));
      fetchDetail(runId);
    }
  }, [expandedRuns, fetchDetail, onUndoRun]);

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
              {runs.map((run, index) => {
                const runId = run.id;
                const hasRecordedChanges = Boolean(runId && run.changeStatus === 'recorded' && onLoadRunDetail);
                const isExpanded = Boolean(runId && expandedRuns[runId]);
                const detailState = runId ? details[runId] : undefined;
                const latestUndo = runId ? undoResults[runId] : undefined;
                const isUndone = run.undoneAt !== undefined || latestUndo?.status === 'undone' || latestUndo?.status === 'already-undone';
                const canUndo = Boolean(
                  hasRecordedChanges
                  && onUndoRun
                  && !isUndone
                  && (run.undoableFileCount ?? 0) > 0,
                );
                const isThisUndoing = Boolean(runId && undoingRunId === runId);
                const detailPanelId = runId ? `${listId}-detail-${runId}` : undefined;
                return (
                  <li key={runId ?? `${run.startedAt}:${run.finishedAt}:${index}`} className="flex min-w-0 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-13 text-[var(--text-primary)]">
                        {t(`settings.memory.tidy.history.triggers.${run.trigger}`)}
                        {' · '}
                        {t(`settings.memory.tidy.history.outcomes.${run.outcome}`)}
                      </span>
                      {isUndone && (
                        <Badge size="xs" tone="neutral">
                          {t('settings.memory.tidy.history.undoneBadge')}
                        </Badge>
                      )}
                    </div>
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
                    {run.changeStatus === 'unavailable' && (
                      <span className={SETTINGS_HINT}>{t('settings.memory.tidy.history.changesUnavailable')}</span>
                    )}
                    {hasRecordedChanges && runId && (
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <Button
                          data-settings-search-action="Expand or collapse recorded file changes for this tidying run"
                          variant="secondary"
                          tone="quiet"
                          size="xs"
                          type="button"
                          aria-expanded={isExpanded}
                          aria-controls={detailPanelId}
                          className="-ml-1 gap-1 px-1 text-left"
                          onClick={() => toggleRun(runId)}
                        >
                          <ChevronRight
                            size={12}
                            aria-hidden
                            className={cn('shrink-0 transition-transform motion-reduce:transition-none', isExpanded && 'rotate-90')}
                          />
                          <span className="tabular-nums">
                            {t('settings.memory.tidy.history.viewChanges', { count: run.changedFileCount ?? 0 })}
                          </span>
                        </Button>
                        {canUndo && (
                          <Button
                            data-settings-search-action="Undo the file changes recorded for this tidying run"
                            variant="secondary"
                            size="xs"
                            type="button"
                            disabled={running || undoingRunId !== null}
                            onClick={() => void triggerUndo(runId)}
                          >
                            {isThisUndoing ? <Spinner size={12} /> : <Undo2 size={12} aria-hidden />}
                            {t(isThisUndoing ? 'settings.memory.tidy.history.undoing' : 'settings.memory.tidy.history.undo')}
                          </Button>
                        )}
                      </div>
                    )}
                    {!isExpanded && latestUndo && (latestUndo.status === 'undone' || latestUndo.status === 'none-restored') && latestUndo.skippedCount > 0 && (
                      <MemoryTidyUndoSummary
                        restoredCount={latestUndo.restoredCount}
                        skippedCount={latestUndo.skippedCount}
                        skippedFiles={latestUndo.skippedFiles}
                        blockedReason={latestUndo.blockedReason}
                      />
                    )}
                    {hasRecordedChanges && runId && (
                      <div id={detailPanelId} inert={!isExpanded}>
                        <Collapse open={isExpanded}>
                          {isExpanded && (
                            <MemoryTidyRunDiff
                              loading={Boolean(detailState?.loading)}
                              error={Boolean(detailState?.error)}
                              detail={detailState?.detail}
                              latestUndo={latestUndo}
                            />
                          )}
                        </Collapse>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Collapse>
      </div>
    </SettingsBlock>
  );
}

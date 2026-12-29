import { deviceDisplayName } from '@/lib/deviceName';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, Check, ChevronDown, ChevronRight, Laptop, Minus, Monitor, X } from 'lucide-react';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapse } from '@/components/ui/collapse';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { GhostInstallConsentContent } from '@/cindy-brain/GhostInstallConsentHost';
import { useDialogExit } from '@/hooks/useDialogExit';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import {
  isDeviceLinkDirectoryStopped,
  isDeviceLinkPermissionDeniedError,
} from '@/features/device-link/deviceLinkDirectoryGuard';
import { closeFirstRunGuide, getFirstRunGuideState } from '@/features/first-run-guide/firstRunGuideStore';
import { createCustomProvider } from '@/lib/customProviders';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import {
  SETUP_MIGRATION_SECRETS_KEY,
  type SetupMigrationChecklistItem,
  type SetupMigrationItemState,
  type SetupMigrationPlan,
  type SetupMigrationReloadResume,
  type SetupMigrationResult,
  type SetupMigrationSecretRef,
  type SetupMigrationSource,
} from '../../../shared/setupMigration';
import { applyRendererItems } from './applyRendererItems';
import { BUILTIN_KEY_NAMES, openChecklistRoute } from './checklistTargets';
import { applyPortableRendererPrefs, resolveRendererPrefsItem } from './rendererPrefs';
import {
  SetupMigrationChecklist,
  checklistItemTitle,
  startChecklistWalkthrough,
} from './SetupMigrationChecklist';
import {
  closeSetupMigration,
  notifySetupMigrationStateChanged,
  useSetupMigrationDialog,
} from './setupMigrationStore';

type Phase = 'source' | 'reading' | 'review' | 'permissions' | 'running' | 'done';
type ItemPhase = 'pending' | 'running' | SetupMigrationResult['outcome'];

interface ReviewRow {
  key: string;
  title: string;
  meta?: string;
  state: SetupMigrationItemState;
}

interface ReviewGroup {
  id: string;
  title: string;
  description?: string;
  rows: ReviewRow[];
}

const READ_ERROR_CODES = new Set([
  'SETUP_SOURCE_OUTDATED',
  'SETUP_SOURCE_UNAVAILABLE',
  'SETUP_LOCAL_CONNECTION_UNAVAILABLE',
  'SETUP_READ_FAILED',
  'SETUP_SNAPSHOT_INVALID',
  'SETUP_PLAN_EXPIRED',
]);

function SelectionCheckbox({
  checked,
  indeterminate = false,
  disabled = false,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel?: string;
}) {
  return (
    <Checkbox
      checked={checked}
      indeterminate={indeterminate}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}

function PhaseIcon({ phase }: { phase: ItemPhase }) {
  if (phase === 'running') return <Spinner size={14} className="text-[var(--confirm-desc)]" />;
  if (phase === 'done') return <Check size={14} className="text-[var(--status-success)]" aria-hidden="true" />;
  if (phase === 'failed') return <X size={14} className="text-[var(--text-danger)]" aria-hidden="true" />;
  if (phase === 'skipped') return <Minus size={14} className="text-[var(--confirm-desc)]" aria-hidden="true" />;
  return <span className="inline-block size-3.5 shrink-0" aria-hidden="true" />;
}

function formatCountdown(remainingSeconds: number): string {
  const safe = Math.max(0, Math.floor(remainingSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function filterEffectiveSecrets(
  plan: SetupMigrationPlan,
  selected?: ReadonlySet<string>,
): SetupMigrationSecretRef[] {
  const items = plan.secrets?.items ?? [];
  if (!selected) return items;
  return items.filter((item) => {
    if (item.kind === 'provider') return selected.has(`provider:${item.ref}`);
    if (item.kind === 'mcp') return selected.has(`mcp:${item.ref}`);
    if (item.kind === 'plugin') {
      return (
        selected.has(item.ref) ||
        plan.plugins.some((plugin) => plugin.key === item.ref && plugin.state === 'present')
      );
    }
    return true;
  });
}

export function SetupMigrationDialog() {
  const { open, session, initialDeviceId, initialSourceName, autoPreview } = useSetupMigrationDialog();
  if (!open) return null;
  return (
    <SetupMigrationDialogBody
      key={session}
      initialDeviceId={initialDeviceId}
      initialSourceName={initialSourceName}
      autoPreview={Boolean(autoPreview)}
    />
  );
}

function SetupMigrationDialogBody({
  initialDeviceId,
  initialSourceName,
  autoPreview,
}: {
  initialDeviceId?: string;
  initialSourceName?: string;
  autoPreview: boolean;
}) {
  const { t } = useTranslation();
  const dialog = useDialogExit();
  const api = useMemo(() => window.electronAPI.setupMigration, []);
  const [phase, setPhase] = useState<Phase>('source');
  const [sources, setSources] = useState<SetupMigrationSource[] | null>(null);
  const [sourcesFailed, setSourcesFailed] = useState(false);
  const [directory, setDirectory] = useState<DeviceLinkDeviceView[]>([]);
  const [deviceId, setDeviceId] = useState<string | null>(() => initialDeviceId ?? null);
  const [plan, setPlan] = useState<SetupMigrationPlan | null>(null);
  const [readError, setReadError] = useState<{ code: string; sourceName: string } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [settingsExpanded, setSettingsExpanded] = useState(false);
  const [approvedConsentKeys, setApprovedConsentKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [toolNames, setToolNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [itemPhases, setItemPhases] = useState<ReadonlyMap<string, ItemPhase>>(() => new Map());
  const [results, setResults] = useState<SetupMigrationResult[]>([]);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [checklist, setChecklist] = useState<SetupMigrationChecklistItem[]>([]);
  const [prefsChanged, setPrefsChanged] = useState(false);
  const [retryingFailed, setRetryingFailed] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ key: string; code: string; deadlineAt?: number } | null>(null);
  const [cancellingConfirm, setCancellingConfirm] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const busy = phase === 'reading' || phase === 'running' || retryingFailed;
  const busyRef = useRef(false);
  busyRef.current = busy;
  const canCancelConfirm = phase === 'running' && confirm !== null && !cancellingConfirm;
  const canCancelConfirmRef = useRef(false);
  canCancelConfirmRef.current = canCancelConfirm;
  const activeApplyPlanIdRef = useRef<string | null>(null);
  const cancelRequestedRef = useRef(false);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const readSeqRef = useRef(0);
  const autoPreviewStartedRef = useRef(false);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const runningRowRef = useRef<HTMLLIElement | null>(null);

  const close = useCallback(() => {
    if (busyRef.current) return;
    dialog.close(() => closeSetupMigration());
  }, [dialog]);

  const cancelApprovalWait = useCallback(() => {
    const activePlanId = activeApplyPlanIdRef.current;
    if (!activePlanId || cancelRequestedRef.current) return;
    cancelRequestedRef.current = true;
    setCancellingConfirm(true);
    void Promise.resolve(api.cancel?.(activePlanId)).then(
      (accepted) => {
        if (!accepted && mountedRef.current) {
          cancelRequestedRef.current = false;
          setCancellingConfirm(false);
        }
      },
      () => {
        if (mountedRef.current) {
          cancelRequestedRef.current = false;
          setCancellingConfirm(false);
        }
      },
    );
  }, [api]);

  const displayDevices = useMemo(() => [...new Map([...directory, ...(sources ?? [])].map((device) => [device.deviceId, device])).values()], [directory, sources]);
  const sourceName = useMemo(() => {
    const source = plan?.source ?? sources?.find((candidate) => candidate.deviceId === deviceId);
    if (source) return deviceDisplayName(source.deviceId, source.name, displayDevices);
    return deviceId && deviceId === initialDeviceId ? (initialSourceName ?? '') : '';
  }, [deviceId, initialDeviceId, initialSourceName, plan, sources, displayDevices]);
  const sourcesRef = useRef<SetupMigrationSource[] | null>(sources);
  sourcesRef.current = sources;
  const sourceNameRef = useRef(sourceName);
  sourceNameRef.current = sourceName;
  const selectedSource = sources?.find((source) => source.deviceId === deviceId);
  const canRead = Boolean(selectedSource && !selectedSource.unavailable);
  const receiver = directory.find((device) => device.isSelf);
  const receiverName = receiver
    ? deviceDisplayName(receiver.deviceId, receiver.name, displayDevices)
    : t('setupMigration.source.thisComputer');

  const loadSources = useCallback((allowAutoSelect = false) => {
    const seq = ++loadSeqRef.current;
    setSources(null);
    setSourcesFailed(false);
    api
      .sources()
      .then((list) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setSources(list);
        setDeviceId((current) => {
          if (current) {
            return list.some((source) => source.deviceId === current && !source.unavailable) ? current : null;
          }
          if (allowAutoSelect) {
            const available = list.filter((source) => !source.unavailable);
            if (available.length === 1) return available[0].deviceId;
          }
          return null;
        });
      })
      .catch(() => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setSourcesFailed(true);
      });
    void isDeviceLinkDirectoryStopped()
      .then((stopped) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        if (stopped) {
          setDirectory([]);
          return;
        }
        return window.electronAPI.deviceLink.listDevices().then(({ devices }) => {
          if (!mountedRef.current || loadSeqRef.current !== seq) return;
          setDirectory(devices);
        });
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        if (isDeviceLinkPermissionDeniedError(error)) setDirectory([]);
      });
  }, [api]);

  const read = useCallback(
    (target: string, options?: { skipSourceCheck?: boolean; forceRefresh?: boolean }) => {
      if (busyRef.current) return;
      if (!options?.skipSourceCheck && !sources?.some((source) => source.deviceId === target && !source.unavailable)) {
        return;
      }
      busyRef.current = true;
      const seq = ++readSeqRef.current;
      setPhase('reading');
      setReadError(null);
      (options?.forceRefresh ? api.preview(target, { forceRefresh: true }) : api.preview(target))
        .then((next) => {
          if (!mountedRef.current || readSeqRef.current !== seq) return;
          const nextPlan: SetupMigrationPlan = next.rendererPrefs
            ? { ...next, rendererPrefs: resolveRendererPrefsItem(next.rendererPrefs) }
            : next;
          busyRef.current = false;
          setPlan(nextPlan);
          setSelected(new Set(defaultSelection(nextPlan)));
          setSettingsExpanded(false);
          setPhase('review');
        })
        .catch((error: unknown) => {
          if (!mountedRef.current || readSeqRef.current !== seq) return;
          busyRef.current = false;
          const code = extractIpcError(error)?.code;
          const sourceUnavailable = code === 'NOT_FOUND' || code === 'SETUP_SOURCE_UNAVAILABLE';
          const fallbackName =
            sourceNameRef.current ||
            sourcesRef.current?.find((candidate) => candidate.deviceId === target)?.name ||
            (target === initialDeviceId ? (initialSourceName ?? '') : '');
          setReadError({
            code: sourceUnavailable ? 'SETUP_SOURCE_UNAVAILABLE' : code && READ_ERROR_CODES.has(code) ? code : 'GENERIC',
            sourceName: fallbackName,
          });
          if (sourceUnavailable) {
            setDeviceId(null);
            loadSources();
          }
          setPhase('source');
        });
    },
    [api, initialDeviceId, initialSourceName, sources, loadSources],
  );

  useEffect(() => {
    mountedRef.current = true;
    loadSources(true);
    let cancelled = false;
    window.electronAPI.maker.plugins
      .list(undefined, true)
      .then((items) => {
        if (!cancelled) setToolNames(new Map(items.map((item) => [item.id, item.name])));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [loadSources]);

  useEffect(() => {
    if (!autoPreview || !initialDeviceId || autoPreviewStartedRef.current) return;
    autoPreviewStartedRef.current = true;
    read(initialDeviceId, { skipSourceCheck: true });
  }, [autoPreview, initialDeviceId, read]);

  useEffect(() => {
    if (!confirm?.deadlineAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [confirm?.deadlineAt]);

  const activeRunningKey = useMemo(() => {
    for (const [key, value] of itemPhases.entries()) {
      if (value === 'running') return key;
    }
    return null;
  }, [itemPhases]);

  useEffect(() => {
    if (bodyScrollRef.current) bodyScrollRef.current.scrollTop = 0;
  }, [phase]);

  useEffect(() => {
    if (phase === 'running' && confirm && bodyScrollRef.current) {
      bodyScrollRef.current.scrollTop = 0;
    }
  }, [phase, confirm]);

  useEffect(() => {
    if (phase !== 'running' || !activeRunningKey || confirm) return;
    runningRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [phase, activeRunningKey, confirm]);

  const effectiveSecretItems = useMemo(
    () => (plan ? filterEffectiveSecrets(plan, selected) : []),
    [plan, selected],
  );
  const secretsActive = Boolean(
    plan?.secrets &&
      plan.secrets.state === 'ready' &&
      selected.has(plan.secrets.key) &&
      effectiveSecretItems.length > 0,
  );
  const groups = useMemo(
    () => (plan ? buildReviewGroups(plan, t, toolNames, sourceName, { selected }) : []),
    [plan, t, toolNames, sourceName, selected],
  );
  const presentCount = useMemo(
    () => groups.reduce((sum, group) => sum + group.rows.filter((row) => row.state === 'present').length, 0),
    [groups],
  );
  const selectableKeys = useMemo(
    () => groups.flatMap((group) => group.rows.filter((row) => row.state === 'ready').map((row) => row.key)),
    [groups],
  );
  const selectedCount = selectableKeys.filter((key) => selected.has(key)).length;
  const consentPlugins = useMemo(
    () =>
      plan?.plugins.filter((item) => item.state === 'ready' && item.consent && selected.has(item.key)) ?? [],
    [plan, selected],
  );
  const reviewChecklist = useMemo(() => {
    if (!plan) return [];
    const planProviderIds = new Set(plan.providers.map((item) => item.provider.id));
    const planMcpById = new Map(plan.mcpServers.map((item) => [item.server.id, item.server]));
    const copiedRefs = secretsActive
      ? new Set(effectiveSecretItems.map((item) => `${item.kind}:${item.ref}`))
      : new Set<string>();
    return plan.checklist.filter((item) => {
      if (item.kind === 'provider-key' || item.kind === 'provider-connection' || item.kind === 'provider-sign-in') {
        if (item.ref && planProviderIds.has(item.ref) && !selected.has(`provider:${item.ref}`)) return false;
        if (
          secretsActive &&
          item.ref &&
          (item.kind === 'provider-key' || item.kind === 'provider-connection') &&
          copiedRefs.has(`provider:${item.ref}`)
        ) {
          return false;
        }
      }
      if (item.kind === 'mcp-token') {
        if (item.ref && planMcpById.has(item.ref) && !selected.has(`mcp:${item.ref}`)) return false;
        if (secretsActive && item.ref && copiedRefs.has(`mcp:${item.ref}`)) {
          const kinds = planMcpById.get(item.ref)?.credentialKinds;
          if (kinds && !kinds.url && (kinds.bearer || kinds.headers)) return false;
        }
      }
      if (item.kind === 'builtin-key') {
        if (secretsActive && item.ref && copiedRefs.has(`builtin:${item.ref}`)) return false;
      }
      return true;
    });
  }, [effectiveSecretItems, plan, secretsActive, selected]);

  const toggle = (keys: string[], checked: boolean) => {
    setSelected((previous) => {
      const next = new Set(previous);
      for (const key of keys) {
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  };

  const runApply = async (
    approvedPluginKeys: string[],
    options?: { planOverride?: SetupMigrationPlan; keysOverride?: string[] },
  ) => {
    const activePlan = options?.planOverride ?? plan;
    if (!activePlan || busyRef.current) return;
    busyRef.current = true;
    activeApplyPlanIdRef.current = activePlan.planId;
    cancelRequestedRef.current = false;
    setCancellingConfirm(false);
    setPhase('running');
    setApplyError(null);
    setRetryError(null);
    const keys = options?.keysOverride ?? selectableKeys.filter((key) => selected.has(key));
    const keySet = new Set(keys);
    setItemPhases(new Map(keys.map((key) => [key, 'pending' as ItemPhase])));
    const mark = (key: string, next: ItemPhase) =>
      setItemPhases((previous) => new Map(previous).set(key, next));
    let activeConfirmKey: string | null = null;
    const stop = api.onProgress((progress) => {
      if (progress.planId !== activePlan.planId) return;
      if (progress.confirmCode) {
        activeConfirmKey = progress.key;
        mark(progress.key, progress.phase);
        setConfirm({ key: progress.key, code: progress.confirmCode, deadlineAt: progress.confirmDeadlineAt });
      } else if (progress.phase === 'running' && activeConfirmKey === progress.key) {
        activeConfirmKey = null;
        mark(progress.key, 'pending');
        setConfirm((current) => (current?.key === progress.key ? null : current));
      } else {
        mark(progress.key, progress.phase);
        if (activeConfirmKey === progress.key) activeConfirmKey = null;
        setConfirm((current) => (current?.key === progress.key ? null : current));
      }
    });
    const collected: SetupMigrationResult[] = [];
    let nextChecklist = activePlan.checklist;
    let handledKeys: ReadonlySet<string> = new Set();
    const owner = getDataOwnerGeneration();
    let planRejected: string | null = null;
    let cancelled = false;
    try {
      const response = await api.apply({ planId: activePlan.planId, keys, approvedPluginKeys });
      collected.push(...response.results);
      nextChecklist = response.checklist;
      handledKeys = new Set(response.handledKeys ?? []);
    } catch (error) {
      const code = extractIpcError(error)?.code ?? 'FAILED';
      if (code === 'SETUP_TRANSFER_CANCELLED') {
        cancelled = true;
      } else {
        planRejected = code;
        setApplyError(planRejected);
      }
    } finally {
      activeApplyPlanIdRef.current = null;
      stop();
      setConfirm(null);
      setCancellingConfirm(false);
    }
    if (cancelled) {
      busyRef.current = false;
      cancelRequestedRef.current = false;
      if (mountedRef.current) dialog.close(() => closeSetupMigration());
      return;
    }
    if (planRejected) {
      for (const key of keys) collected.push({ key, outcome: 'failed', code: planRejected });
      setResults(collected);
      setChecklist(nextChecklist);
      busyRef.current = false;
      setPhase('done');
      notifySetupMigrationStateChanged();
      return;
    }
    const renderer = await applyRendererItems(
      activePlan,
      new Set([...keySet].filter((key) => !handledKeys.has(key))),
      {
        isCurrent: () => isDataOwnerIdCurrent(owner),
        createProvider: (config) => createCustomProvider(config, {}),
        createMcpServer: (config) => window.electronAPI.maker.createCustomMcpServer(config),
        setBuiltinTool: (id, enabled) => window.electronAPI.maker.plugins.setEnabled(id, enabled),
        setRemoteControl: (enabled) => window.electronAPI.deviceLink.setEnabled(enabled),
        setKeepAwake: (enabled) => window.electronAPI.deviceLink.setKeepAwake(enabled),
        applyPrefs: (values) => applyPortableRendererPrefs(values),
      },
      (progress) => mark(progress.key, progress.phase),
      { completed: collected.length, total: keys.length },
    );
    collected.push(...renderer.results);
    setResults(collected);
    setPrefsChanged((prev) => prev || renderer.prefsChanged);
    setChecklist(nextChecklist);
    busyRef.current = false;
    setPhase('done');
    notifySetupMigrationStateChanged();
  };

  const startApply = () => {
    if (consentPlugins.length > 0) {
      setApprovedConsentKeys(new Set(consentPlugins.map((item) => item.key)));
      setPhase('permissions');
    } else {
      void runApply([]);
    }
  };

  const confirmPermissionsAndApply = () => {
    if (!plan) return;
    const approvedList = consentPlugins
      .filter((item) => approvedConsentKeys.has(item.key))
      .map((item) => item.key);
    const skippedKeys = new Set(
      consentPlugins.filter((item) => !approvedConsentKeys.has(item.key)).map((item) => item.key),
    );
    const nextSelected = new Set([...selected].filter((key) => !skippedKeys.has(key)));
    const nextSecrets = filterEffectiveSecrets(plan, nextSelected);
    if (nextSecrets.length === 0) nextSelected.delete(SETUP_MIGRATION_SECRETS_KEY);
    if (skippedKeys.size > 0) setSelected(nextSelected);
    const keysOverride = selectableKeys.filter((key) => nextSelected.has(key));
    void runApply(approvedList, { keysOverride });
  };

  const reloadWithResume = (resume?: SetupMigrationReloadResume) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const owner = getDataOwnerGeneration();
    const reload = () => {
      if (isDataOwnerGenerationCurrent(owner)) window.location.reload();
      else busyRef.current = false;
    };
    if (resume && owner.dataOwnerId && api.reloadResume) {
      void api.reloadResume(owner.generation, resume).then(reload, reload);
    } else {
      reload();
    }
  };

  const finish = () => {
    if (prefsChanged) {
      const guide = getFirstRunGuideState();
      if (guide.open) {
        reloadWithResume({
          action: 'guide',
          manual: guide.manual,
          migration: guide.migration,
          legacyMigrated: guide.legacyMigrated,
          hasOtherDesktops: guide.hasOtherDesktops === true,
        });
      } else {
        reloadWithResume(checklist.some((item) => !item.done) ? { action: 'checklist-banner' } : undefined);
      }
      return;
    }
    close();
  };

  const openChecklistItem = (item: SetupMigrationChecklistItem) => {
    closeFirstRunGuide();
    if (prefsChanged) {
      reloadWithResume({ action: 'open-item', itemId: item.id });
      return;
    }
    dialog.close(() => {
      closeSetupMigration();
      void openChecklistRoute(item);
    });
  };

  const walkChecklist = () => {
    closeFirstRunGuide();
    const pending = checklist.filter((item) => !item.done);
    if (prefsChanged) {
      reloadWithResume({ action: 'walkthrough', itemIds: pending.map((item) => item.id) });
      return;
    }
    dialog.close(() => {
      closeSetupMigration();
      startChecklistWalkthrough(checklist, openChecklistRoute);
    });
  };

  const markChecklistItemDone = (item: SetupMigrationChecklistItem) => {
    setChecklist((prev) => prev.map((entry) => (entry.id === item.id ? { ...entry, done: true } : entry)));
    void api
      .dismiss({ kind: 'checklist-item', id: item.id })
      .then(() => notifySetupMigrationStateChanged())
      .catch(() => {});
  };

  const retryFailed = async () => {
    if (!plan || busyRef.current || retryingFailed) return;
    const failedKeys = new Set(results.filter((result) => result.outcome === 'failed').map((result) => result.key));
    if (failedKeys.size === 0) return;
    busyRef.current = true;
    setRetryingFailed(true);
    setRetryError(null);
    try {
      const next = await api.preview(plan.source.deviceId, { forceRefresh: true });
      if (!mountedRef.current) return;
      const nextPlan: SetupMigrationPlan = next.rendererPrefs
        ? { ...next, rendererPrefs: resolveRendererPrefsItem(next.rendererPrefs) }
        : next;
      const readyKeys = new Set(defaultSelection(nextPlan));
      const retryKeys = new Set([...failedKeys].filter((key) => readyKeys.has(key)));
      const retryingSecrets = retryKeys.has(SETUP_MIGRATION_SECRETS_KEY);
      if (retryingSecrets && filterEffectiveSecrets(nextPlan, retryKeys).length === 0) {
        retryKeys.delete(SETUP_MIGRATION_SECRETS_KEY);
      }
      if (retryingSecrets || retryKeys.size === 0) {
        busyRef.current = false;
        setRetryingFailed(false);
        setPlan(nextPlan);
        setSelected(retryKeys);
        setSettingsExpanded(false);
        setPhase('review');
        return;
      }
      const retryConsentPlugins = nextPlan.plugins.filter(
        (item) => item.state === 'ready' && item.consent && retryKeys.has(item.key),
      );
      busyRef.current = false;
      setRetryingFailed(false);
      setPlan(nextPlan);
      setSelected(retryKeys);
      setResults([]);
      setApplyError(null);
      if (retryConsentPlugins.length > 0) {
        setApprovedConsentKeys(new Set(retryConsentPlugins.map((item) => item.key)));
        setPhase('permissions');
      } else {
        void runApply([], { planOverride: nextPlan, keysOverride: [...retryKeys] });
      }
    } catch (error: unknown) {
      if (!mountedRef.current) return;
      busyRef.current = false;
      setRetryingFailed(false);
      const code = extractIpcError(error)?.code;
      setRetryError(code && READ_ERROR_CODES.has(code) ? code : 'GENERIC');
    }
  };

  const steps = [
    t('setupMigration.steps.source'),
    t('setupMigration.steps.review'),
    t('setupMigration.steps.apply'),
  ];
  const stepIndex = phase === 'source' || phase === 'reading' ? 1 : phase === 'review' || phase === 'permissions' ? 2 : 3;
  const doneCount = results.filter((result) => result.outcome === 'done').length;
  const failed = results.filter((result) => result.outcome === 'failed');
  const settingsApplied = results.some((result) => result.key.startsWith('settings:') && result.outcome === 'done');
  const labelOf = (key: string) =>
    groups.flatMap((group) => group.rows).find((row) => row.key === key)?.title ?? key;

  let body: ReactNode = null;
  if (phase === 'source') {
    body = (
      <div className="flex flex-col gap-3">
        <div className="flex items-start justify-between gap-3">
          <p className="min-w-0 flex-1 text-13 leading-[1.5] text-[var(--confirm-desc)]">{t('setupMigration.source.description')}</p>
          {sources !== null && !sourcesFailed ? (
            <Button variant="secondary" size="sm" compact type="button" onClick={() => loadSources()} className="shrink-0">
              {t('setupMigration.source.refresh')}
            </Button>
          ) : null}
        </div>
        {readError ? (
          <ErrorNotice
            message={t(`setupMigration.errors.${readError.code}`, { name: readError.sourceName })}
            actions={
              deviceId && canRead ? (
                <Button variant="secondary" size="sm" compact onClick={() => read(deviceId, { forceRefresh: true })}>
                  {t('setupMigration.source.readAgain')}
                </Button>
              ) : undefined
            }
          />
        ) : null}
        {sourcesFailed ? (
          <ErrorNotice
            message={t('setupMigration.source.loadFailed')}
            actions={
              <Button variant="secondary" size="sm" compact onClick={() => loadSources()}>
                {t('setupMigration.source.reload')}
              </Button>
            }
          />
        ) : sources === null ? (
          <div className="flex items-center gap-2 py-6 text-13 text-[var(--confirm-desc)]">
            <Spinner size={14} />
            {t('setupMigration.source.loading')}
          </div>
        ) : sources.length === 0 ? (
          <p className="py-6 text-13 text-[var(--confirm-desc)]">{t('setupMigration.source.empty')}</p>
        ) : (
          <ul role="radiogroup" aria-label={t('setupMigration.steps.source')} className="flex flex-col gap-1">
            {sources.map((source) => {
              const Icon = source.platform === 'darwin' ? Laptop : Monitor;
              const checked = deviceId === source.deviceId;
              return (
                <li key={source.deviceId}>
                  <label
                    className={cn(
                      'flex items-center gap-3 rounded-lg p-2',
                      source.unavailable ? 'cursor-default' : 'cursor-pointer hover:bg-[var(--surface-hover)]',
                    )}
                  >
                    <input
                      type="radio"
                      name="setup-migration-source"
                      checked={checked}
                      disabled={Boolean(source.unavailable)}
                      onChange={() => setDeviceId(source.deviceId)}
                      className="size-3.5 shrink-0 cursor-pointer accent-[var(--confirm-btn-primary-bg)] disabled:cursor-default"
                    />
                    <Icon size={16} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-[var(--confirm-desc)]" />
                    <span className={cn('flex min-w-0 flex-1 flex-col', source.unavailable && 'opacity-60')}>
                      <span className="break-words text-13 font-medium text-[var(--confirm-title)]">{deviceDisplayName(source.deviceId, source.name, displayDevices)}</span>
                      <span className="text-12 text-[var(--confirm-desc)]">
                        {source.unavailable
                          ? t(`setupMigration.source.unavailable.${source.unavailable}`)
                          : t('setupMigration.source.ready')}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  } else if (phase === 'reading') {
    body = (
      <div className="flex min-h-[200px] items-center justify-center gap-2 text-13 text-[var(--confirm-desc)]">
        <Spinner size={14} />
        {t('setupMigration.reading', { name: sourceName })}
      </div>
    );
  } else if (phase === 'review' && plan) {
    body = (
      <div className="flex flex-col gap-4">
        <p className="text-13 leading-[1.5] text-[var(--confirm-desc)]">
          {t('setupMigration.review.description', { name: sourceName })}
        </p>
        {plan.unavailable.length > 0 ? (
          <p className="text-12 leading-[1.5] text-[var(--confirm-desc)]">
            {t('setupMigration.review.partialSections', {
              sections: plan.unavailable
                .map((section) => t(`setupMigration.sections.${section}`, { defaultValue: section }))
                .join(t('setupMigration.listSeparator')),
            })}
          </p>
        ) : null}
        {groups.map((group) => {
          const visible = group.rows.filter((row) => row.state !== 'present');
          if (visible.length === 0) return null;
          const ready = visible.filter((row) => row.state === 'ready').map((row) => row.key);
          const checkedCount = ready.filter((key) => selected.has(key)).length;
          const collapsible = group.id === 'settings' && visible.length > 3;
          const listContent = (
            <ul className="border-y border-[var(--border-default)] py-1">
              {visible.map((row) => {
                const selectable = row.state === 'ready';
                return (
                  <li key={row.key}>
                    <label
                      className={cn(
                        'flex items-center gap-2.5 rounded-lg p-2',
                        selectable ? 'cursor-pointer hover:bg-[var(--surface-hover)]' : 'cursor-default',
                      )}
                    >
                      <SelectionCheckbox
                        checked={selectable && selected.has(row.key)}
                        disabled={!selectable}
                        ariaLabel={row.title}
                        onChange={(checked) => toggle([row.key], checked)}
                      />
                      <span className={cn('min-w-0 flex-1', !selectable && 'opacity-60')}>
                        <span className="block break-words text-13 text-[var(--confirm-title)]">{row.title}</span>
                        {row.meta ? (
                          <span className="mt-0.5 block break-words text-12 text-[var(--confirm-desc)]">{row.meta}</span>
                        ) : null}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          );
          return (
            <section key={group.id} aria-label={group.title}>
              <div className="flex items-center justify-between gap-2 px-2 pb-1">
                <label className="flex cursor-pointer items-center gap-2.5 text-13 font-medium text-[var(--confirm-title)]">
                  {ready.length > 0 ? (
                    <SelectionCheckbox
                      checked={checkedCount === ready.length}
                      indeterminate={checkedCount > 0 && checkedCount < ready.length}
                      onChange={(checked) => toggle(ready, checked)}
                    />
                  ) : null}
                  {group.title}
                </label>
                <span className="flex items-center gap-3 text-12 text-[var(--confirm-desc)]">
                  <span>
                    {t('setupMigration.review.groupCount', { count: checkedCount, selected: checkedCount, total: ready.length })}
                  </span>
                  {collapsible ? (
                    <button
                      type="button"
                      onClick={() => setSettingsExpanded((prev) => !prev)}
                      aria-expanded={settingsExpanded}
                      className="flex items-center gap-1 text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {settingsExpanded ? (
                        <ChevronDown size={13} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={13} aria-hidden="true" />
                      )}
                      <span>
                        {t(
                          settingsExpanded
                            ? 'setupMigration.review.collapseDetails'
                            : 'setupMigration.review.expandDetails',
                        )}
                      </span>
                    </button>
                  ) : null}
                </span>
              </div>
              {group.description ? (
                <p className="px-2 pb-1.5 text-12 leading-[1.5] text-[var(--confirm-desc)]">{group.description}</p>
              ) : null}
              {collapsible ? <Collapse open={settingsExpanded}>{listContent}</Collapse> : listContent}
            </section>
          );
        })}
        {presentCount > 0 ? (
          <p className="px-2 text-12 text-[var(--confirm-desc)]">
            {t('setupMigration.review.present', { count: presentCount })}
          </p>
        ) : null}
        {reviewChecklist.length > 0 ? (
          <section aria-label={t('setupMigration.review.checklistTitle')}>
            <h3 className="px-2 pb-1 text-13 font-medium text-[var(--confirm-title)]">
              {t('setupMigration.review.checklistTitle')}
            </h3>
            <p className="px-2 pb-1 text-12 leading-[1.5] text-[var(--confirm-desc)]">
              {secretsActive
                ? t('setupMigration.review.checklistDescriptionWithKeys', { name: sourceName })
                : t('setupMigration.review.checklistDescription')}
            </p>
            <ul className="border-y border-[var(--border-default)] px-2 py-1">
              {reviewChecklist.map((item) => (
                <li key={item.id} className="py-1.5 text-13 text-[var(--confirm-title)]">
                  {checklistItemTitle(t, item)}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    );
  } else if (phase === 'permissions') {
    body = (
      <div className="flex flex-col gap-4">
        <p className="text-13 leading-[1.5] text-[var(--confirm-desc)]">
          {t('setupMigration.permissions.description', { count: consentPlugins.length })}
        </p>
        {consentPlugins.map((item) => {
          const approved = approvedConsentKeys.has(item.key);
          return (
            <section key={item.key} className="rounded-xl border border-[var(--border-default)] p-3">
              <label className="flex cursor-pointer items-center gap-2.5 pb-2 text-13 font-medium text-[var(--confirm-title)]">
                <SelectionCheckbox
                  checked={approved}
                  ariaLabel={item.name}
                  onChange={(checked) => {
                    setApprovedConsentKeys((prev) => {
                      const next = new Set(prev);
                      if (checked) next.add(item.key);
                      else next.delete(item.key);
                      return next;
                    });
                  }}
                />
                <span>{t('setupMigration.permissions.pluginTitle', { name: item.name, version: item.version })}</span>
              </label>
              {item.consent ? (
                <div className={cn(!approved && 'opacity-50')}>
                  <GhostInstallConsentContent facts={item.consent} />
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
    );
  } else if (phase === 'running') {
    const total = itemPhases.size;
    const completed = [...itemPhases.values()].filter((value) => value !== 'pending' && value !== 'running').length;
    const ratio = total > 0 ? Math.min(1, completed / total) : 0;
    const confirmRemainingSec = confirm?.deadlineAt
      ? Math.max(0, Math.ceil((confirm.deadlineAt - nowMs) / 1000))
      : null;
    body = (
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <p className="text-13 text-[var(--confirm-desc)]" aria-live="polite">
            {t('setupMigration.running.progress', { completed, total })}
          </p>
          <div
            role="progressbar"
            aria-valuenow={completed}
            aria-valuemin={0}
            aria-valuemax={total}
            className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-chip)]"
          >
            <div
              className="h-full w-full origin-left rounded-full bg-[var(--accent-cta-bg)] transition-transform duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-move,cubic-bezier(0.4,0,0.2,1))] motion-reduce:duration-0"
              style={{ transform: `scaleX(${ratio})` }}
            />
          </div>
        </div>
        {confirm ? (
          <div role="status" className="rounded-xl border border-[var(--border-default)] p-3">
            <p className="text-13 leading-[1.5] text-[var(--confirm-title)]">
              {t('setupMigration.running.confirm', { name: sourceName })}
            </p>
            <div className="flex flex-wrap items-baseline justify-between gap-2 pt-1">
              <p className="text-12 text-[var(--confirm-desc)]">
                {t('setupMigration.running.confirmCode')}{' '}
                <span className="select-text font-mono text-16 font-medium tracking-[0.2em] text-[var(--confirm-title)]">
                  {confirm.code}
                </span>
              </p>
              {confirmRemainingSec !== null ? (
                <span className="tabular-nums text-12 text-[var(--confirm-desc)]">
                  {t('setupMigration.running.confirmRemaining', { time: formatCountdown(confirmRemainingSec) })}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}
        <ul className="flex flex-col">
          {[...itemPhases.entries()].map(([key, value]) => (
            <li
              key={key}
              ref={key === activeRunningKey ? runningRowRef : undefined}
              className="flex items-center gap-2.5 py-1.5 text-13 text-[var(--confirm-title)]"
            >
              <PhaseIcon phase={value} />
              <span className="min-w-0 flex-1 truncate">{labelOf(key)}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  } else if (phase === 'done') {
    body = (
      <div className="flex flex-col gap-4">
        <p className="text-13 leading-[1.5] text-[var(--confirm-title)]" role="status">
          {t('setupMigration.done.summary', { count: doneCount, name: sourceName })}
        </p>
        {applyError ? (
          <ErrorNotice message={t('setupMigration.done.applyFailed')} details={applyError} />
        ) : null}
        {failed.length > 0 ? (
          <section aria-label={t('setupMigration.done.failedTitle', { count: failed.length })}>
            <div className="flex items-center justify-between gap-2 pb-1">
              <h3 className="text-13 font-medium text-[var(--confirm-title)]">
                {t('setupMigration.done.failedTitle', { count: failed.length })}
              </h3>
              <Button
                variant="secondary"
                size="sm"
                compact
                type="button"
                loading={retryingFailed}
                disabled={retryingFailed}
                onClick={() => void retryFailed()}
              >
                {t('setupMigration.done.retryFailed', { count: failed.length })}
              </Button>
            </div>
            {retryError ? (
              <div className="pb-2">
                <ErrorNotice message={t(`setupMigration.errors.${retryError}`, { name: sourceName })} />
              </div>
            ) : null}
            <ul className="flex flex-col">
              {failed.map((result) => (
                <li key={result.key} className="flex items-start gap-2.5 py-1.5">
                  <AlertCircle size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-[var(--text-danger)]" />
                  <span className="min-w-0 flex-1 select-text">
                    <span className="block break-words text-13 text-[var(--confirm-title)]">{labelOf(result.key)}</span>
                    <span className="block break-words text-12 text-[var(--confirm-desc)]">
                      {t(`setupMigration.failure.${result.code ?? 'FAILED'}`, {
                        defaultValue: t('setupMigration.failure.generic', { code: result.code ?? 'FAILED' }),
                      })}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <section aria-label={t('setupMigration.done.checklistTitle')}>
          <h3 className="pb-1 text-13 font-medium text-[var(--confirm-title)]">
            {t('setupMigration.done.checklistTitle')}
          </h3>
          {checklist.length === 0 ? (
            <p className="text-13 text-[var(--confirm-desc)]">{t('setupMigration.done.checklistEmpty')}</p>
          ) : (
            <>
              <p className="pb-1 text-12 leading-[1.5] text-[var(--confirm-desc)]">
                {t('setupMigration.done.checklistDescription')}
              </p>
              <SetupMigrationChecklist
                items={checklist}
                variant="dialog"
                onOpen={openChecklistItem}
                onMarkDone={markChecklistItemDone}
                onStartAll={walkChecklist}
              />
            </>
          )}
        </section>
        {settingsApplied ? (
          <p className="text-12 leading-[1.5] text-[var(--confirm-desc)]">{t('setupMigration.done.restartHint')}</p>
        ) : null}
      </div>
    );
  }

  const back =
    phase === 'review'
      ? () => {
          setPlan(null);
          setPhase('source');
        }
      : phase === 'permissions'
        ? () => setPhase('review')
        : null;

  return (
    <Dialog.Root
      open={dialog.open}
      onOpenChange={(next) => {
        if (!next) {
          if (canCancelConfirmRef.current) cancelApprovalWait();
          else close();
        }
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE} />
        <Dialog.Content
          aria-describedby={undefined}
          onPointerDownOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={dialog.onOpenAutoFocus}
          onCloseAutoFocus={dialog.onCloseAutoFocus}
          onEscapeKeyDown={(event) => {
            if (event.isComposing) {
              event.preventDefault();
              return;
            }
            if (canCancelConfirmRef.current) {
              event.preventDefault();
              cancelApprovalWait();
              return;
            }
            if (busyRef.current) event.preventDefault();
          }}
          style={WINDOW_NO_DRAG_STYLE}
          className="modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[min(640px,85vh)] w-[min(600px,calc(100vw-32px))] flex-col overflow-hidden outline-none"
        >
          <div className="flex flex-col items-start gap-3 px-4 pb-3 pt-4">
            <Dialog.Title asChild>
              <h2 className="min-w-0 break-words text-16 font-medium text-[var(--confirm-title)]">
                {phase === 'permissions' ? t('setupMigration.permissions.title') : t('setupMigration.title')}
              </h2>
            </Dialog.Title>
            <ol className="flex shrink-0 items-center gap-4" aria-label={t('setupMigration.steps.label')}>
              {steps.map((label, index) => {
                const n = index + 1;
                const current = n === stepIndex;
                const done = n < stepIndex || (phase === 'done' && n === stepIndex);
                return (
                  <li
                    key={label}
                    aria-current={current ? 'step' : undefined}
                    className={cn(
                      'flex items-center gap-1.5 text-12',
                      current ? 'text-[var(--confirm-title)]' : 'text-[var(--confirm-desc)]',
                    )}
                  >
                    <span
                      className={cn(
                        'flex h-[18px] w-[18px] items-center justify-center rounded-full border text-10 font-medium',
                        current && !done
                          ? 'border-[var(--accent-cta-bg)] bg-[var(--accent-cta-bg)] text-[var(--surface-on-card)]'
                          : done
                            ? 'border-[var(--surface-chip)] bg-[var(--surface-chip)] text-[var(--text-secondary)]'
                            : 'border-[var(--border-default)]',
                      )}
                    >
                      {done ? <Check size={10} aria-hidden="true" /> : n}
                    </span>
                    <span className={cn('hidden sm:inline', current && 'font-medium')}>{label}</span>
                  </li>
                );
              })}
            </ol>
          </div>

          <div ref={bodyScrollRef} className="min-h-[240px] flex-1 overflow-y-auto border-y border-[var(--border-default)] px-4 py-4">
            <p className="mb-3 text-12 leading-[1.5] text-[var(--confirm-desc)]">{t('setupMigration.source.receivingOn', { name: receiverName })}</p>
            {body}
          </div>

          <div className="flex items-center justify-between px-4 pb-4 pt-3">
            <button
              type="button"
              onClick={back ?? undefined}
              className={cn(
                'text-13 font-medium text-[var(--text-secondary)] transition-opacity hover:opacity-80',
                !back && 'invisible',
              )}
            >
              {t('setupMigration.back')}
            </button>
            <div className="flex items-center gap-2.5">
              {phase !== 'done' ? (
                <Button
                  variant="secondary"
                  size="lg"
                  type="button"
                  loading={cancellingConfirm}
                  onClick={canCancelConfirm ? cancelApprovalWait : close}
                  disabled={busy && !canCancelConfirm}
                >
                  {t('setupMigration.cancel')}
                </Button>
              ) : null}
              {phase === 'source' || phase === 'reading' ? (
                <Button
                  variant="cta"
                  size="lg"
                  type="button"
                  loading={phase === 'reading'}
                  disabled={!canRead || phase === 'reading'}
                  onClick={() => deviceId && read(deviceId)}
                >
                  {t('setupMigration.source.next')}
                </Button>
              ) : null}
              {phase === 'review' ? (
                <Button
                  variant="cta"
                  size="lg"
                  type="button"
                  disabled={selectedCount === 0 && reviewChecklist.length === 0}
                  onClick={startApply}
                >
                  {selectedCount === 0
                    ? t('setupMigration.review.continue')
                    : t('setupMigration.review.start', { count: selectedCount })}
                </Button>
              ) : null}
              {phase === 'permissions' ? (() => {
                const approvedCount = consentPlugins.filter((item) => approvedConsentKeys.has(item.key)).length;
                const skippedKeys = new Set(
                  consentPlugins.filter((item) => !approvedConsentKeys.has(item.key)).map((item) => item.key),
                );
                const nextSelected = new Set([...selected].filter((key) => !skippedKeys.has(key)));
                if (plan && filterEffectiveSecrets(plan, nextSelected).length === 0) {
                  nextSelected.delete(SETUP_MIGRATION_SECRETS_KEY);
                }
                const remainingCount = selectableKeys.filter((key) => nextSelected.has(key)).length;
                return (
                  <Button
                    variant="cta"
                    size="lg"
                    type="button"
                    disabled={remainingCount === 0 && reviewChecklist.length === 0}
                    onClick={confirmPermissionsAndApply}
                  >
                    {approvedCount > 0
                      ? t('setupMigration.permissions.confirm', { count: approvedCount })
                      : t('setupMigration.permissions.skipAll')}
                  </Button>
                );
              })() : null}
              {phase === 'running' ? (
                <Button variant="cta" size="lg" type="button" loading disabled>
                  {t('setupMigration.running.label')}
                </Button>
              ) : null}
              {phase === 'done' ? (
                <Button variant="cta" size="lg" type="button" onClick={finish}>
                  {prefsChanged ? t('setupMigration.done.finishReload') : t('setupMigration.done.finish')}
                </Button>
              ) : null}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function defaultSelection(plan: SetupMigrationPlan): string[] {
  return [
    ...plan.plugins,
    ...plan.skills,
    ...plan.settings,
    ...(plan.rendererPrefs ? [plan.rendererPrefs] : []),
    ...plan.providers,
    ...plan.mcpServers,
    ...plan.builtinTools,
    ...plan.access,
    ...(plan.secrets ? [plan.secrets] : []),
    ...(plan.sshHosts ?? []),
  ]
    .filter((item) => item.state === 'ready')
    .map((item) => item.key);
}

function secretName(item: SetupMigrationSecretRef): string {
  return item.kind === 'builtin' ? (BUILTIN_KEY_NAMES[item.ref] ?? item.name) : item.name;
}

export function buildReviewGroups(
  plan: SetupMigrationPlan,
  t: ReturnType<typeof useTranslation>['t'],
  toolNames: ReadonlyMap<string, string>,
  sourceDisplayName: string = plan.source.name,
  options?: { selected?: ReadonlySet<string> },
): ReviewGroup[] {
  const reasonMeta = (reason?: string) =>
    reason ? t(`setupMigration.review.reason.${reason}`) : t('setupMigration.review.kept');
  const plugins: ReviewRow[] = plan.plugins.map((item) => ({
    key: item.key,
    title: item.name,
    state: item.state,
    meta:
      item.state === 'unavailable'
        ? reasonMeta(item.reason)
        : item.consent === null && item.state === 'ready' && item.source === 'custom-market'
          ? t('setupMigration.review.pluginConsentLater', { market: item.marketName ?? '' })
          : !item.enabledOnSource
            ? t('setupMigration.review.pluginDisabled')
            : item.version
              ? t('setupMigration.review.version', { version: item.version })
              : undefined,
  }));
  const skills: ReviewRow[] = plan.skills.map((item) => ({
    key: item.key,
    title: item.name,
    state: item.state,
    meta:
      item.state === 'unavailable'
        ? reasonMeta(item.reason)
        : item.state === 'kept'
          ? t('setupMigration.failure.SKILL_CONFLICT_USER_OWNED')
          : item.localTransfer
            ? t('setupMigration.review.skillLocalTransfer', { name: sourceDisplayName })
            : item.catalogScope === 'team'
              ? t('setupMigration.review.skillTeam')
              : undefined,
  }));
  const settings: ReviewRow[] = [
    ...plan.settings.map((item) => ({
      key: item.key,
      title: t(`setupMigration.settingsGroups.${item.id}`, { defaultValue: item.id }),
      state: item.state,
      meta:
        item.state === 'kept'
          ? t('setupMigration.review.settingsKept', { count: item.keptCount })
          : item.keptCount > 0
            ? t('setupMigration.review.settingsChangesKept', { count: item.changeCount, kept: item.keptCount })
            : t('setupMigration.review.settingsChanges', { count: item.changeCount }),
    })),
    ...(plan.rendererPrefs
      ? [
          {
            key: plan.rendererPrefs.key,
            title: t('setupMigration.review.rendererPrefs'),
            state: plan.rendererPrefs.state,
            meta:
              plan.rendererPrefs.state === 'kept'
                ? t('setupMigration.review.kept')
                : t('setupMigration.review.rendererPrefsHint'),
          },
        ]
      : []),
    ...plan.builtinTools.map((item) => ({
      key: item.key,
      title: t(item.enabled ? 'setupMigration.review.toolOn' : 'setupMigration.review.toolOff', {
        name: toolNames.get(item.id) ?? item.id,
      }),
      state: item.state,
      meta: item.state === 'kept' ? t('setupMigration.review.kept') : undefined,
    })),
  ];
  const effectiveSecrets = filterEffectiveSecrets(plan, options?.selected);
  const secretsChecked = Boolean(
    plan.secrets && (options?.selected ? options.selected.has(plan.secrets.key) : true),
  );
  const copyable = new Set(
    secretsChecked
      ? (plan.secrets?.items ?? [])
          .filter((item) => item.kind === 'provider' || item.kind === 'mcp')
          .map((item) => `${item.kind}:${item.ref}`)
      : [],
  );
  const connections: ReviewRow[] = [
    ...plan.providers.map((item) => ({
      key: item.key,
      title: item.provider.name,
      state: item.state,
      meta:
        item.state === 'unavailable'
          ? reasonMeta(item.reason)
          : copyable.has(`provider:${item.provider.id}`)
            ? t('setupMigration.review.providerAuth.apiKeyCopy')
            : t(`setupMigration.review.providerAuth.${item.provider.auth}`),
    })),
    ...plan.mcpServers.map((item) => ({
      key: item.key,
      title: item.server.name,
      state: item.state,
      meta:
        item.state === 'unavailable'
          ? reasonMeta(item.reason)
          : copyable.has(`mcp:${item.server.id}`)
            ? t('setupMigration.review.mcpTokenCopy', { url: safeHost(item.server.url) })
            : item.server.hasToken
              ? t('setupMigration.review.mcpToken', { url: safeHost(item.server.url) })
              : t('setupMigration.review.mcp', { url: safeHost(item.server.url) }),
    })),
  ];
  const secrets: ReviewRow[] =
    plan.secrets && effectiveSecrets.length > 0
      ? [
          {
            key: plan.secrets.key,
            title: t('setupMigration.review.secrets.title', { count: effectiveSecrets.length }),
            state: plan.secrets.state,
            meta: effectiveSecrets.map(secretName).join(t('setupMigration.listSeparator')),
          },
        ]
      : [];
  const ssh: ReviewRow[] = (plan.sshHosts ?? []).map((item) => ({
    key: item.key,
    title: item.displayName,
    state: item.state,
    meta: t('setupMigration.review.sshHost', { user: item.user, host: item.hostname, port: item.port }),
  }));
  const access: ReviewRow[] = plan.access.map((item) => ({
    key: item.key,
    title: t(`setupMigration.review.access.${item.id}`),
    state: item.state,
    meta: t(`setupMigration.review.access.${item.id}Hint`, { name: sourceDisplayName }),
  }));
  return [
    { id: 'plugins', title: t('setupMigration.review.groups.plugins'), rows: plugins },
    { id: 'skills', title: t('setupMigration.review.groups.skills'), rows: skills },
    { id: 'settings', title: t('setupMigration.review.groups.settings'), rows: settings },
    { id: 'connections', title: t('setupMigration.review.groups.connections'), rows: connections },
    {
      id: 'secrets',
      title: t('setupMigration.review.groups.secrets'),
      description: t('setupMigration.review.secrets.description', { name: sourceDisplayName }),
      rows: secrets,
    },
    {
      id: 'ssh',
      title: t('setupMigration.review.groups.ssh'),
      description: t('setupMigration.review.sshDescription', { name: sourceDisplayName }),
      rows: ssh,
    },
    { id: 'access', title: t('setupMigration.review.groups.access'), rows: access },
  ];
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

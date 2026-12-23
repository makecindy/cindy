import { Button } from '@/components/ui/button';
import { localModelDescription } from '@cindy/model-providers';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type {
  CuratedOllamaModel,
  LocalHostHardware,
  LocalInstalledModel,
  LocalModelPullProgress,
  LocalRecommendReason,
  LocalRuntimeStatus,
} from '../../../shared/localModelRuntime';
import {
  canonicalOllamaModelRef,
  classifyOllamaPullError,
  filterCuratedOllamaModels,
  isHfMlxPullName,
  normalizeOllamaPullName,
  ollamaModelRefsEqual,
  pullDownloadProgress,
  usesSystemMemoryOverflow,
} from '../../../shared/localModelRuntime';
import { DownloadMeter } from '@/components/ui/download-meter';
import { Spinner } from '@/components/ui/spinner';
import { LocalOllamaInstall, offersManagedOllamaInstall } from './LocalOllamaInstall';
import { LocalPackagingTag } from './LocalPackagingTag';
import {
  LocalDownloadActions,
  LocalHostProfile,
  LocalModelCard,
  LocalModelDownloadButton,
  LocalModelBrowser,
  LocalModelManualDownload,
  SystemMemoryOverflowNote,
  localModelBrowserItems,
} from './LocalModelDownloadUI';
import { useProvidersPageApi } from './providersPageApi';

type Pulls = Record<string, LocalModelPullProgress>;
type FinishedCancellation = { key: string; fallback?: LocalModelPullProgress };
type CancellationListener = (finished?: FinishedCancellation) => void;

function createCancellations() {
  let pending: Pulls = {};
  const stopped = new Set<string>();
  const listeners = new Set<CancellationListener>();
  return {
    snapshot: () => pending,
    subscribe(listener: CancellationListener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    begin(key: string, pull: LocalModelPullProgress) {
      pending = { ...pending, [key]: pull };
      for (const listener of listeners) listener();
    },
    markStopped(key: string) {
      if (pending[key]) stopped.add(key);
    },
    finish(key: string, failed: boolean) {
      const fallback = failed && !stopped.has(key) ? pending[key] : undefined;
      stopped.delete(key);
      pending = { ...pending };
      delete pending[key];
      for (const listener of listeners) listener({ key, fallback });
    },
  };
}

const cancellationsByOwner = new WeakMap<DataOwnerGeneration, ReturnType<typeof createCancellations>>();

function ownerCancellations(owner: DataOwnerGeneration) {
  let entry = cancellationsByOwner.get(owner);
  if (!entry) {
    entry = createCancellations();
    cancellationsByOwner.set(owner, entry);
  }
  return entry;
}

function formatModelSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  const gb = bytes / (1024 * 1024 * 1024);
  return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
}

function pullErrorKey(kind: ReturnType<typeof classifyOllamaPullError>) {
  if (kind === 'disk-full') return 'bots.import.diskFull';
  if (kind === 'permission-denied') return 'bots.import.permissionDenied';
  return `settings.providers.local.pullError.${kind}`;
}

function PullMeter({ pull }: { pull: LocalModelPullProgress }) {
  const { t } = useTranslation();
  const errorKind = pull.phase === 'error' ? classifyOllamaPullError(pull.error, pull.name) : null;
  return (
    <DownloadMeter
      label={pull.name}
      progress={pullDownloadProgress(pull)}
      error={errorKind ? t(pullErrorKey(errorKind)) : null}
    />
  );
}

export function OllamaProviderDetail({ onChanged }: { onChanged: () => void }) {
  const pageApi = useProvidersPageApi();
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<LocalRuntimeStatus | null>(null);
  const [models, setModels] = useState<LocalInstalledModel[]>([]);
  const [catalog, setCatalog] = useState<CuratedOllamaModel[]>([]);
  const [featured, setFeatured] = useState<CuratedOllamaModel[]>([]);
  const [memoryGb, setMemoryGb] = useState(0);
  const [recommendReason, setRecommendReason] = useState<LocalRecommendReason>('unknown');
  const [appleSilicon, setAppleSilicon] = useState(false);
  const [hardware, setHardware] = useState<LocalHostHardware | undefined>(undefined);
  const [query, setQuery] = useState('');
  const [libraryName, setLibraryName] = useState('');
  const [busy, setBusy] = useState(false);
  const [reportedPulls, setPulls] = useState<Pulls>({});
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const cancellations = ownerCancellations(owner);

  const refreshGeneration = useRef(0);
  const progressRevision = useRef(0);
  const statusRevision = useRef(0);
  const updatedPulls = useRef(new Map<string, number>());
  const pendingPulls = useRef(new Set<string>());

  const replaceListedPulls = useCallback(
    (items: readonly LocalModelPullProgress[], since: number, finished?: FinishedCancellation) => {
      const cleaning = cancellations.snapshot();
      setPulls((current) => {
        const next: Pulls = {};
        for (const item of items) {
          const key = canonicalOllamaModelRef(item.name);
          if (item.phase === 'cancelled' || item.phase === 'success' || cleaning[key]) continue;
          next[key] = item;
        }
        for (const [name, item] of Object.entries(current)) {
          if (cleaning[name] || (name === finished?.key && item !== finished.fallback) || (!next[name] && item.phase === 'error')) {
            next[name] = item;
          }
        }
        for (const [name, revision] of updatedPulls.current) {
          if (revision <= since && (name === finished?.key || !pendingPulls.current.has(name))) continue;
          if (current[name]) next[name] = current[name];
          else delete next[name];
        }
        return next;
      });
    },
    [cancellations],
  );

  const upsertPull = useCallback((item: LocalModelPullProgress) => {
    const name = canonicalOllamaModelRef(item.name);
    updatedPulls.current.set(name, ++progressRevision.current);
    setPulls((current) => {
      if (item.phase === 'cancelled' || item.phase === 'success') {
        if (!(name in current)) return current;
        const next = { ...current };
        delete next[name];
        return next;
      }
      return { ...current, [name]: item };
    });
  }, []);

  const refresh = useCallback(async (finished?: FinishedCancellation) => {
    const generation = ++refreshGeneration.current;
    const since = progressRevision.current;
    const statusSince = statusRevision.current;
    const result = await pageApi.maker.localModelList();
    if (generation !== refreshGeneration.current) return;
    if (statusSince === statusRevision.current) setStatus(result.status);
    setModels(result.models);
    setCatalog(result.catalog ?? []);
    setFeatured(result.featured ?? []);
    setMemoryGb(result.memoryGb ?? 0);
    setRecommendReason(result.recommendReason ?? 'unknown');
    setAppleSilicon(result.appleSilicon === true);
    setHardware(result.hardware);
    replaceListedPulls(result.pulls ?? [], since, finished);
    if (result.catalogDirty) onChanged();
  }, [onChanged, pageApi, replaceListedPulls]);

  const subscribeCancellations = useCallback(
    (notify: () => void) =>
      cancellations.subscribe((finished) => {
        notify();
        if (!finished) return;
        const { key, fallback } = finished;
        if (fallback) setPulls((current) => current[key] ? current : { ...current, [key]: fallback });
        void refresh(finished).catch(() => undefined);
      }),
    [cancellations, refresh],
  );
  const cancelling = useSyncExternalStore(subscribeCancellations, cancellations.snapshot);
  const pulls = useMemo(() => ({ ...reportedPulls, ...cancelling }), [reportedPulls, cancelling]);

  useEffect(() => {
    void refresh().catch(() => undefined);
    const offCatalog = pageApi.maker.onProvidersChanged(() => {
      void refresh().catch(() => undefined);
    });
    const offStatus = pageApi.maker.onLocalModelStatus((next) => {
      statusRevision.current += 1;
      setStatus(next as LocalRuntimeStatus);
    });
    const offPull = pageApi.maker.onLocalModelPullProgress((next) => {
      const progress = next as LocalModelPullProgress;
      const key = canonicalOllamaModelRef(progress.name);
      if (progress.phase === 'cancelled' && pendingPulls.current.has(key) && !cancellations.snapshot()[key]) return;
      if (progress.phase === 'cancelled' || progress.phase === 'success') cancellations.markStopped(key);
      upsertPull(progress);
    });
    return () => {
      refreshGeneration.current += 1;
      offCatalog();
      offStatus();
      offPull();
    };
  }, [cancellations, refresh, upsertPull]);

  const handleStart = async () => {
    setBusy(true);
    try {
      const next = await pageApi.maker.localModelStart();
      setStatus(next);
      await refresh();
    } catch {
      toast.error(t('settings.providers.local.connectFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handlePull = async (rawName: string) => {
    const name = normalizeOllamaPullName(rawName);
    if (!name) {
      toast.error(t('settings.providers.local.invalidLibraryName'));
      return;
    }
    if (isHfMlxPullName(name)) {
      upsertPull({ name, status: 'error', phase: 'error', done: true, error: 'not-gguf' });
      toast.error(t('settings.providers.local.pullError.not-gguf'));
      return;
    }
    const key = canonicalOllamaModelRef(name);
    if (pendingPulls.current.has(key) || cancellations.snapshot()[key]) return;
    pendingPulls.current.add(key);
    upsertPull({ name, status: 'starting', phase: 'starting', done: false });
    try {
      let result;
      try {
        result = await pageApi.maker.localModelPull(name);
      } finally {
        pendingPulls.current.delete(key);
      }
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (result.stopped) {
        if (cancellations.snapshot()[key]) {
          cancellations.markStopped(key);
          return;
        }
        await refresh().catch(() => undefined);
        return;
      }
      upsertPull({ name, status: 'success', phase: 'success', percent: 100, done: true });
      await refresh().catch(() => undefined);
      onChanged();
      toast.success(t('settings.providers.local.added'));
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const code = extractIpcError(error)?.code;
      const kind =
        code === 'PRECONDITION_FAILED'
          ? null
          : classifyOllamaPullError(extractIpcError(error)?.message ?? error, name);
      upsertPull({
        name,
        status: 'error',
        phase: 'error',
        done: true,
        ...(kind ? { error: kind } : {}),
      });
      toast.error(
        code === 'PRECONDITION_FAILED'
          ? t('settings.providers.local.conflict')
          : t(pullErrorKey(kind ?? 'generic')),
      );
    }
  };

  const handleAbort = async (reason: 'pause' | 'cancel', name: string) => {
    const key = canonicalOllamaModelRef(name);
    const current = pulls[key];
    if (!current || cancellations.snapshot()[key]) return;
    let failed = false;
    if (reason === 'cancel') {
      cancellations.begin(key, current);
      upsertPull({ name, status: 'cancelled', phase: 'cancelled', done: true });
    }
    try {
      if (reason === 'cancel' && current.phase === 'paused') {
        await pageApi.maker.localModelDiscardPaused(name);
      } else {
        await pageApi.maker.localModelAbort(reason, name);
      }
    } catch {
      failed = true;
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('settings.providers.local.pullFailed'));
    } finally {
      if (reason === 'cancel') cancellations.finish(key, failed);
      else await refresh().catch(() => undefined);
    }
  };

  const statusKind = status?.kind ?? 'absent';
  const canDownload = statusKind === 'ready' || statusKind === 'pulling';
  const manualName = normalizeOllamaPullName(libraryName);
  const renderPullActions = (pull: LocalModelPullProgress, name: string) =>
    cancelling[canonicalOllamaModelRef(name)] ? (
      <Spinner role="status" aria-label={t('settings.providers.local.cancelDownload')} className="m-2" />
    ) : (
      <LocalDownloadActions
        active={!pull.done || pull.phase === 'paused'}
        paused={pull.phase === 'paused'}
        onPause={() => void handleAbort('pause', name)}
        onCancel={() => void handleAbort('cancel', name)}
        onResume={() => void handlePull(name)}
      />
    );
  const searching = query.trim().length > 0;
  const browserItems = useMemo(() => {
    const extras = Object.values(pulls)
      .filter((item) => !item.done || item.phase === 'paused' || item.phase === 'error')
      .map((item) => catalog.find((entry) => ollamaModelRefsEqual(entry.libraryName, item.name)))
      .filter((entry): entry is CuratedOllamaModel => Boolean(entry));
    return localModelBrowserItems({
      catalog,
      featured: featured.map((entry) => catalog.find((item) => item.id === entry.id) ?? entry),
      active: extras,
      query,
      matches: (entry, text) => filterCuratedOllamaModels([entry], text).length > 0,
      isInstalled: (entry) =>
        models.some((model) => ollamaModelRefsEqual(model.name, entry.libraryName)),
    });
  }, [catalog, featured, pulls, query, models]);
  const catalogLibraryNames = useMemo(
    () => new Set(catalog.map((model) => model.libraryName)),
    [catalog],
  );
  const customPulls = Object.values(pulls).filter(
    (item) =>
      item.phase !== 'cancelled' &&
      ![...catalogLibraryNames].some((libraryName) => ollamaModelRefsEqual(libraryName, item.name)),
  );

  const renderCatalogCard = (entry: CuratedOllamaModel) => {
    const installed = models.some((model) => ollamaModelRefsEqual(model.name, entry.libraryName));
    const key = canonicalOllamaModelRef(entry.libraryName);
    const pull = pulls[key];
    const pulling = Boolean(pull && pull.phase !== 'error' && (!pull.done || pull.phase === 'paused'));
    const failed = !installed && pull?.phase === 'error';
    if (!searching && installed && !pulling) return null;
    const overflow = usesSystemMemoryOverflow(hardware, memoryGb, entry.minUnifiedMemoryGb);
    const reachableGb = hardware?.overflowGb ?? memoryGb;
    const lowMemory = reachableGb > 0 && reachableGb < entry.minUnifiedMemoryGb;
    const badge =
      !searching && featured[0]?.id === entry.id
        ? t('settings.providers.local.bestForYou')
        : !searching && featured[1]?.id === entry.id
          ? t('settings.providers.local.lighterAlternative')
          : null;
    return (
      <LocalModelCard
        key={entry.id}
        name={entry.name}
        packaging={<LocalPackagingTag libraryName={entry.libraryName} />}
        badge={badge}
        description={localModelDescription(entry.descriptions, i18n.resolvedLanguage ?? i18n.language) ?? ''}
        details={
          <>
            <span className="text-11" style={{ color: 'var(--text-tertiary)' }}>
              {t(
                appleSilicon
                  ? 'settings.providers.local.sizeHintApple'
                  : 'settings.providers.local.sizeHintGeneric',
                {
                  size: formatModelSize(entry.sizeBytes),
                  memory: entry.minUnifiedMemoryGb,
                },
              )}
            </span>
            {overflow && hardware && <SystemMemoryOverflowNote hardware={hardware} />}
            {lowMemory && (
              <span className="text-11" style={{ color: 'var(--error-flat)' }}>
                {t('settings.providers.local.memoryWarning', {
                  need: entry.minUnifiedMemoryGb,
                  have: reachableGb,
                })}
              </span>
            )}
          </>
        }
        actions={
          pulling && pull ? (
            renderPullActions(pull, entry.libraryName)
          ) : (
            <LocalModelDownloadButton
              installed={installed}
              failed={failed}
              disabled={!canDownload}
              onClick={() => void handlePull(entry.libraryName)}
            />
          )
        }
        progress={
          failed ? (
            <span role="status" className="text-11 leading-snug" style={{ color: 'var(--error-flat)' }}>
              {t(pullErrorKey(classifyOllamaPullError(pull.error, pull.name)))}
            </span>
          ) : pulling && pull && !cancelling[key] ? (
            <PullMeter pull={pull} />
          ) : undefined
        }
      />
    );
  };

  return (
    <div
      className="flex flex-col gap-6 border-t px-5 py-5"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      {statusKind !== 'ready' && statusKind !== 'pulling' && statusKind !== 'absent' && (
        <p className="text-12" style={{ color: 'var(--text-secondary)' }}>
          {t(`settings.providers.local.status.${statusKind}`)}
        </p>
      )}
      {statusKind === 'absent' && (
        <LocalOllamaInstall
          canInstall={offersManagedOllamaInstall(
            window.electronAPI.platform,
            status?.canInstallRuntime,
          )}
          onReady={() => refresh()}
        />
      )}
      {statusKind === 'stopped' && (
        <Button
          variant="cta"
          size="lg"
          loading={busy}
          type="button"
          disabled={busy}
          onClick={() => void handleStart()}
          className="w-fit"
        >
          {t('settings.providers.local.start')}
        </Button>
      )}

      <LocalModelBrowser
        id="ollama-model-search"
        query={query}
        onQuery={setQuery}
        visible={browserItems.visible}
        more={browserItems.more}
        renderCard={renderCatalogCard}
        summary={
          <>
            <LocalHostProfile memoryGb={memoryGb} appleSilicon={appleSilicon} hardware={hardware} />
            <span className="text-12 leading-snug" style={{ color: 'var(--text-secondary)' }}>
              {t(
                featured.length > 0
                  ? `settings.providers.local.recommendReason.${recommendReason}`
                  : 'settings.providers.local.noRecommendation',
              )}
            </span>
          </>
        }
      />
      <LocalModelManualDownload
        id="ollama-manual-download"
        value={libraryName}
        onChange={setLibraryName}
        placeholder={t('settings.providers.local.manualDownloadPlaceholder')}
        disabled={!canDownload || !manualName || Boolean(cancelling[canonicalOllamaModelRef(manualName)])}
        onSubmit={() => void handlePull(libraryName)}
      />

      {customPulls.map((customPull) => {
        const pending = cancelling[canonicalOllamaModelRef(customPull.name)];
        return (
          <LocalModelCard
            key={customPull.name}
            name={pending ? customPull.name : t('settings.providers.local.pullingTitle', { name: customPull.name })}
            actions={renderPullActions(customPull, customPull.name)}
            progress={pending ? undefined : <PullMeter pull={customPull} />}
          />
        );
      })}
    </div>
  );
}

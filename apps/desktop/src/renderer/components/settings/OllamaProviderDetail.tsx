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
  LocalInstalledModel,
  LocalModelPullProgress,
  LocalRecommendReason,
  LocalRuntimeStatus,
  OllamaPullErrorKind,
} from '../../../shared/localModelRuntime';
import {
  canonicalOllamaModelRef,
  classifyOllamaPullError,
  filterCuratedOllamaModels,
  isHfMlxPullName,
  normalizeOllamaPullName,
  ollamaModelRefsEqual,
  pullDownloadProgress,
} from '../../../shared/localModelRuntime';
import { DownloadMeter } from '@/components/ui/download-meter';
import { Spinner } from '@/components/ui/spinner';
import { LocalOllamaInstall, offersManagedOllamaInstall } from './LocalOllamaInstall';
import { LocalPackagingTag } from './LocalPackagingTag';
import {
  LocalDownloadActions,
  LocalModelCard,
  LocalModelDownloadButton,
  LocalModelBrowser,
  LocalModelManualDownload,
  localModelBrowserItems,
} from './LocalModelDownloadUI';
import { useProvidersPageApi } from './providersPageApi';

type PullRun = { readonly owner: DataOwnerGeneration; readonly reached: number };
type OwnedPull = LocalModelPullProgress & { readonly run: PullRun };
type Pulls = Record<string, OwnedPull>;
type PullAttempt = {
  readonly owner: DataOwnerGeneration;
  running: boolean;
  reason?: OllamaPullErrorKind;
};
type FinishedCancellation = { key: string; fallback?: OwnedPull };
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
    begin(key: string, pull: OwnedPull) {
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

type CleanupBlock = { readonly owner: DataOwnerGeneration; readonly key: string; readonly pull: OwnedPull };

function createCleanupBlocks() {
  let blocks: Record<string, CleanupBlock> = {};
  const listeners = new Set<() => void>();
  const id = (dataOwnerId: string | null, key: string) => JSON.stringify([dataOwnerId, key]);
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    snapshot: () => blocks,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    begin(owner: DataOwnerGeneration, key: string, pull: OwnedPull) {
      blocks = { ...blocks, [id(owner.dataOwnerId, key)]: { owner, key, pull } };
      notify();
    },
    finish(owner: DataOwnerGeneration, key: string) {
      const block = blocks[id(owner.dataOwnerId, key)];
      if (!block || block.owner !== owner) return;
      blocks = { ...blocks };
      delete blocks[id(owner.dataOwnerId, key)];
      notify();
    },
  };
}

const cleanupBlocks = createCleanupBlocks();

const attemptsByOwner = new WeakMap<DataOwnerGeneration, Map<string, PullAttempt>>();

function ownerAttempts(owner: DataOwnerGeneration) {
  let entry = attemptsByOwner.get(owner);
  if (!entry) {
    entry = new Map();
    attemptsByOwner.set(owner, entry);
  }
  return entry;
}

function observeAttempt(owner: DataOwnerGeneration, key: string, progress: LocalModelPullProgress) {
  const attempt = attemptsByOwner.get(owner)?.get(key);
  if (!attempt || !isDataOwnerGenerationCurrent(owner)) return;
  if (progress.phase !== 'error') attempt.running = !progress.done;
  attempt.reason =
    attempt.running && progress.phase === 'error' ? reportedPullReason(progress.error) : undefined;
}

function advanceRun(
  owner: DataOwnerGeneration,
  previous: OwnedPull | undefined,
  item: LocalModelPullProgress,
): PullRun {
  const reached = item.phase !== 'starting' && previous?.run.owner === owner ? previous.run.reached : 0;
  return { owner, reached: Math.max(reached, item.completed ?? 0) };
}

function isSameFailure(
  owner: DataOwnerGeneration,
  previous: OwnedPull | undefined,
  item: LocalModelPullProgress,
): previous is OwnedPull {
  if (item.phase !== 'paused' || previous?.error === undefined || previous.run.owner !== owner) return false;
  return previous.phase === 'paused'
    ? previous.completed === item.completed && previous.total === item.total
    : (item.completed ?? 0) <= previous.run.reached;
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

const HOST_CONFLICT = 'conflict';
const HOST_CONFLICT_KEY = 'settings.providers.local.conflict';

function pullFailureKey(pull: LocalModelPullProgress) {
  return pull.error === HOST_CONFLICT
    ? HOST_CONFLICT_KEY
    : pullErrorKey(classifyOllamaPullError(pull.error, pull.name));
}

const UNCLEAR_REFUSAL =
  /((?:\/api\/pull failed \(|\bpull model manifest: |\bstatus(?: code)?:? |\bhttp(?:\/\d(?:\.\d)?)? )40[14](?!\w|\.\d)|(?<![\w/-])gated(?:repo)?(?![\w/-]))|40[14]|gated/gi;

function reportedPullReason(error?: string) {
  const text = error?.replace(UNCLEAR_REFUSAL, (_match, clear?: string) => clear ?? '#');
  const kind = classifyOllamaPullError(text);
  return kind === 'generic' ? undefined : kind;
}

function isUnexplainedHostFailure(error: unknown): boolean {
  const failure = extractIpcError(error);
  return failure?.code === 'PRECONDITION_FAILED' && failure.message === 'LOCAL_OLLAMA_NOT_READY';
}

function PullMeter({ pull }: { pull: LocalModelPullProgress }) {
  const { t } = useTranslation();
  return (
    <DownloadMeter
      label={pull.name}
      progress={pullDownloadProgress(pull)}
      error={pull.phase === 'error' ? t(pullFailureKey(pull)) : null}
    />
  );
}

function PullFailure({ pull }: { pull: LocalModelPullProgress }) {
  const { t } = useTranslation();
  return (
    <span role="status" className="text-11 leading-snug" style={{ color: 'var(--error-flat)' }}>
      {t(pullFailureKey(pull))}
    </span>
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
  const [query, setQuery] = useState('');
  const [libraryName, setLibraryName] = useState('');
  const [busy, setBusy] = useState(false);
  const [reportedPulls, setPulls] = useState<Pulls>({});
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const cancellations = ownerCancellations(owner);

  const progressRevision = useRef(0);
  const statusRevision = useRef(0);
  const updatedPulls = useRef(new Map<string, number>());
  const pendingPulls = useRef(new Map<string, PullAttempt>());
  const isPending = useCallback((key: string) => pendingPulls.current.get(key)?.owner === owner, [owner]);

  const replaceListedPulls = useCallback(
    (items: readonly LocalModelPullProgress[], since: number, finished?: FinishedCancellation) => {
      const cleaning = cancellations.snapshot();
      setPulls((current) => {
        const next: Pulls = {};
        for (const item of items) {
          const key = canonicalOllamaModelRef(item.name);
          if (item.phase === 'cancelled' || item.phase === 'success' || cleaning[key]) continue;
          const previous = current[key];
          next[key] = isSameFailure(owner, previous, item)
            ? { ...item, error: previous.error, run: previous.run }
            : { ...item, run: advanceRun(owner, previous, item) };
        }
        for (const [name, item] of Object.entries(current)) {
          if (item.run.owner !== owner) continue;
          if (cleaning[name] || (name === finished?.key && item !== finished.fallback) || (!next[name] && item.phase === 'error')) {
            next[name] = next[name] || cleaning[name] ? item : { ...item, run: { owner, reached: -1 } };
          }
        }
        for (const [name, revision] of updatedPulls.current) {
          if (revision <= since && (name === finished?.key || !isPending(name))) continue;
          if (current[name] && current[name].run.owner !== owner) continue;
          if (current[name]) next[name] = current[name];
          else delete next[name];
        }
        return next;
      });
    },
    [cancellations, isPending, owner],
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
      return { ...current, [name]: { ...item, run: advanceRun(owner, current[name], item) } };
    });
  }, [owner]);

  const latestList = useRef<{
    owner: DataOwnerGeneration;
    since: number;
    pageApi: typeof pageApi;
    request: ReturnType<typeof pageApi.maker.localModelList>;
    upsertPull: typeof upsertPull;
  } | null>(null);

  const refresh = useCallback(async (finished?: FinishedCancellation) => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const since = progressRevision.current;
    const statusSince = statusRevision.current;
    const read = { owner, since, pageApi, request: pageApi.maker.localModelList(), upsertPull };
    latestList.current = read;
    const result = await read.request;
    if (read !== latestList.current || !isDataOwnerGenerationCurrent(owner)) return;
    if (statusSince === statusRevision.current) setStatus(result.status);
    setModels(result.models);
    setCatalog(result.catalog ?? []);
    setFeatured(result.featured ?? []);
    setMemoryGb(result.memoryGb ?? 0);
    setRecommendReason(result.recommendReason ?? 'unknown');
    setAppleSilicon(result.appleSilicon === true);
    replaceListedPulls(result.pulls ?? [], since, finished);
    if (result.catalogDirty) onChanged();
  }, [onChanged, owner, pageApi, replaceListedPulls, upsertPull]);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;

  const subscribeCancellations = useCallback(
    (notify: () => void) =>
      cancellations.subscribe((finished) => {
        notify();
        if (!finished) return;
        const { key, fallback } = finished;
        if (fallback) setPulls((current) => current[key]?.run.owner === owner ? current : { ...current, [key]: fallback });
        void refresh(finished).catch(() => undefined);
      }),
    [cancellations, owner, refresh],
  );
  const cancelling = useSyncExternalStore(subscribeCancellations, cancellations.snapshot);
  const cleanup = useSyncExternalStore(cleanupBlocks.subscribe, cleanupBlocks.snapshot);
  const blockedPulls = useMemo<Pulls>(() => Object.fromEntries(
    Object.values(cleanup)
      .filter((block) => block.owner.dataOwnerId === owner.dataOwnerId)
      .map((block) => [block.key, block.pull]),
  ), [cleanup, owner.dataOwnerId]);
  const pulls = useMemo<Pulls>(() => {
    const owned = Object.entries(reportedPulls).filter(([, item]) => item.run.owner === owner);
    return { ...Object.fromEntries(owned), ...blockedPulls, ...cancelling };
  }, [reportedPulls, blockedPulls, cancelling, owner]);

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
      if (progress.phase === 'cancelled' && isPending(key) && !cancellations.snapshot()[key]) return;
      if (progress.phase === 'cancelled' || progress.phase === 'success') cancellations.markStopped(key);
      observeAttempt(owner, key, progress);
      upsertPull(progress);
    });
    return () => {
      latestList.current = null;
      offCatalog();
      offStatus();
      offPull();
    };
  }, [cancellations, isPending, owner, refresh, upsertPull]);

  const handleStart = async () => {
    setBusy(true);
    try {
      const next = await pageApi.maker.localModelStart();
      setStatus(next);
      await latestRefresh.current();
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
    if (isPending(key) || cancellations.snapshot()[key] || blockedPulls[key]) return;
    const attempt: PullAttempt = { owner, running: false };
    const attempts = ownerAttempts(owner);
    attempts.set(key, attempt);
    pendingPulls.current.set(key, attempt);
    upsertPull({ name, status: 'starting', phase: 'starting', done: false });
    try {
      let result;
      try {
        result = await pageApi.maker.localModelPull(name);
      } finally {
        if (attempts.get(key) === attempt) attempts.delete(key);
        if (pendingPulls.current.get(key) === attempt) pendingPulls.current.delete(key);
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
          ? (isUnexplainedHostFailure(error) ? attempt.reason : undefined)
          : classifyOllamaPullError(extractIpcError(error)?.message ?? error, name);
      upsertPull({
        name,
        status: 'error',
        phase: 'error',
        done: true,
        error: kind ?? HOST_CONFLICT,
      });
      toast.error(t(kind ? pullErrorKey(kind) : HOST_CONFLICT_KEY));
    }
  };

  const refreshAfterPause = async (key: string) => {
    const read = latestList.current;
    if (!read) return;
    if (isDataOwnerGenerationCurrent(owner)) return refresh();
    if (!owner.dataOwnerId || read.owner.dataOwnerId !== owner.dataOwnerId) return;
    const canRecover = () =>
      latestList.current === read &&
      isDataOwnerGenerationCurrent(read.owner) &&
      (updatedPulls.current.get(key) ?? 0) <= read.since &&
      pendingPulls.current.get(key)?.owner !== read.owner;
    const matches = (item: { name: string }) => canonicalOllamaModelRef(item.name) === key;
    const listed = await read.request;
    if (!canRecover() || listed.pulls?.some(matches) || listed.models.some(matches)) return;
    const result = await read.pageApi.maker.localModelList();
    const checkpoint = result.pulls?.find(matches);
    if (canRecover() && checkpoint?.phase === 'paused') read.upsertPull(checkpoint);
  };

  const handleAbort = async (reason: 'pause' | 'cancel', name: string) => {
    const key = canonicalOllamaModelRef(name);
    const current = pulls[key];
    if (!current || cancellations.snapshot()[key] || blockedPulls[key]) return;
    let failed = false;
    if (reason === 'cancel') {
      cancellations.begin(key, current);
      cleanupBlocks.begin(owner, key, current);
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
      if (reason === 'cancel') {
        cleanupBlocks.finish(owner, key);
        cancellations.finish(key, failed);
      } else await refreshAfterPause(key).catch(() => undefined);
    }
  };

  const statusKind = status?.kind ?? 'absent';
  const canDownload = statusKind === 'ready' || statusKind === 'pulling';
  const manualName = normalizeOllamaPullName(libraryName);
  const renderPullActions = (pull: LocalModelPullProgress, name: string) =>
    cancelling[canonicalOllamaModelRef(name)] || blockedPulls[canonicalOllamaModelRef(name)] ? (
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
    const failure = pull && (failed || (!installed && pull.phase === 'paused' && pull.error)) ? (
      <PullFailure pull={pull} />
    ) : null;
    const lowMemory = memoryGb > 0 && memoryGb < entry.minUnifiedMemoryGb;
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
            {lowMemory && (
              <span className="text-11" style={{ color: 'var(--error-flat)' }}>
                {t('settings.providers.local.memoryWarning', {
                  need: entry.minUnifiedMemoryGb,
                  have: memoryGb,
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
            failure
          ) : pulling && pull && !cancelling[key] && !blockedPulls[key] ? (
            <>
              <PullMeter pull={pull} />
              {failure}
            </>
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
            <span className="text-12" style={{ color: 'var(--text-tertiary)' }}>
              {memoryGb > 0
                ? t(
                    appleSilicon
                      ? 'settings.providers.local.hostProfileApple'
                      : 'settings.providers.local.hostProfileGeneric',
                    { memory: memoryGb },
                  )
                : t('settings.providers.local.hostProfileUnknown')}
            </span>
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
        disabled={
          !canDownload ||
          !manualName ||
          Boolean(cancelling[canonicalOllamaModelRef(manualName)] || blockedPulls[canonicalOllamaModelRef(manualName)])
        }
        onSubmit={() => void handlePull(libraryName)}
      />

      {customPulls.map((customPull) => {
        const pending = cancelling[canonicalOllamaModelRef(customPull.name)] || blockedPulls[canonicalOllamaModelRef(customPull.name)];
        const failure = customPull.phase === 'paused' && customPull.error ? (
          <PullFailure pull={customPull} />
        ) : null;
        return (
          <LocalModelCard
            key={customPull.name}
            name={pending ? customPull.name : t('settings.providers.local.pullingTitle', { name: customPull.name })}
            actions={renderPullActions(customPull, customPull.name)}
            progress={
              pending ? undefined : (
                <>
                  <PullMeter pull={customPull} />
                  {failure}
                </>
              )
            }
          />
        );
      })}
    </div>
  );
}

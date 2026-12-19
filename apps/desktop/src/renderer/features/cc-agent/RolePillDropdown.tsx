import { isRunningWorkerStatus } from '../../../shared/orca-worker-status';
import { getSessionOnDevice } from '@/lib/makerTransport';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { projectDirectoryName } from '@cindy/maker-shared/project-alias-sync';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';

import {
  createContext,
  useState,
  useRef,
  useContext,
  useEffect,
  useMemo,
  useId,
  useLayoutEffect,
  useCallback,
  type ReactElement,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type WheelEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock3, Copy, Folder, Menu, Monitor, Plus, X, EllipsisVertical, Pencil, WifiOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  cancelWorkerSort,
  WORKER_MENU_SORT_SCOPE,
  WORKER_TAB_SORT_SCOPE,
  WorkerSortableList,
} from './lib/WorkerSortableList';
import { useWorkerTabOrder } from './lib/useWorkerTabOrder';
import { Tip, Tooltip } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import type { AttentionKind } from '@/lib/sessionAttentionStore';
import { isLocalOrcaWorkerTask, localOrcaWorkerSessionIds, useOrcaWorkerTaskAttentionKinds } from './lib/orcaWorkerTaskAttention';
import { hasProviderLogo, resolveProviderLogoKind } from '@/components/icons/ProviderLogoMark';
import { ModelIconMark } from '@/components/new-chat/ModelIconMark';
import { RouteSourceMark } from '@/components/icons/RouteSourceMark';
import { RemoteSourceMark } from '@/components/icons/RemoteSourceMark';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { agentOptionOf } from '@/components/new-chat/agentOptions';
import { useSelectedSourceIconScheme } from '@/hooks/useSelectedSourceIconScheme';
import { useProviders } from '@/hooks/useProviders';
import { useRemoteSessionsPhaseMap } from '@/features/device-link/remoteSessionActivityStore';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { getModel } from '@cindy/model-providers';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { VendorIcon, agentKindToVendor } from '@/components/sidebar/VendorIcon';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { usePluginEngineIdentity, useRemotePluginEngines } from '@/hooks/usePluginEngines';
import type { WorkerInfo } from './hooks/useWorkers';
import type { WorkerFocusSync } from './hooks/useOrcaWorkerSelection';
import type { WorkerExecutionDevice } from './hooks/workerProjectionStore';
import { orcaAgentLabel } from './lib/orcaAgentDisplay';
import { getBuiltinWorkerPillLabel, getWorkerDisplayIdentity, shouldShowWorkerLabel } from './workerLabel';
import { useWorkerModelName } from './workerModelName';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';
import { confirmWorkerArchive, getWorkerArchiveDisplayName, workerDeviceName } from './workerArchive';
import { clearWorkerAttention, useWorkerAttentionSnapshot } from './lib/workerAttentionStore';

export { workerDeviceName } from './workerArchive';

const WorkerEngineDeviceContext = createContext<string | undefined>(undefined);

export function resolveWorkerListAttention(
  worker: Pick<WorkerInfo, 'status' | 'sessionId' | 'executionDevice'>,
  taskKind: AttentionKind | undefined,
  focused: boolean,
  hasUnread: boolean,
  leadSessionId?: string,
): AttentionKind | undefined {
  const isLocal = isLocalOrcaWorkerTask(worker, leadSessionId);
  const localKind = isLocal ? taskKind : undefined;
  if (localKind === 'error' || (!isLocal && worker.status === 'error')) return 'error';
  if (localKind === 'awaiting') return 'awaiting';
  return !focused && hasUnread ? 'done' : undefined;
}

function useWorkerTaskAttention(workers: readonly WorkerInfo[], leadSessionId?: string) {
  return useOrcaWorkerTaskAttentionKinds(localOrcaWorkerSessionIds(workers, leadSessionId));
}

const WORKER_EFFORT_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

function workerEffortLabel(t: (key: string) => string, effort: string | null): string | null {
  if (!effort || !WORKER_EFFORT_LEVELS.has(effort)) return null;
  return t(`effortLevels.${effort}`);
}

type WorkerProjectLabel = { name: string; path: string };
const WORKER_PROJECT_LABEL_MAX = 200;
const pendingProjectLabels = new Map<string, Promise<WorkerProjectLabel | null>>();
const cachedProjectLabelsByApi = new WeakMap<object, Map<string, WorkerProjectLabel | null>>();

function getCachedProjectLabels(): Map<string, WorkerProjectLabel | null> | null {
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
  if (!api) return null;
  let cache = cachedProjectLabelsByApi.get(api);
  if (!cache) {
    cache = new Map();
    cachedProjectLabelsByApi.set(api, cache);
  }
  return cache;
}

function readCachedWorkerProjectLabel(key: string): { hit: boolean; value: WorkerProjectLabel | null } {
  const cache = getCachedProjectLabels();
  if (!cache || !cache.has(key)) return { hit: false, value: null };
  return { hit: true, value: cache.get(key) ?? null };
}

function writeCachedWorkerProjectLabel(key: string, value: WorkerProjectLabel | null): void {
  const cache = getCachedProjectLabels();
  if (!cache) return;
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > WORKER_PROJECT_LABEL_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function workerProjectFromDirectory(directory: string | null): WorkerProjectLabel | null {
  return directory ? { name: projectDirectoryName(directory), path: directory } : null;
}

function useWorkerProjectLabel(worker: WorkerInfo): WorkerProjectLabel | null {
  const { executionDevice } = worker;
  const sessionId = executionDevice?.remoteSessionId ?? worker.sessionId;
  const deviceId = executionDevice?.deviceId ?? getStickySessionDeviceId(sessionId);
  const readProject = executionDevice?.reachable !== false;
  const owner = getDataOwnerGeneration();
  const cacheKey = JSON.stringify([owner.dataOwnerId, owner.generation, deviceId, sessionId]);
  const initialCached = readProject ? readCachedWorkerProjectLabel(cacheKey) : { hit: false, value: null };
  const [resolved, setResolved] = useState<{
    key: string;
    project: WorkerProjectLabel | null;
  } | null>(() => (initialCached.hit ? { key: cacheKey, project: initialCached.value } : null));
  useEffect(() => {
    if (!readProject) return;
    const requestOwner = getDataOwnerGeneration();
    let pending = pendingProjectLabels.get(cacheKey);
    if (!pending) {
      const request = deviceId
        ? window.electronAPI?.deviceLink && getSessionOnDevice(sessionId, deviceId).then((session) => {
          if (session?.id !== sessionId) return null;
          return workerProjectFromDirectory(sessionTaskProjectIconDirectory(session));
        })
        : window.electronAPI?.localDb?.orcaWorkflows?.projectLabel?.(sessionId);
      if (!request) return;
      pending = request
        .then((value) => {
          if (isDataOwnerGenerationCurrent(requestOwner) && (deviceId || !getStickySessionDeviceId(sessionId))) {
            writeCachedWorkerProjectLabel(cacheKey, value);
          }
          return value;
        })
        .finally(() => pendingProjectLabels.delete(cacheKey));
      pendingProjectLabels.set(cacheKey, pending);
    }
    let cancelled = false;
    void pending.then((value) => {
      if (!cancelled && isDataOwnerGenerationCurrent(requestOwner)
        && (deviceId || !getStickySessionDeviceId(sessionId))) {
        setResolved({ key: cacheKey, project: value });
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [cacheKey, deviceId, readProject, sessionId]);
  if (!readProject) return null;
  if (resolved?.key === cacheKey) return resolved.project;
  return initialCached.hit ? initialCached.value : null;
}

function useWorkerMetadata(worker: WorkerInfo) {
  const { t } = useTranslation();
  const project = useWorkerProjectLabel(worker);
  const device = worker.executionDevice;
  const leadDeviceId = useContext(WorkerEngineDeviceContext);
  const model = useWorkerModelName({
    ...worker, modelId: worker.model, executionDeviceId: device?.deviceId,
  }, leadDeviceId, device?.reachable !== false);
  const effort = model ? workerEffortLabel(t, worker.effort) : null;
  const deviceName = device ? workerDeviceName(t, device) : null;
  const modelLine = model ? (
    <span><span>{model}</span>{effort && `\u00a0·\u00a0${effort}`}</span>
  ) : null;

  return { project, deviceName, modelLine, model, effort };
}

function WorkerMetadata({ worker }: { worker: WorkerInfo }) {
  const { t } = useTranslation();
  const { project, deviceName, modelLine } = useWorkerMetadata(worker);
  return (
    <>
      {project && (
        <WorkerDetailField label={t('orca.workerProject.label')}>
          <WorkerLocationLine icon={Folder}><span title={project.path}>{project.name}</span></WorkerLocationLine>
        </WorkerDetailField>
      )}
      {deviceName && (
        <WorkerDetailField label={t('orca.rolePill.deviceLabel')}>
          <WorkerLocationLine icon={Monitor}>{deviceName}</WorkerLocationLine>
        </WorkerDetailField>
      )}
      {modelLine && <WorkerDetailField label={t('orca.rolePill.modelLabel')}>
        {modelLine}
      </WorkerDetailField>}
      <WorkerDetailField label={t('newChat.agentSelect.label')}>
        <WorkerEngineMark worker={worker} withName />
      </WorkerDetailField>
    </>
  );
}

function WorkerLocationLine({ icon: Icon, children }: { icon: typeof Folder; children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      <Icon size={12} aria-hidden className="relative top-0.5 shrink-0" />
      {children}
    </span>
  );
}

function WorkerDetailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[min(76px,34%)_minmax(0,1fr)] items-baseline gap-2">
      <dt className="text-[var(--text-secondary)] [overflow-wrap:anywhere]">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function useWorkerCatalogDeviceId(worker: WorkerInfo): string | undefined {
  const leadDeviceId = useContext(WorkerEngineDeviceContext);
  const taskDeviceId = worker.executionDevice?.deviceId ?? leadDeviceId;
  return modelCatalogKey(worker.agentDeviceId ?? taskDeviceId, taskDeviceId);
}

function useWorkerEngineIdentity(worker: WorkerInfo) {
  const catalogDeviceId = useWorkerCatalogDeviceId(worker);
  return usePluginEngineIdentity(
    worker.agent === 'acp' ? worker.providerId : undefined,
    catalogDeviceId,
    { readRemote: worker.executionDevice?.reachable !== false },
  );
}

function WorkerEngineMark({ worker, withName = false }: { worker: WorkerInfo; withName?: boolean }) {
  const plugin = useWorkerEngineIdentity(worker);
  const { Mark } = agentOptionOf(agentKindToVendor(worker.agent));
  const name = worker.agent === 'acp' ? plugin.name : orcaAgentLabel(worker.agent);
  return (
    <span data-worker-engine-mark className="inline-flex shrink-0 items-center gap-1 align-middle" role={withName ? undefined : "img"} aria-label={withName ? undefined : name || undefined}>
      {worker.agent === 'acp'
        ? <PluginEngineIcon size={11} iconDataUrl={plugin.iconDataUrl} className="text-[var(--composer-pill-icon)]" />
        : <Mark size={11} className="shrink-0 text-[var(--composer-pill-icon)]" />}
      {withName && name}
    </span>
  );
}

function WorkerAvatar({
  worker,
  isError = false,
  selected = false,
  listRow = false,
  compact = false,
  focusSyncStatus,
  statusLabel,
}: {
  worker: WorkerInfo;
  isError?: boolean;
  selected?: boolean;
  listRow?: boolean;
  compact?: boolean;
  focusSyncStatus?: WorkerFocusSync['status'];
  statusLabel?: string;
}) {
  const { agent, providerId, status, executionDevice, agentDeviceId, modelGroupRouteName } = worker;
  const deviceId = useWorkerCatalogDeviceId(worker);
  const plugin = useWorkerEngineIdentity(worker);
  const local = useProviders();
  const remote = useDeviceProviders(agent !== 'acp' && providerId && executionDevice?.reachable !== false ? deviceId : undefined);
  const provider = (deviceId ? remote.providers : local.providers).find((item) => item.id === providerId);
  const unreachable = executionDevice?.reachable === false;
  const running = status === 'running' && !unreachable && !isError;
  const color = !unreachable && isError ? 'text-[var(--error-flat)]'
    : running ? 'text-[var(--warning-accent)]'
      : selected ? 'text-[var(--surface-on-card)]' : 'text-[var(--model-trigger-text)]';
  const markSize = compact ? 12.3 : 13;
  const routeMarkSize = compact ? markSize : 14;
  const hasRemoteMark = Boolean(agentDeviceId || executionDevice);
  const mark = useSelectedSourceIconScheme(compact && selected && agent !== 'acp'
    && (Boolean(provider?.customIcon)
      || (provider?.logoKind ?? resolveProviderLogoKind(providerId ?? '', provider?.routing)) === 'openai-spectrum'));
  if (focusSyncStatus) {
    return (
      <span className={cn(
        'inline-flex shrink-0 items-center justify-center',
        worker.bot ? 'size-4' : 'size-[18px]',
        !worker.bot && compact && (modelGroupRouteName || hasRemoteMark) && 'mr-0.5',
      )}>
        <Clock3 size={12} aria-hidden data-worker-focus-sync={focusSyncStatus} />
      </span>
    );
  }
  if (worker.bot) {
    return (
      <>
        <span className={cn(
          'inline-flex shrink-0 items-center justify-center',
          running && 'session-status-breathing',
        )}>
          <BotAvatar
            bot={worker.executionDevice?.deviceId ? { ...worker.bot, deviceId: worker.executionDevice.deviceId } : worker.bot}
            size="xs"
            className={compact ? 'h-4 w-4 text-10' : 'h-[18px] w-[18px] text-10'}
          />
        </span>
        {statusLabel && (
          <span className={cn(
            'min-w-0 flex-1 [overflow-wrap:anywhere]',
            unreachable ? 'text-[var(--warning-fg)]' : isError && 'text-[var(--error-fg-strong)]',
          )}>{statusLabel}</span>
        )}
      </>
    );
  }
  const icon = agent === 'acp' && providerId ? (
    <PluginEngineIcon size={markSize} iconDataUrl={plugin.providerIconDataUrl} className="text-current" />
  ) : providerId && agent !== 'acp' && (provider || hasProviderLogo(providerId)) ? (
    <ModelIconMark icon={provider && worker.model ? getModel(provider, worker.model, agent)?.icon : undefined}
      providerId={providerId} name={provider?.name} routing={provider?.routing}
      logoKind={provider?.logoKind} customIcon={provider?.customIcon}
      colorClass="text-current" withMargin={false} dense={compact} />
  ) : null;
  return (
    <>
      <span ref={mark} data-worker-source-mark className={cn(
        'inline-flex shrink-0 items-center justify-center',
        icon && 'translate-y-[0.5px]',
        listRow ? 'h-[18px] w-[15px]' : statusLabel ? 'size-[15px]' : 'size-[18px]',
        compact && (modelGroupRouteName || hasRemoteMark) && 'mr-0.5',
        color, running && 'session-status-breathing',
      )} aria-hidden>
        {icon ? (
          modelGroupRouteName ? <RouteSourceMark markSize={routeMarkSize} compact={compact}>{icon}</RouteSourceMark>
            : hasRemoteMark ? <RemoteSourceMark markSize={markSize}>{icon}</RemoteSourceMark> : icon
        ) : modelGroupRouteName ? (
          <RouteSourceMark markSize={routeMarkSize} compact={compact}>
            <VendorIcon vendor={agent === 'acp' ? 'acp' : agentKindToVendor(agent)}
              size={markSize} className={color} iconDataUrl={plugin.iconDataUrl} />
          </RouteSourceMark>
        ) : (
          <VendorIcon vendor={agent === 'acp' ? 'acp' : agentKindToVendor(agent)}
            size={markSize} remote={hasRemoteMark}
            className={color} iconDataUrl={plugin.iconDataUrl} />
        )}
      </span>
      {statusLabel && (
        <span className={cn(
          'min-w-0 flex-1 [overflow-wrap:anywhere]',
          unreachable ? 'text-[var(--warning-fg)]' : isError && 'text-[var(--error-fg-strong)]',
        )}>{statusLabel}</span>
      )}
    </>
  );
}

const WORKER_ATTENTION_LABELS = {
  done: 'orca.rolePill.unread',
  awaiting: 'orca.rolePill.awaitingBadgeAria',
  error: 'orca.rolePill.errorBadgeAria',
} as const;

function WorkerAttentionDot({ kind, className, size = 7 }: {
  kind?: AttentionKind;
  className?: string;
  size?: number;
}) {
  const { t } = useTranslation();
  if (!kind) return null;

  return (
    <span role="img" aria-label={t(WORKER_ATTENTION_LABELS[kind])} className={cn(
      'pointer-events-none inline-flex shrink-0 items-center justify-center', className,
    )}>
      <AttentionDot tone={kind} size={size} />
    </span>
  );
}

const WORKER_LIST_LAYOUT_KEY = 'orca-worker-list-layout-v1';
const HOVER_OPEN_DELAY_MS = 60;
const HOVER_CLOSE_DELAY_MS = 160;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;
const WHEEL_LINE_HEIGHT_PX = 40;

function wheelDeltaYToPixels(event: WheelEvent<HTMLElement>, element: HTMLElement): number {
  switch (event.deltaMode) {
    case DOM_DELTA_LINE:
      return event.deltaY * WHEEL_LINE_HEIGHT_PX;
    case DOM_DELTA_PAGE:
      return event.deltaY * element.clientWidth;
    default:
      return event.deltaY;
  }
}

function ensureChildHorizontallyVisible(container: HTMLElement, child: HTMLElement): void {
  const containerRect = container.getBoundingClientRect();
  const childRect = child.getBoundingClientRect();
  if (childRect.left < containerRect.left) {
    container.scrollLeft -= containerRect.left - childRect.left;
  } else if (childRect.right > containerRect.right) {
    container.scrollLeft += childRect.right - containerRect.right;
  }
}

export function workerTabsScrollStep(clientWidth: number): number {
  return Math.max(80, Math.floor(clientWidth * 0.7));
}

type WorkerListLayout = 'tabs' | 'dropdown';
type DropdownOpenMode = 'transient' | 'pinned' | null;

export function readStoredWorkerListLayout(): WorkerListLayout {
  if (typeof window === 'undefined') return 'tabs';
  try {
    const stored = window.localStorage.getItem(WORKER_LIST_LAYOUT_KEY);
    if (stored === 'dropdown') return 'dropdown';
    return 'tabs';
  } catch {
    return 'tabs';
  }
}

function storeWorkerListLayout(layout: WorkerListLayout): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WORKER_LIST_LAYOUT_KEY, layout);
  } catch {
  }
}

function useRequestArchiveWorker(onArchiveWorker: (workerId: string) => void, workers: readonly WorkerInfo[]) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();

  return useCallback(async (target: WorkerInfo) => {
    if (await confirmWorkerArchive(confirm, t, target, workers)) onArchiveWorker(target.workerId);
  }, [confirm, onArchiveWorker, t, workers]);
}

function clearTimerRef(ref: { current: number | null }): void {
  if (ref.current !== null) {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
}

const WORKER_ROW_ACTION_CLASS =
  'pointer-events-none inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-lg opacity-0 transition-opacity group-hover/worker:pointer-events-auto group-hover/worker:opacity-100 group-focus-within/worker:pointer-events-auto group-focus-within/worker:opacity-100 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]';
const WORKER_ACTION_TIP_CLASS = 'max-w-[min(420px,calc(100vw-16px))]';

function WorkerMenuHeader({ total, running, compact }: { total: number; running: number; compact: boolean }) {
  const { t } = useTranslation();
  return (
    <div className={cn(
      'flex shrink-0 select-none items-baseline justify-between gap-2 pb-[9px] pt-[11px] leading-[1.45] text-[var(--text-tertiary)]',
      compact ? 'px-2.5 text-11' : 'px-3.5 text-12',
    )}>
      <span className="font-medium text-[var(--text-secondary)]">{t('orca.rolePill.workersHeader')}</span>
      <span className="text-right">
        {t('orca.rolePill.workerCountSummary', { count: total, totalCount: total, activeCount: running })}
      </span>
    </div>
  );
}

function countWorkerRoles(workers: readonly WorkerInfo[]) {
  const counts = new Map<string, number>();
  for (const { role } of workers) counts.set(role, (counts.get(role) ?? 0) + 1);
  return counts;
}

function countRunningWorkers(workers: readonly WorkerInfo[]) {
  return workers.filter((worker) =>
    worker.executionDevice?.reachable !== false && isRunningWorkerStatus(worker.status),
  ).length;
}

function WorkerMenuRows({
  compact,
  workers,
  selectedWorkerId,
  leadSessionId,
  attention,
  taskAttention,
  onSelect,
  onArchive,
  onEdit,
  onReorder,
  onSortStart,
  sortScope,
}: {
  compact: boolean;
  workers: WorkerInfo[];
  selectedWorkerId: string | null;
  leadSessionId?: string;
  attention: ReadonlySet<string>;
  taskAttention: ReadonlyMap<string, AttentionKind>;
  onSelect: (workerId: string) => void;
  onArchive: (worker: WorkerInfo) => void;
  onEdit?: (workerId: string) => void;
  onReorder?: (ids: string[]) => void;
  onSortStart: () => void;
  sortScope: string;
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const canReorder = !!onReorder && workers.length > 1;
  const className = 'flex shrink-0 flex-col gap-0.5 px-1.5 pb-1.5';
  const renderRow = (worker: WorkerInfo) => {
    const current = selectedWorkerId ? worker.workerId === selectedWorkerId : worker.focused;
    return (
      <WorkerMenuRow
        key={worker.workerId}
        worker={worker}
        workers={workers}
        compact={compact}
        current={current}
        kind={resolveWorkerListAttention(
          worker, taskAttention.get(worker.sessionId), current, attention.has(worker.workerId), leadSessionId,
        )}
        onSelect={onSelect}
        onArchive={onArchive}
        onEdit={onEdit}
      />
    );
  };

  if (!onReorder) return <div className={className}>{workers.map(renderRow)}</div>;

  return (
    <WorkerSortableList
      items={workers}
      onReorder={onReorder}
      onDragActiveChange={(active) => { if (active) onSortStart(); }}
      reducedMotion={reducedMotion}
      disabled={!canReorder}
      sortScope={sortScope}
      handle="[data-worker-order-handle]"
      filter="button:not([data-worker-order-handle]), input, textarea, select, a"
      className={className}
      rowClassName="flex items-center gap-1"
      renderItem={(worker) => (
        <>
          {renderRow(worker)}
          {canReorder && (
            <Tip text={t('orca.rolePill.reorderListHint')}>
              <span
                data-worker-order-handle=""
                role="img"
                aria-label={t('orca.rolePill.reorderWorker', { name: getWorkerArchiveDisplayName(worker, workers, t) })}
                className="flex h-7 w-7 shrink-0 cursor-grab items-center justify-center text-[var(--text-secondary)] active:cursor-grabbing"
              >
                <Menu size={14} aria-hidden="true" />
              </span>
            </Tip>
          )}
        </>
      )}
    />
  );
}

function WorkerMenuRow({
  worker, workers, compact, current, kind, onSelect, onArchive, onEdit,
}: {
  worker: WorkerInfo;
  workers: readonly WorkerInfo[];
  compact: boolean;
  current: boolean;
  kind?: AttentionKind;
  onSelect: (workerId: string) => void;
  onArchive: (worker: WorkerInfo) => void;
  onEdit?: (workerId: string) => void;
}) {
  const { t } = useTranslation();
  const { displayName, label, role, name: ariaName } = getWorkerDisplayIdentity(worker, workers, t);
  const builtinRole = BUILTIN_WORKER_ROLES.includes(worker.role);
  const identifier = builtinRole ? worker.label : label;
  const { project, deviceName, modelLine, model, effort } = useWorkerMetadata(worker);
  const offline = worker.executionDevice?.reachable === false;
  const unavailableLabel = offline ? t('orca.rolePill.deviceUnreachable') : null;
  const summary = unavailableLabel ?? (model ? (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1 align-bottom">
      <span data-worker-model-name className="min-w-0 truncate">{model}</span>{' '}
      <WorkerEngineMark worker={worker} />
      {effort && <span className="shrink-0 whitespace-nowrap">{` ${effort}`}</span>}
    </span>
  ) : modelLine);
  const hasMetadata = Boolean(project || deviceName || summary);
  const isError = kind === 'error';
  const editLabel = t('orca.rolePill.editWorkerAria', { name: ariaName });
  const archiveLabel = t('orca.rolePill.archiveWorkerAria', { name: ariaName });
  const [identifierBase, identifierSuffix = ''] = label?.split(/(-\d+)$/) ?? [];
  const roleRef = useRef<HTMLSpanElement>(null);
  const identifierRef = useRef<HTMLSpanElement>(null);
  const roleIdentifierRef = useRef<HTMLSpanElement>(null);
  const projectRef = useRef<HTMLSpanElement>(null);
  const deviceRef = useRef<HTMLSpanElement>(null);
  const metadataRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const [actionHovered, setActionHovered] = useState(false);
  const actionClearance = onEdit ? 'w-12' : 'w-[22px]';
  const compactActionMargin = onEdit
    ? (kind ? 'group-hover/worker:mr-9 group-focus-within/worker:mr-9' : 'group-hover/worker:mr-12 group-focus-within/worker:mr-12')
    : (kind ? 'group-hover/worker:mr-2.5 group-focus-within/worker:mr-2.5' : 'group-hover/worker:mr-[22px] group-focus-within/worker:mr-[22px]');

  useLayoutEffect(() => {
    const fields = [
      roleRef.current,
      identifierRef.current,
      roleIdentifierRef.current,
      projectRef.current,
      deviceRef.current,
      metadataRef.current?.querySelector<HTMLElement>('[data-worker-model-name]'),
      metadataRef.current?.querySelector<HTMLElement>('[data-worker-unavailable]'),
    ];
    const measure = () => setClipped(fields.some((field) =>
      field && (field.scrollWidth > field.clientWidth || field.scrollHeight > field.clientHeight),
    ));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const field of fields) {
      if (field) observer.observe(field);
    }
    document.fonts?.addEventListener('loadingdone', measure);
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener('loadingdone', measure);
    };
  }, [displayName, label, role, project?.name, deviceName, model, effort, unavailableLabel]);

  return (
    <div className="group/worker relative min-w-0 flex-1">
      <Tip
        text={<div className="max-w-[calc(100vw-32px)] space-y-0.5 [overflow-wrap:anywhere]">
          <div>{displayName}</div>
          {identifier && <div>#{identifier}</div>}
          {role && <div>{role}</div>}
          {project && <WorkerLocationLine icon={Folder}><span>{project.name}</span></WorkerLocationLine>}
          {deviceName && <WorkerLocationLine icon={Monitor}><span>{deviceName}</span></WorkerLocationLine>}
          {(unavailableLabel || modelLine) && <div>{unavailableLabel ?? modelLine}</div>}
          {project && project.path !== project.name && <div>{project.path}</div>}
        </div>}
        controlledOpen={(clipped || (builtinRole && identifier)) && !actionHovered ? undefined : false}
        resetHoverOnControlChange
        side="left"
        delay={650}
        contentClassName="max-w-[360px] break-normal"
      >
        <button
          type="button"
          aria-current={current ? 'true' : undefined}
          className="flex w-full items-start gap-[7px] rounded-lg px-2 py-[9px] text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]"
          onClick={() => onSelect(worker.workerId)}
        >
          <WorkerAvatar worker={worker} isError={isError} listRow />
          <span className="grid min-w-0 flex-1 gap-0.5 text-12 leading-[1.45] text-[var(--text-secondary)]">
            <span ref={roleRef} className={cn(
              'min-h-[18px] truncate text-13 font-medium leading-[1.4] text-[var(--text-primary)]',
              compact && compactActionMargin,
            )}>
              {displayName}
            </span>
            {label && (
              <span className="flex min-w-0">
                <span ref={identifierRef} className="truncate" aria-hidden>#{identifierBase}</span>
                {identifierSuffix && <span className="shrink-0" aria-hidden>{identifierSuffix}</span>}
                <span className="sr-only">#{label}</span>
              </span>
            )}
            {role && <span ref={roleIdentifierRef} className="truncate">{role}</span>}
            {hasMetadata && (
              <span ref={metadataRef} data-worker-metadata className="grid min-w-0 gap-0.5">
                {project && <WorkerLocationLine icon={Folder}>
                  <span ref={projectRef} className="truncate" title={clipped ? undefined : project.path}>{project.name}</span>
                </WorkerLocationLine>}
                {deviceName && <WorkerLocationLine icon={Monitor}>
                  <span ref={deviceRef} className="truncate">{deviceName}</span>
                </WorkerLocationLine>}
                {offline ? (
                  <span data-worker-unavailable className="block truncate text-[var(--warning-fg)]">
                    <WifiOff size={11} aria-hidden className="mr-1 inline" />{summary}
                  </span>
                ) : summary}
              </span>
            )}
          </span>
          {(!compact || kind || current) && (
            <span className="flex shrink-0 items-center gap-1 self-center">
              {(!compact || kind) && (
                <span className={cn('flex shrink-0 justify-end', compact ? 'w-3' : actionClearance)}>
                  <WorkerAttentionDot kind={kind} className={cn(
                    'group-hover/worker:opacity-0 group-focus-within/worker:opacity-0',
                    compact ? 'w-full' : 'w-[22px]',
                  )} />
                </span>
              )}
              {current && <Check size={13} aria-hidden className="text-[var(--text-secondary)]" />}
            </span>
          )}
        </button>
      </Tip>
      <div
        className={cn(
          'pointer-events-none absolute flex items-center gap-1',
          current ? 'right-[25px]' : 'right-2',
          compact ? 'top-1' : 'inset-y-0',
        )}
        onPointerEnter={() => setActionHovered(true)}
        onPointerLeave={() => setActionHovered(false)}
      >
        {onEdit && (
          <Tip text={editLabel} contentClassName={WORKER_ACTION_TIP_CLASS}>
            <button
              type="button"
              className={WORKER_ROW_ACTION_CLASS}
              onClick={() => onEdit(worker.workerId)}
              aria-label={editLabel}
            >
              <Pencil size={12} />
            </button>
          </Tip>
        )}
        <Tip text={archiveLabel} contentClassName={WORKER_ACTION_TIP_CLASS}>
          <button
            type="button"
            className={WORKER_ROW_ACTION_CLASS}
            onClick={() => onArchive(worker)}
            aria-label={archiveLabel}
          >
            <X size={13} />
          </button>
        </Tip>
      </div>
    </div>
  );
}

export interface RolePillDropdownProps {
  leadSessionId?: string;
  worker: WorkerInfo | null;
  workers: WorkerInfo[];
  selectedWorkerId: string | null;
  focusSync?: WorkerFocusSync | null;
  activeWorkerCount: number;
  onSwitchFocus: (workerId: string) => void;
  onArchiveWorker: (workerId: string) => void;
  onEditWorker?: (workerId: string, restoreFocus?: () => void) => void;
  clearAttentionWhenVisible?: boolean;
  className?: string;
}

export interface WorkerListToolbarProps extends RolePillDropdownProps {
  softLimit: number;
  hardLimit: number;
  onOpenCreate: () => void;
  trailingActions?: ReactNode;
  onOpenSettings?: () => void;
  pluginEngineDeviceId?: string;
}

function findClippingContainer(el: HTMLElement): HTMLElement | null {
  let container: HTMLElement | null = el.parentElement;
  while (container) {
    const style = window.getComputedStyle(container);
    if (style.overflowX !== 'visible' || style.overflowY !== 'visible') break;
    container = container.parentElement;
  }
  return container;
}

const WORKER_MENU_WIDTH = 360;

function useWorkerMenuPlacement(
  anchorRef: { current: HTMLElement | null },
  open: boolean,
  align: 'left' | 'right',
) {
  const [placement, setPlacement] = useState<{
    maxHeight: number;
    placeAbove: boolean;
    width: number;
    offset: number;
  }>();
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!open || !anchor) return;
    const container = findClippingContainer(anchor);
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      const clip = container?.getBoundingClientRect();
      const leftBound = Math.max(0, clip?.left ?? 0) + 4;
      const rightBound = Math.min(window.innerWidth, clip?.right ?? window.innerWidth) - 4;
      const width = Math.max(0, Math.min(WORKER_MENU_WIDTH, rightBound - leftBound));
      const preferredLeft = align === 'left' ? rect.left : rect.right - width;
      const left = Math.max(leftBound, Math.min(preferredLeft, rightBound - width));
      const belowSpace = Math.min(window.innerHeight, clip?.bottom ?? window.innerHeight) - rect.bottom - 16;
      const aboveSpace = rect.top - Math.max(0, clip?.top ?? 0) - 16;
      setPlacement({
        maxHeight: Math.max(0, aboveSpace, belowSpace),
        placeAbove: aboveSpace > belowSpace,
        width,
        offset: align === 'left' ? left - rect.left : rect.right - left - width,
      });
    };
    update();
    window.addEventListener('resize', update);
    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (container) resizeObserver?.observe(container);
    resizeObserver?.observe(anchor);
    return () => {
      window.removeEventListener('resize', update);
      resizeObserver?.disconnect();
    };
  }, [anchorRef, open, align]);
  return placement;
}

function WorkerLayoutMenu({
  leadSessionId,
  layout,
  onLayoutChange,
  workers,
  selectedWorkerId,
  onSwitchFocus,
  onArchiveWorker,
  onEditWorker,
  onReorder,
  clearAttentionWhenVisible = true,
}: {
  leadSessionId?: string;
  layout: WorkerListLayout;
  onLayoutChange: (layout: WorkerListLayout) => void;
  workers: WorkerInfo[];
  selectedWorkerId: string | null;
  onSwitchFocus: (workerId: string) => void;
  onArchiveWorker: (workerId: string) => void;
  onEditWorker?: (workerId: string, restoreFocus?: () => void) => void;
  onReorder: (ids: string[]) => void;
  clearAttentionWhenVisible?: boolean;
}) {
  const { t } = useTranslation();
  const sortScope = `${WORKER_MENU_SORT_SCOPE}-${useId()}`;
  const [openMode, setOpenMode] = useState<DropdownOpenMode>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const attention = useWorkerAttentionSnapshot();
  const taskAttention = useWorkerTaskAttention(workers, leadSessionId);
  const requestArchiveWorker = useRequestArchiveWorker(onArchiveWorker, workers);
  const totalWorkerCount = workers.length;
  const runningCount = countRunningWorkers(workers);
  const open = openMode !== null;
  const menuPlacement = useWorkerMenuPlacement(wrapperRef, open, 'right');

  const clearHoverTimers = useCallback(() => {
    clearTimerRef(hoverOpenTimerRef);
    clearTimerRef(hoverCloseTimerRef);
  }, []);

  const closeMenu = useCallback(() => {
    cancelWorkerSort(sortScope);
    clearHoverTimers();
    setOpenMode(null);
  }, [clearHoverTimers, sortScope]);

  const handleMouseEnter = useCallback(() => {
    if (openMode === 'pinned') return;
    clearTimerRef(hoverCloseTimerRef);
    if (openMode === 'transient' || hoverOpenTimerRef.current !== null) return;
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = null;
      setOpenMode('transient');
    }, HOVER_OPEN_DELAY_MS);
  }, [openMode]);

  const handleMouseLeave = useCallback(() => {
    if (openMode === 'pinned') return;
    clearTimerRef(hoverOpenTimerRef);
    if (openMode !== 'transient' || hoverCloseTimerRef.current !== null) return;
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setOpenMode(null);
    }, HOVER_CLOSE_DELAY_MS);
  }, [openMode]);

  useEffect(() => {
    return () => clearHoverTimers();
  }, [clearHoverTimers]);

  useLayoutEffect(() => {
    if (!open || !clearAttentionWhenVisible) return;
    if (
      selectedWorkerId &&
      workers.find((item) => item.workerId === selectedWorkerId)?.status !== 'done'
    ) {
      clearWorkerAttention(selectedWorkerId);
    }
  }, [attention, clearAttentionWhenVisible, selectedWorkerId, workers, open]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
        closeMenu();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu();
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [closeMenu, open]);

  const layoutRows: Array<{ value: WorkerListLayout; label: string }> = [
    { value: 'tabs', label: t('orca.rolePill.layoutTabs') },
    { value: 'dropdown', label: t('orca.rolePill.layoutDropdown') },
  ];

  return (
    <div
      ref={wrapperRef}
      className="relative shrink-0"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <Tip text={t('orca.rolePill.layoutMenuLabel')} side="bottom" delay={250} disabled={open}>
        <button
          type="button"
          aria-label={t('orca.rolePill.layoutMenuLabel')}
          aria-expanded={open}
          className={cn(
            'inline-flex h-5 w-5 items-center justify-center rounded-lg text-muted-foreground',
            'hover:bg-muted/70 hover:text-foreground',
            open && 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
          )}
          onClick={() => {
            clearHoverTimers();
            setOpenMode((mode) => (mode === 'pinned' ? null : 'pinned'));
          }}
        >
          <EllipsisVertical size={13} />
        </button>
      </Tip>
      {open && (
        <div
          className={cn(
            'absolute right-0 z-dropdown flex w-[360px] flex-col overflow-y-auto overflow-x-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]',
            menuPlacement?.placeAbove ? 'bottom-full mb-1' : 'top-full mt-1',
          )}
          style={{
            boxShadow: 'var(--shadow-menu)',
            maxHeight: menuPlacement?.maxHeight,
            width: menuPlacement?.width,
            right: menuPlacement?.offset,
          }}
        >
          {layout === 'tabs' && (
            <>
              <WorkerMenuHeader total={totalWorkerCount} running={runningCount} compact={(menuPlacement?.width ?? WORKER_MENU_WIDTH) < 240} />

              <WorkerMenuRows
                compact={(menuPlacement?.width ?? WORKER_MENU_WIDTH) < 280}
                workers={workers}
                selectedWorkerId={selectedWorkerId}
                leadSessionId={leadSessionId}
                attention={attention}
                taskAttention={taskAttention}
                onReorder={onReorder}
                sortScope={sortScope}
                onSortStart={() => { clearHoverTimers(); setOpenMode('pinned'); }}
                onSelect={(id) => { onSwitchFocus(id); closeMenu(); }}
                onArchive={(target) => { closeMenu(); void requestArchiveWorker(target); }}
                onEdit={onEditWorker && ((id) => { closeMenu(); onEditWorker(id); })}
              />

              <div className="mx-3.5 h-px shrink-0 bg-[var(--border-default)]" />
            </>
          )}

          <div className="shrink-0 p-1">
            <div className="select-none px-2.5 py-1.5 text-10 font-medium leading-snug text-[var(--text-tertiary)]">
              {t('orca.rolePill.layoutMenuLabel')}
            </div>
            {layoutRows.map((row) => {
              const selected = row.value === layout;
              return (
                <button
                  key={row.value}
                  type="button"
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-12 leading-snug text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)]"
                  onClick={() => {
                    onLayoutChange(row.value);
                    closeMenu();
                  }}
                >
                  <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[var(--text-primary)]">
                    {selected && <Check size={12} strokeWidth={2.4} />}
                  </span>
                  <span>{row.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function CreateWorkerTabButton({
  activeCount,
  softLimit,
  hardLimit,
  onOpenCreate,
  onOpenSettings,
}: {
  activeCount: number;
  softLimit: number;
  hardLimit: number;
  onOpenCreate: () => void;
  onOpenSettings?: () => void;
}) {
  const { t } = useTranslation();
  const shortcutKey = useAppShortcutDisplay('new-maker');
  const hardDisabled = activeCount >= hardLimit;
  const hardSettingsAction = hardDisabled && !!onOpenSettings;
  const hardBlocked = hardDisabled && !onOpenSettings;
  const softWarn = !hardDisabled && activeCount >= softLimit;
  const tooltip = hardSettingsAction
    ? t('orca.rolePill.hardLimitSettingsHint', { count: hardLimit })
    : hardBlocked
      ? t('orca.rolePill.hardLimitHint', { count: hardLimit })
      : softWarn
        ? t('orca.rolePill.softLimitHint', { count: softLimit })
        : shortcutKey
          ? `${t('orca.rolePill.createWorker')} (${shortcutKey})`
          : t('orca.rolePill.createWorker');

  return (
    <Tip text={tooltip} side="bottom" delay={250}>
      <button
        type="button"
        aria-label={
          hardSettingsAction
            ? t('orca.rolePill.settingsCollaboration')
            : t('orca.rolePill.createWorker')
        }
        aria-disabled={hardBlocked || undefined}
        className={cn(
          'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--border-default)]',
          'bg-[var(--surface-elevated)] text-[var(--text-secondary)] transition-colors',
          'hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
          (softWarn || hardSettingsAction) && 'text-[var(--status-bar-accent)]',
          hardBlocked &&
            'cursor-not-allowed opacity-40 hover:bg-[var(--surface-elevated)] hover:text-[var(--text-secondary)]',
        )}
        onClick={() => {
          if (hardSettingsAction) {
            onOpenSettings?.();
            return;
          }
          if (hardBlocked) return;
          onOpenCreate();
        }}
      >
        <Plus size={13} />
      </button>
    </Tip>
  );
}

const WORKER_DETAILS_OPEN_DELAY_MS = 250;
const WORKER_DETAILS_CLOSE_DELAY_MS = 180;

function WorkerPillName({ identity, builtinLabel, selected, className, title }: {
  identity: ReturnType<typeof getWorkerDisplayIdentity>;
  builtinLabel: string | null;
  selected?: boolean;
  className?: string;
  title?: string;
}) {
  const { qualifier } = identity;
  return (
    <span className={cn('min-w-0 truncate font-medium', className)} title={qualifier ? identity.name : title}>
      {qualifier ? (
        <>
          <span className="sr-only">{identity.name}</span>
          <span aria-hidden className="flex min-w-0 items-baseline gap-1">
            <span className={builtinLabel ? 'shrink-0' : 'min-w-0 truncate'}>{identity.displayName}</span>
            <span className={cn(
              'truncate',
              builtinLabel
                ? cn('min-w-0', selected
                  ? '[color:color-mix(in_srgb,var(--surface-on-card)_75%,var(--accent-cta-bg))]'
                  : 'text-[var(--text-secondary)]')
                : 'max-w-[60%] shrink-0',
            )}>{builtinLabel ?? qualifier}</span>
          </span>
        </>
      ) : identity.name}
    </span>
  );
}

function useWorkerFocusSyncLabel(focusSync: WorkerFocusSync | null | undefined, name: string) {
  const { t } = useTranslation();
  const workerId = focusSync?.workerId;
  const status = focusSync?.status;
  const [delayedWorkerId, setDelayedWorkerId] = useState<string>();
  useLayoutEffect(() => {
    setDelayedWorkerId(undefined);
    if (status !== 'pending' || !workerId) return;
    const timer = window.setTimeout(() => setDelayedWorkerId(workerId), 200);
    return () => window.clearTimeout(timer);
  }, [status, workerId]);
  if (status === 'failed') return t('orca.rolePill.focusSyncFailed', { name });
  return status === 'pending' && delayedWorkerId === workerId ? t('orca.rolePill.focusSyncPending') : null;
}

function WorkerFocusTooltip({ label, children }: { label: string | null; children: ReactElement }) {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!label) setOpen(false);
  }, [label]);
  return (
    <Tooltip.Provider>
      <Tooltip.Root open={Boolean(label) && open} onOpenChange={(next) => setOpen(Boolean(label) && next)}>
        <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
        {label && <Tooltip.Content>{label}</Tooltip.Content>}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function WorkerTab({
  worker,
  workers,
  selected,
  focusSync,
  selectedRef,
  duplicateRole,
  attentionKind,
  open,
  onOpenChange,
  onSelect,
  onArchive,
  onEdit,
}: {
  worker: WorkerInfo;
  workers: readonly WorkerInfo[];
  selected: boolean;
  focusSync?: WorkerFocusSync | null;
  selectedRef: RefObject<HTMLButtonElement | null>;
  duplicateRole: boolean;
  attentionKind?: AttentionKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: () => void;
  onArchive: () => void;
  onEdit?: (restoreFocus: () => void) => void;
}) {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const archiveRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const copyRef = useRef<HTMLButtonElement>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const triggerHovered = useRef(false);
  const cardHovered = useRef(false);
  const returningFocus = useRef(false);
  const detailsId = useId();
  const identity = getWorkerDisplayIdentity(worker, workers, t);
  const focusSyncLabel = useWorkerFocusSyncLabel(selected ? focusSync : null, identity.name);
  const label = BUILTIN_WORKER_ROLES.includes(worker.role) || duplicateRole || shouldShowWorkerLabel(worker.role, worker.label)
    ? worker.label : null;
  const detailsTitle = label && label === identity.label
    ? [identity.displayName, identity.role].filter(Boolean).join(' · ')
    : identity.name;
  const archiveLabel = t('orca.rolePill.archiveWorkerAria', { name: getWorkerArchiveDisplayName(worker, workers, t) });
  const editLabel = t('orca.rolePill.editWorkerAria', { name: identity.name });
  const copyLabel = t('orca.rolePill.copyIdentifier');
  const isError = attentionKind === 'error';
  const unreachable = worker.executionDevice?.reachable === false;
  const status = unreachable
    ? t('orca.rolePill.deviceUnreachable')
    : isError
      ? t('orca.rolePill.status.error')
      : attentionKind === 'awaiting'
        ? t('orca.rolePill.statusAwaiting')
        : t(`orca.rolePill.status.${worker.status}`);

  useEffect(() => () => {
    clearTimerRef(openTimer);
    clearTimerRef(closeTimer);
  }, []);

  function scheduleClose() {
    clearTimerRef(openTimer);
    clearTimerRef(closeTimer);
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      if (!triggerHovered.current && !cardHovered.current &&
          !(triggerRef.current === document.activeElement && triggerRef.current?.matches(':focus-visible')) &&
          !cardRef.current?.contains(document.activeElement)) {
        onOpenChange(false);
      }
    }, WORKER_DETAILS_CLOSE_DELAY_MS);
  }

  function closeDetails() {
    clearTimerRef(openTimer);
    clearTimerRef(closeTimer);
    cardHovered.current = false;
    onOpenChange(false);
  }

  function focusTrigger() {
    returningFocus.current = true;
    triggerRef.current?.focus({ preventScroll: true });
    returningFocus.current = false;
  }

  function closeDetailsOnEscape(event: KeyboardEvent) {
    event.preventDefault();
    if (cardRef.current?.contains(document.activeElement)) focusTrigger();
    closeDetails();
  }

  function leaveDetailsOnTab(event: ReactKeyboardEvent<HTMLButtonElement>, next: HTMLButtonElement | null) {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    if (next) {
      next.focus();
    } else if (event.shiftKey) {
      focusTrigger();
    } else {
      archiveRef.current?.focus();
      closeDetails();
    }
  }

  return (
    <Popover open={open} onOpenChange={(next) => { if (!next) closeDetails(); }}>
      <PopoverAnchor asChild>
        <div
          className="group relative inline-flex shrink-0"
          onPointerEnter={(event) => {
            if (event.pointerType !== 'mouse') return;
            triggerHovered.current = true;
            clearTimerRef(closeTimer);
            if (open) return;
            openTimer.current = window.setTimeout(() => {
              openTimer.current = null;
              onOpenChange(true);
            }, WORKER_DETAILS_OPEN_DELAY_MS);
          }}
          onPointerLeave={(event) => {
            if (event.pointerType !== 'mouse') return;
            triggerHovered.current = false;
            scheduleClose();
          }}
        >
          <WorkerFocusTooltip label={focusSyncLabel}><button
            type="button"
            ref={(element) => {
              triggerRef.current = element;
              if (selected) selectedRef.current = element;
            }}
            data-worker-tab
            aria-description={t('orca.rolePill.reorderHint')}
            aria-current={selected ? 'true' : undefined}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            className={cn(
              'inline-flex h-6 max-w-64 cursor-grab items-center gap-1.5 rounded-full border py-0 pl-2 pr-6 text-11 leading-none transition-colors',
              selected
                ? 'border-[var(--accent-cta-bg)] bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]'
                : 'border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
            )}
            onFocus={(event) => {
              if (returningFocus.current || !event.currentTarget.matches(':focus-visible')) return;
              clearTimerRef(openTimer);
              clearTimerRef(closeTimer);
              onOpenChange(true);
            }}
            onBlur={scheduleClose}
            onKeyDown={(event) => {
              const firstAction = editRef.current ?? copyRef.current;
              if (event.key === 'Tab' && !event.shiftKey && firstAction) {
                event.preventDefault();
                firstAction.focus();
              }
            }}
            onClick={onSelect}
          >
            <WorkerAvatar
              worker={worker}
              isError={isError}
              selected={selected}
              compact
              focusSyncStatus={focusSyncLabel ? focusSync?.status : undefined}
            />
            <WorkerPillName identity={identity} builtinLabel={getBuiltinWorkerPillLabel(worker, workers, t)} selected={selected}
              className={selected ? 'text-[var(--surface-on-card)]' : undefined} />
            <WorkerAttentionDot
              kind={attentionKind}
              className="absolute inset-y-0 right-[3px] w-[18px] group-hover:opacity-0 group-focus-within:opacity-0"
            />
          </button></WorkerFocusTooltip>
          <div className="pointer-events-none absolute inset-y-0 right-[3px] grid w-[18px] place-items-center">
            <Tip text={archiveLabel} contentClassName={WORKER_ACTION_TIP_CLASS}>
              <button
                type="button"
                ref={archiveRef}
                data-no-drag
                className={cn(
                  'pointer-events-none col-start-1 row-start-1 inline-flex h-[18px] w-[18px] items-center justify-center rounded-full opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100',
                  selected ? 'text-[var(--surface-on-card)]' : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                )}
                onClick={onArchive}
                aria-label={archiveLabel}
              >
                <X size={12} />
              </button>
            </Tip>
          </div>
        </div>
      </PopoverAnchor>
      <PopoverContent
        ref={cardRef}
        id={detailsId}
        aria-labelledby={`${detailsId}-role`}
        align="start"
        side="bottom"
        collisionPadding={8}
        className="max-h-[var(--radix-popover-content-available-height)] w-[360px] max-w-[calc(100vw-16px)] overflow-y-auto"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (event.target instanceof Node &&
              triggerRef.current?.parentElement?.contains(event.target)) event.preventDefault();
        }}
        onEscapeKeyDown={closeDetailsOnEscape}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'mouse') return;
          cardHovered.current = true;
          clearTimerRef(closeTimer);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== 'mouse') return;
          cardHovered.current = false;
          scheduleClose();
        }}
        onBlur={scheduleClose}
      >
        <div className="flex min-w-0 items-center gap-1.5 text-12 leading-[1.45] text-[var(--text-secondary)]">
          <WorkerAvatar worker={worker} isError={isError && !unreachable} statusLabel={status} />
          <WorkerAttentionDot kind={attentionKind} />
          {onEdit && <Tip text={t('orca.teamView.existingEdit.editAction')} contentClassName={WORKER_ACTION_TIP_CLASS}
            onEscapeKeyDown={closeDetailsOnEscape}>
            <Button type="button" size="sm" variant="secondary" tone="quiet" className="-my-1.5 ms-auto size-7 shrink-0 px-0"
              ref={editRef}
              aria-label={editLabel}
              onKeyDown={(event) => leaveDetailsOnTab(event, event.shiftKey ? null : copyRef.current)}
              onClick={() => {
                focusTrigger();
                closeDetails();
                onEdit(focusTrigger);
              }}>
              <Pencil size={14} aria-hidden />
            </Button>
          </Tip>}
        </div>
        <h2 id={`${detailsId}-role`} aria-label={identity.name} className="mt-1.5 text-16 font-medium leading-[1.4] text-[var(--text-primary)] [overflow-wrap:anywhere]">
          {detailsTitle}
        </h2>
        <dl className="mt-[13px] grid gap-2 border-t border-[var(--border-default)] pt-3 text-13 leading-[1.45] empty:hidden">
          <WorkerMetadata worker={worker} />
          {label && (
            <WorkerDetailField label={t('orca.rolePill.identifier')}>
              <span className="flex w-fit max-w-full items-center gap-1">
                <span className="min-w-0 select-text [overflow-wrap:anywhere]">#{label}</span>
                <Tip
                  text={copyLabel}
                  side="bottom"
                  contentClassName={WORKER_ACTION_TIP_CLASS}
                  onEscapeKeyDown={closeDetailsOnEscape}
                >
                  <Button
                    size="sm"
                    tone="quiet"
                    className="-my-[5px] w-7 px-0"
                    ref={copyRef}
                    aria-label={copyLabel}
                    onKeyDown={(event) => leaveDetailsOnTab(event, event.shiftKey ? editRef.current : null)}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(label);
                        toast.success(t('orca.rolePill.identifierCopied'));
                      } catch {
                        toast.error(t('orca.rolePill.identifierCopyFailed'));
                      }
                    }}
                  >
                    <Copy size={14} />
                  </Button>
                </Tip>
              </span>
            </WorkerDetailField>
          )}
        </dl>
      </PopoverContent>
    </Popover>
  );
}

function WorkerTabsList({
  leadSessionId,
  workers,
  selectedWorkerId,
  focusSync,
  onSwitchFocus,
  onArchiveWorker,
  onEditWorker,
  onReorder,
  clearAttentionWhenVisible = true,
}: {
  leadSessionId?: string;
  workers: WorkerInfo[];
  selectedWorkerId: string | null;
  focusSync?: WorkerFocusSync | null;
  onSwitchFocus: (workerId: string) => void;
  onArchiveWorker: (workerId: string) => void;
  onEditWorker?: (workerId: string, restoreFocus?: () => void) => void;
  onReorder: (ids: string[]) => void;
  clearAttentionWhenVisible?: boolean;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const focusedTabRef = useRef<HTMLButtonElement | null>(null);
  const [previewWorkerId, setPreviewWorkerId] = useState<string | null>(null);
  const [scrollState, setScrollState] = useState({ left: false, right: false });
  const roleCounts = useMemo(() => countWorkerRoles(workers), [workers]);
  const attention = useWorkerAttentionSnapshot();
  const taskAttention = useWorkerTaskAttention(workers, leadSessionId);
  const reducedMotion = useReducedMotion();
  const requestArchiveWorker = useRequestArchiveWorker(onArchiveWorker, workers);
  const focusedWorkerId =
    selectedWorkerId ?? workers.find((worker) => worker.focused)?.workerId ?? null;

  useLayoutEffect(() => {
    if (!clearAttentionWhenVisible) return;
    if (
      selectedWorkerId &&
      workers.find((item) => item.workerId === selectedWorkerId)?.status !== 'done'
    ) {
      clearWorkerAttention(selectedWorkerId);
    }
  }, [attention, clearAttentionWhenVisible, selectedWorkerId, workers]);

  const updateScrollState = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const maxLeft = element.scrollWidth - element.clientWidth;
    setScrollState({
      left: element.scrollLeft > 1,
      right: maxLeft - element.scrollLeft > 1,
    });
  }, []);

  useEffect(() => {
    updateScrollState();
    const element = scrollRef.current;
    if (!element) return undefined;
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateScrollState) : null;
    resizeObserver?.observe(element);
    return () => resizeObserver?.disconnect();
  }, [updateScrollState, workers]);

  useEffect(() => {
    const container = scrollRef.current;
    const focusedTab = focusedTabRef.current;
    if (!container || !focusedTab) return;
    ensureChildHorizontallyVisible(container, focusedTab);
    updateScrollState();
  }, [focusedWorkerId, updateScrollState, workers.length]);

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    if (element.scrollWidth <= element.clientWidth) return;
    event.preventDefault();
    element.scrollLeft += wheelDeltaYToPixels(event, element);
    updateScrollState();
  };

  return (
    <div className="relative flex min-w-0 flex-1 items-center">
      <div className="h-6 w-5 shrink-0">
        <Tip
          text={
            scrollState.left
              ? t('orca.rolePill.scrollWorkersLeft')
              : t('orca.rolePill.scrollWorkersLeftEdge')
          }
          side="bottom"
          delay={250}
        >
          <button
            type="button"
            aria-label={
              scrollState.left
                ? t('orca.rolePill.scrollWorkersLeft')
                : t('orca.rolePill.scrollWorkersLeftEdge')
            }
            aria-disabled={!scrollState.left || undefined}
            tabIndex={scrollState.left ? 0 : -1}
            className={cn(
              'inline-flex h-6 w-5 items-center justify-center rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              !scrollState.left && 'pointer-events-none opacity-0',
            )}
            onClick={() => {
              const element = scrollRef.current;
              if (!element || !scrollState.left) return;
              element.scrollBy({
                left: -workerTabsScrollStep(element.clientWidth),
                behavior: reducedMotion ? 'auto' : 'smooth',
              });
            }}
          >
            <ChevronLeft size={14} />
          </button>
        </Tip>
      </div>
      <div
        ref={scrollRef}
        data-testid="worker-tabs-scroller"
        className="flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto overscroll-x-contain [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        onScroll={updateScrollState}
        onWheel={handleWheel}
      >
        <WorkerSortableList
          items={workers}
          sortScope={WORKER_TAB_SORT_SCOPE}
          onReorder={onReorder}
          onDragActiveChange={(active) => {
            setDragging(active);
            if (active) setPreviewWorkerId(null);
          }}
          reducedMotion={reducedMotion}
          handle="[data-worker-tab]"
          filter="[data-no-drag]"
          className="flex min-w-max items-center gap-1"
          rowClassName="right-sidebar-tab-sortable-row shrink-0"
          renderItem={(worker) => {
            const selected = worker.workerId === focusedWorkerId;
            const attentionKind = resolveWorkerListAttention(
              worker,
              taskAttention.get(worker.sessionId),
              selected,
              attention.has(worker.workerId),
              leadSessionId,
            );
            return (
              <WorkerTab
                key={worker.workerId}
                worker={worker}
                workers={workers}
                selected={selected}
                focusSync={focusSync?.workerId === worker.workerId ? focusSync : null}
                selectedRef={focusedTabRef}
                duplicateRole={(roleCounts.get(worker.role) ?? 0) > 1}
                attentionKind={attentionKind}
                open={!dragging && previewWorkerId === worker.workerId}
                onOpenChange={(open) => setPreviewWorkerId((current) =>
                  open && !dragging ? worker.workerId : current === worker.workerId ? null : current,
                )}
                onSelect={() => onSwitchFocus(worker.workerId)}
                onArchive={() => void requestArchiveWorker(worker)}
                onEdit={onEditWorker && (restoreFocus => onEditWorker(worker.workerId, restoreFocus))}
              />
            );
          }}
        />
      </div>
      {scrollState.left && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-5 w-4"
          style={{ background: 'linear-gradient(to right, hsl(var(--content-area)), transparent)' }}
        />
      )}
      {scrollState.right && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-5 w-4"
          style={{ background: 'linear-gradient(to right, transparent, hsl(var(--content-area)))' }}
        />
      )}
      <div className="h-6 w-5 shrink-0">
        <Tip
          text={
            scrollState.right
              ? t('orca.rolePill.scrollWorkersRight')
              : t('orca.rolePill.scrollWorkersRightEdge')
          }
          side="bottom"
          delay={250}
        >
          <button
            type="button"
            aria-label={
              scrollState.right
                ? t('orca.rolePill.scrollWorkersRight')
                : t('orca.rolePill.scrollWorkersRightEdge')
            }
            aria-disabled={!scrollState.right || undefined}
            tabIndex={scrollState.right ? 0 : -1}
            className={cn(
              'inline-flex h-6 w-5 items-center justify-center rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              !scrollState.right && 'pointer-events-none opacity-0',
            )}
            onClick={() => {
              const element = scrollRef.current;
              if (!element || !scrollState.right) return;
              element.scrollBy({
                left: workerTabsScrollStep(element.clientWidth),
                behavior: reducedMotion ? 'auto' : 'smooth',
              });
            }}
          >
            <ChevronRight size={14} />
          </button>
        </Tip>
      </div>
    </div>
  );
}

export function WorkerListToolbar({ pluginEngineDeviceId, ...props }: WorkerListToolbarProps) {
  const phases = useRemoteSessionsPhaseMap(props.workers.map(worker => ({
    id: worker.executionDevice?.remoteSessionId ?? worker.sessionId,
    deviceLinkDeviceId: worker.executionDevice?.deviceId ?? pluginEngineDeviceId,
  })));
  const displayedWorkers = useMemo(() => props.workers.map(worker => {
    const phase = phases.get(worker.executionDevice?.remoteSessionId ?? worker.sessionId);
    if (phase !== 'running' || worker.status === 'running') return worker;
    return { ...worker, status: 'running' as const };
  }), [props.workers, phases]);
  const displayedWorker = displayedWorkers.find(worker => worker.workerId === props.worker?.workerId) ?? props.worker;
  useRemotePluginEngines(
    pluginEngineDeviceId && props.workers.some((item) => item.agent === 'acp') ? pluginEngineDeviceId : undefined,
    'once',
  );
  return (
    <WorkerEngineDeviceContext.Provider value={pluginEngineDeviceId}>
      <WorkerListToolbarContent
        {...props}
        workers={displayedWorkers}
        worker={displayedWorker}
        clearAttentionWhenVisible={props.clearAttentionWhenVisible !== false && !props.focusSync}
      />
    </WorkerEngineDeviceContext.Provider>
  );
}

function WorkerListToolbarContent({
  leadSessionId,
  worker,
  workers: unorderedWorkers,
  selectedWorkerId,
  focusSync,
  activeWorkerCount,
  softLimit,
  hardLimit,
  onSwitchFocus,
  onOpenCreate,
  onOpenSettings,
  onArchiveWorker,
  onEditWorker,
  trailingActions,
  clearAttentionWhenVisible = true,
  className,
}: WorkerListToolbarProps) {
  const { t } = useTranslation();
  const [layout, setLayout] = useState<WorkerListLayout>(readStoredWorkerListLayout);
  const { workers, reorder, scope } = useWorkerTabOrder(unorderedWorkers, leadSessionId);
  const activeCount = activeWorkerCount;

  const handleLayoutChange = useCallback((nextLayout: WorkerListLayout) => {
    setLayout(nextLayout);
    storeWorkerListLayout(nextLayout);
  }, []);

  if (!worker) {
    return (
      <div className={cn('flex min-w-0 flex-1 items-center gap-1', className)}>
        <span className="min-w-0 flex-1 select-none truncate text-11 font-medium text-muted-foreground">
          {t('orca.rolePill.worker')}
        </span>
        <CreateWorkerTabButton
          activeCount={activeCount}
          softLimit={softLimit}
          hardLimit={hardLimit}
          onOpenCreate={onOpenCreate}
          onOpenSettings={onOpenSettings}
        />
        <WorkerLayoutMenu
          key={scope}
          onReorder={reorder}
          leadSessionId={leadSessionId}
          layout={layout}
          onLayoutChange={handleLayoutChange}
          workers={workers}
          selectedWorkerId={selectedWorkerId}
          onSwitchFocus={onSwitchFocus}
          onArchiveWorker={onArchiveWorker}
          onEditWorker={onEditWorker}
          clearAttentionWhenVisible={clearAttentionWhenVisible}
        />
        {trailingActions}
      </div>
    );
  }

  return (
    <div className={cn('flex min-w-0 flex-1 items-center gap-1.5', className)}>
      {layout === 'tabs' ? (
        <>
          <CreateWorkerTabButton
            activeCount={activeCount}
            softLimit={softLimit}
            hardLimit={hardLimit}
            onOpenCreate={onOpenCreate}
            onOpenSettings={onOpenSettings}
          />
          <WorkerTabsList
            key={scope}
            onReorder={reorder}
            leadSessionId={leadSessionId}
            workers={workers}
            selectedWorkerId={selectedWorkerId}
            focusSync={focusSync}
            onSwitchFocus={onSwitchFocus}
            onArchiveWorker={onArchiveWorker}
            onEditWorker={onEditWorker}
            clearAttentionWhenVisible={clearAttentionWhenVisible}
          />
        </>
      ) : (
        <>
          <CreateWorkerTabButton
            activeCount={activeCount}
            softLimit={softLimit}
            hardLimit={hardLimit}
            onOpenCreate={onOpenCreate}
            onOpenSettings={onOpenSettings}
          />
          <div className="min-w-0 flex-1">
            <RolePillDropdown
              key={scope}
              onReorder={reorder}
              leadSessionId={leadSessionId}
              worker={worker}
              workers={workers}
              selectedWorkerId={selectedWorkerId}
              focusSync={focusSync}
              activeWorkerCount={activeWorkerCount}
              onSwitchFocus={onSwitchFocus}
              onArchiveWorker={onArchiveWorker}
              onEditWorker={onEditWorker}
              clearAttentionWhenVisible={clearAttentionWhenVisible}
            />
          </div>
        </>
      )}
      <WorkerLayoutMenu
        key={scope}
        onReorder={reorder}
        leadSessionId={leadSessionId}
        layout={layout}
        onLayoutChange={handleLayoutChange}
        workers={workers}
        selectedWorkerId={selectedWorkerId}
        onSwitchFocus={onSwitchFocus}
        onArchiveWorker={onArchiveWorker}
        onEditWorker={onEditWorker}
        clearAttentionWhenVisible={clearAttentionWhenVisible}
      />
      {trailingActions}
    </div>
  );
}

export function RolePillDropdown({
  leadSessionId,
  worker,
  workers,
  selectedWorkerId,
  focusSync,
  onSwitchFocus,
  onArchiveWorker,
  onEditWorker,
  onReorder,
  clearAttentionWhenVisible = true,
  className,
}: RolePillDropdownProps & { onReorder?: (ids: string[]) => void }) {
  const { t } = useTranslation();
  const sortScope = `${WORKER_MENU_SORT_SCOPE}-${useId()}`;
  const [openMode, setOpenMode] = useState<DropdownOpenMode>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const attention = useWorkerAttentionSnapshot();
  const taskAttention = useWorkerTaskAttention(workers, leadSessionId);
  const requestArchiveWorker = useRequestArchiveWorker(onArchiveWorker, workers);
  const open = openMode !== null;
  const menuPlacement = useWorkerMenuPlacement(triggerRef, open, 'left');

  useLayoutEffect(() => {
    if (!clearAttentionWhenVisible) return;
    if (
      selectedWorkerId &&
      workers.find((item) => item.workerId === selectedWorkerId)?.status !== 'done'
    ) {
      clearWorkerAttention(selectedWorkerId);
    }
  }, [attention, clearAttentionWhenVisible, selectedWorkerId, workers]);

  const clearHoverTimers = useCallback(() => {
    clearTimerRef(hoverOpenTimerRef);
    clearTimerRef(hoverCloseTimerRef);
  }, []);

  const closeDropdown = useCallback(() => {
    cancelWorkerSort(sortScope);
    clearHoverTimers();
    setOpenMode(null);
  }, [clearHoverTimers, sortScope]);

  const handleMouseEnter = useCallback(() => {
    if (openMode === 'pinned') return;
    clearTimerRef(hoverCloseTimerRef);
    if (openMode === 'transient' || hoverOpenTimerRef.current !== null) return;
    hoverOpenTimerRef.current = window.setTimeout(() => {
      hoverOpenTimerRef.current = null;
      setOpenMode('transient');
    }, HOVER_OPEN_DELAY_MS);
  }, [openMode]);

  const handleMouseLeave = useCallback(() => {
    if (openMode === 'pinned') return;
    clearTimerRef(hoverOpenTimerRef);
    if (openMode !== 'transient' || hoverCloseTimerRef.current !== null) return;
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setOpenMode(null);
    }, HOVER_CLOSE_DELAY_MS);
  }, [openMode]);

  useEffect(() => {
    return () => clearHoverTimers();
  }, [clearHoverTimers]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        closeDropdown();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeDropdown();
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [closeDropdown, open]);

  const identity = worker ? getWorkerDisplayIdentity(worker, workers, t) : null;
  const focusSyncLabel = useWorkerFocusSyncLabel(
    focusSync?.workerId === worker?.workerId ? focusSync : null, identity?.name ?? '',
  );

  if (!worker || !identity) {
    return (
      <span className={cn('text-11 font-medium text-muted-foreground', className)}>
        {t('orca.rolePill.worker')}
      </span>
    );
  }

  const totalWorkerCount = workers.length;
  const runningCount = countRunningWorkers(workers);
  const workerAttention = workers.map((item) =>
    resolveWorkerListAttention(
      item, taskAttention.get(item.sessionId),
      item.workerId === selectedWorkerId || item.focused || item.workerId === worker.workerId,
      attention.has(item.workerId), leadSessionId,
    ),
  );
  const currentAttention = workerAttention[workers.findIndex((item) => item.workerId === worker.workerId)];
  const triggerAttention = (['error', 'awaiting'] as const).find((kind) => workerAttention.includes(kind));

  return (
    <div className="relative" onMouseEnter={handleMouseEnter} onMouseLeave={handleMouseLeave}>
      <WorkerFocusTooltip label={open && menuPlacement?.placeAbove ? null : focusSyncLabel}><button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        className={cn(
          'inline-flex max-w-full items-center gap-1.5 rounded-full border py-0.5 px-2.5',
          'border-[var(--border-default)] text-11 leading-none transition-colors hover:bg-[var(--surface-chip)]',
          open ? 'bg-[var(--surface-chip)]' : 'bg-[var(--surface-elevated)]',
          className,
        )}
        onClick={() => {
          clearHoverTimers();
          setOpenMode((mode) => (mode === 'pinned' ? null : 'pinned'));
        }}
      >
        <WorkerAvatar
          worker={worker}
          isError={currentAttention === 'error'}
          compact
          focusSyncStatus={focusSyncLabel ? focusSync?.status : undefined}
        />
        <WorkerPillName identity={identity} builtinLabel={getBuiltinWorkerPillLabel(worker, workers, t)}
          className="text-[var(--text-primary)]" title={worker.label || undefined} />
        <WorkerAttentionDot kind={triggerAttention} />
        {open ? (
          <ChevronUp size={11} className="text-[var(--text-tertiary)]" />
        ) : (
          <ChevronDown size={11} className="text-[var(--text-tertiary)]" />
        )}
      </button></WorkerFocusTooltip>

      {open && (
        <div
          ref={popoverRef}
          className={cn(
            'absolute left-0 z-dropdown flex w-[360px] flex-col overflow-y-auto overflow-x-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]',
            menuPlacement?.placeAbove ? 'bottom-full mb-1' : 'top-full mt-1',
          )}
          style={{
            boxShadow: 'var(--shadow-menu)',
            maxHeight: menuPlacement?.maxHeight,
            width: menuPlacement?.width,
            left: menuPlacement?.offset,
          }}
        >
          <WorkerMenuHeader total={totalWorkerCount} running={runningCount} compact={(menuPlacement?.width ?? WORKER_MENU_WIDTH) < 240} />

          <WorkerMenuRows
            compact={(menuPlacement?.width ?? WORKER_MENU_WIDTH) < 280}
            workers={workers}
            selectedWorkerId={selectedWorkerId}
            leadSessionId={leadSessionId}
            attention={attention}
            taskAttention={taskAttention}
            onReorder={onReorder}
            sortScope={sortScope}
            onSortStart={() => { clearHoverTimers(); setOpenMode('pinned'); }}
            onSelect={(id) => { onSwitchFocus(id); closeDropdown(); }}
            onArchive={(target) => { closeDropdown(); void requestArchiveWorker(target); }}
            onEdit={onEditWorker && ((id) => { closeDropdown(); onEditWorker(id); })}
          />
        </div>
      )}
    </div>
  );
}

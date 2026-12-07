import { isRunningWorkerStatus } from '../../../shared/orca-worker-status';
import { isRemoteSessionSticky } from '@/lib/makerTransport';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
/**
 * RolePillDropdown — worker pane header 的 role pill + popover dropdown。
 *
 * Trigger pill: ● {role} ({agent} · {model} · {effort}) ▾
 * Popover: WORKERS header + worker rows + Create new worker 行。
 */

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
  type ReactNode,
  type RefObject,
  type WheelEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Copy, Plus, X, EllipsisVertical, Pencil, WifiOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { isForegroundComposerEscapeLayer, registerComposerEscapeLayer } from '@/components/chat/composerEscapeLayers';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Tip } from '@/components/ui/tooltip';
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
import type { WorkerExecutionDevice } from './hooks/workerProjectionStore';
import { orcaAgentLabel } from './lib/orcaAgentDisplay';
import { shouldShowWorkerLabel } from './workerLabel';
import { clearWorkerAttention, useWorkerAttentionSnapshot } from './lib/workerAttentionStore';

/**
 * 插件引擎 Worker 跑在 Lead 所在电脑：Device Link 控制端从那台电脑的引擎目录取图标，
 * 不拿本机同名插件的图标。undefined = Lead 在本机。
 */
const WorkerEngineDeviceContext = createContext<string | undefined>(undefined);

/** 本机错误只跟任务提醒；无法读取本机提醒的 Worker 才用运行态 error。 */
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

/** 只订阅本列表本机任务的子映射：底层以 primitive key 比较，其他任务的广播不会重渲染列表。 */
function useWorkerTaskAttention(workers: readonly WorkerInfo[], leadSessionId?: string) {
  return useOrcaWorkerTaskAttentionKinds(localOrcaWorkerSessionIds(workers, leadSessionId));
}

// Strip provider prefix: 'deepseek/deepseek-v4-pro' → 'deepseek-v4-pro'.
// 通用代理网关返回的 model id 经常带 'provider/model' 形式, UI 里只显末段更清爽.
function simplifyModelName(model: string): string {
  const slash = model.lastIndexOf('/');
  return slash >= 0 ? model.slice(slash + 1) : model;
}

// 各模型档位集合不同,信号条没有稳定含义。已知档才写词表里的短文案,
// 未知值不显示,也不再默默掉回 medium。
const WORKER_EFFORT_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

function workerEffortLabel(t: (key: string) => string, effort: string | null): string | null {
  if (!effort || !WORKER_EFFORT_LEVELS.has(effort)) return null;
  return t(`effortLevels.${effort}`);
}

/** 在另一台电脑运行的 Worker 沿用设备名称及未知设备的回退文案。 */
export function workerDeviceName(
  t: (key: string) => string,
  device: WorkerExecutionDevice,
): string {
  return device.deviceName ?? t('orca.rolePill.unknownDevice');
}

type WorkerProjectLabel = { name: string; path: string };
const pendingProjectLabels = new Map<string, Promise<WorkerProjectLabel | null>>();

function useWorkerProjectLabel(worker: WorkerInfo): WorkerProjectLabel | null {
  const { sessionId, executionDevice } = worker;
  const local = !executionDevice && !isRemoteSessionSticky(sessionId);
  const [project, setProject] = useState<WorkerProjectLabel | null>(null);
  useEffect(() => {
    setProject(null);
    if (!local) return;
    const owner = getDataOwnerGeneration();
    const key = JSON.stringify([owner.dataOwnerId, owner.generation, sessionId]);
    let pending = pendingProjectLabels.get(key);
    if (!pending) {
      const request = window.electronAPI?.localDb?.orcaWorkflows?.projectLabel?.(sessionId);
      if (!request) return;
      pending = request.finally(() => pendingProjectLabels.delete(key));
      pendingProjectLabels.set(key, pending);
    }
    let cancelled = false;
    void pending.then((value) => {
      if (!cancelled && !isRemoteSessionSticky(sessionId) && isDataOwnerGenerationCurrent(owner)) {
        setProject(value);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [local, sessionId]);
  return local ? project : null;
}

function useWorkerMetadata(worker: WorkerInfo) {
  const { t } = useTranslation();
  const project = useWorkerProjectLabel(worker);
  const device = worker.executionDevice;
  const model = device?.reachable === false ? null : simplifyModelName(worker.model);
  const effort = model ? workerEffortLabel(t, worker.effort) : null;
  const location = device ? workerDeviceName(t, device) : project?.name;
  const modelLine = model ? (
    <span><span>{model}</span>{effort && `\u00a0·\u00a0${effort}`}</span>
  ) : null;

  return { location, path: project?.path, modelLine, model, effort };
}

function WorkerMetadata({ worker }: { worker: WorkerInfo }) {
  const { t } = useTranslation();
  const { location, path, modelLine } = useWorkerMetadata(worker);
  return (
    <>
      {location && (
        <WorkerDetailField label={t(worker.executionDevice ? 'orca.rolePill.deviceLabel' : 'orca.workerProject.label')}>
          <span title={path}>{location}</span>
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
  // A provider id belongs to the computer running the Agent, not necessarily
  // the task computer. Use the same routed catalogue key as the composer.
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

// Same source artwork and corner marks as the composer model trigger. Only the
// Worker status changes its colour and breathing; the corner mark wraps the logo
// itself rather than the fixed-width list column.
function WorkerAvatar({
  worker,
  isError = false,
  selected = false,
  listRow = false,
  compact = false,
  statusLabel,
}: {
  worker: WorkerInfo;
  isError?: boolean;
  selected?: boolean;
  listRow?: boolean;
  compact?: boolean;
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
  // Match the model selector's dense artwork in the 24px pills only.
  const markSize = compact ? 12.3 : 13;
  const routeMarkSize = compact ? markSize : 14;
  const hasRemoteMark = Boolean(agentDeviceId || executionDevice);
  const mark = useSelectedSourceIconScheme(compact && selected && agent !== 'acp'
    && (Boolean(provider?.customIcon)
      || (provider?.logoKind ?? resolveProviderLogoKind(providerId ?? '', provider?.routing)) === 'openai-spectrum'));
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
    <ModelIconMark icon={provider ? getModel(provider, worker.model, agent)?.icon : undefined}
      providerId={providerId} name={provider?.name} routing={provider?.routing}
      logoKind={provider?.logoKind} customIcon={provider?.customIcon}
      colorClass="text-current" withMargin={false} dense={compact} />
  ) : null;
  return (
    <>
      <span ref={mark} data-worker-source-mark className={cn(
        'inline-flex shrink-0 items-center justify-center',
        // Catalog artwork has a different ink centre than the legacy VendorIcon.
        // 2× Desktop measurements at both 13px and 12.3px keep the source logo optically aligned; the
        // legacy engine glyph retains its original geometric centring.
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

// All three reminders use the same dot. The Agent icon also marks failures in red.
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

/** Distance for one overflow nudge. Exported for unit tests. */
export function workerTabsScrollStep(clientWidth: number): number {
  return Math.max(80, Math.floor(clientWidth * 0.7));
}

type WorkerListLayout = 'tabs' | 'dropdown';
type DropdownOpenMode = 'transient' | 'pinned' | null;

// Exported for direct unit testing of the default-layout fallback matrix.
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
    // UI preference only; keep the in-memory state if persistence is unavailable.
  }
}

function getWorkerArchiveDisplayName(worker: WorkerInfo): string {
  return shouldShowWorkerLabel(worker.role, worker.label)
    ? `${worker.role} #${worker.label}`
    : worker.role;
}

function useRequestArchiveWorker(onArchiveWorker: (workerId: string) => void) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();

  return useCallback(
    async (target: WorkerInfo) => {
      const displayName = getWorkerArchiveDisplayName(target);
      const ok = await confirm({
        title: t('newChat.collaboration.archiveWorkerConfirmTitleName', {
          name: displayName,
          defaultValue: 'Archive worker {{name}}?',
        }),
        // 在另一台电脑运行的 Worker：任务和文件留在那台，说清楚不会被删。
        description: target.executionDevice
          ? t('orca.rolePill.archiveRemoteWorkerConfirmDesc', {
              device: workerDeviceName(t, target.executionDevice),
            })
          : t('newChat.collaboration.archiveWorkerConfirmDesc', {
              defaultValue:
                'This stops the worker SDK session and hides it from the sidebar. History is kept as archived. There is no restore action in the current UI; create a new worker if you archived it by mistake.',
            }),
        confirmText: t('newChat.collaboration.archiveWorkerConfirmConfirm', {
          defaultValue: 'Archive worker',
        }),
        cancelText: t('newChat.collaboration.archiveWorkerConfirmCancel', {
          defaultValue: 'Cancel',
        }),
      });
      if (ok) onArchiveWorker(target.workerId);
    },
    [confirm, onArchiveWorker, t],
  );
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
}) {
  const roleCounts = countWorkerRoles(workers);

  return (
    <div className="flex shrink-0 flex-col gap-0.5 px-1.5 pb-1.5">
      {workers.map((worker) => {
        const current = worker.workerId === selectedWorkerId || worker.focused;
        const kind = resolveWorkerListAttention(
          worker, taskAttention.get(worker.sessionId), current, attention.has(worker.workerId), leadSessionId,
        );
        return (
          <WorkerMenuRow
            key={worker.workerId}
            worker={worker}
            compact={compact}
            current={current}
            kind={kind}
            label={(roleCounts.get(worker.role) ?? 0) > 1 ? worker.label : null}
            onSelect={onSelect}
            onArchive={onArchive}
            onEdit={onEdit}
          />
        );
      })}
    </div>
  );
}

function WorkerMenuRow({
  worker, compact, current, kind, label, onSelect, onArchive, onEdit,
}: {
  worker: WorkerInfo;
  compact: boolean;
  current: boolean;
  kind?: AttentionKind;
  label: string | null;
  onSelect: (workerId: string) => void;
  onArchive: (worker: WorkerInfo) => void;
  onEdit?: (workerId: string) => void;
}) {
  const { t } = useTranslation();
  const { location, path, modelLine, model, effort } = useWorkerMetadata(worker);
  const offline = worker.executionDevice?.reachable === false;
  const unavailableLabel = offline ? t('orca.rolePill.deviceUnreachable') : null;
  const summary = unavailableLabel ?? (model ? (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1 align-bottom">
      <span data-worker-model-name className="min-w-0 truncate">{model}</span>{' '}
      <WorkerEngineMark worker={worker} />
      {effort && <span className="shrink-0 whitespace-nowrap">{` ${effort}`}</span>}
    </span>
  ) : modelLine);
  const hasMetadata = Boolean(location || summary);
  const locationSeparator = location && summary ? '\u00a0· ' : '';
  const isError = kind === 'error';
  const ariaName = label ? `${worker.role} #${label}` : worker.role;
  const editLabel = t('orca.rolePill.editWorkerAria', { name: ariaName });
  const archiveLabel = t('orca.rolePill.archiveWorkerAria', { name: ariaName });
  // Preserve the allocated suffix when workers share a long identifier prefix.
  const [identifierBase, identifierSuffix = ''] = label?.split(/(-\d+)$/) ?? [];
  const roleRef = useRef<HTMLSpanElement>(null);
  const identifierRef = useRef<HTMLSpanElement>(null);
  const metadataRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const [actionHovered, setActionHovered] = useState(false);
  const actionClearance = onEdit ? 'w-12' : 'w-[22px]';
  // Compact rows share the dot's 12px with the actions, borrowing the rest from the title only.
  const compactActionMargin = onEdit
    ? (kind ? 'group-hover/worker:mr-9 group-focus-within/worker:mr-9' : 'group-hover/worker:mr-12 group-focus-within/worker:mr-12')
    : (kind ? 'group-hover/worker:mr-2.5 group-focus-within/worker:mr-2.5' : 'group-hover/worker:mr-[22px] group-focus-within/worker:mr-[22px]');

  useLayoutEffect(() => {
    const fields = [roleRef.current, identifierRef.current, metadataRef.current, metadataRef.current?.querySelector<HTMLElement>('[data-worker-model-name]')];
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
  }, [worker.role, label, location, model, effort, unavailableLabel]);

  return (
    <div className="group/worker relative">
      <Tip
        text={<div className="max-w-[calc(100vw-32px)] space-y-0.5 [overflow-wrap:anywhere]">
          <div>{worker.role}</div>
          {label && <div>#{label}</div>}
          {hasMetadata && <div>{location}{locationSeparator}{unavailableLabel ?? modelLine}</div>}
          {path && path !== location && <div>{path}</div>}
        </div>}
        controlledOpen={clipped && !actionHovered ? undefined : false}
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
              {worker.role}
            </span>
            {label && (
              <span className="flex min-w-0">
                <span ref={identifierRef} className="truncate" aria-hidden>#{identifierBase}</span>
                {identifierSuffix && <span className="shrink-0" aria-hidden>{identifierSuffix}</span>}
                <span className="sr-only">#{label}</span>
              </span>
            )}
            {hasMetadata && (
              <span ref={metadataRef} className="line-clamp-2 [overflow-wrap:anywhere]">
                {location && <span title={clipped ? undefined : path}>{location}</span>}
                {locationSeparator}
                {offline ? (
                  <span className="text-[var(--warning-fg)]">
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
  /** 未归档、占槽的 Worker 数，仅用于创建上限；标题的运行数另按 status 计算。 */
  activeWorkerCount: number;
  onSwitchFocus: (workerId: string) => void;
  onArchiveWorker: (workerId: string) => void;
  /** 打开「编辑 Worker」表单；undefined 表示当前入口不支持（如远程旧版被控端）。 */
  onEditWorker?: (workerId: string) => void;
  /** false 时,选中的 worker 不会仅因组件挂载/刷新而自动清 attention。 */
  clearAttentionWhenVisible?: boolean;
  className?: string;
}

export interface WorkerListToolbarProps extends RolePillDropdownProps {
  softLimit: number;
  hardLimit: number;
  onOpenCreate: () => void;
  trailingActions?: ReactNode;
  /** 硬上限时 + 按钮跳转协同设置的逃生口；分离侧栏窗口无法导航到设置路由，传 undefined 表示不接线。 */
  onOpenSettings?: () => void;
  /** Device Link 控制端：Lead 所在电脑。插件引擎 Worker 的图标从那台电脑的引擎目录取。 */
  pluginEngineDeviceId?: string;
}

// 菜单经 absolute 定位且未走 portal 渲染，会被最近的 overflow 非 visible 祖先裁剪。
// 找到该裁剪祖先元素（overflow 非 visible 的最近祖先）；找不到返回 null。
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

// Keep the menu in the same scrolling pane. Slide it past the anchor's edge when there is
// space on the other side, and prefer the larger vertical space for the scrollable list.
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
    // Sidebar dragging changes the pane and sometimes the anchor without resizing the window.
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

function useWorkerMenuEscape(menuRef: { current: HTMLDivElement | null }, open: boolean, close: () => void) {
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return;
    let unregister = registerComposerEscapeLayer(menu);
    const onFocusIn = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && menu.contains(event.relatedTarget)) return;
      unregister();
      unregister = registerComposerEscapeLayer(menu);
    };
    menu.addEventListener('focusin', onFocusIn);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (!isForegroundComposerEscapeLayer(menu)) return;
      event.preventDefault();
      close();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      menu.removeEventListener('focusin', onFocusIn);
      unregister();
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuRef, open, close]);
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
  clearAttentionWhenVisible = true,
}: {
  leadSessionId?: string;
  layout: WorkerListLayout;
  onLayoutChange: (layout: WorkerListLayout) => void;
  workers: WorkerInfo[];
  selectedWorkerId: string | null;
  onSwitchFocus: (workerId: string) => void;
  onArchiveWorker: (workerId: string) => void;
  onEditWorker?: (workerId: string) => void;
  clearAttentionWhenVisible?: boolean;
}) {
  const { t } = useTranslation();
  // 与 dropdown (RolePillDropdown) 对齐展开交互：hover 临时展开 (transient)、
  // 点击固定 (pinned)、移出后延迟关闭 —— 两种布局下 ⋮ 的操作体感一致。
  const [openMode, setOpenMode] = useState<DropdownOpenMode>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const attention = useWorkerAttentionSnapshot();
  const taskAttention = useWorkerTaskAttention(workers, leadSessionId);
  const requestArchiveWorker = useRequestArchiveWorker(onArchiveWorker);
  const totalWorkerCount = workers.length;
  const runningCount = countRunningWorkers(workers);
  const open = openMode !== null;
  const menuPlacement = useWorkerMenuPlacement(wrapperRef, open, 'right');

  const clearHoverTimers = useCallback(() => {
    clearTimerRef(hoverOpenTimerRef);
    clearTimerRef(hoverCloseTimerRef);
  }, []);

  const closeMenu = useCallback(() => {
    clearHoverTimers();
    setOpenMode(null);
  }, [clearHoverTimers]);

  useWorkerMenuEscape(menuRef, open, closeMenu);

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
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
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
          ref={menuRef}
          data-worker-dropdown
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
          {/* Header: WORKERS + count */}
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
                onSelect={(id) => { onSwitchFocus(id); closeMenu(); }}
                onArchive={(target) => { closeMenu(); void requestArchiveWorker(target); }}
                onEdit={onEditWorker && ((id) => { closeMenu(); onEditWorker(id); })}
              />

              {/* Separator */}
              <div className="mx-3.5 h-px shrink-0 bg-[var(--border-default)]" />
            </>
          )}

          {/* Layout options */}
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
  // 硬上限时 + 按钮提供「跳转协同设置」逃生口；但分离侧栏窗口无法导航到设置路由
  // （onOpenSettings 未接线），此时退回旧的 disabled 行为，避免呈现一个点了没反应的按钮。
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

function WorkerTab({
  worker,
  selected,
  selectedRef,
  duplicateRole,
  attentionKind,
  open,
  onOpenChange,
  onSelect,
  onArchive,
}: {
  worker: WorkerInfo;
  selected: boolean;
  selectedRef: RefObject<HTMLButtonElement | null>;
  duplicateRole: boolean;
  attentionKind?: AttentionKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: () => void;
  onArchive: () => void;
}) {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const archiveRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const triggerHovered = useRef(false);
  const cardHovered = useRef(false);
  const returningFocus = useRef(false);
  const detailsId = useId();
  const label = duplicateRole || shouldShowWorkerLabel(worker.role, worker.label) ? worker.label : null;
  const archiveLabel = t('orca.rolePill.archiveWorkerAria', { name: getWorkerArchiveDisplayName(worker) });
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

  function closeDetailsOnEscape(event: KeyboardEvent) {
    event.preventDefault();
    if (cardRef.current?.contains(document.activeElement)) {
      returningFocus.current = true;
      triggerRef.current?.focus();
      returningFocus.current = false;
    }
    closeDetails();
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
          <button
            type="button"
            ref={(element) => {
              triggerRef.current = element;
              if (selected) selectedRef.current = element;
            }}
            aria-current={selected ? 'true' : undefined}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            className={cn(
              'inline-flex h-6 max-w-64 items-center gap-1.5 rounded-full border py-0 pl-2 pr-6 text-11 leading-none transition-colors',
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
              const copy = cardRef.current?.querySelector<HTMLButtonElement>('button');
              if (event.key === 'Tab' && !event.shiftKey && copy) {
                event.preventDefault();
                copy.focus();
              }
            }}
            onClick={onSelect}
          >
            <WorkerAvatar
              worker={worker}
              isError={isError}
              selected={selected}
              compact
            />
            <span className={cn('min-w-0 truncate font-medium', selected && 'text-[var(--surface-on-card)]')}>
              {worker.bot?.name ?? worker.role}
            </span>
            <WorkerAttentionDot
              kind={attentionKind}
              className="absolute inset-y-0 right-[3px] w-[18px] group-hover:opacity-0 group-focus-within:opacity-0"
            />
          </button>
          <div className="pointer-events-none absolute inset-y-0 right-[3px] grid w-[18px] place-items-center">
            <Tip text={archiveLabel} contentClassName={WORKER_ACTION_TIP_CLASS}>
              <button
                type="button"
                ref={archiveRef}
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
        onKeyDown={(event) => {
          if (event.key !== 'Tab' || !(event.target instanceof HTMLButtonElement)) return;
          event.preventDefault();
          if (event.shiftKey) triggerRef.current?.focus();
          else {
            archiveRef.current?.focus();
            closeDetails();
          }
        }}
      >
        <div className="flex min-w-0 items-center gap-1.5 text-12 leading-[1.45] text-[var(--text-secondary)]">
          <WorkerAvatar worker={worker} isError={isError && !unreachable} statusLabel={status} />
          <WorkerAttentionDot kind={attentionKind} />
        </div>
        <h2 id={`${detailsId}-role`} className="mt-1.5 text-16 font-medium leading-[1.4] text-[var(--text-primary)] [overflow-wrap:anywhere]">
          {worker.bot?.name ?? worker.role}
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
                    aria-label={copyLabel}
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
  onSwitchFocus,
  onArchiveWorker,
  clearAttentionWhenVisible = true,
}: {
  leadSessionId?: string;
  workers: WorkerInfo[];
  selectedWorkerId: string | null;
  onSwitchFocus: (workerId: string) => void;
  onArchiveWorker: (workerId: string) => void;
  clearAttentionWhenVisible?: boolean;
}) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const focusedTabRef = useRef<HTMLButtonElement | null>(null);
  const [previewWorkerId, setPreviewWorkerId] = useState<string | null>(null);
  const [scrollState, setScrollState] = useState({ left: false, right: false });
  const roleCounts = useMemo(() => countWorkerRoles(workers), [workers]);
  const attention = useWorkerAttentionSnapshot();
  const taskAttention = useWorkerTaskAttention(workers, leadSessionId);
  const reducedMotion = useReducedMotion();
  const requestArchiveWorker = useRequestArchiveWorker(onArchiveWorker);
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
      {/* 箭头放在滚动区域外, 两侧常驻等宽占位: 既不覆盖 tab 点击区, 也避免
          箭头出现/隐藏时改变 scroller 宽度造成边缘状态来回抖动。 到边后按钮只
          禁用不卸载并移出 Tab 顺序; 已持有的焦点不强制转移, 名称与 Tip 改为到边说明。 */}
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
        {workers.map((worker) => {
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
              selected={selected}
              selectedRef={focusedTabRef}
              duplicateRole={(roleCounts.get(worker.role) ?? 0) > 1}
              attentionKind={attentionKind}
              open={previewWorkerId === worker.workerId}
              onOpenChange={(open) => setPreviewWorkerId((current) =>
                open ? worker.workerId : current === worker.workerId ? null : current,
              )}
              onSelect={() => onSwitchFocus(worker.workerId)}
              onArchive={() => void requestArchiveWorker(worker)}
            />
          );
        })}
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
  // Workflow rows can lag behind the actual turn on the execution device.
  // Use the low-frequency activity mirror for the display only, without
  // changing the authoritative Worker records used for creation/archive.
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
  // 有插件引擎 Worker、还没读过 Lead 所在电脑的引擎目录时读一次(同一台电脑共用结果)；
  // 内置 Worker 或本机 Lead 不读。
  const { engines: remoteEngines, read: readRemoteEngines } = useRemotePluginEngines(
    pluginEngineDeviceId && props.workers.some((item) => item.agent === 'acp') ? pluginEngineDeviceId : undefined,
  );
  useEffect(() => {
    if (remoteEngines === null) readRemoteEngines();
  }, [remoteEngines, readRemoteEngines]);
  return (
    <WorkerEngineDeviceContext.Provider value={pluginEngineDeviceId}>
      <WorkerListToolbarContent {...props} workers={displayedWorkers} worker={displayedWorker} />
    </WorkerEngineDeviceContext.Provider>
  );
}

function WorkerListToolbarContent({
  leadSessionId,
  worker,
  workers,
  selectedWorkerId,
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
            leadSessionId={leadSessionId}
            workers={workers}
            selectedWorkerId={selectedWorkerId}
            onSwitchFocus={onSwitchFocus}
            onArchiveWorker={onArchiveWorker}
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
              leadSessionId={leadSessionId}
              worker={worker}
              workers={workers}
              selectedWorkerId={selectedWorkerId}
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
  onSwitchFocus,
  onArchiveWorker,
  onEditWorker,
  clearAttentionWhenVisible = true,
  className,
}: RolePillDropdownProps) {
  const { t } = useTranslation();
  const [openMode, setOpenMode] = useState<DropdownOpenMode>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const attention = useWorkerAttentionSnapshot();
  const taskAttention = useWorkerTaskAttention(workers, leadSessionId);
  const requestArchiveWorker = useRequestArchiveWorker(onArchiveWorker);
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
    clearHoverTimers();
    setOpenMode(null);
  }, [clearHoverTimers]);

  useWorkerMenuEscape(popoverRef, open && Boolean(worker), closeDropdown);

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

  // click outside → close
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
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [closeDropdown, open]);

  if (!worker) {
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
  // The collapsed trigger surfaces urgent attention; completed unread stays on the Worker.
  const triggerAttention = (['error', 'awaiting'] as const).find((kind) => workerAttention.includes(kind));

  return (
    <div className="relative" onMouseEnter={handleMouseEnter} onMouseLeave={handleMouseLeave}>
      {/* ── Trigger: 单 chip [avatar 含 status + role + caret].
            model / effort 不在这里展示 — focused worker 的 model 在输入框那边自然
            可见, dropdown 列表里 worker rows 第二行还展示简化 model + 档位文字
            供切换时对比, 这里只用 role 标识 "当前活跃的 worker". ── */}
      <button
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
        />
        <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">{worker.role}</span>
        <WorkerAttentionDot kind={triggerAttention} />
        {open ? (
          <ChevronUp size={11} className="text-[var(--text-tertiary)]" />
        ) : (
          <ChevronDown size={11} className="text-[var(--text-tertiary)]" />
        )}
      </button>

      {/* ── Popover ── */}
      {open && (
        <div
          ref={popoverRef}
          data-worker-dropdown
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
            onSelect={(id) => { onSwitchFocus(id); closeDropdown(); }}
            onArchive={(target) => { closeDropdown(); void requestArchiveWorker(target); }}
            onEdit={onEditWorker && ((id) => { closeDropdown(); onEditWorker(id); })}
          />
        </div>
      )}
    </div>
  );
}

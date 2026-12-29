import * as Dialog from '@radix-ui/react-dialog';
import { Check, ChevronDown, ChevronRight, ChevronUp, ListTodo, MoreHorizontal, X } from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useSettingsSearchParams } from './settingsSearchContext';
import { Button } from '@/components/ui/button';
import { SelectParts } from '@/components/ui/select';
import { VendorIcon } from '@/components/sidebar/VendorIcon';
import { Tip } from '@/components/ui/tooltip';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { SidebarRightStatusIndicator } from '@/features/cc-agent/sidebar/SidebarRightStatusIndicator';
import { getSessionDisplayTitle } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { formatSidebarTime } from '@/features/cc-agent/lib/formatSidebarTime';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { modelGroupHarnessLabel } from '../../../shared/modelGroupRouteNoteText';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { makerApiFor } from '@/lib/makerTransport';
import { makerChatStore } from '@/lib/makerChatStore';
import { getAgentSwitchWriteSeq, hasPendingAgentSwitchOperation } from '@/lib/agentSwitchCoordinator';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isAgentSwitchResponseFresh } from '@/components/new-chat/agentSwitchConfirmation';
import { OTHER_ROUTE_TASK_SOURCE, providerTaskSummary, type ProviderTaskModel, type ProviderTaskRow, type ProviderTaskStatus, type ProviderTaskUsage } from './providerTaskRows';
import './provider-tasks-in-use.css';

type Summary = ReturnType<typeof providerTaskSummary>;
export type { ProviderTaskUsage } from './providerTaskRows';
const key = 'settings.providers.tasksInUse';

export function ProviderTaskStatusDot({ status }: { status: ProviderTaskStatus }) {
  if (status === 'idle') return null;
  return <span aria-hidden className={`inline-block size-1.5 shrink-0 rounded-full ${status === 'running' ? 'session-status-breathing bg-[var(--warning-accent)]' : status === 'awaiting' ? 'bg-[var(--card-status-awaiting)]' : 'bg-[var(--card-status-error)]'}`} />;
}

function TaskStatusLabel({ summary }: { summary: Summary }) {
  const { t } = useTranslation();
  const atLeast = summary.truncated && summary.status !== 'running';
  const label = atLeast
    ? t(`${key}.count.${summary.status}AtLeast`, { amount: summary.count })
    : t(`${key}.count.${summary.status}`, { count: summary.count });
  return <span className="inline-flex items-center gap-1.5 tabular-nums whitespace-nowrap">
    <ProviderTaskStatusDot status={summary.status} />
    <span key={`${summary.status}:${summary.count}:${atLeast}`} className="provider-task-number">{label}</span>
  </span>;
}

export function ProviderTaskPill({ summary, onClick, routeTotal = false }: { summary: Summary; onClick: () => void; routeTotal?: boolean }) {
  const { t } = useTranslation();
  const tipKey = summary.counts.running ? 'tipRunning' : 'tip';
  const total = summary.truncated ? t(`${key}.count.idleAtLeast`, { amount: summary.total })
    : t(`${key}.count.idle`, { count: summary.total });
  const label = routeTotal ? total : summary.truncated
    ? t(`${key}.${tipKey}AtLeast`, { amount: summary.total, running: summary.counts.running })
    : t(`${key}.${tipKey}`, { count: summary.total, running: summary.counts.running });
  return <Tip text={label} delay={350}>
    <Button data-settings-search-action="Opens the list of tasks using this source or route; changes no setting" size="sm" variant="primary" className="pl-2.5 pr-2 text-11 font-medium [--button-face-bg:var(--settings-btn-secondary-bg)] [--button-face-border:transparent] text-[var(--settings-section-desc)] before:my-[3px]" aria-haspopup="dialog" aria-label={label} onClick={onClick}>
      {routeTotal ? <span className="tabular-nums whitespace-nowrap">{total}</span> : <TaskStatusLabel summary={summary} />}
      <ChevronRight size={10} className="text-[var(--text-tertiary)]" />
    </Button>
  </Tip>;
}

export function ProviderTaskMenuItem({ summary, onClick, separator = true }: { summary: Summary; onClick: () => void; separator?: boolean }) {
  const { t } = useTranslation();
  return <>
    <DropdownMenuItem onSelect={onClick} aria-haspopup="dialog" className="gap-2.5">
      <ListTodo size={18} />
      <span>{t(`${key}.menu`)}</span>
      <span className="ml-auto text-12 text-[var(--cmd-palette-item-meta)]"><TaskStatusLabel summary={summary} /></span>
    </DropdownMenuItem>
    {separator && <DropdownMenuSeparator />}
  </>;
}


export function useProviderTaskHeader(usage?: ProviderTaskUsage, options?: {
  providerName: string; routeScoped?: boolean; sourceGroups?: ReadonlyMap<string, string>;
}) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const show = () => setOpen(true);
  const close = () => {
    const pill = rootRef.current?.querySelector<HTMLElement>('[data-provider-tasks-pill] button');
    returnFocus.current = pill && !pill.closest('[inert]') ? pill
      : rootRef.current?.querySelector<HTMLElement>('[data-provider-tasks-overflow-trigger]') ?? null;
    setOpen(false);
  };
  const hasTasks = !!usage?.summary.total;
  const menuItem = (collapsed: boolean) => collapsed && hasTasks && usage
    ? <ProviderTaskMenuItem summary={usage.summary} onClick={show}/> : null;
  const runningDot = (collapsed: boolean) => collapsed && !!usage?.summary.counts.running
    ? <span data-testid="provider-tasks-overflow-running" className="absolute right-0.5 top-0.5 inline-flex size-1.5 rounded-full ring-2 ring-[var(--settings-theme-card-bg)]"><ProviderTaskStatusDot status="running"/></span> : null;
  const onCloseAutoFocus = (event: Event) => { if (open) event.preventDefault(); };
  return {
    rootRef,
    usageStatus: hasTasks && usage ? <span data-provider-tasks-pill><ProviderTaskPill summary={usage.summary} onClick={show} routeTotal={!!options?.sourceGroups}/></span> : undefined,
    menuItem, runningDot, onCloseAutoFocus,
    overflowOnly: (collapsed: boolean) => collapsed && hasTasks ? <DropdownMenu>
      <DropdownMenuTrigger asChild><Tip text={t('settings.providers.detail.moreActionsAria')}>
        <button type="button" data-provider-tasks-overflow-trigger data-settings-search-action="Opens the menu holding the collapsed task list entry; changes no setting" aria-label={t('settings.providers.detail.moreActionsAria')}
          className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-hover)] text-[var(--text-tertiary)]">
          <MoreHorizontal size={18}/>{runningDot(collapsed)}
        </button>
      </Tip></DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={onCloseAutoFocus}>{usage && <ProviderTaskMenuItem summary={usage.summary} onClick={show} separator={false}/>}</DropdownMenuContent>
    </DropdownMenu> : null,
    dialog: open && usage && options ? <ProviderTasksDialog {...options} rows={usage.rows} summary={usage.summary} onClose={close} returnFocus={returnFocus}/> : null,
  };
}

const BATCH_SIZE = 20;
const ALL_MODELS = 'all';
const modelOptionValue = (model: ProviderTaskModel) => JSON.stringify([model.modelName, Boolean(model.routing)]);

function ProviderTaskRowFrame({ sessionId, readIntent, children }: { sessionId: string; readIntent: boolean; children: ReactNode }) {
  useEffect(() => {
    if (!readIntent || hasPendingAgentSwitchOperation(sessionId) || !window.electronAPI?.maker?.getSessionAgentSwitchIntent) return;
    let cancelled = false;
    const owner = getDataOwnerGeneration();
    const writeSeqAtStart = getAgentSwitchWriteSeq(sessionId);
    const intentRevAtStart = makerChatStore.getAgentSwitchIntentRev(sessionId);
    void makerApiFor(sessionId).getSessionAgentSwitchIntent(sessionId).then(intent => {
      if (isAgentSwitchResponseFresh({
        cancelled: cancelled || !isDataOwnerGenerationCurrent(owner),
        writeSeqAtStart,
        writeSeqNow: getAgentSwitchWriteSeq(sessionId),
        intentRevAtStart,
        intentRevNow: makerChatStore.getAgentSwitchIntentRev(sessionId),
      })) makerChatStore.mirrorAgentSwitchIntent(sessionId, intent);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [sessionId, readIntent]);
  return <div className="provider-task-row relative rounded-lg pl-3 pr-2 hover:bg-[var(--surface-hover)] focus-within:bg-[var(--surface-hover)]">{children}</div>;
}

export function ProviderTaskListRow({ row, fallback, statusText, planned = false, onClose, renderRoutingLabel }: {
  row: Omit<ProviderTaskRow, 'session' | 'filterModel' | 'currentModel'> & Partial<Pick<ProviderTaskRow, 'session' | 'currentModel'>> & { modelName?: string };
  fallback?: { sessionId: string; title: string; model: string };
  statusText?: string;
  planned?: boolean;
  onClose: () => void;
  renderRoutingLabel?: (routeId?: string) => ReactNode;
}) {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const shown = useWindowShown();
    const { session, status, activityAt, agentKind, pluginEngine, nextTurn } = row;
    const id = session?.id ?? fallback!.sessionId;
    const route = session?.runtimeEffective ?? session ?? { model: fallback!.model };
    const modelName = row.currentModel?.modelName ?? row.modelName ?? route.model;
    const project = (session ? sessionTaskProjectIconDirectory(session) : undefined)?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const open = () => void resolveSessionRoute(id, session).then(route => { onClose(); navigate(route); });
    const engineName = pluginEngine?.name ?? modelGroupHarnessLabel(agentKind) ?? t('newChat.pluginEngines.genericName');
    const nextSource = nextTurn?.source;
    const nextSourceName = typeof nextSource === 'string' ? nextSource : nextSource ? providerDisplayName(nextSource, t) : undefined;
    const nextEngineName = nextTurn?.agentKind
      ? nextTurn.engineName ?? modelGroupHarnessLabel(nextTurn.agentKind) ?? t('newChat.pluginEngines.genericName') : undefined;
    const nextModelName = nextTurn?.modelName && localizedModelName(nextTurn.modelName, t);
    const nextTarget = [...new Set([nextModelName, nextSourceName, nextEngineName].filter(Boolean))].join(' · ');
    const disabledSource = !planned && nextTurn?.kind === 'disabledSource';
    const nextTurnText = disabledSource
      ? t(nextTurn.disabledReason === 'model' ? `${key}.nextTurnDisabledModel` : `${key}.nextTurnDisabledSource`)
      : nextTarget ? t(planned ? 'modelGroups.alignment.plannedTarget' : `${key}.nextTurnTarget`, { target: nextTarget }) : undefined;
    return <ProviderTaskRowFrame sessionId={id} readIntent={shown && !!session && !session.remoteHostId}>
      <div className="provider-task-row-main flex min-h-14 items-center gap-2">
        <button type="button" data-settings-search-action="Opens this task; changes no setting" onClick={open} className="flex min-w-0 flex-1 self-stretch items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] after:absolute after:inset-0 after:rounded-lg after:content-['']">
          <span className="flex size-4 shrink-0 items-center justify-center">
            {status !== 'idle' && <SidebarRightStatusIndicator kind={status} isActive={false} />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-14 font-medium leading-[1.43] text-[var(--text-primary)]">{session ? getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'), t) : fallback?.title || t('ccAgent.common.unnamedSession')}</span>
            <span className="block truncate text-12 leading-[1.333] text-[var(--text-tertiary)]">{statusText ?? t(`${key}.status.${status}`)}{!statusText && project ? ` · ${project}` : ''}</span>
          </span>
        </button>
        <div className="flex max-w-[45%] shrink-0 flex-col items-end gap-1 text-12 leading-[1.333] text-[var(--text-secondary)]">
          <div className="flex max-w-full items-center gap-1.5">
            <span className="truncate" title={route.model}>{localizedModelName(modelName, t)}</span>
            {row.currentModel?.routing && renderRoutingLabel?.(row.currentModel.routing.routeId)}
          </div>
          <div className="flex max-w-full items-center gap-2 text-[var(--text-tertiary)]">
            <span className="inline-flex min-w-0 items-center gap-1" title={engineName} data-provider-task-engine={agentKind}>
              <VendorIcon vendor={agentKind} iconDataUrl={pluginEngine?.iconDataUrl} colorClassName="text-[var(--text-tertiary)]" />
              <span className="truncate">{engineName}</span>
            </span>
            <span className="shrink-0">{formatSidebarTime(activityAt, t)}</span>
          </div>
        </div>
      </div>
      {nextTurnText && <div className={`flex flex-wrap items-center gap-1.5 pb-2 pl-[26px] text-12 leading-[1.333] ${disabledSource ? 'text-[var(--warning-fg)]' : 'text-[var(--text-secondary)]'}`} data-provider-task-next-turn={planned ? undefined : nextTurn?.kind} data-provider-task-planned-target={planned || undefined}>
        <span className="min-w-0 break-words">{nextTurnText}</span>
        {nextTurn?.routing && renderRoutingLabel?.(nextTurn.routing.routeId)}
      </div>}
    </ProviderTaskRowFrame>;
  }

export function ProviderTaskListPanel({ title, description, children, controls, footer, onClose, returnFocus, attachScrollNode, scrollFocusRef, contentRef }: {
  title: ReactNode; description: ReactNode; children: ReactNode; controls?: ReactNode; footer: ReactNode;
  onClose: () => void; returnFocus: RefObject<HTMLElement | null>;
  attachScrollNode?: (node: HTMLDivElement | null) => void;
  scrollFocusRef?: RefObject<HTMLDivElement | null>;
  contentRef?: (node: HTMLDivElement | null) => void;
}) {
  const { t } = useTranslation();
  const localScroll = useRef<HTMLDivElement>(null);
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
      <Dialog.Content ref={contentRef} onPointerDownOutside={event => event.preventDefault()} onOpenAutoFocus={event => {
        event.preventDefault();
        (scrollFocusRef?.current ?? localScroll.current)?.focus({ preventScroll: true });
      }} onCloseAutoFocus={event => {
        event.preventDefault();
        returnFocus.current?.focus();
      }} className="provider-task-list-panel modal-panel fixed left-1/2 top-1/2 z-modal-raised flex w-[min(620px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden">
        <div className="provider-task-list-header flex shrink-0 items-start gap-3 px-5 py-4">
          <div className="min-w-0 flex-1">
            <Dialog.Title className="text-15 font-medium leading-[1.333] text-[var(--text-primary)]">{title}</Dialog.Title>
            <Dialog.Description className="mt-1 text-12 leading-[1.333] text-[var(--text-secondary)]">{description}</Dialog.Description>
          </div>
          <Dialog.Close asChild><Button data-settings-search-action="Closes the task list" size="sm" tone="quiet" className="aspect-square px-0" aria-label={t(`${key}.close`)}><X size={14} className="text-[var(--text-tertiary)]" /></Button></Dialog.Close>
        </div>
        {controls && <div className="shrink-0">{controls}</div>}
        <div ref={attachScrollNode ?? localScroll} tabIndex={0} className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-y border-[var(--border-default)] pl-2 outline-none [scrollbar-gutter:stable]" data-provider-task-list-scroll>
          {children}
        </div>
        {footer && <div className="shrink-0">{footer}</div>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function ProviderTasksDialog({ providerName = '', rows, summary, onClose, returnFocus, routeScoped = false, sourceGroups }: {
  providerName?: string; rows: readonly ProviderTaskRow[]; summary: Summary;
  routeScoped?: boolean; sourceGroups?: ReadonlyMap<string, string>; onClose: () => void; returnFocus: RefObject<HTMLElement | null>;
}) {
  const { t, i18n } = useTranslation();
  const shown = useWindowShown();
  const [searchParams, replaceSearchParams] = useSettingsSearchParams();
  const [limit, setLimit] = useState(BATCH_SIZE);
  const [modelFilter, setModelFilter] = useState(ALL_MODELS);
  const [dialogNode, setDialogNode] = useState<HTMLDivElement | null>(null);
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null);
  const scrollFocusRef = useRef<HTMLDivElement | null>(null);
  const attachScrollNode = useCallback((node: HTMLDivElement | null) => {
    scrollFocusRef.current = node;
    setScrollNode(node);
  }, []);
  const [sentinelNode, setSentinelNode] = useState<HTMLDivElement | null>(null);
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const countLabel = (count: number) => `${count.toLocaleString(locale)}${summary.truncated ? '+' : ''}`;
  const options = new Map<string, { value: string; name: string; routed: boolean; count: number }>();
  for (const { filterModel } of rows) {
    const value = modelOptionValue(filterModel);
    const option = options.get(value);
    if (option) option.count++;
    else options.set(value, { value, name: localizedModelName(filterModel.modelName, t), routed: Boolean(filterModel.routing), count: 1 });
  }
  const modelOptions = [...options.values()].sort((a, b) =>
    b.count - a.count || a.name.localeCompare(b.name, locale) || Number(b.routed) - Number(a.routed));
  const selectedModel = modelOptions.length > 1 && modelOptions.find(option => option.value === modelFilter);
  if (modelFilter !== ALL_MODELS && !selectedModel) setModelFilter(ALL_MODELS);
  const matchingRows = selectedModel ? rows.filter(row => modelOptionValue(row.filterModel) === selectedModel.value) : rows;
  const matchingSummary = selectedModel ? providerTaskSummary(matchingRows, summary.truncated) : summary;
  useEffect(() => {
    if (limit >= matchingRows.length || !sentinelNode || !scrollNode || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setLimit(current => current + BATCH_SIZE);
    }, { root: scrollNode });
    observer.observe(sentinelNode);
    return () => observer.disconnect();
  }, [limit, matchingRows.length, scrollNode, sentinelNode]);
  const activeCount = matchingSummary.total - matchingSummary.counts.idle;
  const visible = matchingRows.slice(0, limit);
  const rowsBySource = new Map<string, ProviderTaskRow[]>();
  if (sourceGroups) {
    for (const row of matchingRows) {
      const source = row.routeSourceKey ?? OTHER_ROUTE_TASK_SOURCE;
      const items = rowsBySource.get(source);
      if (items) items.push(row);
      else rowsBySource.set(source, [row]);
    }
  }
  const applyIntentPush = useEffectEvent((sessionId: string, patch: object) => {
    const cancelled = 'agentSwitchIntentCanceled' in patch && patch.agentSwitchIntentCanceled === true;
    if (!cancelled && !('agentSwitchIntent' in patch)) return;
    if (!rows.some(row => row.session.id === sessionId && !row.session.remoteHostId)) return;
    const intent = !cancelled && 'agentSwitchIntent' in patch ? patch.agentSwitchIntent : null;
    makerChatStore.mirrorAgentSwitchIntent(sessionId, intent, { invalidatePendingRead: true });
  });
  useEffect(() => {
    if (!shown) return;
    return window.electronAPI?.localDb?.sessionsPush?.onPatched(({ sessionId, patch }, ownerStamp) => {
      if (isDataOwnerPushCurrent(ownerStamp)) applyIntentPush(sessionId, patch);
    });
  }, [shown]);

  function openBoundRoute(routeId: string) {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'model-groups');
    next.delete('section');
    next.set('route', routeId);
    onClose();
    replaceSearchParams(next);
  }

  function renderRoutingLabel(routeId?: string) {
    const className = 'relative shrink-0 rounded-full bg-[var(--surface-chip)] px-2 py-px text-11 leading-[1.455] text-[var(--text-secondary)]';
    const label = t(`${key}.smartRouting`);
    return routeId
      ? <button type="button" data-settings-search-action="Opens the smart route bound to this task" onClick={() => openBoundRoute(routeId)} className={`${className} hover:bg-[var(--surface-hover)]`}>{label}</button>
      : <span className={className}>{label}</span>;
  }

  const groupHeadingClass = 'sticky top-0 z-10 bg-[var(--confirm-bg)] px-3 py-2 text-12 font-medium text-[var(--text-secondary)]';
  const groupCountClass = 'font-normal tabular-nums text-[var(--text-tertiary)]';

  const renderRow = (row: ProviderTaskRow) => <ProviderTaskListRow key={row.session.id} row={row} onClose={onClose} renderRoutingLabel={renderRoutingLabel} />;

  function group(title: string, count: number, items: readonly ProviderTaskRow[]) {
    if (!items.length) return null;
    return <section className="mt-2 first:mt-0">
      <h3 className={groupHeadingClass}>
        <Trans i18nKey={summary.truncated ? `${title}AtLeast` : title} count={summary.truncated ? undefined : count} values={{ amount: count }} components={{ qty: <span className="font-normal text-[var(--text-tertiary)]" /> }} />
      </h3>
      {items.map(renderRow)}
    </section>;
  }

  function renderSourceGroups(groups: ReadonlyMap<string, string>) {
    let remaining = limit;
    return Array.from(groups, ([source, name]) => {
      const items = rowsBySource.get(source);
      if (!items?.length || remaining <= 0) return null;
      const shownItems = items.slice(0, remaining);
      remaining -= shownItems.length;
      return <section key={source} className="mt-2 first:mt-0" data-route-task-source-group>
        <h3 className={groupHeadingClass}>
          <span>{name}</span>{' '}<span className={groupCountClass}>{countLabel(items.length)}</span>
        </h3>
        {shownItems.map(renderRow)}
      </section>;
    });
  }

  return <ProviderTaskListPanel
    title={t(sourceGroups ? `${key}.routeTotalTitle` : routeScoped ? `${key}.routeTitle` : `${key}.title`, { provider: providerName })}
    description={<span className="flex items-center gap-1 text-[var(--text-tertiary)]">
      {matchingSummary.status !== 'idle' && <><TaskStatusLabel summary={matchingSummary} /><span aria-hidden>·</span></>}
      <span className="tabular-nums">{selectedModel
        ? t(`${key}.modelFilterTotal`, { shown: countLabel(matchingSummary.total), total: countLabel(summary.total) })
        : summary.truncated ? t(`${key}.totalAtLeast`, { amount: summary.total }) : t(`${key}.total`, { count: summary.total })}</span>
    </span>}
    controls={modelOptions.length > 1 && (
      <div className="flex shrink-0 px-5 pb-3 text-12">
        <SelectParts.Root value={selectedModel ? selectedModel.value : ALL_MODELS} onValueChange={value => {
          setModelFilter(value);
          setLimit(BATCH_SIZE);
          if (scrollNode) scrollNode.scrollTop = 0;
        }}>
          <SelectParts.Trigger asChild>
            <Button data-settings-search-action="Filters tasks by model in this dialog without changing settings"
              size="xs" variant="secondary" pressFeedback={false} aria-label={t(`${key}.modelFilter`)}
              title={selectedModel ? selectedModel.name : t(`${key}.modelFilterAll`)}
              className="min-w-0 max-w-full justify-between gap-2 px-2 text-12 font-normal">
              <SelectParts.Value asChild>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{selectedModel ? selectedModel.name : t(`${key}.modelFilterAll`)}</span>
                  {selectedModel && selectedModel.routed && renderRoutingLabel()}
                </span>
              </SelectParts.Value>
              <SelectParts.Icon asChild><ChevronDown size={12} aria-hidden="true" /></SelectParts.Icon>
            </Button>
          </SelectParts.Trigger>
          <SelectParts.Portal>
            <SelectParts.Content align="start" collisionBoundary={dialogNode ?? undefined}
              className="w-max min-w-[var(--radix-select-trigger-width)] max-w-[min(22rem,calc(var(--radix-select-content-available-width)-1.25rem))] border border-[var(--border-default)] bg-[var(--surface-elevated)] text-13 text-[var(--text-primary)]">
              <SelectParts.ScrollUpButton className="flex h-6 items-center justify-center"><ChevronUp size={14} aria-hidden="true" /></SelectParts.ScrollUpButton>
              <SelectParts.Viewport className="max-h-64 min-w-0">
                {[{ value: ALL_MODELS, name: t(`${key}.modelFilterAll`), routed: false, count: undefined }, ...modelOptions].map(option => (
                  <SelectParts.Item key={option.value} value={option.value} title={option.name}
                    className="flex min-h-8 cursor-pointer select-none items-center gap-1.5 rounded-lg py-1 pl-2 pr-6 outline-none">
                    <SelectParts.ItemText asChild><span className="min-w-0 truncate">{option.name}</span></SelectParts.ItemText>
                    {option.routed && renderRoutingLabel()}
                    {option.count !== undefined && <span className="shrink-0 px-0.5 tabular-nums text-[var(--text-tertiary)]">{countLabel(option.count)}</span>}
                    <SelectParts.ItemIndicator className="absolute right-1 flex"><Check size={14} aria-hidden="true" /></SelectParts.ItemIndicator>
                  </SelectParts.Item>
                ))}
              </SelectParts.Viewport>
              <SelectParts.ScrollDownButton className="flex h-6 items-center justify-center"><ChevronDown size={14} aria-hidden="true" /></SelectParts.ScrollDownButton>
            </SelectParts.Content>
          </SelectParts.Portal>
        </SelectParts.Root>
      </div>
    )}
    footer={!sourceGroups && <p className="shrink-0 px-5 py-3.5 text-12 text-[var(--text-tertiary)]">{t(`${key}.hint`)}</p>}
    onClose={onClose}
    returnFocus={returnFocus}
    attachScrollNode={attachScrollNode}
    scrollFocusRef={scrollFocusRef}
    contentRef={setDialogNode}
  >
    {sourceGroups ? renderSourceGroups(sourceGroups) : <>
      {group(`${key}.activeGroup`, activeCount, visible.filter(row => row.status !== 'idle'))}
      {group(`${key}.idleGroup`, matchingSummary.counts.idle, visible.filter(row => row.status === 'idle'))}
    </>}
    {limit < matchingRows.length ? <div ref={setSentinelNode} className="h-1" /> : (summary.truncated || matchingRows.length > BATCH_SIZE) ? <p className="py-3 text-center text-12 text-[var(--text-tertiary)]">{t(summary.truncated ? `${key}.recentShown` : `${key}.allShown`, { count: matchingRows.length })}</p> : null}
  </ProviderTaskListPanel>;
}

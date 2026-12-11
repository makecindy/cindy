import * as Dialog from '@radix-ui/react-dialog';
import { ChevronRight, ListTodo, MoreHorizontal, X } from 'lucide-react';
import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { VendorIcon } from '@/components/sidebar/VendorIcon';
import { Tip } from '@/components/ui/tooltip';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { SidebarRightStatusIndicator } from '@/features/cc-agent/sidebar/SidebarRightStatusIndicator';
import { getSessionDisplayTitle } from '@/features/cc-agent/lib/sessionDisplayTitle';
import { formatSidebarTime } from '@/features/cc-agent/lib/formatSidebarTime';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { displayNameOfStoredModelId } from '@cindy/model-providers';
import { modelGroupHarnessLabel } from '../../../shared/modelGroupRouteNoteText';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { sessionTaskProjectIconDirectory } from '@cindy/maker-shared/worktree-paths';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { makerApiFor } from '@/lib/makerTransport';
import { makerChatStore } from '@/lib/makerChatStore';
import { getAgentSwitchWriteSeq, hasPendingAgentSwitchOperation } from '@/lib/agentSwitchCoordinator';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isAgentSwitchResponseFresh } from '@/components/new-chat/agentSwitchConfirmation';
import { providerTaskSummary, type ProviderTaskRow, type ProviderTaskStatus, type ProviderTaskUsage } from './providerTaskRows';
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

export function ProviderTaskPill({ summary, onClick }: { summary: Summary; onClick: () => void }) {
  const { t } = useTranslation();
  const tipKey = summary.counts.running ? 'tipRunning' : 'tip';
  const label = summary.truncated
    ? t(`${key}.${tipKey}AtLeast`, { amount: summary.total, running: summary.counts.running })
    : t(`${key}.${tipKey}`, { count: summary.total, running: summary.counts.running });
  return <Tip text={label} delay={350}>
    <Button data-settings-search-action="Opens the list of tasks using this provider; changes no setting" size="sm" variant="primary" className="pl-2.5 pr-2 text-11 font-medium [--button-face-bg:var(--settings-btn-secondary-bg)] [--button-face-border:transparent] text-[var(--settings-section-desc)] before:my-[3px]" aria-haspopup="dialog" aria-label={label} onClick={onClick}>
      <TaskStatusLabel summary={summary} />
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
  providerName: string; routeScoped?: boolean;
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
    usageStatus: hasTasks && usage ? <span data-provider-tasks-pill><ProviderTaskPill summary={usage.summary} onClick={show}/></span> : undefined,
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
const modelOptionValue = (name: string) => `model:${name}`;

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

export function ProviderTasksDialog({ providerName = '', rows, summary, onClose, returnFocus, routeScoped = false }: {
  providerName?: string; rows: readonly ProviderTaskRow[]; summary: Summary;
  routeScoped?: boolean; onClose: () => void; returnFocus: RefObject<HTMLElement | null>;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const shown = useWindowShown();
  const [searchParams, setSearchParams] = useSearchParams();
  const [limit, setLimit] = useState(BATCH_SIZE);
  const [modelFilter, setModelFilter] = useState(ALL_MODELS);
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null);
  const scrollFocusRef = useRef<HTMLDivElement | null>(null);
  const attachScrollNode = useCallback((node: HTMLDivElement | null) => {
    scrollFocusRef.current = node;
    setScrollNode(node);
  }, []);
  const [sentinelNode, setSentinelNode] = useState<HTMLDivElement | null>(null);
  const modelCounts = new Map<string, number>();
  for (const row of rows) modelCounts.set(row.filterModelName, (modelCounts.get(row.filterModelName) ?? 0) + 1);
  const modelOptions = [...modelCounts].map(([name, count]) => {
    const model = localizedModelName(name, t);
    return { value: modelOptionValue(name), model, count };
  });
  const selectedModel = modelOptions.length > 1 && modelOptions.find(option => option.value === modelFilter);
  const matchingRows = selectedModel ? rows.filter(row => modelOptionValue(row.filterModelName) === selectedModel.value) : rows;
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
    setSearchParams(next, { replace: true });
  }

  function renderRoutingLabel(routeId?: string) {
    const className = 'relative shrink-0 rounded-full bg-[var(--surface-chip)] px-2 py-px text-11 leading-[1.455] text-[var(--text-secondary)]';
    const label = t(`${key}.smartRouting`);
    return routeId
      ? <button type="button" data-settings-search-action="Opens the smart route bound to this task" onClick={() => openBoundRoute(routeId)} className={`${className} hover:bg-[var(--surface-hover)]`}>{label}</button>
      : <span className={className}>{label}</span>;
  }

  function renderRow(row: ProviderTaskRow) {
    const { session, status, activityAt, agentKind, pluginEngine, nextTurn } = row;
    const binding = session.modelGroupBinding;
    const selection = binding?.pendingSwitch ? undefined : binding?.selection;
    const route = session.runtimeEffective ?? session;
    const modelName = row.modelName ?? displayNameOfStoredModelId(route.model);
    const project = sessionTaskProjectIconDirectory(session)?.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    const open = () => void resolveSessionRoute(session.id, session).then(route => { onClose(); navigate(route); });
    const engineName = pluginEngine?.name ?? modelGroupHarnessLabel(agentKind) ?? t('newChat.pluginEngines.genericName');
    const nextSource = nextTurn?.kind === 'pendingSwitch' ? nextTurn.source : undefined;
    const nextSourceName = typeof nextSource === 'string' ? nextSource : nextSource ? providerDisplayName(nextSource, t) : undefined;
    const nextTurnText = nextTurn ? t(`${key}.nextTurnTarget`, {
      target: [localizedModelName(nextTurn.modelName, t), nextSourceName].filter(Boolean).join(' · '),
    }) : undefined;
    return <ProviderTaskRowFrame key={session.id} sessionId={session.id} readIntent={shown && !session.remoteHostId}>
      <div className="flex min-h-14 items-center gap-2">
        <button type="button" data-settings-search-action="Opens this task; changes no setting" onClick={open} className="flex min-w-0 flex-1 self-stretch items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] after:absolute after:inset-0 after:rounded-lg after:content-['']">
          <span className="flex size-4 shrink-0 items-center justify-center">
            {status !== 'idle' && <SidebarRightStatusIndicator kind={status} isActive={false} />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-14 font-medium leading-[1.43] text-[var(--text-primary)]">{getSessionDisplayTitle(session, t('ccAgent.common.unnamedSession'), t)}</span>
            <span className="block truncate text-12 leading-[1.333] text-[var(--text-tertiary)]">{t(`${key}.status.${status}`)}{project ? ` · ${project}` : ''}</span>
          </span>
        </button>
        <div className="flex max-w-[45%] shrink-0 flex-col items-end gap-1 text-12 leading-[1.333] text-[var(--text-secondary)]">
          <div className="flex max-w-full items-center gap-1.5">
            <span className="truncate" title={route.model}>{localizedModelName(modelName, t)}</span>
            {selection && renderRoutingLabel(selection.deviceId ? undefined : selection.id)}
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
      {nextTurnText && <div className="flex flex-wrap items-center gap-1.5 pb-2 pl-[26px] text-12 leading-[1.333] text-[var(--text-secondary)]" data-provider-task-next-turn={nextTurn?.kind}>
        <span className="min-w-0 break-words">{nextTurnText}</span>
        {nextTurn && nextTurn.kind !== 'pendingSwitch' && renderRoutingLabel(nextTurn.routeId)}
      </div>}
    </ProviderTaskRowFrame>;
  }
  function group(title: string, count: number, items: readonly ProviderTaskRow[]) {
    if (!items.length) return null;
    return <section className="mt-2 first:mt-0">
      <h3 className="sticky top-0 z-10 bg-[var(--confirm-bg)] px-3 py-2 text-12 font-medium text-[var(--text-secondary)]">
        <Trans i18nKey={summary.truncated ? `${title}AtLeast` : title} count={summary.truncated ? undefined : count} values={{ amount: count }} components={{ qty: <span className="font-normal text-[var(--text-tertiary)]" /> }} />
      </h3>
      {items.map(renderRow)}
    </section>;
  }

  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
      <Dialog.Content onPointerDownOutside={event => event.preventDefault()} onOpenAutoFocus={event => {
        event.preventDefault();
        scrollFocusRef.current?.focus({ preventScroll: true });
      }} onCloseAutoFocus={event => {
        event.preventDefault();
        returnFocus.current?.focus();
      }} className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[min(640px,85vh)] w-[min(620px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden">
        <div className="flex shrink-0 items-start gap-3 px-5 py-4">
          <div className="min-w-0 flex-1">
            <Dialog.Title className="text-15 font-medium leading-[1.333] text-[var(--text-primary)]">{t(routeScoped ? `${key}.routeTitle` : `${key}.title`, { provider: providerName })}</Dialog.Title>
            <Dialog.Description className="mt-1 flex items-center gap-1 text-12 leading-[1.333] text-[var(--text-tertiary)]">
              {summary.status !== 'idle' && <><TaskStatusLabel summary={summary} /><span aria-hidden>·</span></>}
              <span>{summary.truncated ? t(`${key}.totalAtLeast`, { amount: summary.total }) : t(`${key}.total`, { count: summary.total })}</span>
            </Dialog.Description>
          </div>
          <Dialog.Close asChild><Button data-settings-search-action="Closes the provider task list" size="sm" tone="quiet" className="aspect-square px-0" aria-label={t(`${key}.close`)}><X size={14} className="text-[var(--text-tertiary)]" /></Button></Dialog.Close>
        </div>
        {modelOptions.length > 1 && (
          <div className="flex shrink-0 items-center gap-2 px-5 pb-3 text-12 text-[var(--text-secondary)]">
            <span className="shrink-0">{t(`${key}.modelFilter`)}</span>
            <Select label={t(`${key}.modelFilter`)} size="inline" truncateOptions className="tabular-nums"
              value={selectedModel ? selectedModel.value : ALL_MODELS}
              options={[
                { value: ALL_MODELS, label: t(`${key}.modelFilterAll`) },
                ...modelOptions.map(({ value, model, count }) => ({
                  value, label: `${model} (${count.toLocaleString(i18n?.resolvedLanguage ?? i18n?.language)}${summary.truncated ? '+' : ''})`,
                })),
              ]}
              onValueChange={value => {
                setModelFilter(value);
                setLimit(BATCH_SIZE);
                if (scrollNode) scrollNode.scrollTop = 0;
              }} />
          </div>
        )}
        <div ref={attachScrollNode} tabIndex={0} className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-y border-[var(--border-default)] pl-2 outline-none [scrollbar-gutter:stable]">
          {group(`${key}.activeGroup`, activeCount, visible.filter(row => row.status !== 'idle'))}
          {group(`${key}.idleGroup`, matchingSummary.counts.idle, visible.filter(row => row.status === 'idle'))}
          {limit < matchingRows.length ? <div ref={setSentinelNode} className="h-1" /> : (summary.truncated || matchingRows.length > BATCH_SIZE) ? <p className="py-3 text-center text-12 text-[var(--text-tertiary)]">{t(summary.truncated ? `${key}.recentShown` : `${key}.allShown`, { count: matchingRows.length })}</p> : null}
        </div>
        <p className="shrink-0 px-5 py-3.5 text-12 text-[var(--text-tertiary)]">{t(`${key}.hint`)}</p>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

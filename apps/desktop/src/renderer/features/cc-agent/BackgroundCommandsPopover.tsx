import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, Clock, Info, PanelRightOpen, Server, SquareTerminal } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import {
  BackgroundCommandStopButton,
  CommandBlock,
  CopyTextButton,
  OutputLinesBlock,
  ServiceUrlChip,
  outputUnavailableMessageKey,
} from '@/components/background-commands/BackgroundCommandParts';
import {
  formatTaskElapsed,
  tailOutputLines,
  useNowTicker,
} from '@/components/chat/AgentTaskLiveDetails';
import { canManageBackgroundTasks } from '@/lib/backgroundTaskStop';
import {
  buildBackgroundCommandEntries,
  findServiceUrl,
  isBackgroundCommandStalled,
  type BackgroundCommandEntry,
} from '@/lib/backgroundCommands';
import { isRemoteSessionSticky } from '@/lib/makerTransport';
import {
  useBackgroundCommandOutputTails,
  type BackgroundCommandOutputSnapshot,
} from '@/hooks/useBackgroundCommandOutputTails';
import type { RunningBashTask } from '@/hooks/useBackgroundBashTasks';
import { useSessionTaskInputs } from '@/hooks/useSessionTaskInputs';
import { openBackgroundTasksTab } from '@/features/right-sidebar/lib/openBackgroundTasksTab';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

const EXPANDED_OUTPUT_LINES = 8;
const LOCAL_POLL_MS = 2_000;
const REMOTE_POLL_MS = 5_000;

export function BackgroundCommandsPopover({
  sessionId,
  tasks,
  children,
}: {
  sessionId: string;
  tasks: readonly RunningBashTask[];
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const hasTasks = tasks.length > 0;
  useEffect(() => {
    if (!hasTasks) setOpen(false);
  }, [hasTasks]);
  const label = t('chat.backgroundCommands.viewTooltip');

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip text={label} side="top" disabled={open}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={label}
            data-background-commands-trigger="true"
            className={cn(
              'group/bgcmd -my-1 -ml-2 flex h-7 min-w-0 items-center gap-1.5 rounded-full pl-2 pr-1.5 text-left transition-colors',
              'hover:bg-[var(--surface-hover)] data-[state=open]:bg-[var(--surface-hover)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            {children}
            <ChevronUp
              size={14}
              aria-hidden="true"
              className={cn(
                'shrink-0 text-[var(--text-tertiary)] opacity-0 transition-opacity',
                'group-hover/bgcmd:opacity-100 group-focus-visible/bgcmd:opacity-100',
                'group-data-[state=open]/bgcmd:rotate-180 group-data-[state=open]/bgcmd:opacity-100',
              )}
            />
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        aria-label={t('chat.backgroundCommands.title')}
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="w-[500px] max-w-[calc(100vw-32px)] overflow-hidden rounded-xl border-[var(--border-default)] bg-[var(--surface-elevated)] p-0 text-[var(--text-primary)]"
      >
        {open && (
          <BackgroundCommandsList sessionId={sessionId} tasks={tasks} onNavigate={() => setOpen(false)} />
        )}
      </PopoverContent>
    </Popover>
  );
}

function BackgroundCommandsList({
  sessionId,
  tasks,
  onNavigate,
}: {
  sessionId: string;
  tasks: readonly RunningBashTask[];
  onNavigate: () => void;
}) {
  const { t } = useTranslation();
  const inputs = useSessionTaskInputs(sessionId, false);
  const remote = isRemoteSessionSticky(sessionId);
  const entries = useMemo(
    () =>
      buildBackgroundCommandEntries({
        tasks,
        taskUpdates: inputs.taskUpdates,
        messages: inputs.messages,
        remote,
      }),
    [tasks, inputs.taskUpdates, inputs.messages, remote],
  );
  const working = entries.filter((entry) => !entry.service);
  const services = entries.filter((entry) => entry.service);
  const taskIds = useMemo(() => entries.map((entry) => entry.taskId), [entries]);
  const outputs = useBackgroundCommandOutputTails(sessionId, taskIds, {
    enabled: true,
    intervalMs: remote ? REMOTE_POLL_MS : LOCAL_POLL_MS,
  });
  const now = useNowTicker(true);
  const single = entries.length === 1 ? entries[0].taskId : null;
  const [expandedId, setExpandedId] = useState<string | null>(single);
  const effectiveExpanded = single ?? expandedId;
  const canStop = canManageBackgroundTasks(sessionId);

  const counts = [
    working.length > 0 ? t('chat.backgroundCommands.workingCount', { count: working.length }) : null,
    services.length > 0 ? t('chat.backgroundCommands.serviceCount', { count: services.length }) : null,
  ].filter((part): part is string => part !== null);
  const footerKey =
    working.length > 0 && services.length > 0
      ? 'chat.backgroundCommands.footerMixed'
      : services.length > 0
        ? 'chat.backgroundCommands.footerService'
        : 'chat.backgroundCommands.footerWork';
  const grouped = working.length > 0 && services.length > 0;

  const renderRow = (entry: BackgroundCommandEntry) => (
    <BackgroundCommandRow
      key={entry.taskId}
      sessionId={sessionId}
      entry={entry}
      snapshot={outputs.get(entry.taskId)}
      now={now}
      remote={remote}
      canStop={canStop}
      expanded={effectiveExpanded === entry.taskId}
      collapsible={single === null}
      onToggle={() => setExpandedId((current) => (current === entry.taskId ? null : entry.taskId))}
    />
  );

  return (
    <div data-background-commands-popover="true" className="flex max-h-[min(520px,70vh)] flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 pl-4 pr-2">
        <span className="text-13 font-semibold leading-[1.54]">{t('chat.backgroundCommands.title')}</span>
        <span className="min-w-0 truncate text-12 tabular-nums text-[var(--text-tertiary)]">
          {counts.join(' · ')}
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => {
            const focusTaskId =
              single && inputs.taskUpdates.get(single)?.taskType === 'local_bash' ? single : undefined;
            const singleEntry = focusTaskId
              ? entries.find((entry) => entry.taskId === focusTaskId)
              : undefined;
            void settleUserSidebarOpen(
              openBackgroundTasksTab(
                sessionId,
                focusTaskId
                  ? {
                      focusTaskId,
                      focusTaskKind: 'bash',
                      ...(singleEntry?.title ? { focusTaskTitle: singleEntry.title } : {}),
                      ...(singleEntry?.command ? { focusTaskCommand: singleEntry.command } : {}),
                    }
                  : undefined,
              ),
            );
            onNavigate();
          }}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          <PanelRightOpen size={14} aria-hidden="true" />
          {t('chat.backgroundCommands.openInPanel')}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
        {grouped ? (
          <>
            <GroupHeader label={t('chat.backgroundCommands.groupWork')} />
            {working.map(renderRow)}
            <GroupHeader label={t('chat.backgroundCommands.groupService')} />
            {services.map(renderRow)}
          </>
        ) : (
          entries.map(renderRow)
        )}
      </div>
      <div className="flex shrink-0 items-start gap-1.5 border-t border-[var(--border-default)] px-4 py-2.5 text-12 leading-[1.333] text-[var(--text-tertiary)]">
        <Info size={13} className="mt-px shrink-0" aria-hidden="true" />
        <span>{t(footerKey)}</span>
      </div>
    </div>
  );
}

function GroupHeader({ label }: { label: string }) {
  return (
    <div className="px-2.5 pb-1 pt-2 text-11 font-medium leading-[1.455] text-[var(--text-tertiary)]">{label}</div>
  );
}

function BackgroundCommandRow({
  sessionId,
  entry,
  snapshot,
  now,
  remote,
  canStop,
  expanded,
  collapsible,
  onToggle,
}: {
  sessionId: string;
  entry: BackgroundCommandEntry;
  snapshot: BackgroundCommandOutputSnapshot | undefined;
  now: number;
  remote: boolean;
  canStop: boolean;
  expanded: boolean;
  collapsible: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const result = snapshot?.result;
  const lines = result?.ok ? tailOutputLines(result.text, EXPANDED_OUTPUT_LINES) : [];
  const lastLine = [...lines].reverse().find((line) => line.trim())?.trim();
  const ageMs =
    snapshot && result?.ok ? result.ageMs + Math.max(0, now - snapshot.receivedAtMs) : undefined;
  const stalled = isBackgroundCommandStalled({ running: true, service: entry.service, ageMs });
  const serviceUrl = useMemo(
    () => (entry.service && result?.ok ? findServiceUrl(tailOutputLines(result.text, 400)) : undefined),
    [entry.service, result],
  );
  const title = entry.title || t('chat.agentTask.provider.shell');
  const elapsed =
    entry.startedAtMs !== undefined
      ? t('chat.agentTask.runningFor', { duration: formatTaskElapsed(Math.max(0, now - entry.startedAtMs), t) })
      : null;
  const KindIcon = entry.service ? Server : SquareTerminal;

  return (
    <div
      data-background-command-row={entry.taskId}
      onClick={collapsible ? onToggle : undefined}
      className={cn(
        'rounded-xl px-2.5 py-2 transition-colors',
        collapsible && 'cursor-pointer hover:bg-[var(--surface-hover-soft)]',
        expanded && 'bg-[var(--surface-hover-soft)]',
      )}
    >
      <div className="flex items-start gap-2.5">
        <span className="relative mt-px inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-secondary)]">
          <KindIcon size={14} aria-hidden="true" />
          {!entry.service && (
            <span
              aria-hidden="true"
              className="absolute -right-0.5 -top-0.5 h-[7px] w-[7px] rounded-full bg-[var(--status-bar-accent)] ring-2 ring-[var(--surface-elevated)]"
            />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-13 leading-[1.54] text-[var(--text-primary)]">{title}</span>
            {serviceUrl && <ServiceUrlChip sessionId={sessionId} url={serviceUrl} onOtherComputer={remote} />}
          </div>
          <div className="mt-px flex min-w-0 items-center gap-1.5 whitespace-nowrap text-12 leading-[1.333] text-[var(--text-tertiary)]">
            {entry.service && <span>{t('chat.backgroundCommands.service')}</span>}
            {entry.service && elapsed && <span aria-hidden="true">·</span>}
            {elapsed && <span className="tabular-nums">{elapsed}</span>}
            {!entry.service && ageMs !== undefined && (
              <>
                {elapsed && <span aria-hidden="true">·</span>}
                {stalled ? (
                  <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                    <Clock size={12} className="text-[var(--warning-fg)]" aria-hidden="true" />
                    <span className="tabular-nums">
                      {t('chat.backgroundCommands.stalled', { time: formatTaskElapsed(ageMs, t) })}
                    </span>
                  </span>
                ) : (
                  <span className="tabular-nums">
                    {t('chat.backgroundCommands.outputAgo', { time: formatTaskElapsed(ageMs, t) })}
                  </span>
                )}
              </>
            )}
          </div>
          {!expanded && lastLine && (
            <div title={lastLine} className="mt-1 truncate font-mono text-11 leading-[1.455] text-[var(--text-secondary)]">
              {lastLine}
            </div>
          )}
        </div>
        <div className="-mt-0.5 flex shrink-0 items-center gap-0.5">
          {canStop && (
            <BackgroundCommandStopButton
              sessionId={sessionId}
              taskId={entry.taskId}
              label={t('chat.backgroundCommands.stop')}
            />
          )}
          {collapsible && (
            <Tip text={t(expanded ? 'chat.backgroundCommands.collapse' : 'chat.backgroundCommands.expand')} side="bottom">
              <button
                type="button"
                aria-expanded={expanded}
                aria-label={t(expanded ? 'chat.backgroundCommands.collapse' : 'chat.backgroundCommands.expand')}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggle();
                }}
                className="inline-flex h-6 w-6 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                {expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
              </button>
            </Tip>
          )}
        </div>
      </div>
      {expanded && (
        <div className="mt-2 flex flex-col gap-1.5 pl-[34px]" onClick={(event) => event.stopPropagation()}>
          {entry.command && (
            <div className="flex items-start gap-1">
              <CommandBlock command={entry.command} className="min-w-0 flex-1" />
              <CopyTextButton text={entry.command} label={t('chat.backgroundCommands.copyCommand')} />
            </div>
          )}
          {result === undefined ? null : result.ok ? (
            <>
              <div className="flex items-center gap-1 text-12 leading-[1.333] text-[var(--text-tertiary)]">
                <span className="min-w-0 flex-1 truncate tabular-nums">
                  {lines.length === 0
                    ? t('chat.agentTask.noOutputYet')
                    : t('chat.agentTask.recentOutput', { time: formatTaskElapsed(ageMs ?? 0, t) })}
                </span>
                {lines.length > 0 && (
                  <CopyTextButton text={lines.join('\n')} label={t('chat.backgroundCommands.copyOutput')} />
                )}
              </div>
              {lines.length > 0 && <OutputLinesBlock lines={lines} />}
            </>
          ) : (
            <p className="text-12 leading-[1.333] text-[var(--text-tertiary)]">
              {t(outputUnavailableMessageKey(result, { remote, running: true }))}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

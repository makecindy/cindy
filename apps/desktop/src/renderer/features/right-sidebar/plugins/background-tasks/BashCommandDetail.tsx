import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  CheckCircle2,
  CircleDashed,
  CircleStop,
  ExternalLink,
  FolderOpen,
  Globe,
  Info,
  Laptop,
  LocateFixed,
  Server,
  SquareTerminal,
  WrapText,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import {
  BackgroundCommandStopButton,
  CommandBlock,
  CopyTextButton,
  outputUnavailableMessageKey,
} from '@/components/background-commands/BackgroundCommandParts';
import { formatTaskElapsed, tailOutputLines, useNowTicker } from '@/components/chat/AgentTaskLiveDetails';
import { formatBytes } from '@/components/chat/formatBytes';
import { canManageBackgroundTasks } from '@/lib/backgroundTaskStop';
import {
  findServiceUrl,
  findToolCallByToolUseId,
  isBackgroundCommandStalled,
  parseBackgroundCommandExitCode,
  resolveBackgroundCommandStartedAtMs,
  resolveBackgroundCommandText,
} from '@/lib/backgroundCommands';
import type { ChatMessage } from '@/lib/makerChatStore';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { useBackgroundCommandOutputTails } from '@/hooks/useBackgroundCommandOutputTails';
import {
  BACKGROUND_TASK_OUTPUT_TAIL_MAX_BYTES,
  type BackgroundTaskOutputTailResult,
} from '../../../../../shared/backgroundTaskOutput';
import { openUrlInSidebarBrowser } from '../../lib/openInSidebarBrowser';
import { requestChatTaskFocus } from './chatTaskFocusIntent';
import type { SessionTaskItem } from './listSessionTasks';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

const DETAIL_OUTPUT_MAX_LINES = 500;
const LOCAL_POLL_MS = 2_000;
const REMOTE_POLL_MS = 5_000;
const FOLLOW_THRESHOLD_PX = 24;

const ICON_BUTTON_CLASS =
  'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

function formatClock(ms: number | undefined): string | undefined {
  if (ms === undefined) return undefined;
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function BashCommandDetail({
  item,
  unconfirmed = false,
  sessionId,
  messages,
  remote,
  deviceName,
  visible,
  onBack,
}: {
  item: SessionTaskItem;
  unconfirmed?: boolean;
  sessionId: string | null;
  messages: readonly ChatMessage[];
  remote: boolean;
  deviceName?: string;
  visible: boolean;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const update = item.update;
  const running = item.status === 'running';
  const service = update?.backgroundCommandKind === 'service';
  const toolCall = useMemo(
    () => findToolCallByToolUseId(messages, item.toolUseId ?? update?.parentToolUseId),
    [messages, item.toolUseId, update?.parentToolUseId],
  );
  const command = resolveBackgroundCommandText(toolCall, update);
  const startedAtMs = resolveBackgroundCommandStartedAtMs(toolCall, update, remote);
  const endedAtMs = running ? undefined : parseTime(update?.updatedAt);
  const exitCode = running ? undefined : parseBackgroundCommandExitCode(update?.summary);
  const taskId = update?.taskId ?? item.taskId;
  const title = item.title || t('chat.agentTask.provider.shell');

  const taskIds = useMemo(() => (taskId ? [taskId] : []), [taskId]);
  const outputs = useBackgroundCommandOutputTails(sessionId, taskIds, {
    enabled: visible && Boolean(sessionId && taskId),
    intervalMs: running ? (remote ? REMOTE_POLL_MS : LOCAL_POLL_MS) : undefined,
  });
  const snapshot = taskId ? outputs.get(taskId) : undefined;
  const result = snapshot?.result;
  const lines = useMemo(
    () => (result?.ok ? tailOutputLines(result.text, DETAIL_OUTPUT_MAX_LINES) : []),
    [result],
  );
  const now = useNowTicker(running && visible);
  const ageMs =
    snapshot && result?.ok ? result.ageMs + Math.max(0, now - snapshot.receivedAtMs) : undefined;
  const stalled = isBackgroundCommandStalled({ running, service, ageMs });
  const serviceUrl = service && running ? findServiceUrl(lines) : undefined;
  const canStop =
    running && item.provider === 'claude-code' && Boolean(taskId) && Boolean(sessionId && canManageBackgroundTasks(sessionId));
  const canLocate = Boolean(sessionId && item.toolCallClientId) && !isSidebarWindow();
  const locate = useCallback(() => {
    if (sessionId && item.toolCallClientId) requestChatTaskFocus(sessionId, item.toolCallClientId);
  }, [sessionId, item.toolCallClientId]);
  const outputFile = update?.outputFile;
  const canReveal = !remote && Boolean(outputFile) && Boolean(window.electronAPI?.showItemInFolder);

  let badge: ReactNode;
  const statusParts: string[] = [];
  if (running) {
    badge = (
      <span className="inline-flex h-[22px] items-center gap-1.5 rounded-full bg-[var(--surface-chip)] px-2 text-12 font-medium text-[var(--text-primary)]">
        <span
          aria-hidden="true"
          className={cn('h-[7px] w-[7px] rounded-full', service ? 'bg-[var(--text-secondary)]' : 'bg-[var(--status-bar-accent)]')}
        />
        {service ? t('rightSidebar.backgroundTasks.serviceRunning') : t('chat.agentTask.status.running')}
      </span>
    );
    if (startedAtMs !== undefined) {
      statusParts.push(t('chat.agentTask.runningFor', { duration: formatTaskElapsed(Math.max(0, now - startedAtMs), t) }));
    }
  } else {
    const failed = item.status === 'failed';
    const StatusIcon = unconfirmed ? CircleDashed : failed ? AlertCircle : item.status === 'stopped' ? CircleStop : CheckCircle2;
    badge = (
      <span
        className={cn(
          'inline-flex h-[22px] items-center gap-1 rounded-full px-2 text-12 font-medium',
          failed
            ? 'bg-[var(--error-bg)] text-[var(--error-fg)]'
            : 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
        )}
      >
        <StatusIcon size={13} aria-hidden="true" />
        {unconfirmed ? t('rightSidebar.backgroundTasks.unconfirmed') : t(`chat.agentTask.status.${item.status}`)}
      </span>
    );
    if (exitCode !== undefined) statusParts.push(t('rightSidebar.backgroundTasks.exitCode', { code: exitCode }));
    if (startedAtMs !== undefined && endedAtMs !== undefined && endedAtMs >= startedAtMs) {
      statusParts.push(t('rightSidebar.backgroundTasks.duration', { duration: formatTaskElapsed(endedAtMs - startedAtMs, t) }));
    }
  }

  const facts: Array<{ label: string; value: ReactNode }> = [
    { label: t('rightSidebar.backgroundTasks.startedAt'), value: formatClock(startedAtMs) ?? '—' },
    running
      ? {
          label: t('rightSidebar.backgroundTasks.lastOutput'),
          value:
            ageMs === undefined ? '—' : stalled ? (
              <span className="inline-flex items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning-fg)]" aria-hidden="true" />
                {t('chat.backgroundCommands.stalled', { time: formatTaskElapsed(ageMs, t) })}
              </span>
            ) : (
              t('rightSidebar.backgroundTasks.ago', { time: formatTaskElapsed(ageMs, t) })
            ),
        }
      : { label: t('rightSidebar.backgroundTasks.endedAt'), value: formatClock(endedAtMs) ?? '—' },
    { label: t('rightSidebar.backgroundTasks.outputSize'), value: result?.ok ? formatBytes(result.size) : '—' },
  ];

  const hint = running
    ? service
      ? t('rightSidebar.backgroundTasks.hintService')
      : t('rightSidebar.backgroundTasks.hintWork')
    : unconfirmed || item.status === 'stopped'
      ? null
      : t('rightSidebar.backgroundTasks.hintEnded');

  return (
    <div data-bash-command-detail={taskId ?? item.key} className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-default)] px-2 py-1.5">
        <Tip text={t('rightSidebar.backgroundTasks.back')} side="bottom">
          <button type="button" onClick={onBack} aria-label={t('rightSidebar.backgroundTasks.back')} className={ICON_BUTTON_CLASS}>
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
        </Tip>
        <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]">
          {service ? <Server size={12} aria-hidden="true" /> : <SquareTerminal size={12} aria-hidden="true" />}
        </span>
        <span className="min-w-0 flex-1 truncate text-13 font-medium leading-[1.54] text-[var(--text-primary)]">{title}</span>
        {canStop && sessionId && taskId ? (
          <BackgroundCommandStopButton
            sessionId={sessionId}
            taskId={taskId}
            label={t('rightSidebar.backgroundTasks.stop')}
            withText
          />
        ) : !running && canLocate ? (
          <Button variant="secondary" size="sm" compact onClick={locate}>
            <LocateFixed size={13} aria-hidden="true" />
            {t('rightSidebar.backgroundTasks.viewInChat')}
          </Button>
        ) : null}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pt-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {badge}
          {statusParts.length > 0 && (
            <span className="text-12 tabular-nums text-[var(--text-tertiary)]">{statusParts.join(' · ')}</span>
          )}
          {remote && deviceName && (
            <span className="ml-auto inline-flex h-5 max-w-full items-center gap-1 rounded-full bg-[var(--surface-chip)] px-1.5 text-11 text-[var(--text-secondary)]">
              <Laptop size={11} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{t('rightSidebar.backgroundTasks.runsOn', { name: deviceName })}</span>
            </span>
          )}
        </div>

        <dl className="grid grid-cols-3 gap-x-4 gap-y-2">
          {facts.map((fact) => (
            <div key={fact.label} className="min-w-0">
              <dt className="text-11 leading-[1.455] text-[var(--text-tertiary)]">{fact.label}</dt>
              <dd className="truncate text-13 leading-[1.385] tabular-nums text-[var(--text-primary)]">{fact.value}</dd>
            </div>
          ))}
        </dl>

        {serviceUrl && sessionId && (
          <div className="flex items-center gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2.5">
            <Globe size={16} className="shrink-0 text-[var(--text-secondary)]" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-12 text-[var(--text-primary)]">{serviceUrl}</div>
              <div className="text-11 leading-[1.455] text-[var(--text-tertiary)]">
                {remote
                  ? t('chat.backgroundCommands.serviceOnOtherComputer')
                  : t('rightSidebar.backgroundTasks.serviceUrlHint')}
              </div>
            </div>
            {!remote && (
              <Button variant="cta" size="sm" compact onClick={() => void settleUserSidebarOpen(openUrlInSidebarBrowser(sessionId, serviceUrl))}>
                <ExternalLink size={12} aria-hidden="true" />
                {t('rightSidebar.backgroundTasks.openInSidebar')}
              </Button>
            )}
          </div>
        )}

        {command && (
          <section>
            <div className="mb-1.5 flex items-center gap-1.5 text-12 leading-[1.333]">
              <span className="font-medium text-[var(--text-secondary)]">{t('rightSidebar.backgroundTasks.command')}</span>
              <span className="flex-1" />
              <CopyTextButton text={command} label={t('chat.backgroundCommands.copyCommand')} />
            </div>
            <CommandBlock command={command} />
          </section>
        )}

        <OutputSection
          hasOutputRecord={Boolean(sessionId && taskId)}
          result={result}
          lines={lines}
          running={running}
          unconfirmed={unconfirmed}
          remote={remote}
          ageMs={ageMs}
          outputFile={canReveal ? outputFile : undefined}
        />
      </div>

      {(hint || (canLocate && running)) && (
        <div className="flex shrink-0 items-center gap-2 px-3.5 pb-3 pt-2.5 text-12 leading-[1.333] text-[var(--text-tertiary)]">
          {hint && (
            <>
              <Info size={13} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0">{hint}</span>
            </>
          )}
          <span className="flex-1" />
          {canLocate && running && (
            <button
              type="button"
              onClick={locate}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-lg px-1.5 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <LocateFixed size={13} aria-hidden="true" />
              {t('rightSidebar.backgroundTasks.locateInChat')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function OutputSection({
  hasOutputRecord,
  result,
  lines,
  running,
  unconfirmed,
  remote,
  ageMs,
  outputFile,
}: {
  hasOutputRecord: boolean;
  result: BackgroundTaskOutputTailResult | undefined;
  lines: readonly string[];
  running: boolean;
  unconfirmed: boolean;
  remote: boolean;
  ageMs: number | undefined;
  outputFile?: string;
}) {
  const { t } = useTranslation();
  const [wrap, setWrap] = useState(false);
  const [following, setFollowing] = useState(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const text = lines.join('\n');

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && following) el.scrollTop = el.scrollHeight;
  }, [text, following, wrap]);
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
    setFollowing(atBottom);
  }, []);
  useEffect(() => {
    if (lines.length === 0) setFollowing(true);
  }, [lines.length]);

  const header = running
    ? ageMs !== undefined
      ? t('rightSidebar.backgroundTasks.outputUpdated', { time: formatTaskElapsed(ageMs, t) })
      : null
    : unconfirmed
      ? null
      : t('rightSidebar.backgroundTasks.finalOutput');

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <div className="mb-1.5 flex items-center gap-1.5 text-12 leading-[1.333]">
        <span className="font-medium text-[var(--text-secondary)]">{t('rightSidebar.backgroundTasks.output')}</span>
        {header && <span className="min-w-0 truncate tabular-nums text-[var(--text-tertiary)]">· {header}</span>}
        <span className="flex-1" />
        {lines.length > 0 && (
          <>
            <Tip text={t('rightSidebar.backgroundTasks.wrap')} side="bottom">
              <button
                type="button"
                aria-label={t('rightSidebar.backgroundTasks.wrap')}
                aria-pressed={wrap}
                onClick={() => setWrap((value) => !value)}
                className={cn(ICON_BUTTON_CLASS, wrap && 'bg-[var(--surface-hover)] text-[var(--text-primary)]')}
              >
                <WrapText size={13} aria-hidden="true" />
              </button>
            </Tip>
            <CopyTextButton text={text} label={t('chat.backgroundCommands.copyOutput')} />
          </>
        )}
        {outputFile && (
          <Tip text={t('rightSidebar.backgroundTasks.revealOutput')} side="bottom">
            <button
              type="button"
              aria-label={t('rightSidebar.backgroundTasks.revealOutput')}
              onClick={() => void window.electronAPI.showItemInFolder({ filePath: outputFile }).catch(() => undefined)}
              className={ICON_BUTTON_CLASS}
            >
              <FolderOpen size={13} aria-hidden="true" />
            </button>
          </Tip>
        )}
      </div>
      <div className="relative flex min-h-[120px] flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-chip)]">
        {result === undefined && hasOutputRecord ? (
          <div role="status" className="px-3 py-3 text-12 text-[var(--text-tertiary)]">{t('ccAgent.common.loading')}</div>
        ) : result?.ok ? (
          lines.length === 0 ? (
            <div className="px-3 py-3 text-12 text-[var(--text-tertiary)]">{t('chat.agentTask.noOutputYet')}</div>
          ) : (
            <div
              ref={scrollRef}
              onScroll={handleScroll}
              data-background-command-full-output="true"
              className="min-h-0 flex-1 overflow-auto px-2.5 py-2"
            >
              {result.truncated && (
                <div className="mb-1.5 border-b border-dashed border-[var(--border-default)] pb-1.5 text-11 leading-[1.455] text-[var(--text-tertiary)]">
                  {t('rightSidebar.backgroundTasks.truncated', {
                    limit: formatBytes(BACKGROUND_TASK_OUTPUT_TAIL_MAX_BYTES),
                    size: formatBytes(result.size),
                  })}
                </div>
              )}
              <pre
                className={cn(
                  'm-0 font-mono text-11 leading-[1.545] text-[var(--text-primary)]',
                  wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre',
                )}
              >
                {text}
              </pre>
            </div>
          )
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 py-6 text-center">
            <div className="text-13 font-medium text-[var(--text-primary)]">
              {t('rightSidebar.backgroundTasks.outputUnavailableTitle')}
            </div>
            <div className="max-w-[280px] text-12 leading-[1.5] text-[var(--text-secondary)]">
              {t(result ? outputUnavailableMessageKey(result, { remote, running }) : 'rightSidebar.backgroundTasks.outputMissingRecord')}
            </div>
          </div>
        )}
        {!following && lines.length > 0 && (
          <Button
            variant="cta"
            size="sm"
            compact
            onClick={() => setFollowing(true)}
            className="absolute bottom-2.5 right-2.5 shadow-[shadow:var(--shadow-menu)]"
          >
            <ArrowDown size={13} aria-hidden="true" />
            {t('rightSidebar.backgroundTasks.jumpToLatest')}
          </Button>
        )}
      </div>
    </section>
  );
}

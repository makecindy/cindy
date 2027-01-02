import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, ExternalLink, Square } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { stopBackgroundTask } from '@/lib/backgroundTaskStop';
import { backgroundTaskStopKey, trackStop, useStopPending } from '@/lib/pendingStops';
import { reportBackgroundTaskStopFailure } from '@/lib/backgroundTaskStopFailure';
import { openUrlInSidebarBrowser } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import type { BackgroundTaskOutputTailResult } from '../../../shared/backgroundTaskOutput';
import { settleUserSidebarOpen } from '@/features/right-sidebar/lib/sidebarTabLimit';

const ICON_BUTTON_CLASS =
  'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-default disabled:opacity-50';

export function CopyTextButton({ text, label }: { text: string; label: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyRequestRef = useRef(0);
  useEffect(() => () => {
    copyRequestRef.current += 1;
    clearTimeout(timerRef.current);
  }, []);
  const handleCopy = useCallback(
    async (event: MouseEvent) => {
      event.stopPropagation();
      const request = ++copyRequestRef.current;
      clearTimeout(timerRef.current);
      setCopied(false);
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        if (request === copyRequestRef.current) toast.error(t('chat.media.copyFailed'));
        return;
      }
      if (request !== copyRequestRef.current) return;
      setCopied(true);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    },
    [text, t],
  );
  const tip = copied ? t('chat.backgroundCommands.copied') : label;
  return (
    <Tip text={tip} side="bottom">
      <button type="button" onClick={handleCopy} aria-label={label} className={ICON_BUTTON_CLASS}>
        {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      </button>
    </Tip>
  );
}

export function BackgroundCommandStopButton({
  sessionId,
  taskId,
  label,
  withText = false,
}: {
  sessionId: string;
  taskId: string;
  label: string;
  withText?: boolean;
}) {
  const { t } = useTranslation();
  const stopKey = backgroundTaskStopKey(sessionId, taskId);
  const stopping = useStopPending(stopKey, true);
  const handleStop = useCallback(
    (event: MouseEvent) => {
      event.stopPropagation();
      void trackStop(stopKey, () => stopBackgroundTask(sessionId, taskId))
        .catch((error: unknown) => reportBackgroundTaskStopFailure(error, t));
    },
    [sessionId, stopKey, taskId, t],
  );
  if (withText) {
    return (
      <Button variant="secondary" size="sm" compact loading={stopping} onClick={handleStop}>
        <Square size={11} aria-hidden="true" />
        {label}
      </Button>
    );
  }
  return (
    <Tip text={stopping ? t('rightSidebar.backgroundTasks.stopping') : label} side="bottom">
      <button
        type="button"
        onClick={handleStop}
        aria-label={label}
        aria-disabled={stopping || undefined}
        className={cn(ICON_BUTTON_CLASS, stopping && 'cursor-default opacity-50')}
      >
        <Square size={11} aria-hidden="true" />
      </button>
    </Tip>
  );
}

function formatHostPort(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return url;
  }
}

export function ServiceUrlChip({
  sessionId,
  url,
  onOtherComputer = false,
}: {
  sessionId: string;
  url: string;
  onOtherComputer?: boolean;
}) {
  const { t } = useTranslation();
  if (onOtherComputer) {
    const note = t('chat.backgroundCommands.serviceOnOtherComputer');
    return (
      <Tip text={note} side="bottom">
        <span
          data-service-url-remote="true"
          className="inline-flex h-5 min-w-0 shrink items-center rounded-full bg-[var(--surface-chip)] px-1.5 font-mono text-11 text-[var(--text-secondary)]"
        >
          <span className="truncate">{formatHostPort(url)}</span>
          <span className="sr-only">{note}</span>
        </span>
      </Tip>
    );
  }
  const label = t('chat.backgroundCommands.openService', { url });
  return (
    <Tip text={label} side="bottom">
      <button
        type="button"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          void settleUserSidebarOpen(openUrlInSidebarBrowser(sessionId, url));
        }}
        className="inline-flex h-5 min-w-0 shrink items-center gap-1 rounded-full bg-[var(--surface-chip)] px-1.5 font-mono text-11 text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span className="truncate">{formatHostPort(url)}</span>
        <ExternalLink size={11} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden="true" />
      </button>
    </Tip>
  );
}

export function CommandBlock({ command, className }: { command: string; className?: string }) {
  return (
    <pre
      data-background-command-text="true"
      className={cn(
        'max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--surface-chip)] px-2 py-1.5 font-mono text-12 leading-[1.333] text-[var(--text-primary)]',
        className,
      )}
    >
      {command}
    </pre>
  );
}

export function OutputLinesBlock({ lines }: { lines: readonly string[] }) {
  return (
    <div
      data-background-command-output="true"
      className="overflow-hidden rounded-lg bg-[var(--surface-chip)] px-2 py-1.5 font-mono text-11 leading-[1.455] text-[var(--text-secondary)]"
    >
      {lines.map((line, index) => (
        <div key={index} title={line} className="min-h-4 truncate whitespace-pre">
          {line}
        </div>
      ))}
    </div>
  );
}

export function outputUnavailableMessageKey(
  result: Extract<BackgroundTaskOutputTailResult, { ok: false }>,
  context: { remote: boolean; running: boolean },
): string {
  if (result.reason === 'not_found') return 'chat.backgroundCommands.outputCleaned';
  if (context.remote) return 'chat.backgroundCommands.outputUnavailableRemote';
  if (!context.running) return 'chat.backgroundCommands.outputUnavailableEnded';
  return 'chat.backgroundCommands.outputUnavailable';
}

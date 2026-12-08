import { useState } from 'react';
import { ChevronDown, Copy, Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import {
  isBotGroupRuntimeFailureCode,
  readBotGroupRuntimeFailureReason,
  type BotGroupExecutionFailureView,
  type BotGroupLocalFailureDiagnostic,
} from '../../../shared/botGroupChat';

const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

function formatLocalDiagnosticText(diagnostic: BotGroupLocalFailureDiagnostic): string {
  const meta = [
    `stage=${diagnostic.stage}`,
    ...(diagnostic.httpStatus !== undefined ? [`http=${diagnostic.httpStatus}`] : []),
    ...(diagnostic.errorCode ? [`code=${diagnostic.errorCode}`] : []),
  ].join(' · ');
  return meta ? `[${meta}]\n${diagnostic.summary}` : diagnostic.summary;
}

export function BotGroupRuntimeFailureNotice({
  name,
  code,
  reason,
  diagnostic,
}: {
  name: string;
  code: unknown;
  reason?: unknown;
  diagnostic?: BotGroupLocalFailureDiagnostic;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  if (!isBotGroupRuntimeFailureCode(code)) return null;
  const publicReason = readBotGroupRuntimeFailureReason(code, reason);
  const detailText = diagnostic ? formatLocalDiagnosticText(diagnostic) : null;

  const handleCopy = async () => {
    if (!detailText || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(detailText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
    }
  };

  return (
    <div className="mx-auto flex max-w-[560px] flex-col items-center gap-1.5">
      <p className="whitespace-pre-line text-center text-13 leading-5 text-[var(--text-primary)]">
        {t(publicReason ? `bots.groupChat.notice.runtimeFailureReason.${publicReason}` : `bots.groupChat.notice.runtimeFailure.${code}`, { name })}
      </p>
      {detailText ? (
        <>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="text-12 leading-[1.333] text-[var(--text-tertiary)] underline-offset-2 hover:text-[var(--text-secondary)] hover:underline"
          >
            {t(expanded ? 'bots.groupChat.notice.runtimeFailureDiagnostic.hide' : 'bots.groupChat.notice.runtimeFailureDiagnostic.show')}
          </button>
          {expanded ? (
            <div className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-secondary)] px-3 py-2 text-left text-12 leading-[1.667] text-[var(--text-secondary)]">
              <pre className="whitespace-pre-wrap break-words font-mono text-11 leading-[1.455] text-[var(--text-primary)]">
                {detailText}
              </pre>
              <div className="mt-1.5 flex justify-end">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="text-11 leading-[1.455] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                >
                  {t(copied ? 'bots.groupChat.notice.runtimeFailureDiagnostic.copied' : 'bots.groupChat.notice.runtimeFailureDiagnostic.copy')}
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function FailureDiagnosticBlock({ diagnostic }: { diagnostic: BotGroupLocalFailureDiagnostic }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const detailText = formatLocalDiagnosticText(diagnostic);
  const handleCopy = async () => {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(detailText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };
  return (
    <div className="mt-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-secondary)] px-2.5 py-2 text-left">
      <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words font-mono text-11 leading-[1.455] text-[var(--text-primary)]">
        {detailText}
      </pre>
      <div className="mt-1.5 flex justify-end">
        <button
          type="button"
          onClick={handleCopy}
          className={cn('inline-flex items-center gap-1 rounded px-1 py-0.5 text-11 leading-[1.455] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]', FOCUS)}
        >
          {copied ? <Check size={11} aria-hidden /> : <Copy size={11} aria-hidden />}
          {t(copied ? 'bots.groupChat.notice.runtimeFailureDiagnostic.copied' : 'bots.groupChat.notice.runtimeFailureDiagnostic.copy')}
        </button>
      </div>
    </div>
  );
}

/**
 * Compact single-line bot-failure note attached beneath its source message (sharing the row with
 * any thread summary). Clicking opens an anchored popover with the full failure message, guidance,
 * and optional local diagnostics. Shown only to relevant viewers (requester / companion owner).
 */
export function BotGroupInlineFailureNote({
  failures,
  align = 'start',
}: {
  failures: readonly BotGroupExecutionFailureView[];
  align?: 'start' | 'end';
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const valid = failures.filter(item => isBotGroupRuntimeFailureCode(item.code));
  if (!valid.length) return null;

  const describe = (entry: BotGroupExecutionFailureView) => {
    const publicReason = readBotGroupRuntimeFailureReason(entry.code, entry.reason);
    const full = t(
      publicReason ? `bots.groupChat.notice.runtimeFailureReason.${publicReason}` : `bots.groupChat.notice.runtimeFailure.${entry.code}`,
      { name: entry.botName },
    );
    return { full, firstLine: full.split('\n')[0] ?? full };
  };

  const single = valid.length === 1 ? valid[0]! : null;
  const summaryLabel = single
    ? describe(single).firstLine
    : t('bots.groupChat.failureHint.inlineMany', {
        names: [...new Set(valid.map(item => item.botName).filter(Boolean))].slice(0, 2).join(t('bots.groupChat.memberSeparator')),
        count: valid.length,
      });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="bot-group-inline-failure"
          aria-expanded={open}
          title={summaryLabel}
          className={cn(
            'inline-flex max-w-full min-w-0 select-none items-center gap-1.5 rounded-md px-1 py-0.5 text-12 leading-4 text-[var(--text-secondary)] transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
            FOCUS,
          )}
        >
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--card-status-error)]" />
          <span className="min-w-0 truncate">{summaryLabel}</span>
          <ChevronDown size={12} aria-hidden className={cn('shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)]', open && 'rotate-180')} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align={align}
        sideOffset={6}
        data-testid="bot-group-inline-failure-popover"
        aria-label={t('bots.groupChat.failureHint.title')}
        className="max-h-[360px] w-[340px] max-w-[calc(100vw-32px)] overflow-y-auto p-3"
      >
        <div className="space-y-3">
          {valid.map((entry) => {
            const { full } = describe(entry);
            return (
              <div key={`${entry.executionId}:${entry.epoch}`} className="border-b border-[var(--border-subtle)] pb-2.5 last:border-b-0 last:pb-0">
                <div className="flex items-center gap-1.5 text-12 font-medium text-[var(--text-primary)]">
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--card-status-error)]" />
                  <span className="min-w-0 truncate">{entry.botName || t('bots.groupChat.failureHint.title')}</span>
                </div>
                <p className="mt-1 whitespace-pre-line break-words text-12 leading-5 text-[var(--text-secondary)]">
                  {full}
                </p>
                {entry.localDiagnostic ? <FailureDiagnosticBlock diagnostic={entry.localDiagnostic} /> : null}
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

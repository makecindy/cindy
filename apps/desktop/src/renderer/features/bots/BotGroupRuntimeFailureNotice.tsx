import { useMemo, useState } from 'react';
import { ChevronDown, Copy, Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import {
  botGroupModelRecoveryTarget,
  isBotGroupRuntimeFailureCode,
  type BotGroupMemberView,
  type BotGroupRuntimeFailureCode,
  readBotGroupRuntimeFailureReason,
  type BotGroupExecutionFailureView,
  type BotGroupLocalFailureDiagnostic,
} from '../../../shared/botGroupChat';
import { splitBotGroupNoticeLines } from './BotGroupCapabilityNotice';

const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

function formatLocalDiagnosticText(diagnostic: BotGroupLocalFailureDiagnostic): string {
  const meta = [
    `stage=${diagnostic.stage}`,
    ...(diagnostic.httpStatus !== undefined ? [`http=${diagnostic.httpStatus}`] : []),
    ...(diagnostic.errorCode ? [`code=${diagnostic.errorCode}`] : []),
  ].join(' · ');
  return meta ? `[${meta}]\n${diagnostic.summary}` : diagnostic.summary;
}

function describeFailure(
  t: ReturnType<typeof useTranslation>['t'],
  code: BotGroupRuntimeFailureCode,
  reason: unknown,
  name: string,
  member?: BotGroupMemberView,
  diagnostic?: BotGroupLocalFailureDiagnostic,
) {
  if (code === 'RUNTIME_ERROR' && member?.isOwned && !member.assistant && member.actorKind === 'bot'
    && diagnostic?.stage === 'dispatch' && !diagnostic.sessionId) {
    if (diagnostic.errorCode === 'BOT_EFFORT_UNSUPPORTED') return t('bots.groupChat.notice.effortRecovery.buddy', { name });
    if (diagnostic.errorCode === 'GROUP_BOT_EFFORT_UNSUPPORTED') return t('bots.groupChat.notice.effortRecovery.group', { name });
  }
  const publicReason = readBotGroupRuntimeFailureReason(code, reason);
  if (publicReason) return t(`bots.groupChat.notice.runtimeFailureReason.${publicReason}`, { name });
  const message = t(`bots.groupChat.notice.runtimeFailure.${code}`, { name });
  if (code !== 'MODEL_UNAVAILABLE') return message;
  return `${message}\n${t(`bots.groupChat.notice.modelUnavailableRecovery.${botGroupModelRecoveryTarget(member)}`)}`;
}

export function BotGroupRuntimeFailureNotice({
  name,
  code,
  reason,
  diagnostic,
  member,
}: {
  name: string;
  member?: BotGroupMemberView;
  code: unknown;
  reason?: unknown;
  diagnostic?: BotGroupLocalFailureDiagnostic;
}) {
  const { t } = useTranslation();
  if (!isBotGroupRuntimeFailureCode(code)) return null;
  const detailText = diagnostic ? formatLocalDiagnosticText(diagnostic) : undefined;
  const { message, description } = splitBotGroupNoticeLines(
    describeFailure(t, code, reason, name, member, diagnostic),
  );

  return (
    <ErrorNotice
      role="alert"
      tone="error"
      data-testid="bot-group-runtime-failure-notice"
      className="mx-auto w-full max-w-[560px]"
      message={message}
      description={description}
      details={detailText}
      detailsCopyable
      detailsShowLabel={t('bots.groupChat.notice.runtimeFailureDiagnostic.show')}
      detailsHideLabel={t('bots.groupChat.notice.runtimeFailureDiagnostic.hide')}
      detailsCopyLabel={t('bots.groupChat.notice.runtimeFailureDiagnostic.copy')}
      detailsCopiedLabel={t('bots.groupChat.notice.runtimeFailureDiagnostic.copied')}
    />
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
    }
  };
  return (
    <div data-testid="bot-group-failure-diagnostic" className="mt-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-2.5 py-2 text-left">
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

export function BotGroupInlineFailureNote({
  failures,
  members,
  align = 'start',
}: {
  members: readonly BotGroupMemberView[];
  failures: readonly BotGroupExecutionFailureView[];
  align?: 'start' | 'end';
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const valid = useMemo(() => failures.filter(item => isBotGroupRuntimeFailureCode(item.code)), [failures]);
  if (!valid.length) return null;

  const describe = (entry: BotGroupExecutionFailureView) => {
    const member = members.find(candidate => candidate.botId === entry.botId);
    const full = describeFailure(t, entry.code, entry.reason, entry.botName, member, entry.localDiagnostic);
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
            'inline-flex max-w-full min-w-0 select-none items-center gap-1.5 rounded-lg px-1 py-0.5 text-12 leading-[1.333] text-[var(--text-secondary)] transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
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
              <div key={`${entry.executionId}:${entry.epoch}`} className="border-b border-[var(--border-default)] pb-2.5 last:border-b-0 last:pb-0">
                <div className="flex items-center gap-1.5 text-12 font-medium text-[var(--text-primary)]">
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--card-status-error)]" />
                  <span className="min-w-0 truncate">{entry.botName || t('bots.groupChat.failureHint.title')}</span>
                </div>
                <p className="mt-1 whitespace-pre-line break-words text-12 leading-[1.667] text-[var(--text-secondary)]">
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

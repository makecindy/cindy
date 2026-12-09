import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown, Copy, Check } from 'lucide-react';
import { groupFailureNoticeReadKey, groupFailureReadKey } from '@cindy/maker-shared/teammate-status';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { acknowledgeGroupFailure } from './botReadState';
import { useTranslation } from 'react-i18next';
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

const FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

function formatLocalDiagnosticText(diagnostic: BotGroupLocalFailureDiagnostic): string {
  const meta = [
    `stage=${diagnostic.stage}`,
    ...(diagnostic.httpStatus !== undefined ? [`http=${diagnostic.httpStatus}`] : []),
    ...(diagnostic.errorCode ? [`code=${diagnostic.errorCode}`] : []),
  ].join(' · ');
  return meta ? `[${meta}]\n${diagnostic.summary}` : diagnostic.summary;
}

interface FailureAckEntry {
  key: string;
  updatedAt: number;
}

function useAcknowledgeVisibleFailures(
  target: RefObject<HTMLElement | null>,
  entries: readonly FailureAckEntry[],
) {
  const signature = entries.map(entry => `${entry.key}@${entry.updatedAt}`).join('|');
  useEffect(() => {
    const element = target.current;
    if (!element || !entries.length || typeof IntersectionObserver === 'undefined') return;
    const owner = getDataOwnerGeneration();
    let visible = false;
    let active = true;
    const reported = new Set<string>();
    const acknowledge = () => {
      if (!active || !visible || element.closest('[aria-hidden="true"], [inert]')
        || document.visibilityState !== 'visible' || !document.hasFocus() || !isDataOwnerGenerationCurrent(owner)) return;
      for (const entry of entries) {
        if (reported.has(entry.key)) continue;
        reported.add(entry.key);
        void acknowledgeGroupFailure(entry.key, entry.updatedAt).then(persisted => {
          if (!persisted) reported.delete(entry.key);
        });
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting && entry.intersectionRatio >= 0.5;
      acknowledge();
    }, { threshold: 0.5 });
    observer.observe(element);
    const modalVisibility = new MutationObserver(acknowledge);
    for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
      modalVisibility.observe(ancestor, { attributes: true, attributeFilter: ['aria-hidden', 'inert'] });
    }
    window.addEventListener('focus', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => {
      active = false;
      observer.disconnect();
      modalVisibility.disconnect();
      window.removeEventListener('focus', acknowledge);
      document.removeEventListener('visibilitychange', acknowledge);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by serialized signature
  }, [target, signature]);
}

function describeFailure(
  t: ReturnType<typeof useTranslation>['t'],
  code: BotGroupRuntimeFailureCode,
  reason: unknown,
  name: string,
  member?: BotGroupMemberView,
) {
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
  groupId,
  noticeId,
  member,
  updatedAt,
}: {
  groupId?: string;
  noticeId?: string;
  updatedAt?: number;
  name: string;
  member?: BotGroupMemberView;
  code: unknown;
  reason?: unknown;
  diagnostic?: BotGroupLocalFailureDiagnostic;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const notice = useRef<HTMLParagraphElement>(null);
  const ackEntries = useMemo<FailureAckEntry[]>(() => {
    const key = groupId && noticeId && groupFailureNoticeReadKey(groupId, noticeId);
    return key && updatedAt ? [{ key, updatedAt }] : [];
  }, [groupId, noticeId, updatedAt]);
  useAcknowledgeVisibleFailures(notice, ackEntries);
  if (!isBotGroupRuntimeFailureCode(code)) return null;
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
      <p ref={notice} className="whitespace-pre-line text-center text-13 leading-5 text-[var(--text-primary)]">
        {describeFailure(t, code, reason, name, member)}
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

export function BotGroupInlineFailureNote({
  groupId,
  sourceCreatedAt,
  failures,
  members,
  align = 'start',
}: {
  groupId?: string;
  sourceCreatedAt?: number;
  members: readonly BotGroupMemberView[];
  failures: readonly BotGroupExecutionFailureView[];
  align?: 'start' | 'end';
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const valid = useMemo(() => failures.filter(item => isBotGroupRuntimeFailureCode(item.code)), [failures]);
  const ackEntries = useMemo<FailureAckEntry[]>(() => {
    if (!groupId) return [];
    return valid.flatMap(entry => {
      const updatedAt = entry.updatedAt ?? sourceCreatedAt;
      if (!updatedAt || !entry.executionId) return [];
      return [{ key: groupFailureReadKey(groupId, entry.executionId, entry.epoch), updatedAt }];
    });
  }, [groupId, sourceCreatedAt, valid]);
  useAcknowledgeVisibleFailures(triggerRef, ackEntries);
  if (!valid.length) return null;

  const describe = (entry: BotGroupExecutionFailureView) => {
    const member = members.find(candidate => candidate.botId === entry.botId);
    const full = describeFailure(t, entry.code, entry.reason, entry.botName, member);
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
          ref={triggerRef}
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
              <div key={`${entry.executionId}:${entry.epoch}`} className="border-b border-[var(--border-subtle)] pb-2.5 last:border-b-0 last:pb-0">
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

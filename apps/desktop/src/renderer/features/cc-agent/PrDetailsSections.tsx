/**
 * PrDetailsSections — PR 详情浮窗（PrSummaryPopoverContent）的明细区：
 *   - 合并冲突；
 *   - Checks：汇总数 + 逐条 CI（失败置顶 → 运行中实时跳秒 → 排队 → 通过 / 跳过；同仓可点外开）。
 *     读不到明细（GitLab、旧主机、共享任务、读取中、超过 300 条或被截断）时退回原有分类汇总；
 *   - Comments：评论总数与未解决讨论数（`13 · 2 未解决` / `13`；总数未知时按旧版只显示未解决数）；
 *   - Approvals：审核结论 + 每位 Reviewer 的最新表态。
 */

import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  CircleX,
  Clock,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  prApprovalState,
  prCheckElapsedMs,
  prCommentSummary,
  type PrApprovalState,
  type PrCheckItem,
  type PrCheckState,
  type PrDetails,
  type PrStatusResult,
} from '@cindy/maker-shared';

import { cn } from '@/lib/utils';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';

type OkStatus = Extract<PrStatusResult, { ok: true }>;

const CHECK_ICON: Readonly<Record<PrCheckState, LucideIcon>> = {
  failed: CircleX,
  running: Clock,
  queued: CircleDashed,
  passed: Check,
  skipped: CircleMinus,
};

const CHECK_ICON_CLASS: Readonly<Record<PrCheckState, string>> = {
  failed: 'text-[var(--error-fg)]',
  running: 'text-[var(--status-bar-accent)]',
  queued: 'text-[var(--text-tertiary)]',
  passed: 'text-[var(--status-success)]',
  skipped: 'text-[var(--text-tertiary)]',
};

const CHECK_LABEL_KEY: Readonly<Record<PrCheckState, string>> = {
  failed: 'ccAgent.gitContext.pr.failed',
  running: 'ccAgent.gitContext.pr.running',
  queued: 'ccAgent.gitContext.pr.queued',
  passed: 'ccAgent.gitContext.pr.passed',
  skipped: 'ccAgent.gitContext.pr.skippedLabel',
};

const APPROVAL_CLASS: Readonly<Record<PrApprovalState, string>> = {
  approved: 'text-[var(--status-success)]',
  changesRequested: 'text-[var(--warning-fg)]',
  reviewRequired: 'text-[var(--text-secondary)]',
};

/** 运行中的 Check 每秒刷新用时；没有运行中的就不起计时器。 */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

function CheckRow({ check, now }: { check: PrCheckItem; now: number }) {
  const { t } = useTranslation();
  const Icon = CHECK_ICON[check.state];
  const label = t(CHECK_LABEL_KEY[check.state]);
  const elapsed = prCheckElapsedMs(check, now);
  const body = (
    <>
      <Icon
        size={12}
        strokeWidth={2}
        role="img"
        aria-label={label}
        className={cn('shrink-0', CHECK_ICON_CLASS[check.state])}
      />
      <span
        className={cn(
          'min-w-0 flex-1 truncate',
          check.state === 'skipped' ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]',
        )}
      >
        {check.name}
      </span>
      {elapsed !== null && (
        <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">
          {formatSessionDuration(elapsed, t)}
        </span>
      )}
    </>
  );
  const rowClass = 'flex h-6 items-center gap-2 rounded-lg px-1.5 text-12';
  return (
    <li data-check-state={check.state}>
      {check.url ? (
        <a
          href={check.url}
          title={check.name}
          onClick={(event) => {
            event.preventDefault();
            void window.electronAPI.openExternal(check.url!);
          }}
          className={cn(
            rowClass,
            'hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          )}
        >
          {body}
        </a>
      ) : (
        <span className={rowClass} title={check.name}>
          {body}
        </span>
      )}
    </li>
  );
}

function ChecksSummary({ checks }: { checks: NonNullable<OkStatus['checks']> }) {
  const { t } = useTranslation();
  const parts = [
    { icon: CircleX, count: checks.failed, label: 'failed' },
    { icon: Clock, count: checks.pending, label: 'pending' },
    { icon: Check, count: checks.passed, label: 'passed' },
    { icon: CircleMinus, count: checks.skipped, label: 'skippedLabel' },
  ].filter(({ count }) => count > 0);
  if (parts.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-12 text-[var(--text-secondary)]">
      {parts.map(({ icon: DetailIcon, count, label }) => (
        <span
          key={label}
          className={cn(
            'inline-flex items-center gap-1 whitespace-nowrap',
            label === 'failed' && 'text-[var(--error-fg)]',
          )}
        >
          <DetailIcon
            size={12}
            aria-hidden="true"
            className={label === 'passed' ? 'text-[var(--status-success)]' : undefined}
          />
          <span className="font-medium tabular-nums">{count}</span>
          <span>{t(`ccAgent.gitContext.pr.${label}`)}</span>
        </span>
      ))}
    </div>
  );
}

export function PrDetailsSections({
  status,
  details,
  conflicts,
  github,
}: {
  status: OkStatus;
  details: PrDetails | null;
  conflicts: boolean;
  /** 审批只对 GitHub PR 有意义；GitLab MR 不显示该行。 */
  github: boolean;
}) {
  const { t } = useTranslation();
  const checks = status.checks ?? null;
  const rows = details?.checks ?? null;
  const now = useNow(rows?.some((check) => check.state === 'running') === true);
  const { total, unresolved } = prCommentSummary(status);
  const hasUnresolved = unresolved !== null && unresolved > 0;
  const showComments = total !== null || hasUnresolved;
  const reviewers = github ? (details?.reviewers ?? null) : null;
  const approval = github ? prApprovalState(status, reviewers) : null;
  const showApprovals = approval !== null || (reviewers?.length ?? 0) > 0;

  if (!conflicts && !showComments && checks === null && !rows?.length && !showApprovals) return null;

  return (
    <div className="mt-3 space-y-3 border-t border-[var(--border-default)] pt-3 text-13">
      {conflicts && (
        <div className="flex items-center justify-between gap-3 whitespace-nowrap">
          <span className="text-[var(--text-primary)]">{t('ccAgent.gitContext.pr.merge')}</span>
          <span className="shrink-0 font-medium text-[var(--warning-fg)]">
            {t('ccAgent.gitContext.pr.conflicts')}
          </span>
        </div>
      )}
      {(checks !== null || !!rows?.length) && (
        <section aria-label={t('ccAgent.gitContext.pr.checks')}>
          <div className="flex items-center justify-between gap-3">
            <span className="text-[var(--text-primary)]">{t('ccAgent.gitContext.pr.checks')}</span>
            <span className="tabular-nums text-[var(--text-secondary)]">
              {t('ccAgent.gitContext.pr.checksTotal', { count: rows?.length || checks?.total })}
            </span>
          </div>
          {rows && rows.length > 0 ? (
            <ul
              data-pr-check-list=""
              className="-mx-1.5 mt-1.5 max-h-[195px] overflow-y-auto overscroll-contain"
            >
              {rows.map((check) => (
                <CheckRow key={check.id} check={check} now={now} />
              ))}
            </ul>
          ) : (
            checks && <ChecksSummary checks={checks} />
          )}
        </section>
      )}
      {showComments && (
        <div className="flex items-center justify-between gap-3" data-pr-comments="">
          <span className="text-[var(--text-primary)]">{t(total === null ? 'ccAgent.gitContext.pr.unresolvedLabel' : 'ccAgent.gitContext.pr.comments')}</span>
          <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">
            {total !== null && <span className="font-medium text-[var(--text-primary)]">{total}</span>}
            {total !== null && hasUnresolved && <span aria-hidden="true"> · </span>}
            {hasUnresolved && (
              <span className="font-medium text-[var(--status-bar-accent)]">
                {total === null ? unresolved : t('ccAgent.gitContext.pr.unresolvedCount', { count: unresolved })}
              </span>
            )}
          </span>
        </div>
      )}
      {showApprovals && (
        <section aria-label={t('ccAgent.gitContext.pr.approvals')}>
          <div className="flex items-center justify-between gap-3">
            <span className="text-[var(--text-primary)]">{t('ccAgent.gitContext.pr.approvals')}</span>
            {approval && (
              <span className={cn('shrink-0 font-medium', APPROVAL_CLASS[approval])}>
                {t(`ccAgent.gitContext.pr.review.${approval}`)}
              </span>
            )}
          </div>
          {reviewers && reviewers.length > 0 && (
            <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-12">
              {reviewers.map((reviewer) => {
                const approved = reviewer.verdict === 'approved';
                const label = t(
                  approved
                    ? 'ccAgent.gitContext.pr.review.approved'
                    : 'ccAgent.gitContext.pr.review.changesRequested',
                );
                const Icon = approved ? CircleCheck : CircleAlert;
                return (
                  <li
                    key={reviewer.login}
                    data-reviewer-verdict={reviewer.verdict}
                    className="inline-flex min-w-0 items-center gap-1"
                    title={label}
                  >
                    <Icon
                      size={12}
                      strokeWidth={2}
                      role="img"
                      aria-label={label}
                      className={cn(
                        'shrink-0',
                        approved ? 'text-[var(--status-success)]' : 'text-[var(--warning-fg)]',
                      )}
                    />
                    <span className="truncate text-[var(--text-primary)]">{reviewer.login}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { MyIssueItem } from '@/../shared/myIssues';
import { cn } from '@/lib/utils';

interface MyIssueListProps {
  items: MyIssueItem[];
}

export function MyIssueList({ items }: MyIssueListProps) {
  return (
    <ul className="flex flex-col">
      {items.map((item) => (
        <MyIssueRow key={item.number} item={item} />
      ))}
    </ul>
  );
}

function MyIssueRow({ item }: { item: MyIssueItem }) {
  const { t, i18n } = useTranslation();

  const statusLabel =
    item.state === 'open'
      ? t('issueTracker.status.open')
      : item.state === 'closed'
        ? t('issueTracker.status.closed')
        : t('issueTracker.mine.statusUnknown');

  const meta = [
    `#${item.number}`,
    statusLabel,
    item.type ? t(`issueTracker.type.${item.type}`) : null,
    ...item.sources.map((source) =>
      source === 'cindy-tool'
        ? t('issueTracker.mine.sourceCindy')
        : t('issueTracker.mine.sourceGithub'),
    ),
    formatDate(item.createdAt, i18n.language),
    item.commentCount !== null && item.commentCount > 0
      ? t('issueTracker.mine.commentCount', { count: item.commentCount })
      : null,
  ].filter((part): part is string => !!part);

  return (
    <li>
      <button
        type="button"
        onClick={() => window.electronAPI.openExternal(item.url)}
        title={t('issueTracker.mine.openOnGithub')}
        className={cn(
          'group flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left',
          'transition-colors hover:bg-sidebar-item-hover',
        )}
      >
        <StatusDot state={item.state} />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span
            className={cn(
              'truncate text-13 text-foreground',
              item.state === 'closed' && 'text-sidebar-muted',
            )}
          >
            {item.title}
          </span>
          <span className="truncate text-11 text-sidebar-muted">{meta.join(' · ')}</span>
        </span>
        <ExternalLink
          size={13}
          className="mt-0.5 shrink-0 text-sidebar-muted opacity-0 transition-opacity group-hover:opacity-100"
          aria-hidden
        />
      </button>
    </li>
  );
}

function StatusDot({ state }: { state: MyIssueItem['state'] }) {
  return (
    <span
      aria-hidden
      className={cn(
        'mt-1.5 size-2 shrink-0 rounded-full',
        state === 'open' && 'bg-foreground',
        state === 'closed' && 'border border-sidebar-muted',
        state === 'unknown' && 'border border-dashed border-sidebar-muted',
      )}
    />
  );
}

function formatDate(iso: string, locale: string): string | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const date = new Date(ms);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

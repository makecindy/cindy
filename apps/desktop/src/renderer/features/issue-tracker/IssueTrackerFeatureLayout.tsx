import { Button } from '@/components/ui/button';
import { GithubConnectButton } from '@/features/cc-agent/GithubConnectButton';

import { useCallback } from 'react';
import { Bug, ExternalLink, RefreshCw } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import type { MyIssuesResult } from '@/../shared/myIssues';
import { cn } from '@/lib/utils';
import { useIsContentHeaderHidden } from '@/components/layout/ContentHeader';
import { InvisibleWindowDragStrip, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { useRegisterCCAgentSidebar } from '@/features/cc-agent/useRegisterCCAgentSidebar';

import { MyIssueList } from './MyIssueList';
import { useMyIssues } from './hooks/useMyIssues';
import { canTrustEmptyList, selectMyIssuesNotices } from './lib/myIssuesNotices';
import { prefillIssueCommandDraft } from './lib/startIssueChat';

const GITHUB_ISSUES_URL = 'https://github.com/makecindy/cindy/issues';

export function IssueTrackerFeatureLayout() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const isContentHeaderHidden = useIsContentHeaderHidden();
  useRegisterCCAgentSidebar();
  const { data, hasFreshData, loading, refreshing, error, refresh } = useMyIssues();

  const items = data?.items ?? [];
  const hasItems = items.length > 0;

  const startIssueChat = useCallback(() => {
    const state = prefillIssueCommandDraft();
    navigate('/cc-agent/new', { state });
  }, [navigate]);

  return (
    <div className="relative flex h-full w-full flex-col bg-content-area">
      {isContentHeaderHidden && <InvisibleWindowDragStrip />}

      <header className="flex shrink-0 items-center gap-3 px-6 pb-3 pt-8">
        <h1 className="text-15 font-medium text-foreground">{t('issueTracker.list.header')}</h1>
        {data ? <ViewerLine data={data} /> : null}
        <div className="flex-1" />
        <div className="relative z-page-float flex shrink-0 items-center gap-3" style={WINDOW_NO_DRAG_STYLE}>
          <GithubConnectButton visible={!loading && !data?.githubEnhancement} />
          <button
            type="button"
            onClick={refresh}
            disabled={loading || refreshing}
            title={t('issueTracker.mine.refresh')}
            aria-label={t('issueTracker.mine.refresh')}
            className={cn(
              'flex size-7 items-center justify-center rounded-full text-sidebar-muted',
              'transition-colors hover:bg-sidebar-item-hover hover:text-foreground',
              'disabled:pointer-events-none disabled:opacity-50',
            )}
          >
            <span className={cn('inline-flex', (loading || refreshing) && 'animate-spinner')}>
              <RefreshCw size={14} />
            </span>
          </button>
        </div>
      </header>

      {hasItems ? <SubmitHintBar onStartIssueChat={startIssueChat} /> : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-6 pt-2">
        {error && !hasItems ? (
          <LoadFailed onRetry={refresh} busy={refreshing} />
        ) : hasItems ? (
          <>
            {error ? <RefreshFailedNotice onRetry={refresh} busy={refreshing} /> : null}
            <Notices data={data} />
            <MyIssueList items={items} />
          </>
        ) : (
          <>
            <Notices data={data} />
            <EmptyGuide onStartIssueChat={startIssueChat} data={data} hasFreshData={hasFreshData} />
          </>
        )}
      </div>
    </div>
  );
}

function IssueCommandButton({ onClick, size = 'sm' }: { onClick: () => void; size?: 'sm' | 'lg' }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onClick}
      title={t('issueTracker.mine.startIssueChat')}
      aria-label={t('issueTracker.mine.startIssueChat')}
      className={cn(
        'rounded-full bg-sidebar-item-hover font-mono text-foreground',
        'transition-colors hover:bg-sidebar-item-active',
        size === 'lg' ? 'px-1.5 py-0.5' : 'px-1 py-0.5',
      )}
    >
      /issue
    </button>
  );
}

function ViewerLine({ data }: { data: MyIssuesResult }) {
  const { t } = useTranslation();
  if (!data.githubEnhancement) return null;
  return (
    <span className="truncate text-12 text-sidebar-muted">
      {t('issueTracker.mine.viewerGithub', { login: data.githubEnhancement.login })}
    </span>
  );
}

function Notices({ data }: { data: MyIssuesResult | null }) {
  const { t } = useTranslation();
  if (!data) return null;
  const notices = selectMyIssuesNotices(data);
  if (notices.length === 0) return null;
  return (
    <div className="mb-2 flex flex-col gap-1.5 rounded-xl bg-sidebar-item-hover px-3 py-2">
      {notices.map((key) => (
        <p key={key} className="text-11 leading-relaxed text-sidebar-muted">
          {t(key)}
        </p>
      ))}
    </div>
  );
}

function RefreshFailedNotice({ onRetry, busy }: { onRetry: () => void; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-sidebar-item-hover px-3 py-2">
      <p className="text-11 text-sidebar-muted">{t('issueTracker.list.loadFailed')}</p>
      <button
        type="button"
        onClick={onRetry}
        disabled={busy}
        className={cn(
          'text-11 text-sidebar-muted underline-offset-2',
          'hover:text-foreground hover:underline',
          'disabled:pointer-events-none disabled:opacity-50',
        )}
      >
        {t('issueTracker.list.retry')}
      </button>
    </div>
  );
}

function LoadFailed({ onRetry, busy }: { onRetry: () => void; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-start gap-2 px-3 py-2">
      <p className="text-13 text-foreground">{t('issueTracker.list.loadFailed')}</p>
      <button
        type="button"
        onClick={onRetry}
        disabled={busy}
        className={cn(
          'text-12 text-sidebar-muted underline-offset-2',
          'hover:text-foreground hover:underline',
          'disabled:pointer-events-none disabled:opacity-50',
        )}
      >
        {t('issueTracker.list.retry')}
      </button>
    </div>
  );
}

function SubmitHintBar({ onStartIssueChat }: { onStartIssueChat: () => void }) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        'flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1',
        'border-b border-border px-6 pb-2',
      )}
    >
      <p className="text-11 leading-relaxed text-sidebar-muted">
        {t('issueAgent.redirect.descriptionBefore')}
        <IssueCommandButton onClick={onStartIssueChat} />
        {t('issueAgent.redirect.descriptionAfter')}
      </p>
      <button
        type="button"
        onClick={() => window.electronAPI.openExternal(GITHUB_ISSUES_URL)}
        className={cn(
          'inline-flex items-center gap-1 text-11 text-sidebar-muted',
          'underline-offset-2 transition-colors hover:text-foreground hover:underline',
        )}
      >
        {t('issueAgent.redirect.cta')}
        <ExternalLink size={11} />
      </button>
    </div>
  );
}

function EmptyGuide({
  onStartIssueChat,
  data,
  hasFreshData,
}: {
  onStartIssueChat: () => void;
  data: MyIssuesResult | null;
  hasFreshData: boolean;
}) {
  const { t } = useTranslation();
  const trustable = hasFreshData && data ? canTrustEmptyList(data) : false;
  return (
    <div className="flex flex-col items-center gap-4 px-8 py-16 text-center">
      <div className="flex size-16 items-center justify-center rounded-full bg-sidebar-item-hover">
        <Bug size={28} className="text-sidebar-muted" strokeWidth={1.5} />
      </div>

      {hasFreshData ? (
        <h2 className="text-lg font-medium text-foreground">
          {t(trustable ? 'issueTracker.mine.emptyTitle' : 'issueTracker.mine.emptyTitleUnverified')}
        </h2>
      ) : null}

      <p className="max-w-md text-sm text-sidebar-muted">
        {t('issueAgent.redirect.descriptionBefore')}
        <IssueCommandButton onClick={onStartIssueChat} size="lg" />
        {t('issueAgent.redirect.descriptionAfter')}
      </p>

      <Button
        variant="cta"
        size="lg"
        type="button"
        onClick={() => window.electronAPI.openExternal(GITHUB_ISSUES_URL)}
        className="mt-2"
      >
        {t('issueAgent.redirect.cta')}
        <ExternalLink size={14} />
      </Button>
    </div>
  );
}

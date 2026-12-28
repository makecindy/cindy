import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, RefreshCw } from 'lucide-react';

import { cn } from '@/lib/utils';
import { usePluginEngines } from '@/hooks/usePluginEngines';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { formatSidebarTime, formatSidebarTimeAbsolute } from '@/features/cc-agent/lib/formatSidebarTime';
import { offersOriginalSessions, type PluginEngineView } from '../../../shared/pluginEngines';
import { sessionImportSettings } from './SessionImportSection.settings-search';
import type { OriginalSession, OriginalSessionList, OriginalSessionOpening } from '../../../shared/sessionImport';

const PAGE_SIZE = 50;

type Issue = Pick<OriginalSessionList, 'issue' | 'detail'>;

function IssueText({ issue, detail }: Issue) {
  const { t } = useTranslation();
  if (!issue) return null;
  return (
    <p role="alert" className="py-2 pl-10 pr-4 text-12 leading-[1.5] text-[var(--error-fg)] [overflow-wrap:anywhere]">
      {t(`settings.sessionImport.original.issue.${issue}`)}
      {detail && <span className="block text-[var(--text-secondary)] select-text">{detail}</span>}
    </p>
  );
}

function EngineSessions({ engine, cwd, onOpenTask }: {
  engine: PluginEngineView;
  cwd: string | null;
  onOpenTask: (taskId: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [list, setList] = useState<OriginalSessionList | null>(null);
  const [shown, setShown] = useState(PAGE_SIZE);
  const [confirming, setConfirming] = useState<OriginalSession | null>(null);
  const [opening, setOpening] = useState(false);
  const [openIssue, setOpenIssue] = useState<Issue | null>(null);
  const loadingRef = useRef(false);

  const load = async () => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setOpenIssue(null);
    try {
      const next = await window.electronAPI.localDb.sessionImport.listOriginal({
        providerId: engine.providerId, ...(cwd ? { cwd } : {}),
      });
      setList(previous => (next.issue && previous ? { ...previous, issue: next.issue, detail: next.detail } : next));
    } catch {
      setList(previous => ({
        ...(previous ?? { listable: false, canContinue: false, sessions: [], truncated: false }), issue: 'failed', detail: null,
      }));
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  };

  const toggle = () => {
    if (!open && !list) void load();
    setOpen(!open);
  };

  const openOriginal = async (session: OriginalSession) => {
    setOpening(true);
    setOpenIssue(null);
    let result: OriginalSessionOpening;
    try {
      result = await window.electronAPI.localDb.sessionImport.openOriginal({ providerId: engine.providerId, id: session.id });
    } catch {
      result = { taskId: null, history: null, issue: 'failed', detail: null };
    }
    setOpening(false);
    setConfirming(null);
    if (result.taskId) onOpenTask(result.taskId);
    else setOpenIssue(result);
  };

  const hint = !list || list.issue ? null
    : !list.listable ? t('settings.sessionImport.original.notListable')
      : list.sessions.length === 0 ? t('settings.sessionImport.original.empty')
        : !list.canContinue ? t('settings.sessionImport.original.cannotContinue')
          : list.truncated ? t('settings.sessionImport.original.truncated') : null;
  const remaining = list ? list.sessions.length - shown : 0;

  return (
    <div className="border-t border-[var(--settings-input-border)]">
      <div className="flex h-11 items-center pr-3 transition-colors duration-[var(--motion-fast)] hover:bg-[var(--settings-menu-bg-hover)]">
        <button
          type="button"
          data-settings-search-action="Expand a plugin engine to list the sessions it already has"
          aria-expanded={open}
          onClick={toggle}
          className="flex h-full min-w-0 flex-1 items-center gap-2.5 px-4 text-left select-none"
        >
          <ChevronRight
            size={14}
            aria-hidden
            className={cn('shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)] ease-[var(--motion-ease-move)]', open && 'rotate-90')}
          />
          <PluginEngineIcon size={16} iconDataUrl={engine.iconDataUrl} />
          <span className="truncate text-13 font-medium leading-[1.38] text-[var(--text-primary)]">{engine.name}</span>
        </button>
        {open && (loading ? (
          <span role="status" className="inline-flex items-center gap-2 pr-1 text-12 text-[var(--text-tertiary)]">
            <Spinner size={14} />
            {t('settings.sessionImport.original.loading')}
          </span>
        ) : (
          <Tip text={t('settings.sessionImport.original.refresh')}>
            <Button
              variant="secondary" size="sm" type="button" compact className="w-7 px-0"
              data-settings-search-action="Read this plugin engine's session list again"
              aria-label={t('settings.sessionImport.original.refresh')}
              onClick={() => void load()}
            >
              <RefreshCw size={14} />
            </Button>
          </Tip>
        ))}
      </div>
      <Collapse open={open}>
        {list && <IssueText issue={list.issue} detail={list.detail} />}
        {openIssue && <IssueText issue={openIssue.issue} detail={openIssue.detail} />}
        {hint && <p className="py-2 pl-10 pr-4 text-12 leading-[1.5] text-[var(--text-secondary)]">{hint}</p>}
        {list?.sessions.slice(0, shown).map((session) => {
          const updated = session.updatedAt ? new Date(session.updatedAt).toISOString() : undefined;
          const title = session.title ?? t('settings.sessionImport.untitled');
          return (
            <div key={session.id} className="flex min-h-11 items-center gap-3 py-1.5 pl-10 pr-3">
              <div className="min-w-0 flex-1">
                <div title={title} className="truncate text-13 leading-[1.38] text-[var(--text-primary)]">{title}</div>
                <div title={session.cwd} className="truncate text-12 leading-[1.33] text-[var(--text-tertiary)]">{session.cwd}</div>
              </div>
              {session.copied && !session.taskId && (
                <span className="shrink-0 text-12 text-[var(--text-tertiary)]">{t('settings.sessionImport.original.copied')}</span>
              )}
              {updated && (
                <time dateTime={updated} title={formatSidebarTimeAbsolute(updated)} className="shrink-0 text-12 tabular-nums text-[var(--text-tertiary)]">
                  {formatSidebarTime(updated, t)}
                </time>
              )}
              {session.taskId ? (
                <Button
                  variant="secondary" size="sm" type="button"
                  data-settings-search-action="Go to the Cindy task already linked to this session"
                  onClick={() => onOpenTask(session.taskId!)}
                >
                  {t('settings.sessionImport.original.openTask')}
                </Button>
              ) : list.canContinue && (
                <Button
                  variant="secondary" size="sm" type="button"
                  data-settings-search-action="Open this plugin engine session in Cindy after confirming that replies are written back to it"
                  disabled={opening}
                  onClick={() => setConfirming(session)}
                >
                  {t('settings.sessionImport.original.open')}
                </Button>
              )}
            </div>
          );
        })}
        {remaining > 0 && (
          <div className="flex justify-center py-2">
            <Button
              variant="secondary" size="sm" type="button"
              data-settings-search-action="Show more sessions from this plugin engine"
              onClick={() => setShown(shown + PAGE_SIZE)}
            >
              {t('settings.sessionImport.original.more')}
            </Button>
          </div>
        )}
      </Collapse>
      <ConfirmDialog
        open={!!confirming}
        onOpenChange={(next) => { if (!next && !opening) setConfirming(null); }}
        title={t('settings.sessionImport.original.confirm.title')}
        subject={confirming?.title ?? t('settings.sessionImport.untitled')}
        description={t('settings.sessionImport.original.confirm.body', { engine: engine.name })}
        cancelText={t('settings.sessionImport.confirm.cancel')}
        confirmText={t('settings.sessionImport.original.open')}
        autoFocusConfirm
        loading={opening}
        onConfirm={() => { if (confirming) void openOriginal(confirming); }}
      />
    </div>
  );
}

export function OriginalSessionsCard({ cwd, onOpenTask }: { cwd: string | null; onOpenTask: (taskId: string) => void }) {
  const { t } = useTranslation();
  const engines = usePluginEngines().filter(engine => !engine.hidden && offersOriginalSessions(engine));
  if (engines.length === 0) return null;
  return (
    <section
      id={sessionImportSettings.originals.targetId}
      aria-label={t(sessionImportSettings.originals.titleKey)}
      className="max-h-[50%] shrink-0 overflow-y-auto rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] [scrollbar-gutter:stable]"
    >
      <div className="px-4 py-3">
        <h3 className="text-14 font-medium leading-[1.43] text-[var(--text-primary)]">{t(sessionImportSettings.originals.titleKey)}</h3>
        <p className="mt-0.5 text-12 leading-[1.5] text-[var(--text-secondary)]">{t(sessionImportSettings.originals.descriptionKey)}</p>
      </div>
      {engines.map(engine => (
        <EngineSessions key={`${engine.providerId}\0${cwd ?? ''}`} engine={engine} cwd={cwd} onOpenTask={onOpenTask} />
      ))}
    </section>
  );
}

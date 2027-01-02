import { Tip } from '@/components/ui/tooltip';
import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, MessageSquareText, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { basename } from '@/lib/utils';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useRegisteredReviewSender, useReviewKey } from './reviewSender';

export interface ReviewAnchor {
  path: string;
  side: 'old' | 'new';
  start: number;
  end: number;
  code: string;
}

interface Comment extends ReviewAnchor {
  id: number;
  text: string;
}

const AddComment = createContext<((anchor: ReviewAnchor) => void) | undefined>(undefined);
export const useAddReviewComment = () => useContext(AddComment);

function createDraft() {
  let nextId = 0;
  let state = {
    items: [] as Comment[], clear: true, pending: false, failed: false,
    collapsed: false, expandedId: null as number | null,
  };
  const listeners = new Set<() => void>();
  function update(change: Partial<typeof state>) {
    state = { ...state, ...change };
    listeners.forEach(listener => listener());
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => state,
    add(anchor: ReviewAnchor) {
      const id = nextId++;
      update({ items: [...state.items, { ...anchor, id, text: '' }], collapsed: false, expandedId: id });
    },
    edit(id: number, text?: string) {
      update({ items: state.items.flatMap(item => item.id !== id ? [item] :
        text === undefined ? [] : [{ ...item, text }]) });
    },
    update,
    async submit(send: (text: string) => Promise<boolean>, format: (items: Comment[]) => string) {
      const { items, clear, pending } = state;
      if (pending || !items.length || items.some(item => !item.text.trim())) return;
      update({ pending: true, failed: false });
      let accepted = false;
      try {
        accepted = await send(format(items));
      } catch {
        console.warn('[review] comment submission failed');
      } finally {
        update({
          pending: false,
          failed: !accepted,
          items: accepted && clear ? state.items.filter(item => !items.includes(item)) : state.items,
        });
      }
    },
  };
}

const drafts = new Map<string, ReturnType<typeof createDraft>>();
subscribeDataOwnerGeneration(() => drafts.clear());

export function ReviewComments({ sessionId, deviceId, repoPath = null, draftScopeKey = repoPath, children }: {
  sessionId: string;
  deviceId: string | null;
  repoPath?: string | null;
  draftScopeKey?: string | null;
  children: ReactNode;
}) {
  const senderKey = useReviewKey(sessionId, deviceId);
  const draftKey = draftScopeKey ? `${senderKey}\0${draftScopeKey}` : senderKey;
  const send = useRegisteredReviewSender(senderKey);
  const draft = drafts.get(draftKey) ?? createDraft();
  if (send && !drafts.has(draftKey)) drafts.set(draftKey, draft);
  return (
    <AddComment.Provider value={send ? draft.add : undefined}>
      {children}
      {send && <CommentList draft={draft} send={send} repoPath={repoPath} />}
    </AddComment.Provider>
  );
}

function CommentList({ draft, send, repoPath }: {
  draft: ReturnType<typeof createDraft>;
  send: (text: string) => Promise<boolean>;
  repoPath: string | null;
}) {
  const { t } = useTranslation();
  const { items, clear, pending, failed, collapsed, expandedId } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  if (!items.length) return null;
  const lines = (item: Comment) => 'L' + item.start + (item.end === item.start ? '' : '-' + item.end);
  const location = (item: Comment) =>
    (repoPath ? `${repoPath}/${item.path}` : item.path) + ' (' + t(item.side === 'old' ? 'rightSidebar.review.oldSide' : 'rightSidebar.review.newSide')
    + ') ' + lines(item);
  const format = (comments: Comment[]) => [
    t('rightSidebar.review.requestChanges'),
    ...comments.map(item => [location(item), item.code, item.text].join('\n')),
  ].join('\n\n');
  const count = t('chat.browserComment.count', { count: items.length });
  return (
    <section className="flex max-h-[45%] shrink-0 flex-col border-t border-[var(--border-default)] text-12">
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-2 py-1">
        <Tip text={count}>
          <button type="button" aria-expanded={!collapsed} aria-label={count}
            className="flex h-6 grow items-center gap-1.5 rounded px-1 font-medium tabular-nums hover:bg-[var(--surface-hover)]"
            onClick={() => draft.update({ collapsed: !collapsed, expandedId: null })}>
            {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            <MessageSquareText size={14} />
            {items.length}
          </button>
        </Tip>
        {!collapsed && <>
          <label className="flex items-center gap-1">
            <Checkbox checked={clear} disabled={pending} onChange={() => draft.update({ clear: !clear })} />
            {t('rightSidebar.review.clearComments')}
          </label>
          <Button size="xs" compact type="button" disabled={pending || items.some(item => !item.text.trim())}
            onClick={() => void draft.submit(send, format)}>{t('rightSidebar.review.sendComments')}</Button>
        </>}
      </div>
      {failed && <div role="alert" className="px-3 pb-1 text-[var(--text-danger)]">{t('rightSidebar.review.commentFailed')}</div>}
      {!collapsed && (
        <div className="min-h-0 overflow-y-auto px-2 pb-1">
          {items.map(item => {
            const expanded = expandedId === item.id;
            const label = location(item);
            const summary = item.text.trim() || t('rightSidebar.review.addComment');
            return (
              <div key={item.id}>
                <div className="flex items-center gap-1">
                  <button type="button" aria-expanded={expanded} aria-label={expanded ? label : label + ' · ' + summary}
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left hover:bg-[var(--surface-hover)]"
                    onClick={() => draft.update({ expandedId: expanded ? null : item.id })}>
                    {expanded ? <ChevronDown size={12} className="shrink-0" /> : <ChevronRight size={12} className="shrink-0" />}
                    {expanded ? <span className="break-all font-medium">{label}</span> : <>
                      <span className="max-w-[38%] truncate font-medium" title={label}>{basename(item.path)}</span>
                      <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">{lines(item)}</span>
                      <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]" title={summary}>{summary}</span>
                    </>}
                  </button>
                  <Tip text={t('rightSidebar.review.removeComment')}>
                    <Button type="button" size="xs" tone="quiet" className="w-6 px-0" aria-label={t('rightSidebar.review.removeComment') + ' ' + label}
                      onClick={() => draft.edit(item.id)}><Trash2 size={12} /></Button>
                  </Tip>
                </div>
                {expanded && (
                  <div className="pb-1 pl-5 pr-1">
                    <pre className="max-h-24 overflow-auto text-[var(--text-secondary)]">{item.code}</pre>
                    <textarea autoFocus rows={2} aria-label={label} placeholder={t('rightSidebar.review.addComment')}
                      className="block w-full rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1"
                      value={item.text} onChange={event => draft.edit(item.id, event.target.value)} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

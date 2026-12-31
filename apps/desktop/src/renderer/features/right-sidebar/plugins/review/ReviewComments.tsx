import { Tip } from '@/components/ui/tooltip';
import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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
  let state = { items: [] as Comment[], clear: true, pending: false, failed: false };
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
      update({ items: [...state.items, { ...anchor, id: nextId++, text: '' }] });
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
  const { items, clear, pending, failed } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  if (!items.length) return null;
  const location = (item: Comment) =>
    (repoPath ? `${repoPath}/${item.path}` : item.path) + ' (' + t(item.side === 'old' ? 'rightSidebar.review.oldSide' : 'rightSidebar.review.newSide')
    + ') L' + item.start + (item.end === item.start ? '' : '-' + item.end);
  const format = (comments: Comment[]) => [
    t('rightSidebar.review.requestChanges'),
    ...comments.map(item => [location(item), item.code, item.text].join('\n')),
  ].join('\n\n');
  return (
    <section className="max-h-[45%] shrink-0 overflow-y-auto border-t border-[var(--border-default)] p-2 text-12">
      {items.map(item => (
        <div key={item.id} className="mb-2">
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 break-all">{location(item)}</span>
            <Tip text={t('rightSidebar.review.removeComment')}>
              <Button type="button" size="xs" tone="quiet" aria-label={t('rightSidebar.review.removeComment') + ' ' + location(item)}
                onClick={() => draft.edit(item.id)}><Trash2 size={12} /></Button>
            </Tip>
          </div>
          <pre className="max-h-24 overflow-auto text-[var(--text-secondary)]">{item.code}</pre>
          <textarea autoFocus rows={2} aria-label={location(item)} placeholder={t('rightSidebar.review.addComment')}
            className="w-full rounded border border-[var(--border-default)] bg-[var(--surface)] p-1"
            value={item.text} onChange={event => draft.edit(item.id, event.target.value)} />
        </div>
      ))}
      {failed && <div role="alert">{t('rightSidebar.review.commentFailed')}</div>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-1">
          <Checkbox checked={clear} disabled={pending} onChange={() => draft.update({ clear: !clear })} />
          {t('rightSidebar.review.clearComments')}
        </label>
        <Button size="xs" type="button" disabled={pending || items.some(item => !item.text.trim())}
          onClick={() => void draft.submit(send, format)}>{t('rightSidebar.review.sendComments')}</Button>
      </div>
    </section>
  );
}

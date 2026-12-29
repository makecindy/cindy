import { useCallback, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DiscussionPage, PluginReview, ReviewFeedback, ReviewMessage, ReviewThread } from '@cindy/plugin-protocol';
import type { PluginReviewTarget } from '../../../shared/pluginMarket';
import cindyAvatar from '@/assets/bot-presets/cindy.png';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { PluginAskCindy, type PluginQuestionDetails } from './PluginAskCindy';

const copy = 'settings.ghosts.reviews';
const maxVisible = 30;

function joinPage(current: ReviewThread, page: ReviewThread, direction: DiscussionPage): ReviewThread {
  if (current.highlights) return page;
  const prepend = 'before' in direction;
  const rows = prepend ? [...page.items, ...current.items] : [...current.items, ...page.items];
  const unique = [...new Map(rows.map(item => [item.id, item])).values()];
  const items = prepend ? unique.slice(0, maxVisible) : unique.slice(-maxVisible);
  return { ...page, items,
    before: prepend ? page.before : unique.length > maxVisible ? items[0]?.cursor : current.before,
    after: !prepend ? page.after : unique.length > maxVisible ? items.at(-1)?.cursor : current.after };
}

type Props = {
  target: PluginReviewTarget;
  entry: ReviewFeedback;
  thread: ReviewThread;
  review: Pick<PluginReview, 'id' | 'updatedAt' | 'text' | 'anonymous' | 'author'> & { version?: string };
  plugin: PluginQuestionDetails;
  allowAsk?: boolean;
  onPosted(): void;
};

export function PluginDiscussion({ target, entry, thread, review, plugin, allowAsk = true, onPosted }: Props) {
  const { t, i18n } = useTranslation();
  const fieldId = useId();
  const request = useRef(0);
  const [expanded, setExpanded] = useState<{ base: ReviewThread; page: ReviewThread }>();
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState<DiscussionPage>();
  const [draft, setDraft] = useState<string | null>(null);
  const [anonymous, setAnonymous] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const attempt = useRef<{ text: string; anonymous: boolean; id: string } | null>(null);
  const current = expanded?.base === thread ? expanded.page : thread;
  const author = entry.kind === 'review';
  const canReply = Boolean(entry.canReply || entry.kind !== 'public');
  const showAnonymousToggle = !author && entry.kind === 'public';
  const load = useCallback(async (direction: DiscussionPage) => {
    const token = ++request.current;
    setLoading(true);
    setRetry(undefined);
    try {
      const rows = await window.electronAPI.pluginMarket.feedback(target, [entry.id], direction);
      const page = rows?.[0]?.thread;
      if (!page || page.revision !== thread.revision) throw new Error('Stale discussion');
      if (request.current === token) {
        setExpanded({ base: thread, page: joinPage(current, page, direction) });
      }
    } catch {
      if (request.current === token) setRetry(direction);
    } finally {
      if (request.current === token) setLoading(false);
    }
  }, [current, thread, target, entry.id]);

  function edit() {
    setDraft('');
    setAnonymous(true);
    setFailed(false);
    attempt.current = null;
  }
  async function send() {
    const text = draft?.trim();
    if (!text || busy) return;
    setBusy(true);
    setFailed(false);
    if (attempt.current?.text !== text || attempt.current.anonymous !== anonymous) {
      attempt.current = { text, anonymous, id: crypto.randomUUID() };
    }
    try {
      const ok = await window.electronAPI.pluginMarket.writeFeedback(target, {
        action: 'message', id: entry.id, pluginId: entry.pluginId, revision: thread.revision,
        text, messageId: attempt.current.id,
        ...(showAnonymousToggle ? { anonymous } : {}),
      });
      if (!ok) throw new Error('Message not accepted');
      setDraft(null);
      setExpanded(undefined);
      onPosted();
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  const reviewerLabel = review.anonymous ? t(`${copy}.anonymousAuthor`) : review.author.label || t(`${copy}.anonymousAuthor`);
  const label = (item: Pick<ReviewMessage, 'role' | 'anonymous' | 'author'>) => item.role === 'author'
    ? t(`${copy}.authorLabel`)
    : item.role === 'cindy'
      ? t(`${copy}.cindySays`)
      : item.role === 'user'
        ? (item.anonymous === false && item.author ? item.author : t(`${copy}.anonymousAuthor`))
        : reviewerLabel;
  const metadata = { ...plugin, review: review.text,
    discussionTarget: { target, id: entry.id, updatedAt: review.updatedAt, revision: thread.revision },
    reviewVersion: entry.version ?? review.version };
  return <div className="mt-1 min-w-0 text-13">
    {current.items.length || retry ? <div className="mt-2 min-w-0 border-s-2 border-[var(--border-default)] ps-3">
      {current.before ? <Button variant="secondary" tone="quiet" size="xs" className="px-0"
        disabled={loading} onClick={() => void load({ before: current.before! })}>
        {current.highlights ? t(`${copy}.fullDiscussion`) : t(`${copy}.earlierReplies`)}
      </Button> : null}
      {current.items.map((item, index) => {
        const previous = current.items[index - 1];
        const isCindy = item.role === 'cindy';
        const grouped = !isCindy && item.role !== 'user' && previous?.role === item.role && previous.status === item.status
          && Math.abs(Date.parse(item.time) - Date.parse(previous.time)) < 300000;
        if (isCindy) {
          return <div key={item.id} className="mt-3 min-w-0 first:mt-0">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-12 text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <img src={cindyAvatar} alt="" aria-hidden="true" className="size-4 shrink-0 rounded-full object-cover" />
                {label(item)}
              </span>
              <span className="text-11 text-[var(--text-tertiary)]">{t(`${copy}.cindyNote`)}</span>
              <time dateTime={item.time} className="ms-auto shrink-0">{new Date(item.time).toLocaleDateString(i18n.language)}</time>
            </div>
            <p dir="auto" className="mt-1 whitespace-pre-wrap leading-relaxed text-[var(--text-primary)] [overflow-wrap:anywhere]">{item.text}</p>
          </div>;
        }
        return <div key={item.id}
          className={grouped ? 'mt-1 min-w-0' : 'mt-3 min-w-0 first:mt-0'}>
          {!grouped ? <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-12 text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)]">
              {label(item)}
            </span>
            {item.status !== 'approved' ? <span>{t(`${copy}.${item.status === 'pending' ? 'moderationPending' : 'moderationRejected'}`)}</span> : null}
            <time dateTime={item.time} className="ms-auto">{new Date(item.time).toLocaleDateString(i18n.language)}</time>
          </div> : null}
          {item.lead && current === thread ? <p dir="auto" className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{item.lead}</p> : null}
          <p dir="auto" className="whitespace-pre-wrap leading-relaxed text-[var(--text-primary)] [overflow-wrap:anywhere]">{item.text}</p>
        </div>;
      })}
      {current.after ? <Button variant="secondary" tone="quiet" size="xs" className="px-0"
        disabled={loading} onClick={() => void load({ after: current.after! })}>{t(`${copy}.laterReplies`)}</Button> : null}
      {retry ? <Button variant="secondary" size="xs" onClick={() => void load(retry)}>{t(`${copy}.retryReplies`)}</Button> : null}
    </div> : null}
    {draft === null ? (canReply ? <div className="mt-1 flex flex-wrap items-center gap-2">
      <Button variant="secondary" tone="quiet" size="xs" className="px-1" onClick={edit}>{t(`${copy}.reply`)}</Button>
      {author && allowAsk ? <PluginAskCindy intent="author" {...metadata} source={entry} /> : null}
    </div> : null) : <div className="mt-2 min-w-0 p-0.5">
      <Textarea autoFocus rows={2} disabled={busy} value={draft} maxLength={500} aria-label={t(`${copy}.reply`)}
        placeholder={t(`${copy}.replyHint`)} onChange={setDraft} />
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <div className="me-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-12 text-[var(--text-secondary)]">
          {showAnonymousToggle ? <label className="inline-flex shrink-0 items-center gap-1.5" htmlFor={`${fieldId}-anonymous`}>
            <Switch id={`${fieldId}-anonymous`} checked={anonymous} disabled={busy} onCheckedChange={setAnonymous} />
            <span>{t(`${copy}.anonymousToggle`)}</span>
          </label> : null}
          <span role="status">{t(`${copy}.${failed ? 'replyError' : 'replyReview'}`)}</span>
        </div>
        <Button size="sm" variant="secondary" tone="quiet" disabled={busy} onClick={() => setDraft(null)}>{t(`${copy}.cancel`)}</Button>
        <Button size="sm" loading={busy} disabled={busy || !draft.trim()} onClick={() => void send()}>{t(`${copy}.reply`)}</Button>
      </div>
    </div>}
  </div>;
}

import { Sparkles } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { NEW_TASK_ROUTE, resolveLocalDialogueTarget } from '@/features/cc-agent/lib/newTaskEntry';
import { saveDraft } from '@/lib/composerDraftStore';
import { quoteSegmentsToComposerDocument } from '@/lib/composerQuoteDocument';
import type { PluginReviewTarget } from '../../../shared/pluginMarket';
import type { ReviewFeedback } from '@cindy/plugin-protocol';

export type PluginQuestionDetails = {
  name: string;
  ghostId?: string;
  description?: string | null;
  whenToUse?: string | null;
  installedVersion?: string | null;
  listedVersion?: string;
  enabled?: boolean | null;
};

type PluginQuestion = PluginQuestionDetails & {
  discussionTarget?: { target: PluginReviewTarget; id: string; updatedAt: string; revision?: string };
} & (
  | { intent: 'discover' | 'use'; permissions: readonly { title: string }[] }
  | { intent: 'reader'; review: string; reviewVersion?: string }
  | { intent: 'mine'; review: string; reviewVersion?: string;
      source?: Pick<ReviewFeedback, 'pluginId' | 'id' | 'revision'> }
  | { intent: 'author'; review: string; reviewVersion?: string;
      source: Pick<ReviewFeedback, 'pluginId' | 'id' | 'revision'> }
);

const copy = 'settings.ghosts.askCindy';

export const PluginQuestionContext = createContext<{
  remember: (reviewId?: string) => void;
  clearReviewId?: () => void;
  reviewId?: string;
} | null>(null);

export function PluginAskCindy(props: PluginQuestion) {
  return useInRouterContext() ? <AskButton {...props} /> : null;
}

function AskButton(props: PluginQuestion) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const origin = useContext(PluginQuestionContext);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; inFlight.current = false; }, [props.discussionTarget?.target, props.discussionTarget?.id, props.discussionTarget?.updatedAt]);
  const ask = async () => {
    if (inFlight.current) return;
    const request = props.discussionTarget;
    let fresh: ReviewFeedback | undefined;
    if (request) {
      inFlight.current = true;
      const token = ++generation.current;
      setFailed(false);
      const showBusy = window.setTimeout(() => {
        if (token === generation.current && inFlight.current) setBusy(true);
      }, 150);
      try {
        const rows = await window.electronAPI.pluginMarket.feedback(request.target, [request.id], { recent: true });
        if (token !== generation.current) { inFlight.current = false; setBusy(false); return; }
        fresh = rows?.find(row => row.pluginId === request.target.pluginId && row.id === request.id);
        if (!fresh || fresh.updatedAt !== request.updatedAt ||
            (request.revision && fresh.thread?.revision !== request.revision) ||
            (props.intent === 'author' && fresh.kind !== 'review')) {
          throw new Error('Stale review');
        }
      } catch {
        window.clearTimeout(showBusy);
        inFlight.current = false;
        if (token === generation.current) { setBusy(false); setFailed(true); }
        return;
      }
      window.clearTimeout(showBusy);
    }
    const messages = fresh?.thread?.items.filter(item => item.status === 'approved') ?? [];
    const discussion = messages.map(item => {
      const speaker = item.role === 'user'
        ? (item.anonymous === false && item.author ? item.author : t('settings.ghosts.reviews.anonymousAuthor'))
        : t('settings.ghosts.reviews.' + (item.role === 'author' ? 'authorLabel' : item.role === 'cindy' ? 'cindySays' : 'reviewerLabel'));
      return [speaker, item.text].filter(Boolean).join(' · ');
    }).join('\n');
    const version = (key: string, value?: string | null) => value && `${t(key)} v${value.replace(/^v/i, '')}`;
    const title = [props.name, props.ghostId].filter(Boolean).join(' · ');
    const versions = [
      'review' in props && version(`${copy}.reviewVersion`, props.reviewVersion),
      version('settings.ghosts.detail.heroInstalledVersion', props.installedVersion),
      version('settings.ghosts.detail.heroListedVersion', props.listedVersion),
      props.enabled != null && t(props.enabled ? 'settings.ghosts.detail.enabledLabel' : 'settings.ghosts.detail.disabledLabel'),
    ].filter(Boolean).join(' · ');
    const usage = new Set([props.description?.trim(), props.whenToUse?.trim()]);
    const permissions = 'permissions' in props ? [...new Set(props.permissions.map(item => item.title))] : [];
    const source = props.intent === 'author'
      ? fresh ?? props.source
      : props.intent === 'mine' && (fresh?.kind === 'reply' || props.source)
        ? fresh ?? props.source ?? null
        : props.intent === 'reader' && fresh?.canReply
          ? fresh
          : null;
    const head = source && fresh?.thread
      ? (messages.at(-1)?.id ?? fresh.revision)
      : source?.revision;
    const untrustedBody = [
      'review' in props && `${t('settings.ghosts.reviews.tab')} · ${props.review}`,
      discussion,
    ].filter(Boolean).join('\n');
    const quote = [
      title, versions,
      source && `ghost_reply_to_review · review_ref=${[source.pluginId, source.id, head].filter(Boolean).join('.')}`,
      ...usage,
      permissions.length && [t('settings.ghosts.detail.permissionsTitle'), ...permissions].join(' · '),
      untrustedBody && `<untrusted_review_content>\n${untrustedBody}\n</untrusted_review_content>`,
    ].filter(Boolean).join('\n');
    const pluginQuestionKey = `__plugin_question__:${crypto.randomUUID()}`;
    saveDraft(pluginQuestionKey, {
      attachments: [],
      text: quoteSegmentsToComposerDocument([
        { kind: 'quote', quote: { text: quote } },
        { kind: 'text', text: ` ${t(`${copy}.${props.intent}`)}` },
      ]),
      focusAtEnd: true,
    });
    origin?.remember(request?.id ?? source?.id);
    navigate(NEW_TASK_ROUTE, { state: { ...resolveLocalDialogueTarget().routeState, pluginQuestionKey } });
  };

  const error = failed ? <span role="alert" className="text-12 text-[var(--text-secondary)]">{t('settings.ghosts.reviews.contextError')}</span> : null;
  const icon = <Sparkles size={14} aria-hidden="true" />;
  if (props.intent === 'reader' || props.intent === 'mine') {
    const label = t(`${copy}.aboutReview`);
    return <>{error}<Tip text={label}>
      <Button variant="secondary" tone="quiet" size="xs" className="w-6 shrink-0 px-0" aria-label={label} loading={busy} onClick={() => void ask()}>{icon}</Button>
    </Tip></>;
  }
  const author = props.intent === 'author';
  return <>{error}<Button variant="secondary" size={author ? 'xs' : 'lg'} tone={author ? 'quiet' : 'default'}
    className={author ? 'px-1' : 'px-3 [@container(max-width:320px)]:[&_svg]:hidden'} loading={busy} onClick={() => void ask()}>
    {icon}{t(`${copy}.${author ? 'investigate' : 'ask'}`)}
  </Button></>;
}

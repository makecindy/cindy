import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { ReactionBadgeGlyph } from './ChatReactionMotion';
import { ChatReactionHoverCard, useReactionHover } from './ChatReactionHoverCard';
import type { ReactionGesture } from './useChatReactions';
import { BotAvatar } from './BotAvatar';
import type { BotGroupMemberView, BotGroupMessageView, ChatReactor } from '../../../shared/botGroupChat';

type Reaction = NonNullable<BotGroupMessageView['reactions']>[number];
type ReadResult = { reactors: ChatReactor[] } | { unavailable: true } | { retryAt?: number };
type Loaded = { summary: string; attempt: number; result: ReadResult };
type Read = { summary: string; request: Promise<ReadResult>; retryAt?: number };
export type ReactorReads = Map<string, Read>;

function isUnavailableChannel(error: unknown): boolean {
  const code = extractIpcError(error)?.code ?? (error as { code?: string } | null)?.code;
  return /unsupported_capability|channel_unknown|channel_unsupported|contract_mismatch|unknown_channel|unsupported_channel|no handler registered/i
    .test(`${code ?? ''} ${String(error)}`);
}

const key = (name: string) => `bots.groupChat.server.${name}`;
const REACTION_AVATAR_LIMIT = 3;

function reactorOrder(reactors: ChatReactor[], language: string) {
  const collator = new Intl.Collator(language);
  return [...reactors].sort((a, b) => Number(b.isSelf) - Number(a.isSelf)
    || Number(a.name === null) - Number(b.name === null) || Number(a.formerMember) - Number(b.formerMember)
    || collator.compare(a.name ?? '', b.name ?? '') || a.actorId.localeCompare(b.actorId));
}

function reactorNames(reactors: ChatReactor[], t: TFunction, language: string) {
  const named = reactors.filter(r => r.isSelf || r.name !== null);
  const labels = named.map(r => r.isSelf ? t(key('reactorSelf'))
    : r.formerMember ? t(key('reactorFormer'), { name: r.name }) : r.name!);
  const unavailable = reactors.length - named.length;
  if (unavailable) labels.push(t(key('reactorsUnavailable'), { count: unavailable }));
  return new Intl.ListFormat(language, { style: 'long', type: 'conjunction' }).format(labels);
}

export function ChatReactionButton({ groupId, messageId, reaction, revision = 0, members, disabled, onToggle, gesture, onFinishGesture, reads, optimistic = false, compact = false }: {
  groupId?: string; messageId: string; reaction: Reaction; revision?: string | number; members?: readonly BotGroupMemberView[]; disabled: boolean; onToggle: () => void;
  gesture?: ReactionGesture; onFinishGesture?: (gesture: ReactionGesture) => void;
  optimistic?: boolean; compact?: boolean; reads: ReactorReads;
}) {
  const { t, i18n } = useTranslation();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const owner = getDataOwnerGeneration();
  const scope = JSON.stringify([owner, groupId, messageId, reaction.emoji]);
  const summary = JSON.stringify([scope, reaction.count, reaction.me, revision]);
  const wantsAvatars = !optimistic && !!groupId && reaction.count > 0 && reaction.count <= REACTION_AVATAR_LIMIT;
  const hover = useReactionHover(scope, disabled);
  const { anchor, open, attempt } = hover;
  const [nearScope, setNearScope] = useState<string | null>(null);
  const nearViewport = typeof IntersectionObserver === 'undefined' || nearScope === scope;
  useEffect(() => {
    const el = anchor.current;
    if (!wantsAvatars || !el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      setNearScope(entries.some(e => e.isIntersecting) ? scope : null);
    }, { rootMargin: '200px 0px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [anchor, scope, wantsAvatars]);
  const current = !optimistic && loaded?.summary === summary ? loaded : null;
  useEffect(() => {
    if (!groupId || optimistic || (!open && !(wantsAvatars && nearViewport))) return;
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (current && ('reactors' in current.result || 'unavailable' in current.result || current.attempt === attempt || !open)) return;
    let superseded = false;
    let entry = reads.get(reaction.emoji);
    if (entry?.summary !== summary || (entry.retryAt !== undefined && entry.retryAt <= Date.now())) {
      const request = (async (): Promise<ReadResult> => {
        try {
          const result = await window.electronAPI.maker.chatServer.reactorsPage({ groupId, messageId, emoji: reaction.emoji });
          if (result.ok) return { reactors: result.reactors };
          return isUnavailableChannel(result.errorCode) ? { unavailable: true } : { retryAt: result.retryAt };
        } catch (error) { return isUnavailableChannel(error) ? { unavailable: true } : {}; }
      })();
      entry = { summary, request };
      reads.set(reaction.emoji, entry);
    }
    const selected = entry;
    void selected.request.then(result => {
      if (!('reactors' in result) && !('unavailable' in result) && reads.get(reaction.emoji) === selected) {
        if (result.retryAt !== undefined && result.retryAt > Date.now()) selected.retryAt = result.retryAt;
        else reads.delete(reaction.emoji);
      }
      if (!superseded && isDataOwnerGenerationCurrent(owner)) setLoaded({ summary, attempt, result });
    });
    return () => { superseded = true; };
  }, [attempt, current, groupId, messageId, nearViewport, open, optimistic, owner, reaction.emoji, reads, summary, wantsAvatars]);
  const result = current?.result;
  const rows = result && 'reactors' in result ? result.reactors : undefined;
  const showAvatars = wantsAvatars && (!current || rows?.length === reaction.count);
  const known = rows ? reactorOrder(rows.map(r => {
    if (!members) return r;
    const member = members.find(m => m.actorId === r.actorId);
    return member ? { ...r, name: member.name, formerMember: false } : r.name !== null ? { ...r, formerMember: true } : r;
  }), i18n.language) : undefined;
  const names = known?.length ? reactorNames(known, t, i18n.language) : undefined;
  const countLabel = t(key('reactionCount'), { emoji: reaction.emoji, count: reaction.count });
  const label = showAvatars && names
    ? t(key('reactionWho'), { emoji: reaction.emoji, count: reaction.count, names })
    : countLabel;
  const avatarClass = cn('ring-[var(--button-face-bg)]', compact ? 'h-4 w-4 ring-1' : 'h-5 w-5 ring-2');
  const button = (
    <Button ref={anchor} {...hover.trigger} variant={reaction.me && !compact ? 'primary' : 'secondary'} size="sm" compact
      disabled={disabled} aria-pressed={reaction.me} aria-label={label}
      className={cn(showAvatars && !compact && 'pr-1', compact && cn('h-[22px] gap-0.5 px-1.5 text-13 [--button-face-bg:var(--surface-elevated)]',
        reaction.me ? '[--button-face-border:var(--text-tertiary)]' : '[--button-face-border:var(--border-default)]'))}
      onClick={onToggle}>
      <ReactionBadgeGlyph emoji={reaction.emoji} gesture={reaction.me ? gesture : undefined} onFinish={onFinishGesture} />
      {showAvatars ? (
        <span aria-hidden className="flex items-center -space-x-1.5" data-testid="reaction-avatars">
          {Array.from({ length: reaction.count }, (_, index) => {
            const reactor = known?.[index];
            const member = reactor && members?.find(m => m.actorId === reactor.actorId);
            return reactor ? (
              <BotAvatar key={reactor.actorId} size="xs" className={avatarClass} bot={{
                name: reactor.name ?? '', avatar: member?.avatar ?? null, avatarUrl: member?.avatarUrl, avatarColor: member?.avatarColor ?? null,
              }} />
            ) : (
              <span key={`slot-${index}`} className={cn('rounded-full bg-[var(--surface-hover)]', avatarClass)} />
            );
          })}
        </span>
      ) : <span>{reaction.count}</span>}
    </Button>
  );
  return <ChatReactionHoverCard hover={hover} button={button} emoji={reaction.emoji} count={reaction.count}
    names={names} returned={known?.length} failed={Boolean(result && !rows && !('unavailable' in result) && current?.attempt === attempt)} />;
}

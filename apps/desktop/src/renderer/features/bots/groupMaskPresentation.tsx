import { createContext, useContext, useEffect, useRef, type RefObject } from 'react';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED } from '@cindy/maker-shared/botGroupChat';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import type { BotAvatarProps } from './BotAvatar';

export type GroupMaskTrigger = 'scheduled' | 'manual' | 'always';
export interface GroupMaskSettings {
  access?: 'chat' | 'tools';
  companionId: string | null;
  enabled: boolean;
  trigger: GroupMaskTrigger;
  start: string;
  end: string;
  resumeMinutes: number;
  collectTodos: boolean;
  digest: 'daily' | 'manual';
}
export type GroupMaskStatus = 'unbound' | 'off' | 'offline' | 'paused' | 'waiting' | 'enabled';
export type GroupMaskIdentity = BotAvatarProps['bot'] & { id: string };
export const maskIdentity = (value: { id: string; name: string; avatarUrl: string | null }): GroupMaskIdentity => ({
  ...value, avatar: value.avatarUrl ?? '', avatarColor: 'violet',
});

export interface GroupMaskMention {
  messageId: string;
  threadRootId?: string;
  authorName: string;
  text: string;
  reply?: { companion: GroupMaskIdentity; text: string };
}

export interface GroupMaskPresentation {
  groupId: string;
  self: GroupMaskIdentity;
  companions: readonly GroupMaskIdentity[];
  settings: GroupMaskSettings;
  status: GroupMaskStatus;
  toolAccessSupported?: boolean;
  saving: boolean;
  error: boolean;
  loading: boolean;
  update: (patch: Partial<GroupMaskSettings>) => void;
  retry: () => void;
  participate: () => void;
  resume: () => void;
  stopManual: () => void;
  manualRunning: boolean;
  attributions: Readonly<Record<string, { self: GroupMaskIdentity; companion: GroupMaskIdentity }>>;
  unreadMentions: readonly GroupMaskMention[];
  markMentionsRead: (messageIds?: readonly string[]) => void;
  requestDigest?: () => void;
  digestStatus?: 'idle' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'empty';
}

type GroupMentionHistory = Pick<GroupMaskPresentation, 'groupId' | 'saving' | 'unreadMentions' | 'markMentionsRead'> & { retryRead?: () => void };
export const GroupMentionContext = createContext<GroupMentionHistory | null>(null);
export function useGroupMentionHistory(groupId: string): GroupMentionHistory | null {
  const history = useContext(GroupMentionContext);
  const mask = useGroupMask(groupId);
  return history?.groupId === groupId ? history : mask;
}

export const GroupMaskContext = createContext<GroupMaskPresentation | null>(null);
export function useGroupMask(groupId?: string) {
  const value = useContext(GroupMaskContext);
  return value && (!groupId || value.groupId === groupId) ? value : null;
}
export function useGroupMaskControls(groupId?: string) {
  const mask = useGroupMask(groupId);
  return BOT_GROUP_PERSONAL_REPLIES_ENABLED ? mask : null;
}

export const GROUP_MASK_SETTINGS_PARAM = 'groupMask';

export function useReadVisibleMention(groupId: string | undefined, threadRootId: string | undefined, messageId: string, target: RefObject<HTMLElement | null>) {
  const history = useGroupMentionHistory(groupId ?? '');
  const unread = !!groupId && !history?.retryRead && !!history?.unreadMentions.some(entry =>
    entry.messageId === messageId && (entry.threadRootId ?? undefined) === threadRootId);
  const latest = useRef({ history, unread });
  latest.current = { history, unread };
  useEffect(() => {
    const element = target.current;
    if (!unread || !element || typeof IntersectionObserver === 'undefined') return;
    const owner = getDataOwnerGeneration();
    let hidden = isWindowHidden();
    let active = true, done = false;
    let observer: IntersectionObserver | undefined;
    const foreground = () => active && !hidden && document.visibilityState === 'visible' && document.hasFocus()
      && isDataOwnerGenerationCurrent(owner);
    const exposed = () => element.isConnected && !element.closest('[aria-hidden="true"], [inert], [hidden]');
    const observe = () => {
      observer?.disconnect();
      observer = undefined;
      if (done || !foreground() || !exposed()) return;
      const next = new IntersectionObserver(entries => {
        if (observer !== next || done || !foreground() || !exposed() || !latest.current.unread) return;
        if (!entries.some(entry => entry.target === element && entry.isIntersecting && entry.intersectionRect.height > 0 && entry.intersectionRect.width > 0)
          || getComputedStyle(element).visibility !== 'visible') return;
        done = true;
        next.disconnect();
        latest.current.history?.markMentionsRead([messageId]);
      }, { threshold: [0, 0.01] });
      observer = next;
      next.observe(element);
    };
    const visibility = new MutationObserver(observe);
    for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
      visibility.observe(ancestor, { attributes: true, attributeFilter: ['aria-hidden', 'inert', 'hidden'] });
    }
    const offHidden = window.electronAPI?.onWindowHiddenChange?.(value => { hidden = value; observe(); });
    window.addEventListener('focus', observe);
    window.addEventListener('blur', observe);
    document.addEventListener('visibilitychange', observe);
    observe();
    return () => {
      active = false;
      observer?.disconnect();
      visibility.disconnect();
      offHidden?.();
      window.removeEventListener('focus', observe);
      window.removeEventListener('blur', observe);
      document.removeEventListener('visibilitychange', observe);
    };
  }, [groupId, threadRootId, messageId, target, unread]);
}

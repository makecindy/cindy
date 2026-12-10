import { createContext, useCallback, useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED } from '@cindy/maker-shared/botGroupChat';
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

export function useReadLocatedMention(groupId: string) {
  const mask = useGroupMentionHistory(groupId);
  const maskRef = useRef(mask); maskRef.current = mask;
  const [located, setLocated] = useState<{ groupId: string; messageId: string; element: HTMLElement } | null>(null);
  useEffect(() => {
    if (!located || located.groupId !== groupId || typeof IntersectionObserver === 'undefined') return;
    let visible = false, done = false;
    const acknowledge = () => {
      if (done || !visible || !located.element.isConnected || document.visibilityState !== 'visible' || !document.hasFocus()) return;
      done = true;
      const current = maskRef.current;
      if (current?.unreadMentions.some(entry => entry.messageId === located.messageId)) current.markMentionsRead([located.messageId]);
      setLocated(null);
    };
    const observer = new IntersectionObserver(entries => {
      visible = entries.some(entry => entry.isIntersecting && entry.intersectionRect.height > 0);
      acknowledge();
    });
    observer.observe(located.element);
    window.addEventListener('focus', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => {
      observer.disconnect();
      window.removeEventListener('focus', acknowledge);
      document.removeEventListener('visibilitychange', acknowledge);
    };
  }, [located, groupId]);
  return useCallback((messageId: string, element: HTMLElement) => setLocated({ groupId, messageId, element }), [groupId]);
}

export function useReadVisibleMentions(groupId: string, threadRootId: string | null, scroller: RefObject<HTMLDivElement | null>, active: boolean) {
  const history = useGroupMentionHistory(groupId);
  useEffect(() => {
    const root = scroller.current;
    if (!active || !root || !history || history.retryRead || !history.unreadMentions.length) return;
    const unread = new Set(history.unreadMentions.filter(m => (m.threadRootId ?? null) === threadRootId
      || m.messageId === threadRootId).map(m => m.messageId));
    if (!unread.size) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      if (!root.isConnected || document.visibilityState !== 'visible' || !document.hasFocus()) return;
      const rect = root.getBoundingClientRect();
      const ids: string[] = [];
      for (const row of root.querySelectorAll<HTMLElement>('[data-share-message-id]')) {
        const id = row.dataset.shareMessageId;
        if (!id || !unread.has(id)) continue;
        const box = row.getBoundingClientRect();
        const top = Math.max(box.top, rect.top, 0), bottom = Math.min(box.bottom, rect.bottom, window.innerHeight);
        const left = Math.max(box.left, rect.left, 0), right = Math.min(box.right, rect.right, window.innerWidth);
        if (!box.height || right <= left || bottom - top < Math.min(24, box.height)) continue;
        if (typeof document.elementFromPoint === 'function'
          && !row.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))) continue;
        ids.push(id);
        unread.delete(id);
      }
      if (ids.length) history.markMentionsRead(ids);
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(check, 300); };
    const mutation = new MutationObserver(records => {
      if (records.some(record => [...record.addedNodes].some(node => node instanceof Element
        && (node.matches('[data-share-message-id]') || node.querySelector('[data-share-message-id]'))))) schedule();
    });
    mutation.observe(root, { childList: true, subtree: true });
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    resize?.observe(root);
    if (root.firstElementChild) resize?.observe(root.firstElementChild);
    root.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      mutation.disconnect(); resize?.disconnect(); clearTimeout(timer);
      root.removeEventListener('scroll', schedule);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [groupId, threadRootId, scroller, active, history]);
}

import { createContext, useContext, useEffect, useRef, type RefObject } from 'react';
import { GROUP_MENTION_READ_MS, GROUP_MENTION_VISIBLE_FRACTION, hasReadableGroupMention } from '@cindy/maker-shared/botGroupMentions';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED } from '@cindy/maker-shared/botGroupChat';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { hasOpenLightboxLayer, subscribeLightboxLayerPresence } from '@/lib/lightboxLayer';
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
  sequence?: string;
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

const openGroupMentionPopovers = new Set<symbol>();
const groupMentionPopoverListeners = new Set<() => void>();

function notifyGroupMentionPopoverListeners(): void {
  for (const listener of groupMentionPopoverListeners) listener();
}

export function hasOpenGroupMentionPopover(): boolean {
  return openGroupMentionPopovers.size > 0;
}

export function subscribeGroupMentionPopoverPresence(listener: () => void): () => void {
  groupMentionPopoverListeners.add(listener);
  return () => { groupMentionPopoverListeners.delete(listener); };
}

export function useGroupMentionPopoverPresence(open: boolean): void {
  useEffect(() => {
    if (!open) return;
    const token = Symbol();
    openGroupMentionPopovers.add(token);
    notifyGroupMentionPopoverListeners();
    return () => {
      openGroupMentionPopovers.delete(token);
      notifyGroupMentionPopoverListeners();
    };
  }, [open]);
}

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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const viewport = element.closest<HTMLElement>('[data-group-mention-viewport]');
    const viewHeight = () => viewport?.clientHeight || document.documentElement.clientHeight || window.innerHeight;
    const foreground = () => active && !hidden && document.visibilityState === 'visible' && document.hasFocus()
      && !hasOpenLightboxLayer() && !hasOpenGroupMentionPopover() && isDataOwnerGenerationCurrent(owner);
    const exposed = () => element.isConnected && !element.closest('[aria-hidden="true"], [inert], [hidden]')
      && getComputedStyle(element).visibility === 'visible';
    const observe = () => {
      cancel();
      observer?.disconnect();
      observer = undefined;
      if (done || !foreground() || !exposed()) return;
      const height = element.getBoundingClientRect().height;
      const threshold = height > 0 ? GROUP_MENTION_VISIBLE_FRACTION * Math.min(height, viewHeight()) / height : GROUP_MENTION_VISIBLE_FRACTION;
      const next = new IntersectionObserver(entries => {
        if (observer !== next || done) return;
        for (const entry of entries.filter(value => value.target === element).sort((a, b) => a.time - b.time)) {
          if (!entry.isIntersecting || entry.intersectionRect.width <= 0
            || !hasReadableGroupMention(entry.intersectionRect.height, entry.boundingClientRect.height, entry.rootBounds?.height || viewHeight())
            || !foreground() || !exposed() || !latest.current.unread) { cancel(); continue; }
          if (timer !== undefined) continue;
          timer = setTimeout(() => {
            timer = undefined;
            if (!foreground() || !exposed() || !latest.current.unread) return;
            done = true;
            next.disconnect();
            latest.current.history?.markMentionsRead([messageId]);
          }, GROUP_MENTION_READ_MS);
        }
      }, { root: viewport, threshold: [0, threshold] });
      observer = next;
      next.observe(element);
    };
    const geometry = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(observe) : undefined;
    geometry?.observe(element);
    if (viewport) geometry?.observe(viewport);
    const visibility = new MutationObserver(observe);
    for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
      visibility.observe(ancestor, { attributes: true, attributeFilter: ['aria-hidden', 'inert', 'hidden'] });
    }
    const offHidden = window.electronAPI?.onWindowHiddenChange?.(value => { hidden = value; observe(); });
    const offLightbox = subscribeLightboxLayerPresence(observe);
    const offPopover = subscribeGroupMentionPopoverPresence(observe);
    window.addEventListener('focus', observe);
    window.addEventListener('blur', observe);
    document.addEventListener('visibilitychange', observe);
    observe();
    return () => {
      active = false;
      cancel();
      geometry?.disconnect();
      observer?.disconnect();
      visibility.disconnect();
      offHidden?.();
      offLightbox();
      offPopover();
      window.removeEventListener('focus', observe);
      window.removeEventListener('blur', observe);
      document.removeEventListener('visibilitychange', observe);
    };
  }, [groupId, threadRootId, messageId, target, unread]);
}

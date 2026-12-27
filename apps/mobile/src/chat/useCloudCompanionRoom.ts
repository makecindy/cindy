import { useCallback, useEffect, useRef } from 'react';
import { useJsonSnapshotState } from '@/utils/useStableValue';
import { reuseJsonSnapshot } from '@/utils/reuseJsonSnapshot';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import * as Crypto from 'expo-crypto';
import type { BotGroupAttachment } from '@cindy/maker-shared/botGroupChat';
import { chatAccessLost, type ChatMessage } from './chatServerClient';
import { useChatClient } from './useChatServer';
import { peekCloudConversation, readCloudConversation, cacheCloudConversation, forgetCloudConversation, retainCloudConversationCache, subscribeCloudConversationInvalidation } from './cloudConversationCache';

const sha256Hex = (text: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text, { encoding: Crypto.CryptoEncoding.HEX });

type RoomState = {
  identity: string; roomId: string | null; messages: ChatMessage[]; before: string | null;
  status: 'loading' | 'ready' | 'error'; loadingOlder: boolean;
  historyRevision?: string;
  clearedAtMs?: number | null;
};

function isMessageAtOrBeforeClear(message: ChatMessage, clearedAtMs: number | null | undefined): boolean {
  if (typeof clearedAtMs !== 'number' || !Number.isSafeInteger(clearedAtMs) || clearedAtMs <= 0) return false;
  const createdAt = Date.parse(message.createdAt);
  return Number.isFinite(createdAt) && createdAt <= clearedAtMs;
}

export function useCloudCompanionRoom(actorId: string, name: string, enabled: boolean) {
  const api = useChatClient();
  const identity = `${api.owner}:${actorId}`;
  const active = useRef(identity); active.current = identity;
  const initial = (): RoomState => ({ identity, roomId: null, messages: [], before: null, status: 'loading', loadingOlder: false });
  const [state, setState] = useJsonSnapshotState<RoomState>(() => { const saved = enabled ? peekCloudConversation(actorId) : null;
    return saved ? { ...initial(), ...saved, status: 'ready' } : initial(); });
  const latest = useRef(state); latest.current = state;
  const generation = useRef(0);
  const invalidation = useRef(0);
  const olderPending = useRef(false);
  const valid = () => api.current() && active.current === identity;
  const activeRoomId = state.identity === identity ? state.roomId : null;
  useEffect(() => {
    if (!enabled || !actorId) return;
    return retainCloudConversationCache(actorId, activeRoomId);
  }, [actorId, activeRoomId, enabled]);
  useEffect(() => subscribeCloudConversationInvalidation(id => {
    if (id !== actorId || !valid()) return;
    generation.current++;
    invalidation.current++;
    setState({ ...initial(), status: 'error' });
  }), [api, actorId, identity]);
  useEffect(() => {
    if (!enabled || !api.enabled) return;
    let cancelled = false;
    const before = latest.current;
    const version = invalidation.current;
    void readCloudConversation(actorId).then(saved => {
      if (cancelled || !saved || !valid() || invalidation.current !== version) return;
      setState(old => old === before || (old.identity === identity && old.status === 'error')
        ? { ...initial(), ...saved, status: 'ready' } : old);
    });
    return () => { cancelled = true; };
  }, [api, actorId, enabled, identity]);
  const reload = useCallback(async () => {
    if (!enabled || !api.enabled || !actorId) return;
    const run = ++generation.current;
    const previous = latest.current.identity === identity ? latest.current : null;
    try {
      const roomId = previous?.roomId ?? await api.client.companionRoom(actorId, name, sha256Hex);
      const readClear = typeof api.client.companionClearBoundary === 'function'
        ? api.client.companionClearBoundary(actorId).catch(() => previous?.clearedAtMs ?? null)
        : Promise.resolve(previous?.clearedAtMs ?? null);
      const [page, remoteClearedAt] = await Promise.all([
        api.client.history(roomId, undefined, previous?.messages.map(message => message.id)),
        readClear,
      ]);
      if (run !== generation.current || !valid()) return;
      const clearedAtMs = typeof remoteClearedAt === 'number' && Number.isSafeInteger(remoteClearedAt) && remoteClearedAt > 0
        ? (typeof previous?.clearedAtMs === 'number' ? Math.max(previous.clearedAtMs, remoteClearedAt) : remoteClearedAt)
        : (previous?.clearedAtMs ?? null);
      const visiblePage = page.messages.filter(message => !isMessageAtOrBeforeClear(message, clearedAtMs));
      const fresh = new Set(page.messages.map(message => message.id));
      const updates = new Map(page.messageUpdates?.map(message => [message.id, message]));
      const sameHistory = !page.historyRevision || page.historyRevision === previous?.historyRevision;
      const hitClearBoundary = clearedAtMs !== null
        && (page.messages.some(message => isMessageAtOrBeforeClear(message, clearedAtMs))
          || (sameHistory && previous?.roomId === roomId
            && previous.messages.some(message => isMessageAtOrBeforeClear(message, clearedAtMs))));
      const kept = sameHistory && previous?.roomId === roomId
        ? previous.messages
          .filter(message => !fresh.has(message.id) && !isMessageAtOrBeforeClear(message, clearedAtMs))
          .map(message => updates.get(message.id) ?? message)
          .filter(message => !isMessageAtOrBeforeClear(message, clearedAtMs))
        : [];
      const nextBefore = hitClearBoundary ? null : (kept.length ? previous!.before : page.before);
      const next = reuseJsonSnapshot(previous, {
        identity,
        roomId,
        messages: [...visiblePage, ...kept],
        before: nextBefore,
        historyRevision: page.historyRevision,
        ...(clearedAtMs !== null ? { clearedAtMs } : {}),
        status: 'ready' as const,
        loadingOlder: false,
      });
      void cacheCloudConversation(actorId, next); setState(next);
    } catch (error) {
      if (run !== generation.current || !valid()) return;
      if (chatAccessLost(error)) void forgetCloudConversation(actorId);
      setState(old => old.identity === identity && old.status === 'ready' && !chatAccessLost(error)
        ? old : { ...initial(), status: 'error' });
    }
  }, [actorId, api, enabled, identity, name]);
  useFocusEffect(useCallback(() => {
    if (!enabled || !api.enabled) return;
    void reload();
    const foreground = AppState.addEventListener('change', value => { if (value === 'active') void reload(); });
    return () => { generation.current += 1; foreground.remove(); };
  }, [api.enabled, enabled, reload]));
  const loadOlder = useCallback(async () => {
    const current = latest.current;
    if (current.identity !== identity || !current.roomId || !current.before || olderPending.current) return;
    olderPending.current = true;
    const run = generation.current;
    setState(old => ({ ...old, loadingOlder: true }));
    try {
      const page = await api.client.history(current.roomId, current.before);
      if (!valid() || run !== generation.current || latest.current.roomId !== current.roomId) return;
      if (page.historyRevision && page.historyRevision !== current.historyRevision) {
        void forgetCloudConversation(actorId);
        setState(old => ({ ...old, messages: [], before: null, status: 'loading', loadingOlder: false }));
        await reload(); return;
      }
      const clearedAtMs = current.clearedAtMs ?? null;
      const ids = new Set(current.messages.map(message => message.id));
      const visibleOlder = page.messages.filter(message => !ids.has(message.id) && !isMessageAtOrBeforeClear(message, clearedAtMs));
      const hitClearBoundary = clearedAtMs !== null && page.messages.some(message => isMessageAtOrBeforeClear(message, clearedAtMs));
      const next = { ...current, messages: [...current.messages, ...visibleOlder], before: hitClearBoundary ? null : page.before, loadingOlder: false };
      void cacheCloudConversation(actorId, { ...next, roomId: current.roomId }); setState(next);
    } catch (error) {
      if (valid() && run === generation.current) {
        if (chatAccessLost(error)) void forgetCloudConversation(actorId);
        setState(old => chatAccessLost(error) ? { ...initial(), status: 'error' } : { ...old, loadingOlder: false });
      }
    } finally {
      olderPending.current = false;
      if (valid()) setState(old => old.identity === identity && old.roomId === current.roomId && old.loadingOlder
        ? { ...old, loadingOlder: false } : old);
    }
  }, [actorId, api, identity, reload]);
  const media = useCallback(async (mediaId: string): Promise<BotGroupAttachment> => {
    const current = latest.current;
    if (current.identity !== identity || !current.roomId) throw new Error('OWNER_CHANGED');
    const attachment = await api.client.media(current.roomId, mediaId);
    if (!valid()) throw new Error('OWNER_CHANGED');
    return attachment;
  }, [api, identity]);
  const own = state.identity === identity ? state : initial();
  return { ...own, reload, loadOlder, media };
}

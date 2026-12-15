import { useCallback, useEffect, useRef } from 'react';
import { useJsonSnapshotState } from '@/utils/useStableValue';
import { reuseJsonSnapshot } from '@/utils/reuseJsonSnapshot';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import * as Crypto from 'expo-crypto';
import type { BotGroupAttachment } from '@cindy/maker-shared/botGroupChat';
import { chatAccessLost, type ChatMessage } from './chatServerClient';
import { useChatClient } from './useChatServer';
import { peekCloudConversation, readCloudConversation, cacheCloudConversation, forgetCloudConversation, subscribeCloudConversationInvalidation } from './cloudConversationCache';

const sha256Hex = (text: string) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, text, { encoding: Crypto.CryptoEncoding.HEX });

type RoomState = {
  identity: string; roomId: string | null; messages: ChatMessage[]; before: string | null;
  status: 'loading' | 'ready' | 'error'; loadingOlder: boolean;
  historyRevision?: string;
};

export function useCloudCompanionRoom(actorId: string, name: string, enabled: boolean) {
  const api = useChatClient();
  const identity = `${api.owner}:${actorId}`;
  const active = useRef(identity); active.current = identity;
  const initial = (): RoomState => ({ identity, roomId: null, messages: [], before: null, status: 'loading', loadingOlder: false });
  const [state, setState] = useJsonSnapshotState<RoomState>(() => { const saved = enabled ? peekCloudConversation(actorId) : null;
    return saved ? { ...initial(), ...saved, status: 'ready' } : initial(); });
  const latest = useRef(state); latest.current = state;
  const publishPage = useCallback((page: RoomState & { roomId: string }) => {
    latest.current = page;
    void cacheCloudConversation(actorId, page);
    setState(page);
  }, [actorId, setState]);
  const generation = useRef(0);
  const olderPending = useRef(false);
  const valid = () => api.current() && active.current === identity;
  useEffect(() => subscribeCloudConversationInvalidation(id => {
    if (id !== actorId || !valid()) return;
    generation.current++;
    setState({ ...initial(), status: 'error' });
  }), [api, actorId, identity]);
  useEffect(() => {
    if (!enabled || !api.enabled) return;
    let cancelled = false;
    const before = latest.current;
    void readCloudConversation(actorId).then(saved => {
      if (!cancelled && saved && valid() && latest.current === before) setState({ ...initial(), ...saved, status: 'ready' });
    });
    return () => { cancelled = true; };
  }, [api, actorId, enabled, identity]);
  const reload = useCallback(async () => {
    if (!enabled || !api.enabled || !actorId) return;
    const run = ++generation.current;
    const requested = latest.current.identity === identity ? latest.current : null;
    try {
      const roomId = requested?.roomId ?? await api.client.companionRoom(actorId, name, sha256Hex);
      const page = await api.client.history(roomId, undefined, requested?.messages.map(message => message.id));
      if (run !== generation.current || !valid()) return;
      const previous = requested?.roomId === roomId ? latest.current : requested;
      const fresh = new Set(page.messages.map(message => message.id));
      const updates = new Map(page.messageUpdates?.map(message => [message.id, message]));
      const sameHistory = !page.historyRevision || page.historyRevision === previous?.historyRevision;
      const kept = sameHistory && previous?.roomId === roomId
        ? previous.messages.filter(message => !fresh.has(message.id)).map(message => updates.get(message.id) ?? message) : [];
      const next = reuseJsonSnapshot(previous, { identity, roomId, messages: [...page.messages, ...kept], before: kept.length ? previous!.before : page.before,
        historyRevision: page.historyRevision, status: 'ready' as const, loadingOlder: false });
      publishPage(next);
    } catch (error) {
      if (run !== generation.current || !valid()) return;
      if (chatAccessLost(error)) void forgetCloudConversation(actorId);
      setState(old => old.identity === identity && old.status === 'ready' && !chatAccessLost(error)
        ? old : { ...initial(), status: 'error' });
    }
  }, [actorId, api, enabled, identity, name, publishPage]);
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
      const shown = latest.current;
      if (!valid() || run !== generation.current || shown.roomId !== current.roomId
        || shown.historyRevision !== current.historyRevision || shown.before !== current.before) return;
      if (page.historyRevision && page.historyRevision !== current.historyRevision) {
        void forgetCloudConversation(actorId);
        setState(old => ({ ...old, messages: [], before: null, status: 'loading', loadingOlder: false }));
        await reload(); return;
      }
      const ids = new Set(shown.messages.map(message => message.id));
      publishPage({ ...shown, roomId: current.roomId, messages: [...shown.messages, ...page.messages.filter(message => !ids.has(message.id))],
        before: page.before, loadingOlder: false });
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
  }, [actorId, api, identity, publishPage, reload]);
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

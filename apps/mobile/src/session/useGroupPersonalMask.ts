import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useIsFocused } from 'expo-router';
import { randomUUID } from 'expo-crypto';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED, type ChatMaskAction, type ChatMaskMention, type ChatMaskOriginal, type ChatMaskSettings, type ChatMaskState, type BotGroupRemoteActionId } from '@cindy/maker-shared/botGroupChat';
import { createOptimisticMentionReadStore, type MentionReadBatch, type MentionReadSendResult } from '@cindy/maker-shared/optimistic-read-state';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { THREAD_BACKFILL_MAX_MESSAGES, type ChatMessage } from '@/chat/chatServerClient';
import { useChatClient } from '@/chat/useChatServer';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { isTransientRemoteError } from '@/device-link/remoteRetry';

const mobileMentionReads = createOptimisticMentionReadStore({
  current: () => getMobileAuthOwner(),
  isCurrent: owner => isMobileAuthOwnerCurrent(owner),
});
const pendingMentionSenders = new Map<string, (batch: MentionReadBatch) => Promise<MentionReadSendResult>>();
let stopMentionRecovery: (() => void) | undefined;

function trackMobileMentionRecovery(key: string, send: (batch: MentionReadBatch) => Promise<MentionReadSendResult>): void {
  if (!mobileMentionReads.hasPending(key)) return;
  pendingMentionSenders.set(key, send);
  if (stopMentionRecovery) return;
  const replay = () => {
    for (const [roomKey, sender] of pendingMentionSenders) void mobileMentionReads.flush(roomKey, sender, { retryInFlight: true });
  };
  const prune = mobileMentionReads.subscribe(() => {
    for (const roomKey of pendingMentionSenders.keys()) {
      if (!mobileMentionReads.hasPending(roomKey)) pendingMentionSenders.delete(roomKey);
    }
    if (pendingMentionSenders.size === 0) stopMentionRecovery?.();
  });
  const app = AppState.addEventListener('change', value => { if (value === 'active') replay(); });
  let network: { remove(): void } | undefined;
  const stop = () => {
    app.remove();
    network?.remove();
    prune();
    stopMentionRecovery = undefined;
  };
  stopMentionRecovery = stop;
  void import('expo-network').then(({ addNetworkStateListener }) => {
    if (stopMentionRecovery !== stop) return;
    network = addNetworkStateListener(state => {
      if (state.isConnected && state.isInternetReachable !== false) replay();
    });
  }).catch(() => undefined);
}
subscribeMobileAuthOwner(() => {
  mobileMentionReads.reset();
});

export function resetMobileMentionReadStoreForTests(): void {
  mobileMentionReads.reset();
}

const TERMINAL_MENTION_READ_CODES = new Set([
  'CONVERSATION_NOT_FOUND',
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'FORBIDDEN',
  'OWNER_CHANGED',
  'HUMAN_REQUIRED',
  'UNSUPPORTED_OPERATION',
]);

const TRANSIENT_MENTION_READ_CODES = new Set([
  'NETWORK_ERROR',
  'CHAT_UNAVAILABLE',
  'CHAT_ENDPOINT_UNAVAILABLE',
  'RATE_LIMITED',
  'RATE_LIMIT_EXCEEDED',
  'REQUEST_TIMEOUT',
  'SERVICE_ERROR',
  'SERVICE_UNAVAILABLE',
  'INVALID_CHAT_RESPONSE',
  'REGISTRATION_RETRY',
  'HOST_NOT_READY',
  'DEVICE_OFFLINE',
  'REQUEST_FAILED',
  'TRANSIENT_ERROR',
]);

function classifyMobileMentionReadError(error: unknown): MentionReadSendResult {
  if (error instanceof Error && error.message === 'OWNER_CHANGED') return 'drop';
  if (error && typeof error === 'object' && 'status' in error) {
    const status = Number((error as { status?: unknown }).status);
    if (status === 403 || status === 404 || status === 410) return 'drop';
    if (status === 408 || status === 429 || status >= 500) return 'retry';
    if (status >= 400 && status < 500) return 'permanent';
  }
  if (isTransientRemoteError(error)) return 'retry';
  const code = (
    error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : error instanceof Error ? error.message : ''
  );
  if (TERMINAL_MENTION_READ_CODES.has(code)) return 'drop';
  if (TRANSIENT_MENTION_READ_CODES.has(code) || code.startsWith('ERR_')) return 'retry';
  return 'permanent';
}

type RemoteAct = (action: BotGroupRemoteActionId, input?: Record<string, unknown>) => Promise<unknown>;
/** One account/room controller shared by settings, composer and catch-up. Reads never participate. */
export function useGroupPersonalMask(groupId: string, deviceId: string, enabled: boolean, act: RemoteAct, change: unknown) {
  const api = useChatClient(), focused = useIsFocused();
  const { getPresenceAvailability } = useDeviceLink();
  const key = `${api.owner}:${deviceId}:${groupId}`;
  const active = useRef(key); active.current = key;
  const mounted = useRef(true), busy = useRef(false), pending = useRef(false), version = useRef(0), authority = useRef(0);
  const deps = useRef({ act, enabled, change }); deps.current = { act, enabled, change };
  const queue = useRef(Promise.resolve()), failed = useRef(new Map<string, () => Promise<void>>());
  const operations = useRef(new Map<string, () => Promise<void>>());
  const [data, setData] = useState<{ key: string; state: ChatMaskState | null; mentions: ChatMaskMention[]; threadMessages?: ChatMessage[] }>({ key, state: null, mentions: [] });
  const mentionReadVersion = useSyncExternalStore(mobileMentionReads.subscribe, mobileMentionReads.getVersion);
  const state = data.key === key ? data.state : null;
  const rawMentions = data.key === key ? data.mentions : [];
  const mentions = useMemo(() => {
    void mentionReadVersion;
    return mobileMentionReads.filterUnread(key, rawMentions);
  }, [key, rawMentions, mentionReadVersion]);
  const stateRef = useRef(state); stateRef.current = state;
  const [saving, setSaving] = useState(false), [error, setError] = useState(false), [connectionLost, setConnectionLost] = useState(false);
  // Settings changes show at once; each stays until its save answers (the answer then carries it) or fails.
  const [drafts, setDrafts] = useState<{ key: string; byOperation: ReadonlyMap<string, Partial<ChatMaskSettings>> }>({ key, byOperation: new Map() });
  const shownDrafts = drafts.key === key ? [...drafts.byOperation.values()] : [];
  const endDraft = useCallback((retryKey: string, draft: Partial<ChatMaskSettings> | undefined) => {
    if (draft) setDrafts(old => {
      if (old.byOperation.get(retryKey) !== draft) return old;
      const byOperation = new Map(old.byOperation); byOperation.delete(retryKey);
      return { ...old, byOperation };
    });
  }, []);
  const current = useCallback(() => mounted.current && active.current === key && deps.current.enabled && api.current(), [key, api]);
  const call = useCallback(async (kind: 'mask' | 'mask-mentions', input: Record<string, unknown> = {}) => {
    if (!current()) throw new Error('OWNER_CHANGED');
    if (!deviceId) return kind === 'mask'
      ? { state: await api.client.mask(groupId, input.action as ChatMaskAction | undefined, input.operationId as string | undefined) }
      : api.client.maskMentions(groupId, input.before as string | undefined, input.readIds as string[] | undefined, input.operationId as string | undefined, input.history === true);
    const response = await deps.current.act(kind, input) as { result?: { state?: ChatMaskState; mentions?: ChatMaskMention[]; hasMore?: boolean } };
    if (!response.result) throw new Error('INVALID_MASK_RESPONSE');
    return response.result;
  }, [current, deviceId, api, groupId]);
  const loadHistory = useCallback(async (before?: string) => {
    const page = await call('mask-mentions', { history: true, before });
    if (!current() || !('mentions' in page) || !page.mentions) throw new Error('INVALID_MASK_RESPONSE');
    return { mentions: page.mentions, hasMore: page.hasMore === true };
  }, [current, call]);
  const loadOriginal = useCallback(async (originalId: string) => {
    if (!current()) throw new Error('OWNER_CHANGED');
    const original = deviceId
      ? (await deps.current.act('mask-mentions', { originalId }) as { result?: { original?: ChatMaskOriginal } })?.result?.original
      : await api.client.mentionOriginal(groupId, originalId);
    if (!current() || original?.messageId !== originalId) throw new Error('MENTION_UNAVAILABLE');
    return original;
  }, [current, deviceId, api, groupId]);
  const flushMentionReadsRef = useRef<(includeFailed?: boolean) => Promise<void>>(async () => {});
  const reload = useCallback(async () => {
    if (!deps.current.enabled || !current() || AppState.currentState !== 'active') return;
    if (busy.current) { pending.current = true; return; }
    busy.current = true;
    const revision = version.current, readVersion = mobileMentionReads.getVersion(), valid = () => current() && version.current === revision;
    try {
      let config: ChatMaskState | null = null;
      if (BOT_GROUP_PERSONAL_REPLIES_ENABLED) {
        const response = await call('mask');
        if (!valid()) return;
        if (!('state' in response) || !response.state) { setData({ key, state: null, mentions: [] }); return; }
        config = response.state;
      }
      const all: ChatMaskMention[] = [];
      const threadMessages: ChatMessage[] = [];
      let before: string | undefined;
      do {
        const page = await call('mask-mentions', { before });
        if (!valid()) return;
        if (!('mentions' in page) || !page.mentions) throw new Error('INVALID_MASK_RESPONSE');
        all.push(...page.mentions);
        if ('threadMessages' in page && page.threadMessages) {
          threadMessages.push(...page.threadMessages.slice(0, THREAD_BACKFILL_MAX_MESSAGES - threadMessages.length));
        }
        if (!page.hasMore || !page.mentions.length) break;
        const next = page.mentions.at(-1)!.sequence;
        if (before && BigInt(next) >= BigInt(before)) throw new Error('INVALID_MASK_CURSOR');
        before = next;
      } while (valid());
      if (valid()) {
        mobileMentionReads.reconcile(key, all, readVersion);
        stateRef.current = config;
        setData({ key, state: config, mentions: all, threadMessages });
        setError(failed.current.size > 0);
        setConnectionLost(false);
        if (mobileMentionReads.hasPending(key)) {
          void flushMentionReadsRef.current(false);
        }
      }
    } catch (e) {
      if (valid()) {
        if (e && typeof e === 'object' && 'status' in e && (e.status === 403 || e.status === 404)) {
          authority.current++; failed.current.clear(); operations.current.clear();
          mobileMentionReads.forgetGroup(key);
          stateRef.current = null; setData({ key, state: null, mentions: [] }); setDrafts({ key, byOperation: new Map() });
        }
        setError(true); setConnectionLost(true);
      }
    } finally { busy.current = false; if (pending.current && current()) { pending.current = false; void reload(); } }
  }, [call, current, key]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; version.current++; }; }, []);
  useEffect(() => {
    failed.current.clear(); operations.current.clear(); version.current++; authority.current++;
    setError(false); setSaving(false); setConnectionLost(false); setDrafts({ key, byOperation: new Map() });
    if (!enabled) { stateRef.current = null; setData({ key, state: null, mentions: [] }); }
  }, [key, enabled]);
  // What the last read was started for. Opening the screen reads once; afterwards only a
  // change of the group itself asks again (plus the interval and a return to the foreground).
  const readFor = useRef<{ reload: typeof reload; change: unknown } | null>(null);
  useEffect(() => {
    if (!enabled || !focused) { readFor.current = null; return; }
    readFor.current = { reload, change: deps.current.change };
    void reload();
    const timer = setInterval(() => void reload(), 15000);
    const subscription = AppState.addEventListener('change', value => { if (value === 'active') void reload(); });
    return () => { clearInterval(timer); subscription.remove(); };
  }, [enabled, focused, reload]);
  useEffect(() => {
    if (!focused || (readFor.current?.reload === reload && readFor.current.change === change)) return;
    readFor.current = { reload, change };
    void reload();
  }, [change, focused, reload]);
  const run = useCallback((retryKey: string, work: (valid: () => boolean) => Promise<void>, draft?: Partial<ChatMaskSettings>) => {
    const generation = authority.current;
    const valid = () => current() && generation === authority.current;
    const send = async () => {
      if (!valid() || operations.current.get(retryKey) !== send) return;
      version.current++; setSaving(true); setError(failed.current.size > 0);
      try { await work(valid); if (valid()) {
        endDraft(retryKey, draft);
        if (operations.current.get(retryKey) === send) failed.current.delete(retryKey);
        setError(failed.current.size > 0);
      } }
      catch { if (valid() && operations.current.get(retryKey) === send) { failed.current.set(retryKey, send); setError(true); endDraft(retryKey, draft); } }
      finally { if (valid()) { setSaving(false); void reload();
        if (operations.current.get(retryKey) === send && !failed.current.has(retryKey)) operations.current.delete(retryKey);
      } }
    };
    // New intent supersedes only the same operation, never another setting/read.
    failed.current.delete(retryKey); operations.current.set(retryKey, send);
    if (draft) setDrafts(old => ({ key, byOperation: new Map(old.key === key ? old.byOperation : undefined).set(retryKey, draft) }));
    queue.current = queue.current.then(send, send);
  }, [current, reload, endDraft, key]);
  const action = useCallback((retryKey: string, make: (state: ChatMaskState) => ChatMaskAction, draft?: Partial<ChatMaskSettings>) => {
    let operationId = randomUUID(), value: ChatMaskAction | undefined;
    run(retryKey, async valid => {
      if (!stateRef.current || !valid()) return;
      value ??= make(stateRef.current);
      // Queued/retried participation must honor the latest saved trigger.
      if (value.type === 'participate' && (!stateRef.current.settings.enabled || stateRef.current.settings.trigger === 'always')) return;
      try {
        const response = await call('mask', { action: value, operationId });
        if (valid() && 'state' in response && response.state) {
          stateRef.current = response.state;
          setData(old => ({ ...old, key, state: response.state! }));
        }
      } catch (e) {
        if (e && typeof e === 'object' && ('code' in e && e.code === 'REVISION_CONFLICT' || 'message' in e && String(e.message).includes('REVISION_CONFLICT'))) {
          value = undefined; operationId = randomUUID();
        }
        throw e;
      }
    }, draft);
  }, [call, current, key, run]);
  const flushMentionReads = useCallback(async (includeFailed = false) => {
    if (!current()) return;
    const generation = authority.current;
    const valid = () => current() && generation === authority.current;
    const owner = getMobileAuthOwner();
    const remote = deps.current.act;
    const send = async (batch: MentionReadBatch): Promise<MentionReadSendResult> => {
      if (!isMobileAuthOwnerCurrent(owner)) return 'drop';
      try {
        if (deviceId) {
          const response = await remote('mask-mentions', { readIds: batch.readIds, operationId: batch.operationId }) as { result?: unknown };
          if (!response.result) throw new Error('INVALID_MASK_RESPONSE');
        } else {
          await api.writeMaskMentionRead(groupId, batch);
        }
        return 'ok';
      } catch (error) {
        return classifyMobileMentionReadError(error);
      }
    };
    trackMobileMentionRecovery(key, send);
    const deliveredIds: string[] = [];
    const outcome = await mobileMentionReads.flush(key, async batch => {
      const result = await send(batch);
      if (result === 'ok') deliveredIds.push(...batch.readIds);
      return result;
    }, { includeFailed });
    trackMobileMentionRecovery(key, send);
    if (!valid()) return;
    if (deliveredIds.length > 0) {
      const done = new Set(deliveredIds);
      setData(old => old.key === key ? { ...old, mentions: old.mentions.filter(m => !done.has(m.messageId)) } : old);
    }
    if (outcome.permanentFailure) setError(true);
    else setError(failed.current.size > 0);
  }, [api, current, deviceId, groupId, key]);
  flushMentionReadsRef.current = flushMentionReads;
  const markRead = useCallback((ids: string[]) => {
    if (!current() || !ids.length) return;
    // Optimistically hide acknowledged mentions immediately, then deliver/replay in background.
    mobileMentionReads.acknowledge(key, ids, randomUUID);
    void flushMentionReads(false);
  }, [current, flushMentionReads, key]);
  const lastParticipation = useRef(0);
  const homeOffline = !!state?.homeDeviceId && getPresenceAvailability(state.homeDeviceId) === false;
  useEffect(() => {
    if (!enabled || !focused || homeOffline) return;
    if (mobileMentionReads.hasPending(key)) {
      void flushMentionReads(false);
    }
  }, [enabled, flushMentionReads, focused, homeOffline, key]);
  const effectiveError = error || mobileMentionReads.hasPermanentFailure(key);
  return { loadHistory, loadOriginal, threadMessages: data.key === key ? data.threadMessages : undefined, state: state ? { ...state, status: (connectionLost || homeOffline) && state.status === 'enabled' ? 'offline' as const : state.status, settings: Object.assign({ ...state.settings, companionId: state.settings.companionId ?? state.defaultCompanionId ?? null }, ...shownDrafts) } : null, mentions, saving, error: effectiveError, reload, markRead,
    update: (patch: Partial<ChatMaskSettings>) => action(`save:${Object.keys(patch).sort().join(',')}`, s => ({ type: 'save', expectedRevision: s.revision,
      settings: { ...s.settings, companionId: s.settings.companionId ?? s.defaultCompanionId ?? null, ...patch, timeZone: s.revision ? s.settings.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone } }), { ...patch }),
    perform: (type: 'resume' | 'stop' | 'digest' | 'participate') => action(type, () => ({ type })),
    participate: () => { if (!stateRef.current?.settings.enabled || stateRef.current.settings.trigger === 'always' || Date.now() - lastParticipation.current < 2000) return;
      lastParticipation.current = Date.now(); action('participate', () => ({ type: 'participate' })); },
    retry: () => {
      let retried = false;
      if (failed.current.size) {
        retried = true;
        for (const send of failed.current.values()) queue.current = queue.current.then(send, send);
      }
      if (mobileMentionReads.hasPermanentFailure(key) || mobileMentionReads.hasPending(key)) {
        retried = true;
        void flushMentionReads(true);
      }
      if (!retried) void reload();
    },
  };
}
export type GroupPersonalMask = ReturnType<typeof useGroupPersonalMask>;

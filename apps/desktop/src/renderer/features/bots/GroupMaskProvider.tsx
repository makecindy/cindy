import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useWindowShown } from '@/hooks/useWindowVisible';
import type { ChatMaskAction, ChatMaskMention, ChatMaskState } from '../../../shared/botGroupChat';
import { BOT_GROUP_PERSONAL_REPLIES_ENABLED } from '@cindy/maker-shared/botGroupChat';
import { createOptimisticMentionReadStore, type MentionReadSendResult } from '@cindy/maker-shared/optimistic-read-state';
import {
  isRecoverableOnAuthStateChange,
  isSameOwnerAuthenticatedState,
  nonRetryableChatAuthErrorCode,
} from './chatError';
import { GroupMentionContext, GroupMaskContext, maskIdentity, type GroupMaskPresentation, type GroupMaskSettings } from './groupMaskPresentation';

const groupMaskReaders = new Map<string, ReturnType<typeof createGroupMaskReader>>();
const MASK_TERMINAL_READ_ERRORS = new Set(['CONVERSATION_NOT_FOUND', 'OWNER_CHANGED', 'HUMAN_REQUIRED', 'UNSUPPORTED_OPERATION']);
const MASK_TRANSIENT_MENTION_READ_ERRORS = new Set([
  'NETWORK_ERROR', 'CHAT_UNAVAILABLE', 'RATE_LIMITED', 'RATE_LIMIT_EXCEEDED', 'REQUEST_TIMEOUT',
  'SERVICE_ERROR', 'SERVICE_UNAVAILABLE', 'INVALID_CHAT_RESPONSE', 'REGISTRATION_RETRY',
  'CHAT_ENDPOINT_UNAVAILABLE', 'HOST_NOT_READY', 'REQUEST_FAILED', 'TRANSIENT_ERROR',
  'ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH',
]);
const desktopMentionReads = createOptimisticMentionReadStore({
  current: () => getDataOwnerGeneration(),
  isCurrent: owner => isDataOwnerGenerationCurrent(owner),
});
const pendingMentionRooms = new Set<string>();
let stopMentionRecovery: (() => void) | undefined;

async function sendDesktopMentionRead(groupId: string, batch: { readIds: string[]; operationId: string }) {
  const send = window.electronAPI?.maker?.chatServer?.mentions;
  return send?.({ groupId, ...batch });
}

function trackDesktopMentionRecovery(groupId: string): void {
  if (!desktopMentionReads.hasPending(groupId)) return;
  pendingMentionRooms.add(groupId);
  if (stopMentionRecovery) return;
  const replay = () => {
    const owner = getDataOwnerGeneration();
    for (const roomId of pendingMentionRooms) {
      let hasMore = false;
      void desktopMentionReads.flush(roomId, async batch => {
        const result = await sendDesktopMentionRead(roomId, batch);
        if (result?.ok) hasMore = result.hasMore;
        return !result ? 'retry' : result.ok ? 'ok' : classifyDesktopMentionReadError(result.errorCode);
      }, { retryInFlight: true }).then(() => {
        if (hasMore && isDataOwnerGenerationCurrent(owner)) {
          groupMaskReaders.get(groupMaskReaderKey(roomId, owner))?.refresh();
        }
      });
    }
  };
  const prune = desktopMentionReads.subscribe(() => {
    for (const roomId of pendingMentionRooms) {
      if (!desktopMentionReads.hasPending(roomId)) pendingMentionRooms.delete(roomId);
    }
    if (pendingMentionRooms.size === 0) stopMentionRecovery?.();
  });
  const stopOwner = subscribeDataOwnerGeneration(desktopMentionReads.reset);
  window.addEventListener('online', replay);
  window.addEventListener('focus', replay);
  stopMentionRecovery = () => {
    window.removeEventListener('online', replay);
    window.removeEventListener('focus', replay);
    prune();
    stopOwner();
    stopMentionRecovery = undefined;
  };
}
function classifyDesktopMentionReadError(errorCode: string): MentionReadSendResult {
  if (MASK_TERMINAL_READ_ERRORS.has(errorCode) || errorCode === 'FORBIDDEN' || errorCode === 'PERMISSION_DENIED' || errorCode === 'NOT_FOUND') return 'drop';
  if (MASK_TRANSIENT_MENTION_READ_ERRORS.has(errorCode) || errorCode.startsWith('ERR_')) return 'retry';
  return 'permanent';
}
/** Test-only reset for account-scoped optimistic mention reads. */
export function resetDesktopMentionReadStoreForTests(): void {
  desktopMentionReads.reset();
}

function groupMaskReaderKey(groupId: string, owner: ReturnType<typeof getDataOwnerGeneration>): string {
  return JSON.stringify([owner.dataOwnerId, owner.generation, groupId]);
}

function createGroupMaskReader(groupId: string, owner: ReturnType<typeof getDataOwnerGeneration>, remove: () => void) {
  const listeners = new Set<() => void>();
  type Snapshot = { state?: ChatMaskState } & ({ mentions: ChatMaskMention[] } | { mentionError: unknown });
  let inFlight: Promise<Snapshot | null> | undefined;
  let retryAfterInFlight = false;
  let stop: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let haltedAuthCode: string | null = null;
  let authRecoveryEpoch = 0;
  const current = () => listeners.size > 0 && isDataOwnerGenerationCurrent(owner);
  const refresh = () => { for (const listener of listeners) listener(); };
  const pausePolling = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const resumePolling = () => {
    if (timer !== undefined || !stop || !current()) return;
    timer = setInterval(refresh, 15000);
  };
  const handleReadError = (error: unknown, requestAuthRecovery: number) => {
    const authCode = nonRetryableChatAuthErrorCode(error);
    const terminal = Boolean(authCode) || (error instanceof Error && MASK_TERMINAL_READ_ERRORS.has(error.message));
    if (!terminal) {
      // Transient read failure (e.g. 503/timeout after auth recovery): re-enable 15s polling
      // so the provider self-heals without waiting for another push or remount.
      haltedAuthCode = null;
      resumePolling();
      return;
    }
    pausePolling();
    if (authCode && isRecoverableOnAuthStateChange(authCode) && authRecoveryEpoch !== requestAuthRecovery) {
      haltedAuthCode = null;
      retryAfterInFlight = true;
    } else {
      haltedAuthCode = authCode ?? null;
    }
  };
  async function fetchSnapshot(requestAuthRecovery: number): Promise<Snapshot | null> {
    const api = window.electronAPI.maker.chatServer;
    if (!api.mask || !api.mentions || !current()) return null;
    let state: ChatMaskState | undefined;
    if (BOT_GROUP_PERSONAL_REPLIES_ENABLED) {
      let response;
      try {
        response = await api.mask({ groupId });
      } catch (maskError) {
        handleReadError(maskError, requestAuthRecovery);
        throw maskError;
      }
      if (!current()) return null;
      if (!response.ok) {
        const maskError = new Error(response.errorCode);
        handleReadError(maskError, requestAuthRecovery);
        throw maskError;
      }
      state = response.state;
    }
    const mentions: ChatMaskMention[] = [];
    let before: string | undefined;
    try {
      while (current()) {
        const page = await api.mentions({ groupId, before });
        if (!current()) return null;
        if (!page.ok) throw new Error(page.errorCode);
        mentions.push(...page.mentions);
        if (!page.hasMore || !page.mentions.length) {
          haltedAuthCode = null;
          resumePolling();
          return { state, mentions };
        }
        before = page.mentions.at(-1)!.sequence;
      }
    } catch (mentionError) {
      handleReadError(mentionError, requestAuthRecovery);
      return current() ? { state, mentionError } : null;
    }
    return null;
  }
  return {
    refresh,
    read: () => {
      if (inFlight) return inFlight;
      const requestAuthRecovery = authRecoveryEpoch;
      retryAfterInFlight = false;
      const next = fetchSnapshot(requestAuthRecovery).finally(() => {
        if (inFlight === next) inFlight = undefined;
        const shouldRetry = retryAfterInFlight;
        retryAfterInFlight = false;
        if (!listeners.size) {
          remove();
        } else if (shouldRetry && current()) {
          queueMicrotask(() => { if (current()) refresh(); });
        }
      });
      inFlight = next;
      return next;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!stop) {
        haltedAuthCode = null;
        const unsubscribe = window.electronAPI.maker.onBotGroupChanged((event, stamp) => {
          if (!isDataOwnerPushCurrent(stamp) || event.change === 'attachments') return;
          if (!event.groupId || event.groupId === groupId) refresh();
        });
        const unsubscribeAuth = window.electronAPI?.onAuthStateChange?.((state) => {
          if (!current() || !isSameOwnerAuthenticatedState(state, owner)) return;
          if (isRecoverableOnAuthStateChange(haltedAuthCode)) {
            haltedAuthCode = null;
            authRecoveryEpoch += 1;
            refresh();
          } else if (inFlight) {
            authRecoveryEpoch += 1;
          }
        });
        stop = () => {
          unsubscribe();
          unsubscribeAuth?.();
          pausePolling();
        };
        resumePolling();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        stop?.();
        stop = undefined;
        if (!inFlight) remove();
      };
    },
  };
}

/** Server owns activation, persistence and cancellation. This adapter never sends a group reply. */
export function GroupMaskProvider({ groupId, children, visible = true }: { groupId: string; children: ReactNode; visible?: boolean }) {
  const supplied = useContext(GroupMaskContext);
  const getReaderKey = useCallback(() => groupMaskReaderKey(groupId, getDataOwnerGeneration()), [groupId]);
  const readerKey = useSyncExternalStore(subscribeDataOwnerGeneration, getReaderKey);
  return supplied ? children : <ServerMaskProvider key={readerKey} readerKey={readerKey} groupId={groupId} visible={visible}>{children}</ServerMaskProvider>;
}
function ServerMaskProvider({ groupId, children, visible, readerKey }: {
  groupId: string; children: ReactNode; visible: boolean; readerKey: string;
}) {
  const windowShown = useWindowShown();
  const [state,setState]=useState<ChatMaskState|null>(null);
  const [mentions,setMentions]=useState<ChatMaskMention[]>([]);
  const mentionReadVersion = useSyncExternalStore(desktopMentionReads.subscribe, desktopMentionReads.getVersion, desktopMentionReads.getVersion);
  const [saving,setSaving]=useState(false), [error,setError]=useState(false), [connectionLost,setConnectionLost]=useState(false);
  const readFailed = desktopMentionReads.hasPermanentFailure(groupId);
  const alive=useRef(true), version=useRef(0), authority=useRef(0), busy=useRef(false), pending=useRef(false);
  const readerRef = useRef<ReturnType<typeof createGroupMaskReader> | null>(null);
  const stateRef=useRef(state); stateRef.current=state;
  const failed=useRef(new Map<string, () => Promise<void>>());
  const operations=useRef(new Map<string, () => Promise<void>>());
  const queue=useRef(Promise.resolve());
  const lastParticipation=useRef(0);
  // Settings changes show at once; each stays until its save answers (the answer then carries it) or fails.
  const [drafts,setDrafts]=useState<ReadonlyMap<string,Partial<GroupMaskSettings>>>(new Map());
  const endDraft=useCallback((retryKey:string,draft:Partial<GroupMaskSettings>|undefined)=>{
    if(draft) setDrafts(previous=>{ if(previous.get(retryKey)!==draft) return previous; const next=new Map(previous); next.delete(retryKey); return next; });
  },[]);
  const flushMentionReadsRef = useRef<(includeFailed?: boolean) => void>(() => {});
  const reload=useCallback(async () => {
    const reader = readerRef.current;
    if (!reader || !alive.current) return;
    if (busy.current) { pending.current=true; return; }
    busy.current=true;
    const owner=getDataOwnerGeneration(), revision=version.current, readVersion=desktopMentionReads.getVersion();
    const current=()=>alive.current && readerRef.current === reader && isDataOwnerGenerationCurrent(owner) && version.current===revision;
    try {
      const snapshot = await reader.read();
      if (snapshot && current()) {
        if (snapshot.state) setState(snapshot.state);
        if ('mentionError' in snapshot) throw snapshot.mentionError;
        desktopMentionReads.reconcile(groupId, snapshot.mentions, readVersion);
        setMentions(snapshot.mentions);
        setError(failed.current.size > 0 || desktopMentionReads.hasPermanentFailure(groupId));
        setConnectionLost(false);
        if (desktopMentionReads.hasPending(groupId)) flushMentionReadsRef.current(false);
      }
    } catch (e) {
      if (current()) {
        if (e instanceof Error && ['CONVERSATION_NOT_FOUND', 'OWNER_CHANGED', 'HUMAN_REQUIRED', 'UNSUPPORTED_OPERATION'].includes(e.message)) {
          authority.current++; failed.current.clear(); operations.current.clear(); desktopMentionReads.forgetGroup(groupId); stateRef.current=null; setState(null); setMentions([]); setDrafts(new Map());
        } else { setError(true); setConnectionLost(true); }
      }
    }
    finally {
      busy.current=false;
      if(pending.current && alive.current) { pending.current=false; void reload(); }
    }
  },[groupId]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(()=>{
    const api=window.electronAPI?.maker?.chatServer;
    if (!visible || !windowShown || !api?.mask || !api.mentions) return;
    const owner = getDataOwnerGeneration();
    if (groupMaskReaderKey(groupId, owner) !== readerKey) return;
    const reader = groupMaskReaders.get(readerKey) ?? createGroupMaskReader(groupId, owner, () => groupMaskReaders.delete(readerKey));
    groupMaskReaders.set(readerKey, reader);
    readerRef.current = reader;
    const stop = reader.subscribe(reload);
    void reload();
    return () => {
      readerRef.current = null;
      version.current++;
      pending.current = false;
      stop();
    };
  },[groupId,readerKey,reload,visible,windowShown]);
  const act=useCallback((retryKey:string, makeAction:(current:ChatMaskState)=>ChatMaskAction, draft?:Partial<GroupMaskSettings>)=>{
    const owner=getDataOwnerGeneration(), generation=authority.current;
    let operationId=crypto.randomUUID();
    let action:ChatMaskAction|undefined;
    const send=async()=>{
      if(!alive.current || !isDataOwnerGenerationCurrent(owner) || generation!==authority.current || operations.current.get(retryKey)!==send || !stateRef.current) return;
      action ??= makeAction(stateRef.current);
      version.current++; setSaving(true); setError(failed.current.size > 0 || desktopMentionReads.hasPermanentFailure(groupId));
      try {
        // Recheck at dispatch too: a queued/retried keystroke can outlive a
        // switch to permanent delegation, which only an explicit disable stops.
        if (action.type === 'participate' && (!stateRef.current.settings.enabled || stateRef.current.settings.trigger === 'always')) {
          failed.current.delete(retryKey); setError(failed.current.size > 0 || desktopMentionReads.hasPermanentFailure(groupId)); return;
        }
        const response=await window.electronAPI.maker.chatServer.mask!({groupId,action,operationId});
        if(!alive.current || !isDataOwnerGenerationCurrent(owner) || generation!==authority.current) return;
        if(!response.ok) {
          // A definitive revision rejection made no change. Retry against the
          // refreshed state; transport failures retain the original idempotency key.
          if(response.errorCode === 'REVISION_CONFLICT') { action=undefined; operationId=crypto.randomUUID(); }
          throw new Error(response.errorCode);
        }
        stateRef.current=response.state; setState(response.state); endDraft(retryKey,draft); if(operations.current.get(retryKey)===send) failed.current.delete(retryKey); setError(failed.current.size > 0 || desktopMentionReads.hasPermanentFailure(groupId));
      } catch { if(alive.current && isDataOwnerGenerationCurrent(owner) && generation===authority.current && operations.current.get(retryKey)===send) {setError(true);failed.current.set(retryKey,send);endDraft(retryKey,draft);} }
      finally {if(alive.current){setSaving(false);void reload();}
        if(operations.current.get(retryKey)===send && !failed.current.has(retryKey)) operations.current.delete(retryKey);}
    };
    // A new intent for this operation replaces only its own previous failure.
    failed.current.delete(retryKey); operations.current.set(retryKey,send);
    if(draft) setDrafts(previous=>new Map(previous).set(retryKey,draft));
    queue.current=queue.current.then(send,send);
  },[groupId,reload,endDraft]);
  const flushMentionReads = useCallback((includeFailed = false) => {
    const owner = getDataOwnerGeneration(), generation = authority.current;
    const run = async () => {
      if (!alive.current || !isDataOwnerGenerationCurrent(owner) || generation !== authority.current) return;
      if (!desktopMentionReads.hasPending(groupId) && (!includeFailed || !desktopMentionReads.hasPermanentFailure(groupId))) return;
      setSaving(true);
      try {
        const deliveredIds: string[] = [];
        let latestHasMore = false;
        let latestMentions: ChatMaskMention[] | undefined;
        const outcome = await desktopMentionReads.flush(groupId, async batch => {
          if (!alive.current || !isDataOwnerGenerationCurrent(owner) || generation !== authority.current) return 'retry';
          const result = await sendDesktopMentionRead(groupId, batch);
          if (!result) return 'retry';
          if (result.ok) {
            deliveredIds.push(...batch.readIds);
            latestMentions = result.mentions;
            latestHasMore = result.hasMore;
            return 'ok';
          }
          return classifyDesktopMentionReadError(result.errorCode);
        }, { includeFailed });
        if (!alive.current || !isDataOwnerGenerationCurrent(owner) || generation !== authority.current) return;
        if (deliveredIds.length > 0) {
          const done = new Set(deliveredIds);
          setMentions(previous => {
            const base = latestMentions ?? previous;
            return base.filter(m => !done.has(m.messageId));
          });
        }
        setError(failed.current.size > 0 || outcome.permanentFailure);
        if (deliveredIds.length > 0 && latestHasMore) void reload();
      } finally {
        trackDesktopMentionRecovery(groupId);
        if (alive.current) setSaving(false);
      }
    };
    queue.current = queue.current.then(run, run);
  }, [groupId, reload]);
  flushMentionReadsRef.current = flushMentionReads;
  const visibleMentions = useMemo(
    () => desktopMentionReads.filterUnread(groupId, mentions),
    [groupId, mentions, mentionReadVersion],
  );
  const markRead = useCallback((messageIds?: readonly string[]) => {
    const ids = visibleMentions.filter(m => !messageIds || messageIds.includes(m.messageId)).map(m => m.messageId);
    if (!ids.length) return;
    // Immediately mark read locally before the request settles; transient errors replay on reconnect.
    desktopMentionReads.acknowledge(groupId, ids, () => crypto.randomUUID());
    trackDesktopMentionRecovery(groupId);
    flushMentionReads(false);
  }, [visibleMentions, groupId, flushMentionReads]);
  const retryRead = useCallback(() => {
    flushMentionReads(true);
  }, [flushMentionReads]);
  const history = useMemo(() => ({
    groupId, saving, markMentionsRead: markRead, retryRead: readFailed ? retryRead : undefined,
    unreadMentions: visibleMentions.map(m => ({ ...m, ...(m.reply ? { reply: { ...m.reply, companion: maskIdentity(m.reply.companion) } } : {}) })),
  }), [groupId, saving, markRead, visibleMentions, readFailed, retryRead]);
  // Keep shared composer, settings and attention consumers on one stable projection.
  const value=useMemo<GroupMaskPresentation|null>(()=>{
  if(!state) return null;
  const update=(patch:Partial<GroupMaskSettings>)=>act(`save:${Object.keys(patch).sort().join(',')}`,current=>({type:'save',expectedRevision:current.revision,
    settings:{...current.settings,companionId:current.settings.companionId ?? current.defaultCompanionId ?? null,...patch,timeZone:current.revision ? current.settings.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone}}),{...patch});
  return {...history,self:maskIdentity(state.self),companions:state.companions.map(maskIdentity),
    toolAccessSupported:state.toolAccessSupported,settings:Object.assign({...state.settings,companionId:state.settings.companionId ?? state.defaultCompanionId ?? null},...drafts.values()),status:connectionLost && state.status==='enabled' ? 'offline' : state.status,error,loading:false,manualRunning:state.manualRunning,
    update,retry:()=>{if(failed.current.size) for(const send of failed.current.values()) queue.current=queue.current.then(send,send);if(desktopMentionReads.hasPending(groupId) || desktopMentionReads.hasPermanentFailure(groupId)) flushMentionReads(true);else if(!failed.current.size) void reload();},
    participate:()=>{if(!stateRef.current?.settings.enabled || stateRef.current.settings.trigger==='always' || Date.now()-lastParticipation.current<2000)return;lastParticipation.current=Date.now();act('participate',()=>({type:'participate'}));},
    resume:()=>{lastParticipation.current=0;act('resume',()=>({type:'resume'}));},stopManual:()=>act('stop',()=>({type:'stop'})),
    requestDigest:()=>act('digest',()=>({type:'digest'})),digestStatus:state.digestStatus,
    attributions:{},
  };
  },[state,drafts,history,error,connectionLost,act,reload]);
  return <GroupMentionContext.Provider value={history.unreadMentions.length || readFailed ? history : null}>
    <GroupMaskContext.Provider value={value}>{children}</GroupMaskContext.Provider>
  </GroupMentionContext.Provider>;
}

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MessagesSquare, Pencil, UsersRound } from 'lucide-react';
import { isSideChatPlaceholderTitle, resolveSideChatDisplayTitle } from '@cindy/maker-shared/session-title';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Tip } from '@/components/ui/tooltip';
import { useTranslation } from 'react-i18next';
import { CCAgentSessionView } from '@/features/cc-agent/CCAgentSessionView';
import { SessionRenameInput } from '@/features/cc-agent/SessionRenameInput';
import { useSidebarNavigate } from '@/features/cc-agent/sidebar/sidebarNavigation';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useDocumentVisible, useWindowVisible } from '@/hooks/useWindowVisible';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  clearSessionAttention,
  clearSystemSessionAttention,
  registerActiveViewedSession,
  useSessionAttentionKind,
} from '@/lib/sessionAttentionStore';
import { clearDraft, discardDraft } from '@/lib/composerDraftStore';
import {
  invalidateLocalSessionReadFlight,
  readLocalSessionInFlight,
} from '@/lib/localSessionReadFlight';
import { setStatus } from '@/lib/sessionService';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { Session } from '@/lib/ccAgent.types';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { SidebarHostSessionProvider } from '../../lib/sidebarHostSession';
import { mergeSidebarWindowBack } from '../../lib/mergeSidebarWindowBack';
import { closeTab } from '../../store';
import type { TabKindBodyProps } from '../../types';
import {
  cancelPendingSideChat,
  getPendingSideChat,
  removePendingSideChat,
  setPendingSideChatQueuedSend,
  subscribePendingSideChat,
} from './pendingSideChat';
import {
  consumeSideChatRenameRequest,
  removeSideChatTitle,
  renameSideChatSession,
  seedSideChatTitle,
  subscribeSideChatRename,
  useSideChatEffectiveTitle,
} from './sideChatTitleStore';
import { sideChatTaskRoute, type SideChatState } from './state';

export function SideChatTabBody({ state, ctx, active, shellVisible = true }: TabKindBodyProps<SideChatState>) {
  const { t } = useTranslation();
  const [returning, setReturning] = useState(false);
  const returnToMain = useCallback(async () => {
    setReturning(true);
    try { await mergeSidebarWindowBack(ctx.sessionId); }
    catch { toast.error(t('chat.sideChat.failed')); }
    finally { setReturning(false); }
  }, [ctx.sessionId, t]);
  useEffect(() => {
    if (!isSidebarWindow()) return;
    return ctx.setCloseInterceptor(async () => { await returnToMain(); return false; });
  }, [ctx, returnToMain]);
  if (isSidebarWindow()) return <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
    <p className="text-sm leading-5 text-muted-foreground">{t('chat.sideChat.mainWindowDescription')}</p>
    <Button disabled={returning} onClick={() => void returnToMain()}>{t('chat.sideChat.returnToMain')}</Button>
  </div>;
  return <AttachedSideChat state={state} ctx={ctx} active={active} shellVisible={shellVisible} />;
}

function AttachedSideChat({ state, ctx, active, shellVisible = true }: TabKindBodyProps<SideChatState>) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const navigate = useSidebarNavigate();
  const windowVisible = useWindowVisible(Boolean(active && shellVisible));
  const documentVisible = useDocumentVisible(Boolean(active && shellVisible));
  const viewVisible = Boolean(active && shellVisible && windowVisible);
  const chatRealtime = Boolean(active && shellVisible && documentVisible);
  const pending = useSyncExternalStore(
    subscribePendingSideChat,
    () => getPendingSideChat(ctx.tabId),
  );
  const childId = pending ? (pending.status === 'ready' ? pending.childSession?.id ?? null : null) : state.sessionId;
  const awaitingSessionCreation = pending?.status === 'creating';
  const creationFailed = pending?.status === 'failed';
  const closeChildId = childId ?? (creationFailed ? pending?.childSession?.id : undefined);
  const effectiveSessionId = childId ?? pending?.draftKey ?? null;
  const effectiveDraftKey = pending?.draftKey;
  const pendingChildSession = pending?.childSession?.id === childId ? pending.childSession : null;
  const pendingChildRef = useRef<Session | null>(null);
  pendingChildRef.current = pendingChildSession;
  const pendingDraftKeyRef = useRef<string | undefined>(undefined);
  pendingDraftKeyRef.current = pending?.draftKey;
  const retiredChildRef = useRef<string | null>(null);
  const linkedChildRef = useRef<string | null>(null);
  const pendingClose = useRef<Promise<boolean> | null>(null);
  const [linkedChild, setLinkedChild] = useState<string | null>(null);
  const [collaboration, setCollaboration] = useState<{ childId: string; role: Session['orcaRole'] } | null>(null);
  const [remoteSession, setRemoteSession] = useState<Session | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [unavailableChild, setUnavailableChild] = useState<string | null>(null);
  const [registeredChild, setRegisteredChild] = useState<string | null>(null);
  const readAttempt = useRef<{ id: string; attempted: boolean } | null>(null);
  const sideChatAttentionKind = useSessionAttentionKind(childId ?? '', state.deviceId);
  const sideChatRemoteActivity = useRemoteSessionActivity(childId ?? '', state.deviceId);
  useEffect(() => {
    if (!viewVisible || !childId) return;
    return registerActiveViewedSession(childId, state.deviceId);
  }, [childId, state.deviceId, viewVisible]);
  useEffect(() => {
    if (!viewVisible || !childId) {
      readAttempt.current = null;
      return;
    }
    if (state.deviceId) {
      if (sideChatRemoteActivity?.phase !== 'completed' || !sideChatRemoteActivity.attention) return;
      clearSessionAttention(childId, { intent: 'passive', deviceId: state.deviceId });
      return;
    }
    if (readAttempt.current?.id !== childId) readAttempt.current = { id: childId, attempted: false };
    if (sideChatAttentionKind === 'done') {
      if (clearSessionAttention(childId, { intent: 'passive', dismissReadCompletions: true })) readAttempt.current.attempted = true;
    } else if (sideChatAttentionKind === undefined && !readAttempt.current.attempted && window.electronAPI?.platform === 'win32') {
      clearSystemSessionAttention(childId, 'passive', undefined, { dismissReadCompletions: true });
      readAttempt.current.attempted = true;
    }
  }, [childId, sideChatAttentionKind, sideChatRemoteActivity, state.deviceId, viewVisible]);
  const readChild = useCallback(async (id: string) => (state.deviceId
    ? await window.electronAPI.deviceLink.invoke(state.deviceId, 'local-db:sessions:get', [id])
    : await readLocalSessionInFlight(id)) as Session | null, [state.deviceId]);
  useEffect(() => {
    if (childId && pendingChildSession?.title) {
      seedSideChatTitle(childId, pendingChildSession.title, state.deviceId);
    }
    if (childId && state.deviceId) remoteProjectsStore.pinSessionOrigin(state.deviceId, childId);
    if (childId && state.deviceId && pendingChildSession) {
      setRemoteSession(previous => previous?.id === childId
        ? previous
        : { ...pendingChildSession, id: childId, deviceLinkDeviceId: state.deviceId! });
    }
    setRegisteredChild(childId);
  }, [childId, pendingChildSession, state.deviceId]);
  useEffect(() => {
    const deviceId = state.deviceId;
    if (!childId) return;
    const owner = getDataOwnerGeneration();
    let disposed = false;
    let unavailable = false;
    let bufferedPatch: Partial<Session> = {};
    const valid = () => !disposed && isDataOwnerGenerationCurrent(owner);
    const dismiss = (status: 'archived' | 'deleted' = 'deleted') => {
      if (!valid() || unavailable) return;
      unavailable = true;
      retiredChildRef.current = childId;
      setUnavailableChild(childId);
      makerChatStore.purgeSession(childId);
      if (status === 'deleted') {
        removeSideChatTitle(childId);
        makerChatStore.closeSessionQuery(childId);
        discardDraft(childId);
        if (pendingDraftKeyRef.current && pendingDraftKeyRef.current !== childId) {
          discardDraft(pendingDraftKeyRef.current);
        }
      }
      removePendingSideChat(ctx.tabId);
      void closeTab(ctx.sessionId, ctx.tabId, { skipBeforeClose: true })
        .catch(() => { if (valid()) toast.error(t('chat.sideChat.closeFailed')); });
    };
    const updateCollaboration = (snapshot: Partial<Session>) => {
      if (snapshot.sideChatPromoted) {
        linkedChildRef.current = childId;
        setLinkedChild(childId);
      }
      if (snapshot.orcaRole !== undefined) setCollaboration({ childId, role: snapshot.orcaRole });
    };
    const applyPatch = (payload: { sessionId?: string; patch?: Partial<Session> } | null) => {
      if (!valid() || unavailable || payload?.sessionId !== childId || !payload.patch) return;
      bufferedPatch = { ...bufferedPatch, ...payload.patch };
      if (payload.patch.status === 'deleted' || (payload.patch.status === 'archived'
        && (bufferedPatch.sideChatPromoted || linkedChildRef.current === childId))) {
        dismiss(payload.patch.status); return;
      }
      if (typeof payload.patch.title === 'string') {
        seedSideChatTitle(childId, payload.patch.title, deviceId);
      }
      updateCollaboration(payload.patch);
      if (deviceId) {
        setRemoteSession(previous => {
          const base = previous?.id === childId
            ? previous
            : pendingChildRef.current?.id === childId
              ? pendingChildRef.current
              : null;
          return base
            ? { ...base, ...payload.patch, id: childId, deviceLinkDeviceId: deviceId }
            : previous;
        });
      }
    };
    const off = deviceId ? window.electronAPI.deviceLink.onRemotePush((push, stamp) => {
      if (push.deviceId !== deviceId || push.channel !== 'local-db:sessions:patched'
        || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
      applyPatch(push.payload as { sessionId?: string; patch?: Partial<Session> } | null);
    }) : window.electronAPI.localDb.sessionsPush.onPatched((payload, stamp) => {
      if (isDataOwnerPushCurrent(stamp)) applyPatch(payload);
    });
    setLoadFailed(false);
    const read = async () => {
      if (!active || !shellVisible) return;
      const value = await readChild(childId);
      if (!valid() || unavailable) return;
      if (!value) { dismiss(); return; }
      if (value.id !== childId || value.parentSessionId !== ctx.sessionId) {
        throw new Error('Side chat owner mismatch');
      }
      if (value.status === 'deleted' || (value.status === 'archived' && value.sideChatPromoted && value.orcaRole !== 'lead')) {
        dismiss(value.status); return;
      }
      if (value.source !== 'side-chat' && !value.sideChatPromoted) throw new Error('Side chat owner mismatch');
      const merged = { ...value, ...bufferedPatch };
      if (typeof merged.title === 'string') {
        seedSideChatTitle(childId, merged.title, deviceId);
      }
      updateCollaboration(merged);
      if (!deviceId) return;
      const snapshot: Session = { ...merged, id: childId, deviceLinkDeviceId: deviceId };
      remoteProjectsStore.mergeDeviceSessions(deviceId,
        remoteProjectsStore.getDeviceName(deviceId) ?? '', [snapshot]);
      setRemoteSession(snapshot);
    };
    void read().catch(() => { if (valid() && !unavailable) setLoadFailed(true); });
    return () => { disposed = true; off(); };
  }, [active, childId, ctx.sessionId, ctx.tabId, readChild, retry, shellVisible, state.deviceId, t]);
  const close = useCallback(() => {
    const childId = closeChildId;
    if (!childId) {
      const currentPending = cancelPendingSideChat(ctx.tabId);
      if (currentPending) {
        if (currentPending.hasTransferredAttachments) clearDraft(currentPending.draftKey);
        else discardDraft(currentPending.draftKey);
        removePendingSideChat(ctx.tabId);
      }
      return Promise.resolve(true);
    }
    if (pendingClose.current) return pendingClose.current;
    const owner = getDataOwnerGeneration();
    const current = () => isDataOwnerGenerationCurrent(owner);
    const matches = (row: Session | null): row is Session => row?.id === childId
      && row.parentSessionId === ctx.sessionId && (row.source === 'side-chat' || row.sideChatPromoted === true);
    const archive = async (snapshot: Session) => {
      const confirmArchive = (showWorkers: boolean) => confirm({
        title: t('chat.sideChat.closeTitle'),
        description: t(showWorkers ? 'chat.sideChat.closeDescriptionRunning' : 'chat.sideChat.closeDescription'),
        confirmText: t('chat.sideChat.closeConfirm'),
      });
      const canCommit = () => current() && retiredChildRef.current !== childId;
      const warnsAboutWorkers = snapshot.orcaRole !== null;
      if (snapshot.status === 'archived' && !warnsAboutWorkers) return canCommit();
      if (!await confirmArchive(warnsAboutWorkers) || !canCommit()) return false;
      if (snapshot.status !== 'archived' && !warnsAboutWorkers) {
        const latest = await readChild(childId);
        if (!canCommit() || !matches(latest) || latest.status !== 'active') return false;
        if (latest.orcaRole !== null && (!await confirmArchive(true) || !canCommit())) return false;
      }
      if (state.deviceId) {
        await window.electronAPI.deviceLink.invoke(state.deviceId, 'local-db:sessions:patch-meta', [
          childId, { status: 'archived', archiveSideChatParentId: ctx.sessionId },
        ]);
      } else {
        invalidateLocalSessionReadFlight(childId);
        try {
          await window.electronAPI.localDb.sessions.archiveLinkedSideChat(childId, ctx.sessionId);
        } finally {
          invalidateLocalSessionReadFlight(childId);
        }
      }
      if (current()) makerChatStore.purgeSession(childId);
      return current();
    };
    const request = (async () => {
      try {
        const latest = await readChild(childId);
        if (!current() || !matches(latest)) return false;
        if (latest.status === 'deleted') return true;
        if (latest.sideChatPromoted) return await archive(latest);
        try {
          await setStatus(childId, 'deleted', state.deviceId ? { kind: 'device-link', deviceId: state.deviceId } : { kind: 'local' },
            undefined, 'side-chat');
        } catch (error) {
          if (extractIpcError(error)?.code !== 'PRECONDITION_FAILED' || !current()) throw error;
          const linked = await readChild(childId);
          if (current() && matches(linked) && linked.sideChatPromoted && linked.status === 'active') return await archive(linked);
          throw error;
        }
        if (!current()) return false;
        removeSideChatTitle(childId);
        makerChatStore.closeSessionQuery(childId);
        makerChatStore.purgeSession(childId);
        discardDraft(childId);
        if (pendingDraftKeyRef.current && pendingDraftKeyRef.current !== childId) {
          discardDraft(pendingDraftKeyRef.current);
        }
        removePendingSideChat(ctx.tabId);
        return true;
      } catch {
        if (current() && retiredChildRef.current !== childId) toast.error(t('chat.sideChat.closeFailed'));
        return false;
      }
    })();
    pendingClose.current = request;
    void request.then(() => { if (pendingClose.current === request) pendingClose.current = null; });
    return request;
  }, [closeChildId, confirm, ctx.sessionId, ctx.tabId, readChild, state.deviceId, t]);
  useEffect(() => ctx.setCloseInterceptor(close), [ctx, close]);
  const effectiveTitle = useSideChatEffectiveTitle(childId, state.deviceId, { fetchIfMissing: false });
  const displayTitle = resolveSideChatDisplayTitle(effectiveTitle, t('chat.sideChat.title'));
  const canRename = Boolean(childId && !awaitingSessionCreation && !creationFailed);
  const [editingChildId, setEditingChildId] = useState<string | null>(null);
  const isEditing = Boolean(childId && canRename && editingChildId === childId);
  const [editValue, setEditValue] = useState('');
  const committedRef = useRef(false);
  const [renameRequestTick, setRenameRequestTick] = useState(0);
  const startEditing = useCallback(() => {
    if (!canRename || !childId) return;
    setEditValue(isSideChatPlaceholderTitle(effectiveTitle) ? '' : displayTitle);
    committedRef.current = false;
    setEditingChildId(childId);
  }, [canRename, childId, displayTitle, effectiveTitle]);
  useEffect(
    () => subscribeSideChatRename(ctx.tabId, () => setRenameRequestTick((value) => value + 1)),
    [ctx.tabId],
  );
  useEffect(() => {
    if (!active || !shellVisible || !canRename) return;
    if (!consumeSideChatRenameRequest(ctx.tabId)) return;
    startEditing();
  }, [active, canRename, ctx.tabId, renameRequestTick, shellVisible, startEditing]);
  const commitTitle = useCallback(
    async (raw: string) => {
      if (committedRef.current) return;
      committedRef.current = true;
      const trimmed = raw.trim();
      setEditingChildId(null);
      if (!childId || !trimmed) return;
      if (
        trimmed === effectiveTitle ||
        (!isSideChatPlaceholderTitle(effectiveTitle) && trimmed === displayTitle)
      ) {
        return;
      }
      await renameSideChatSession(
        childId,
        trimmed,
        state.deviceId,
        t('ccAgent.sidebar.renameFailed'),
      );
    },
    [childId, displayTitle, effectiveTitle, state.deviceId, t],
  );
  const handlePendingSendStateChange = useCallback((queued: boolean) => {
    return setPendingSideChatQueuedSend(ctx.tabId, queued);
  }, [ctx.tabId]);
  const handlePendingDraftSettled = useCallback(() => {
    if (!state.sessionId) return;
    removePendingSideChat(ctx.tabId);
  }, [ctx.tabId, state.sessionId]);
  if (unavailableChild && unavailableChild === childId) return null;
  const role = collaboration?.childId === childId ? collaboration?.role : undefined;
  const collaborationActive = role === 'lead';
  const collaborationEnded = childId !== null && linkedChild === childId && role === null;
  const effectiveSnapshot = remoteSession?.id === childId
    ? remoteSession
    : pendingChildSession
      ? (state.deviceId ? { ...pendingChildSession, deviceLinkDeviceId: state.deviceId } : pendingChildSession)
      : !childId
        ? pending?.previewSession ?? null
        : null;
  const content = <SidebarHostSessionProvider sessionId={ctx.sessionId}>
    <div className="chat-rail-compact flex h-full min-h-0 flex-col">
      <div className="mx-4 border-b border-[var(--border-default)] py-3">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {isEditing && canRename && childId ? (
              <SessionRenameInput
                sessionId={childId}
                value={editValue}
                placeholder={t('chat.sideChat.title')}
                onValueChange={setEditValue}
                onCommit={(raw) => void commitTitle(raw)}
                onCancel={() => {
                  committedRef.current = true;
                  setEditingChildId(null);
                }}
                containerClassName="min-w-0 flex-1"
                inputClassName="h-7 text-13 font-medium text-[var(--text-primary)]"
              />
            ) : (
              <>
                <span
                  data-testid="side-chat-title"
                  title={displayTitle}
                  onDoubleClick={canRename ? startEditing : undefined}
                  className="min-w-0 truncate text-13 font-medium leading-5 text-[var(--text-primary)]"
                >
                  {displayTitle}
                </span>
                {canRename && (
                  <Tip text={t('ccAgent.sidebar.sessionMenu.rename')}>
                    <Button
                      size="xs"
                      variant="secondary"
                      tone="quiet"
                      data-testid="side-chat-rename-button"
                      aria-label={t('ccAgent.sidebar.sessionMenu.rename')}
                      onClick={startEditing}
                      className="w-6 px-0 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </Button>
                  </Tip>
                )}
              </>
            )}
          </div>
          {childId && linkedChild === childId && (collaborationActive || collaborationEnded) && <Button size="sm" variant="secondary" tone="quiet" className="shrink-0"
            onClick={() => {
              const route = sideChatTaskRoute(childId, state.deviceId);
              if (collaborationActive) navigate(route, { state: { orcaWorkersReveal: { leadSessionId: childId } } });
              else navigate(route);
            }}>
            {collaborationActive
              ? <><UsersRound aria-hidden="true" size={14} />{t('chat.sideChat.viewCollaboration')}</>
              : <><MessagesSquare aria-hidden="true" size={14} />{t('chat.sideChat.openConversation')}</>}
          </Button>}
        </div>
        <p className="mt-1 text-12 leading-[1.45] text-[var(--text-secondary)]">{t('chat.sideChat.context')}</p>
        {collaborationEnded && <p className="mt-0.5 text-12 leading-[1.45] text-[var(--text-secondary)]">{t('chat.sideChat.openFromTaskList')}</p>}
      </div>
      {creationFailed && <ErrorNotice
        className="mx-4 mt-3 shrink-0"
        message={pending?.errorMessage ?? t('chat.sideChat.failed')}
        actions={pending?.onRetry && <Button size="sm" compact onClick={() => pending.onRetry?.()}>{t('commonUi.retry')}</Button>}
      />}
      <div className="min-h-0 flex-1">
        {state.deviceId && !effectiveSnapshot && (loadFailed || remoteSession?.id !== childId) ? <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-sm leading-5 text-muted-foreground">{t(loadFailed ? 'chat.sideChat.failed' : 'chat.sideChat.opening')}</p>
          {loadFailed && <Button onClick={() => setRetry(value => value + 1)}>{t('commonUi.retry')}</Button>}
        </div> : effectiveSessionId && (!state.deviceId || registeredChild === childId || Boolean(effectiveSnapshot)) && <CCAgentSessionView
          key={ctx.tabId}
          sessionIdProp={effectiveSessionId}
          sessionSnapshotProp={effectiveSnapshot}
          draftKeyProp={effectiveDraftKey}
          awaitingSessionCreation={awaitingSessionCreation}
          creationFailed={creationFailed}
          onPendingSendStateChange={pending ? handlePendingSendStateChange : undefined}
          onPendingDraftSettled={pending && state.sessionId ? handlePendingDraftSettled : undefined}
          compact
          compactToolbar
          viewVisible={viewVisible}
          chatRealtime={chatRealtime}
          disableAutofocus={!viewVisible}
          focusComposerOnOpen={Boolean(pending && viewVisible)}
          navigationMode="sidebar-embedded"
          sidebarTargetSessionId={ctx.sessionId}
        />}
      </div>
    </div>
  </SidebarHostSessionProvider>;
  return content;
}

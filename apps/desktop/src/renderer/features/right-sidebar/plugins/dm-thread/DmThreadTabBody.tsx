import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { UnavailableWorktreeProvider } from '@/contexts/WorktreeContext';
import { Spinner } from '@/components/ui/spinner';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { makerChatStore } from '@/lib/makerChatStore';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import type { ComposerBotMention } from '@/lib/fileTypes';
import {
  ensureBotProfilesLoaded,
  hasLoadedBotProfiles,
  useBotProfiles,
} from '@/features/bots/botStore';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { withoutShadowedBots } from '@/features/bots/companionCloudPresentation';
import { isDmThreadUnavailable, useBotDmThreadList } from '@/features/bots/botDmThreads';
import {
  BotDmThreadPanel,
  type BotDmThreadPanelState,
} from '@/features/bots/BotDmThreadViews';
import type { DmThreadTabState } from '@/features/bots/botGroupSidebarSession';
import { followDmTopicRead, newTopicTitle, topicTabTitle, useConfirmedDmTopicTitle } from '@/features/bots/dmTopicTitle';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';
import {
  commitRemoteBotDmThreadSession,
  resolveRemoteBotDmThreadSession,
  useRemoteBotDmThreadProfile,
} from '@/features/bots/remoteBotDmThreads';
import { isTabPinned } from '../../tabPins';
import { closeTab } from '../../store';
import type { TabKindBodyProps } from '../../types';

const DM_TOPIC_TITLE_LIMIT = 60;

function dmEnsureTitle(text: string | undefined): string {
  const line = text?.replace(/\s+/g, ' ').trim() ?? '';
  return line.length > DM_TOPIC_TITLE_LIMIT ? `${line.slice(0, DM_TOPIC_TITLE_LIMIT - 1)}…` : line;
}

function useCloseDmThreadTab(sessionId: string, tabId: string) {
  return useCallback(() => {
    if (!isTabPinned(sessionId, tabId)) void closeTab(sessionId, tabId).catch(() => undefined);
  }, [sessionId, tabId]);
}

export function DmThreadTabBody(props: TabKindBodyProps<DmThreadTabState>) {
  const { state, ctx } = props;
  const sessionTitle = topicTabTitle(useConfirmedDmTopicTitle(state.threadSessionId, state.deviceId));
  const lastSave = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionTitle || sessionTitle === state.title) return;
    const save = JSON.stringify([ctx.sessionId, ctx.tabId, state.deviceId, state.threadSessionId, sessionTitle]);
    if (lastSave.current === save) return;
    lastSave.current = save;
    ctx.patchState({ title: sessionTitle });
  }, [ctx, sessionTitle, state.deviceId, state.threadSessionId, state.title]);
  return props.state.deviceId
    ? <RemoteDmThreadTabBody key={`${props.state.deviceId}:${props.state.rootSessionId}:${props.state.rootClientId}`} {...props} />
    : <LocalDmThreadTabBody {...props} />;
}

function RemoteDmThreadTabBody({
  state,
  ctx,
  active = true,
  shellVisible = true,
}: TabKindBodyProps<DmThreadTabState>) {
  const deviceId = state.deviceId as string;
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const windowShown = useWindowShown();
  const visible = active && shellVisible && windowShown;
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const rootSessionId = state.rootSessionId || ctx.sessionId;
  const { profile, supported } = useRemoteBotDmThreadProfile(
    deviceId,
    state.botId || null,
    Boolean(state.botId && rootSessionId),
    rootSessionId,
  );
  const capability = supported ? 'supported' : profile === undefined ? 'pending' : 'unsupported';
  const capabilityRef = useRef(capability);
  capabilityRef.current = capability;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const bot = useMemo<BotChatIdentity | null>(() => {
    if (!state.botId) return null;
    return {
      id: state.botId,
      name: profile?.name || state.botName || '',
      avatar: profile?.avatar ?? null,
      avatarColor: profile?.avatarColor ?? null,
      deviceId,
      ...(state.deviceName ? { deviceName: state.deviceName } : {}),
    };
  }, [deviceId, profile?.avatar, profile?.avatarColor, profile?.name, state.botId, state.botName, state.deviceName]);
  const topicProjections = useMemo(
    () => (supported && profile ? profile.sessions : []).filter(
      (session) => session.role === 'thread' && session.status !== 'deleted'
        && session.threadRoot?.rootSessionId === rootSessionId,
    ),
    [profile, rootSessionId, supported],
  );
  const topicSessionIds = useMemo(
    () => topicProjections.map((session) => session.id).sort(),
    [topicProjections],
  );
  const { threads, reload } = useBotDmThreadList(
    state.botId || null,
    rootSessionId || null,
    topicSessionIds,
    visible && supported,
    deviceId,
  );
  const [panelState, setPanelState] = useState<BotDmThreadPanelState>({ kind: 'opening' });
  const attemptRef = useRef(0);
  const readySessionRef = useRef<string | null>(null);
  const titleRef = useRef(state.title);
  titleRef.current = state.title;
  const threadSessionIdRef = useRef(state.threadSessionId);
  threadSessionIdRef.current = state.threadSessionId;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const projectionsRef = useRef(topicProjections);
  projectionsRef.current = topicProjections;

  const ensureThread = useCallback(() => {
    if (!state.botId || !rootSessionId || !state.rootClientId) return;
    if (!visibleRef.current || capabilityRef.current !== 'supported') return;
    const request = ++attemptRef.current;
    const ownerSnapshot = getDataOwnerGeneration();
    setPanelState({ kind: 'opening' });
    const rootMessage = makerChatStore
      .getSnapshot(rootSessionId)
      .messages.find((message) => message.clientId === state.rootClientId);
    const derivedTitle = newTopicTitle(rootMessage?.content);
    if (derivedTitle && !titleRef.current) {
      titleRef.current = derivedTitle;
      ctx.patchState({ title: derivedTitle });
    }
    const projection = projectionsRef.current.find((session) =>
      session.threadRoot?.rootSessionId === rootSessionId
      && session.threadRoot.rootClientId === state.rootClientId);
    const knownSessionId = state.threadSessionId
      ?? threadsRef.current.get(state.rootClientId)?.sessionId
      ?? projection?.id
      ?? null;
    const keepReadTitle = knownSessionId ? followDmTopicRead(knownSessionId, deviceId) : null;
    void resolveRemoteBotDmThreadSession({
      deviceId,
      botId: state.botId,
      rootSessionId,
      rootClientId: state.rootClientId,
      title: dmEnsureTitle(rootMessage?.content),
      knownSessionId,
      isCurrent: () => request === attemptRef.current && isDataOwnerGenerationCurrent(ownerSnapshot)
        && visibleRef.current && capabilityRef.current === 'supported',
    }).then((resolved) => {
      if (request !== attemptRef.current || !isDataOwnerGenerationCurrent(ownerSnapshot)) return;
      if (!resolved.ok) {
        setPanelState(resolved.kind === 'unavailable'
          ? { kind: 'unavailable' }
          : {
              kind: 'failed',
              message: tRef.current(resolved.kind === 'rootUnavailable'
                ? 'bots.dmThread.rootUnavailable'
                : 'bots.dmThread.openFailed'),
            });
        return;
      }
      try {
        commitRemoteBotDmThreadSession(deviceId, state.deviceName, resolved.session);
      } catch {
        setPanelState({ kind: 'failed', message: tRef.current('bots.dmThread.openFailed') });
        return;
      }
      if (resolved.session.id === knownSessionId) keepReadTitle?.(resolved.session.title);
      readySessionRef.current = resolved.session.id;
      setPanelState({ kind: 'ready', sessionId: resolved.session.id });
      if (resolved.session.id !== threadSessionIdRef.current) {
        threadSessionIdRef.current = resolved.session.id;
        ctx.patchState({ threadSessionId: resolved.session.id });
      }
      reload();
    });
  }, [ctx, deviceId, reload, rootSessionId, state.botId, state.deviceName, state.rootClientId, state.threadSessionId]);

  useEffect(() => {
    if (capability === 'pending') {
      setPanelState((current) => (current.kind === 'opening' ? current : { kind: 'opening' }));
      return;
    }
    if (capability === 'unsupported') {
      attemptRef.current += 1;
      readySessionRef.current = null;
      setPanelState((current) => (current.kind === 'unavailable' ? current : { kind: 'unavailable' }));
      return;
    }
    if (state.threadSessionId && readySessionRef.current === state.threadSessionId) {
      setPanelState({ kind: 'ready', sessionId: state.threadSessionId });
      return;
    }
    if (!visible) return;
    ensureThread();
    return () => {
      attemptRef.current += 1;
    };
  }, [capability, ensureThread, ownerKey, state.threadSessionId, visible]);

  const handleClose = useCloseDmThreadTab(ctx.sessionId, ctx.tabId);

  if (!bot || !rootSessionId || !state.rootClientId) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <Spinner size={18} className="text-[var(--text-tertiary)]" />
      </div>
    );
  }

  const openThread = threads.get(state.rootClientId);
  const content = (
    <BotDmThreadPanel
      key={`${deviceId}:${state.rootClientId}:${ownerKey}`}
      embedded
      visible={visible && supported}
      deviceId={deviceId}
      bot={bot}
      rootSessionId={rootSessionId}
      sidebarSessionId={ctx.sessionId}
      rootClientId={state.rootClientId}
      state={panelState}
      mentions={[]}
      replyCount={openThread?.replyCount}
      onRetry={ensureThread}
      onClose={handleClose}
    />
  );

  if (isSidebarWindow()) {
    return (
      <MemoryRouter
        initialEntries={[
          `/bots/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(rootSessionId)}`,
        ]}
      >
        <UnavailableWorktreeProvider>{content}</UnavailableWorktreeProvider>
      </MemoryRouter>
    );
  }
  return content;
}

function LocalDmThreadTabBody({
  state,
  ctx,
  active = true,
  shellVisible = true,
}: TabKindBodyProps<DmThreadTabState>) {
  const { t } = useTranslation();
  const windowShown = useWindowShown();
  const visible = active && shellVisible && windowShown;
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const rootSessionId = state.rootSessionId || ctx.sessionId;
  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();

  useEffect(() => {
    if (!hasLoadedBotProfiles()) {
      void ensureBotProfilesLoaded().catch(() => undefined);
    }
  }, [ownerKey]);

  const profile = useMemo(
    () => profiles.find((candidate) => candidate.id === state.botId),
    [profiles, state.botId],
  );

  const bot = useMemo<BotChatIdentity | null>(() => {
    if (!state.botId) return null;
    if (profile) {
      return {
        id: profile.id,
        templateId: profile.templateId,
        name: profile.name,
        avatar: profile.avatar ?? null,
        avatarColor: profile.avatarColor ?? null,
      };
    }
    return {
      id: state.botId,
      name: '',
      avatar: null,
      avatarColor: null,
    };
  }, [profile, state.botId]);

  const mentions = useMemo<ComposerBotMention[]>(() => {
    const raw = profiles
      .filter(
        (candidate) =>
          candidate.id !== state.botId &&
          candidate.enabled !== false &&
          (candidate.status === undefined || candidate.status === 'active'),
      )
      .map((candidate) => ({
        id: candidate.id,
        name: candidate.name,
        ...(candidate.description?.trim() ? { description: candidate.description } : {}),
      }));
    return withoutShadowedBots(raw, cloud);
  }, [cloud, profiles, state.botId]);

  const topicProjections = useMemo(
    () =>
      (profile?.sessions ?? []).filter(
        (session) =>
          session.role === 'thread' &&
          session.status !== 'deleted' &&
          session.threadRoot?.rootSessionId === rootSessionId,
      ),
    [profile?.sessions, rootSessionId],
  );
  const topicSessionIds = useMemo(
    () => topicProjections.map((session) => session.id).sort(),
    [topicProjections],
  );
  const { threads, reload } = useBotDmThreadList(
    state.botId || null,
    rootSessionId || null,
    topicSessionIds,
    visible,
  );

  const [panelState, setPanelState] = useState<BotDmThreadPanelState>(() =>
    state.threadSessionId
      ? { kind: 'ready', sessionId: state.threadSessionId }
      : { kind: 'opening' },
  );
  const attemptRef = useRef(0);
  const titleRef = useRef(state.title);
  titleRef.current = state.title;
  const threadSessionIdRef = useRef(state.threadSessionId);
  threadSessionIdRef.current = state.threadSessionId;

  const ensureThread = useCallback(() => {
    if (!state.botId || !rootSessionId || !state.rootClientId) return;
    const request = ++attemptRef.current;
    const owner = getDataOwnerGeneration();
    setPanelState({ kind: 'opening' });
    const rootMessage = makerChatStore
      .getSnapshot(rootSessionId)
      .messages.find((message) => message.clientId === state.rootClientId);
    const derivedTitle = newTopicTitle(rootMessage?.content);
    if (derivedTitle && !titleRef.current) {
      titleRef.current = derivedTitle;
      ctx.patchState({ title: derivedTitle });
    }
    void window.electronAPI.localDb.bots.dmThread
      .ensure({
        botId: state.botId,
        rootSessionId,
        rootClientId: state.rootClientId,
        title: dmEnsureTitle(rootMessage?.content),
      })
      .then((result) => {
        if (request !== attemptRef.current || !isDataOwnerGenerationCurrent(owner)) return;
        if (!result.ok) {
          setPanelState({
            kind: 'failed',
            message: t(
              result.errorCode === 'ROOT_UNAVAILABLE'
                ? 'bots.dmThread.rootUnavailable'
                : 'bots.dmThread.openFailed',
            ),
          });
          return;
        }
        setPanelState({ kind: 'ready', sessionId: result.sessionId });
        if (result.sessionId !== threadSessionIdRef.current) {
          threadSessionIdRef.current = result.sessionId;
          ctx.patchState({ threadSessionId: result.sessionId });
        }
        reload();
      })
      .catch((error) => {
        if (request !== attemptRef.current || !isDataOwnerGenerationCurrent(owner)) return;
        setPanelState(isDmThreadUnavailable(error)
          ? { kind: 'unavailable' } : { kind: 'failed', message: t('bots.dmThread.openFailed') });
      });
  }, [ctx, reload, rootSessionId, state.botId, state.rootClientId, t]);

  useEffect(() => {
    if (state.threadSessionId) {
      setPanelState({ kind: 'ready', sessionId: state.threadSessionId });
      return;
    }
    ensureThread();
    return () => {
      attemptRef.current += 1;
    };
  }, [ensureThread, ownerKey, state.threadSessionId]);

  const handleClose = useCloseDmThreadTab(ctx.sessionId, ctx.tabId);

  if (!bot || !rootSessionId || !state.rootClientId) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <Spinner size={18} className="text-[var(--text-tertiary)]" />
      </div>
    );
  }

  const openThread = threads.get(state.rootClientId);
  const content = (
    <BotDmThreadPanel
      key={`${state.rootClientId}:${ownerKey}`}
      embedded
      visible={visible}
      bot={bot}
      rootSessionId={rootSessionId}
      sidebarSessionId={ctx.sessionId}
      rootClientId={state.rootClientId}
      state={panelState}
      focusMessageId={state.focusMessageId}
      focusNonce={state.focusNonce}
      mentions={mentions}
      replyCount={openThread?.replyCount}
      lastAssistantAt={panelState.kind === 'ready' && openThread?.sessionId === panelState.sessionId ? openThread.lastAssistantAt : undefined}
      onRetry={ensureThread}
      onClose={handleClose}
    />
  );

  if (isSidebarWindow()) {
    return (
      <MemoryRouter
        initialEntries={[
          `/bots/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(rootSessionId)}`,
        ]}
      >
        <UnavailableWorktreeProvider>{content}</UnavailableWorktreeProvider>
      </MemoryRouter>
    );
  }
  return content;
}

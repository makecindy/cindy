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
import { ensureBotDmThread, hydrateRemoteDmThreadSession, isDmThreadUnavailable, useBotDmThreadList } from '@/features/bots/botDmThreads';
import {
  BotDmThreadPanel,
  type BotDmThreadPanelState,
} from '@/features/bots/BotDmThreadViews';
import {
  formatTopicTabTitle,
  type DmThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import type { BotChatIdentity } from '@/features/bots/BotSessionContentHeader';
import { useRemoteBotsSnapshot } from '@/features/bots/remoteBotsSnapshot';
import { closeTab } from '../../store';
import type { TabKindBodyProps } from '../../types';

const DM_TOPIC_TITLE_LIMIT = 60;
const EMPTY_MENTIONS: ComposerBotMention[] = [];
const EMPTY_TOPIC_IDS: string[] = [];

function dmEnsureTitle(text: string | undefined): string {
  const line = text?.replace(/\s+/g, ' ').trim() ?? '';
  return line.length > DM_TOPIC_TITLE_LIMIT ? `${line.slice(0, DM_TOPIC_TITLE_LIMIT - 1)}…` : line;
}

export function DmThreadTabBody({
  state,
  ctx,
  active = true,
  shellVisible = true,
}: TabKindBodyProps<DmThreadTabState>) {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const windowShown = useWindowShown();
  const visible = active && shellVisible && windowShown;
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerKey = `${owner.dataOwnerId ?? ''}:${owner.generation}`;
  const rootSessionId = state.rootSessionId || ctx.sessionId;
  const deviceId = state.deviceId || ctx.deviceLinkDeviceId || null;
  const profiles = useBotProfiles();
  const remoteBots = useRemoteBotsSnapshot();
  const cloud = useCompanionCloud();

  useEffect(() => {
    if (!deviceId && !hasLoadedBotProfiles()) {
      void ensureBotProfilesLoaded().catch(() => undefined);
    }
  }, [deviceId, ownerKey]);

  const profile = useMemo(() => (deviceId ? undefined : profiles.find((candidate) => candidate.id === state.botId)), [deviceId, profiles, state.botId]);
  const remoteBot = useMemo(() => (deviceId ? remoteBots.find((candidate) => candidate.id === state.botId && candidate.deviceId === deviceId) : undefined), [deviceId, remoteBots, state.botId]);
  const resolvedDeviceName = remoteBot?.deviceName ?? state.deviceName;
  const deviceNameRef = useRef(resolvedDeviceName);
  deviceNameRef.current = resolvedDeviceName;

  const bot = useMemo<BotChatIdentity | null>(() => {
    if (!state.botId) return null;
    if (deviceId) {
      return {
        id: state.botId, deviceId, deviceName: resolvedDeviceName, templateId: remoteBot?.templateId,
        name: remoteBot?.name || state.botName || '',
        avatar: remoteBot?.avatar ?? state.botAvatar ?? null,
        avatarColor: remoteBot?.avatarColor ?? state.botAvatarColor ?? null,
      };
    }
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
  }, [deviceId, profile, remoteBot, resolvedDeviceName, state.botAvatar, state.botAvatarColor, state.botId, state.botName]);

  const mentions = useMemo<ComposerBotMention[]>(() => {
    if (deviceId) return EMPTY_MENTIONS;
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
  }, [cloud, deviceId, profiles, state.botId]);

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
    () => (deviceId ? (state.threadSessionId ? [state.threadSessionId] : EMPTY_TOPIC_IDS) : topicProjections.map((session) => session.id).sort()),
    [deviceId, state.threadSessionId, topicProjections],
  );
  const { threads, reload } = useBotDmThreadList(
    state.botId || null,
    rootSessionId || null,
    topicSessionIds,
    visible,
    deviceId,
  );

  const [panelState, setPanelState] = useState<BotDmThreadPanelState>(() =>
    state.threadSessionId && !deviceId
      ? { kind: 'ready', sessionId: state.threadSessionId }
      : { kind: 'opening' },
  );
  const attemptRef = useRef(0);
  const readySessionRef = useRef<string | null>(
    state.threadSessionId && !deviceId ? `${ownerKey}::${state.threadSessionId}` : null,
  );
  const titleRef = useRef(state.title);
  titleRef.current = state.title;
  const threadSessionIdRef = useRef(state.threadSessionId);
  threadSessionIdRef.current = state.threadSessionId;

  const ensureThread = useCallback(() => {
    if (!state.botId || !rootSessionId || !state.rootClientId) return;
    const request = ++attemptRef.current;
    const requestOwner = getDataOwnerGeneration();
    const requestOwnerKey = `${requestOwner.dataOwnerId ?? ''}:${requestOwner.generation}`;
    setPanelState({ kind: 'opening' });
    const rootMessage = makerChatStore
      .getSnapshot(rootSessionId)
      .messages.find((message) => message.clientId === state.rootClientId);
    const derivedTitle = formatTopicTabTitle(rootMessage?.content);
    if (derivedTitle && !titleRef.current) {
      titleRef.current = derivedTitle;
      ctx.patchState({ title: derivedTitle });
    }
    const isCurrent = () => request === attemptRef.current && isDataOwnerGenerationCurrent(requestOwner);
    void ensureBotDmThread({ botId: state.botId, rootSessionId, rootClientId: state.rootClientId, title: dmEnsureTitle(rootMessage?.content), deviceId, deviceName: deviceNameRef.current, isCurrent })
      .then((result) => {
        if (!isCurrent()) return;
        if (!result.ok) {
          setPanelState({ kind: 'failed', message: tRef.current(result.errorCode === 'ROOT_UNAVAILABLE' ? 'bots.dmThread.rootUnavailable' : 'bots.dmThread.openFailed') });
          return;
        }
        readySessionRef.current = `${requestOwnerKey}:${deviceId ?? ''}:${result.sessionId}`;
        setPanelState({ kind: 'ready', sessionId: result.sessionId, ...(result.sessionSnapshot !== undefined ? { sessionSnapshot: result.sessionSnapshot } : {}) });
        if (result.sessionId !== threadSessionIdRef.current) {
          threadSessionIdRef.current = result.sessionId;
          ctx.patchState({ threadSessionId: result.sessionId });
        }
        reload();
      })
      .catch((error) => {
        if (request !== attemptRef.current || !isDataOwnerGenerationCurrent(requestOwner)) return;
        setPanelState(isDmThreadUnavailable(error) ? { kind: 'unavailable' } : { kind: 'failed', message: tRef.current('bots.dmThread.openFailed') });
      });
  }, [ctx, deviceId, reload, rootSessionId, state.botId, state.rootClientId]);

  useEffect(() => {
    if (state.threadSessionId) {
      const targetKey = `${ownerKey}:${deviceId ?? ''}:${state.threadSessionId}`;
      if (!deviceId) {
        readySessionRef.current = targetKey;
        setPanelState({ kind: 'ready', sessionId: state.threadSessionId });
        return;
      }
      if (readySessionRef.current === targetKey) return;
      const request = ++attemptRef.current;
      const requestOwner = getDataOwnerGeneration();
      setPanelState({ kind: 'opening' });
      const isCurrent = () => request === attemptRef.current && isDataOwnerGenerationCurrent(requestOwner);
      void hydrateRemoteDmThreadSession(deviceId, deviceNameRef.current, state.threadSessionId, isCurrent).then((sessionSnapshot) => {
        if (!isCurrent()) return;
        if (!sessionSnapshot) { setPanelState({ kind: 'failed', message: tRef.current('bots.dmThread.openFailed') }); return; }
        readySessionRef.current = targetKey;
        setPanelState({ kind: 'ready', sessionId: state.threadSessionId!, sessionSnapshot });
      }).catch((error) => {
        if (request !== attemptRef.current || !isDataOwnerGenerationCurrent(requestOwner)) return;
        setPanelState(isDmThreadUnavailable(error) ? { kind: 'unavailable' } : { kind: 'failed', message: tRef.current('bots.dmThread.openFailed') });
      });
      return () => { attemptRef.current += 1; };
    }
    ensureThread();
    return () => { attemptRef.current += 1; };
  }, [deviceId, ensureThread, ownerKey, state.threadSessionId]);

  const handleClose = useCallback(() => {
    void closeTab(ctx.sessionId, ctx.tabId).catch(() => undefined);
  }, [ctx.sessionId, ctx.tabId]);

  if (!bot || !rootSessionId || !state.rootClientId) {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <Spinner size={18} className="text-[var(--text-tertiary)]" />
      </div>
    );
  }

  const openThread = threads.get(state.rootClientId);
  const remoteReadOnly = Boolean(deviceId && remoteBot && !remoteBot.online);
  const content = (
    <BotDmThreadPanel
      key={`${deviceId ?? 'local'}:${state.rootClientId}:${ownerKey}`}
      embedded
      visible={visible}
      bot={bot}
      rootSessionId={rootSessionId}
      sidebarSessionId={ctx.sessionId}
      rootClientId={state.rootClientId}
      state={panelState}
      mentions={mentions}
      deviceId={deviceId}
      readOnly={remoteReadOnly}
      lastAssistantAt={openThread?.lastAssistantAt ?? null}
      replyCount={openThread?.replyCount}
      onRetry={ensureThread}
      onClose={handleClose}
    />
  );

  if (isSidebarWindow()) {
    const route = deviceId
      ? `/bots/remote/${encodeURIComponent(deviceId)}/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(rootSessionId)}`
      : `/bots/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(rootSessionId)}`;
    return (
      <MemoryRouter initialEntries={[route]}>
        <UnavailableWorktreeProvider>{content}</UnavailableWorktreeProvider>
      </MemoryRouter>
    );
  }
  return content;
}

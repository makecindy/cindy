import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { AppWindow, CornerDownRight } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';

import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { isSharedTaskHostedHere, useOwnedShareHost } from '@/features/device-link/ownedSharedTasks';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { parseGroupThreadLink, parseSessionDeepLinkHref } from '@/lib/deepLink';
import { getSessionRouteOwnerId, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { resolveSessionMessageText } from '@/lib/sessionMessageText';
import { ApiError } from '@/lib/httpClient';
import * as sessionService from '@/lib/sessionService';
import { remoteProjectsStore, useRemoteProjectSessions, useRemoteSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { remoteBotRouteForSession, resolveLocalDmThreadRoute } from '@/features/bots/botSessionOwners';
import { readRemoteBots } from '@/features/bots/useRemoteBots';
import {
  useSessionNavigationIntent,
  useSessionNavigationMode,
} from '@/features/cc-agent/embeddedSessionNavigation';
import { InlineReferenceChip } from './InlineReferenceChip';
import { QuoteChip } from './QuoteChip';
import { toast } from '@/lib/toast';
import { markSessionLinkActivation } from '@/state/pendingProjectFocus';
import { useLinkContextMenu } from './useLinkContextMenu';
import { activateInlineLinkFromKeyboard, isSeparateLinkActivation } from './linkInteraction';

const MESSAGE_LINK_LABEL_MAX = 240;
const MAX_PENDING_MESSAGE_READS = 2;

interface MessageReads {
  owner: ReturnType<typeof getDataOwnerGeneration>;
  started: number;
  pending: number;
  acceptedRead: number;
  readAgain: boolean;
}

export interface SessionLinkChipProps {
  href: string;
  label?: string;
}

function compactMessageLinkLabel(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= MESSAGE_LINK_LABEL_MAX) return compact;
  return `${compact.slice(0, MESSAGE_LINK_LABEL_MAX - 1)}…`;
}

function isSessionNotFoundError(err: unknown): boolean {
  if (err instanceof ApiError && err.code === 'NOT_FOUND') return true;
  return err instanceof Error && err.message.includes('[NOT_FOUND]');
}

export function useSessionLinkTarget(href: string) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const localDeviceId = useOptionalAuthDeviceId();
  const navigationMode = useSessionNavigationMode();
  const reportSessionNavigation = useSessionNavigationIntent();
  const target = useMemo(() => parseSessionDeepLinkHref(href), [href]);
  const navigationRequestVersionRef = useRef(0);
  const sessionId = target?.sessionId ?? null;
  const messageClientId = target?.messageClientId ?? null;
  const targetDeviceId = target?.deviceId ?? null;
  useEffect(
    () => () => {
      navigationRequestVersionRef.current += 1;
    },
    [sessionId, messageClientId, targetDeviceId, navigationMode],
  );
  const openTarget = async (separate: boolean) => {
    if (!target || !sessionId) return;
    const navigationRequestVersion = ++navigationRequestVersionRef.current;
    const owner = getDataOwnerGeneration();
    const active = () => navigationRequestVersionRef.current === navigationRequestVersion && isDataOwnerGenerationCurrent(owner);
    const resolveTargetRoute = async () => {
      let deviceId = targetDeviceId ?? getStickySessionDeviceId(sessionId);
      let hostedPeer: string | null = null;
      const assertStillHostedHere = () => {
        if (hostedPeer && (getStickySessionDeviceId(sessionId) || !isSharedTaskHostedHere(hostedPeer, sessionId))) {
          throw new Error('Conflicting local session origin');
        }
      };
      if (targetDeviceId) {
        const selfDeviceId = localDeviceId ?? (await window.electronAPI.getDeviceId());
        if (!active()) return null;
        const known = getStickySessionDeviceId(sessionId);
        if (!separate && messageClientId && isSharedTaskHostedHere(targetDeviceId, sessionId)) hostedPeer = targetDeviceId;
        if (targetDeviceId === selfDeviceId || targetDeviceId === 'local' || hostedPeer) {
          if (known) throw new Error('Conflicting local session origin');
          deviceId = undefined;
        } else {
          const remoteBotTarget = !separate
            ? remoteBotRouteForSession(readRemoteBots().filter((bot) => bot.deviceId === targetDeviceId), sessionId, true)
            : null;
          if (
            remoteBotTarget
            && (!known || known === targetDeviceId || remoteProjectsStore.canRebindCompanionSessionOrigin?.(sessionId, targetDeviceId) === true)
          ) {
            return remoteBotTarget.route;
          }
          if (known && known !== deviceId) {
            throw new Error('Conflicting remote session origin');
          }
        }
      }
      let localSession: Awaited<ReturnType<typeof sessionService.get>> | null = null;
      if (!deviceId) {
        try {
          localSession = await sessionService.get(sessionId);
        } catch (err) {
          if (!active()) return null;
          if (isSessionNotFoundError(err)) {
            toast.error(t('ccAgent.jumpSession.notFound'));
            return null;
          }
        }
        if (!active()) return null;
        assertStillHostedHere();
        if (localSession?.status === 'deleted') {
          toast.error(t('ccAgent.jumpSession.notFound'));
          return null;
        }
      }
      let remoteSession = null;
      if (!separate && deviceId) {
        if (!targetDeviceId) {
          remoteSession = remoteProjectsStore.getDeviceSessions(deviceId).find(row => row.id === sessionId) ?? null;
        } else {
          remoteSession = await confirmSessionOrigin(sessionId, deviceId, active);
        }
      }
      if (!active()) return null;
      if (separate) {
        await window.electronAPI.maker.openSessionInNewWindow(sessionId, deviceId, messageClientId);
        return null;
      }
      if (!deviceId && localSession?.source === 'bot') {
        const route = await resolveLocalDmThreadRoute(sessionId, active);
        if (active()) assertStillHostedHere();
        if (route || !active()) return route;
      }
      const route = await resolveSessionRoute(sessionId, localSession ?? remoteSession, { remote: !!deviceId });
      if (active()) assertStillHostedHere();
      return route;
    };
    await resolveTargetRoute().then((route) => {
      if (!route || !active()) return;
      reportSessionNavigation?.(sessionId, getSessionRouteOwnerId(route) ?? sessionId);
      markSessionLinkActivation(route);
      navigate(
        route,
        target.messageClientId
          ? {
              state: {
                searchJump: {
                  kind: 'conversation-search',
                  sessionId,
                  messageId: target.messageClientId,
                  messageIdKind: 'clientId',
                  messageClientId: target.messageClientId,
                },
              },
            }
          : undefined,
      );
    });
  };
  return { openTarget, navigationMode };
}

export function SessionLinkChip(props: SessionLinkChipProps) {
  const navigate = useNavigate();
  const navigationMode = useSessionNavigationMode();
  const { t } = useTranslation();
  const target = parseGroupThreadLink(props.href);
  if (!target) return <SessionTargetChip {...props} />;
  const search = new URLSearchParams({ messageId: target.messageId, threadRootId: target.threadRootId });
  const route = `/bots/groups/${target.groupId}?${search}`;
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (navigationMode === 'sidebar-embedded' || isSeparateLinkActivation(event)) {
      void window.electronAPI.maker.openSessionInNewWindow(route).catch(
        () => toast.error(t('chat.markdownRenderer.openLinkFailed')),
      );
      return;
    }
    navigate(route);
  };
  return <button
    type="button"
    className="inline-flex max-w-full align-middle"
    onClick={handleClick}
    onAuxClick={event => { if (event.button === 1) handleClick(event); }}
    onKeyDown={activateInlineLinkFromKeyboard}
  >
    <QuoteChip quote={{ text: props.label || props.href }} className="underline underline-offset-2" />
  </button>;
}

function SessionTargetChip({ href, label }: SessionLinkChipProps) {
  const { openTarget, navigationMode } = useSessionLinkTarget(href);
  const { t } = useTranslation();
  const localDeviceId = useOptionalAuthDeviceId();
  const target = useMemo(() => parseSessionDeepLinkHref(href), [href]);
  const remoteSessions = useRemoteProjectSessions();
  const [fetchedTitle, setFetchedTitle] = useState<string | null>(null);
  const [messageText, setMessageText] = useState<string | null>(null);

  const sessionId = target?.sessionId ?? null;
  const messageClientId = target?.messageClientId ?? null;
  const targetDeviceId = target?.deviceId ?? null;
  const targetsOtherDevice = !!targetDeviceId && targetDeviceId !== localDeviceId;
  const explicitLabel = label?.trim() || null;


  useEffect(() => {
    setFetchedTitle(null);
    if (!sessionId || messageClientId || explicitLabel || targetsOtherDevice) return;
    let cancelled = false;
    sessionService
      .get(sessionId)
      .then((session) => {
        if (!cancelled && session.title?.trim()) setFetchedTitle(session.title.trim());
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, messageClientId, explicitLabel, targetsOtherDevice]);

  const host = useOwnedShareHost(messageClientId ? targetDeviceId : null, sessionId) ?? targetDeviceId;
  const remoteSession = remoteSessions.find((s) =>
    s.id === sessionId && (!host || s.deviceLinkDeviceId === host)) ?? null;
  const sourceDeviceId = useRemoteSessionDeviceId(sessionId ?? undefined);
  const remoteStatus = remoteSession?.deviceLinkConnectionStatus ?? 'connected';
  const messageSourceReady = !host || (host !== localDeviceId && targetDeviceId !== 'local'
    ? sourceDeviceId === host && remoteStatus === 'connected'
    : sourceDeviceId === undefined);
  const messageSourceIdentity = targetDeviceId ? localDeviceId : null;
  const messageReadsRef = useRef<MessageReads | null>(null);
  const messageResolvedRef = useRef(false);
  const messageOwnerIdRef = useRef<string | null>(null);
  const [messageOwner, setMessageOwner] = useState(getDataOwnerGeneration);

  useEffect(() => {
    if (!messageClientId || !targetDeviceId) return;
    messageOwnerIdRef.current ??= getDataOwnerGeneration().dataOwnerId;
    return subscribeDataOwnerGeneration(() => {
      const owner = getDataOwnerGeneration();
      messageOwnerIdRef.current ??= owner.dataOwnerId;
      if (owner.dataOwnerId !== null && owner.dataOwnerId === messageOwnerIdRef.current) setMessageOwner(owner);
    });
  }, [messageClientId, targetDeviceId]);

  useEffect(() => {
    messageResolvedRef.current = false;
    setMessageText(null);
    return () => {
      messageReadsRef.current = null;
    };
  }, [sessionId, messageClientId, targetDeviceId, messageSourceIdentity]);

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    let reads = messageReadsRef.current;
    if (targetDeviceId && reads && !isDataOwnerIdCurrent(reads.owner)) {
      if (owner.dataOwnerId === null) return;
      messageReadsRef.current = null;
      reads = null;
      messageResolvedRef.current = false;
      setMessageText(null);
    }
    if (!sessionId || !messageClientId || !messageSourceReady || messageResolvedRef.current) return;
    if (!reads) {
      reads = { owner, started: 0, pending: 0, acceptedRead: 0, readAgain: false };
      messageReadsRef.current = reads;
    }
    const current = reads;
    const read = () => {
      const readNumber = ++current.started;
      current.pending += 1;
      current.readAgain = false;
      (targetDeviceId
        ? resolveSessionMessageText(sessionId, messageClientId, targetDeviceId)
        : resolveSessionMessageText(sessionId, messageClientId))
        .catch(() => null)
        .then((text) => {
          current.pending -= 1;
          if (messageReadsRef.current !== current) return;
          if (text && readNumber > current.acceptedRead) {
            current.acceptedRead = readNumber;
            messageResolvedRef.current = true;
            setMessageText(text);
          } else if (current.readAgain && !messageResolvedRef.current && isDataOwnerIdCurrent(current.owner)) {
            read();
          }
        });
    };
    if (current.pending < MAX_PENDING_MESSAGE_READS) read();
    else current.readAgain = true;
    return () => {
      current.readAgain = false;
    };
  }, [sessionId, messageClientId, targetDeviceId, messageSourceIdentity, messageSourceReady, messageOwner]);

  const remoteTitle = fetchedTitle ? null : remoteSession?.title?.trim() || null;
  const handleMouseDown = (event: MouseEvent<HTMLElement>) => {
    if (event.button === 0 && event.shiftKey) event.preventDefault();
  };
  const handleClick = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void openTarget(isSeparateLinkActivation(event) || navigationMode === 'sidebar-embedded').catch(
      () => toast.error(t('chat.markdownRenderer.openLinkFailed')),
    );
  };
  const linkMenu = useLinkContextMenu(href, [
    ...(navigationMode === 'sidebar-embedded'
      ? []
      : [
          {
            label: t('chat.markdownRenderer.openInCurrentWindow'),
            icon: <CornerDownRight className="mr-2 h-4 w-4" />,
            run: () => openTarget(false),
          },
        ]),
    {
      label: t('ccAgent.sidebar.sessionMenu.openInNewWindow'),
      shortcut: t('chat.markdownRenderer.shiftClick'),
      icon: <AppWindow className="mr-2 h-4 w-4" />,
      run: () => openTarget(true),
    },
  ]);
  if (!target || !sessionId) return <span>{label ?? href}</span>;
  const resolvedTitle = fetchedTitle ?? remoteTitle;
  const display =
    explicitLabel ??
    (resolvedTitle
      ? projectDraftSessionTitle(resolvedTitle, t('ccAgent.common.unnamedSession'))
      : null) ??
    t('chat.userMessage.sessionLinkFallback');

  if (messageClientId) {
    const fullText = messageText ?? t('chat.userMessage.messageLinkFallback');
    const messageLabel = compactMessageLinkLabel(fullText);
    const visibleMessageLabel = explicitLabel ?? messageLabel;
    const messageContent = (
      <span className="inline-flex min-w-0 max-w-[min(240px,55vw)]">
        <QuoteChip quote={{ text: visibleMessageLabel }} className="underline underline-offset-2" />
      </span>
    );
    const messageClass = 'inline-flex max-w-full items-center align-middle';
    return (
      <>
        <button
          type="button"
          data-session-message-link=""
          data-split-pane-route-action=""
          aria-label={visibleMessageLabel}
          title={display}
          onClick={handleClick}
          onMouseDown={handleMouseDown}
          onAuxClick={(event) => {
            if (event.button === 1) handleClick(event);
          }}
          onKeyDown={activateInlineLinkFromKeyboard}
          onContextMenu={linkMenu.onContextMenu}
          className={cn(messageClass, 'cursor-pointer')}
        >
          {messageContent}
        </button>
        {linkMenu.menu}
      </>
    );
  }

  return (
    <>
      <InlineReferenceChip
        label={display}
        icon={<CornerDownRight aria-hidden />}
        tooltip={display}
        ariaLabel={display}
        onClick={handleClick}
        onMouseDown={handleMouseDown}
        onAuxClick={(event) => {
          if (event.button === 1) handleClick(event);
        }}
        onContextMenu={linkMenu.onContextMenu}
        splitPaneRouteAction
        className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
      />
      {linkMenu.menu}
    </>
  );
}

/**
 * SessionLinkChip — 聊天正文里 `cindy://session/<id>[?message=<clientId>]`(历史 xdt-maker:// 同)
 * 深链的行内 chip 渲染:整段会话显示跳转图标 + 会话标题;带 `?message=`
 * 锚点时直接显示目标消息正文的单行摘要,hover 展开全文,点击后定位并高亮
 * 目标消息(复用会话搜索的 searchJump 机制)。
 *
 * 标题解析三级降级:
 *   1. 作者显式给的 label(`[自定义文案](cindy://…)`)——作者意图优先,不查库;
 *   2. 异步查本地库(sessionService.get),miss 再查 device-link 远程会话镜像;
 *   3. 都查不到 → 中性占位文字(未知 / 离线设备的会话),不露内部 ID。
 * 查询期间先显示占位文字,拿到标题后原地刷新——chip 宽度变化是行内文本流的自然
 * 重排,不产生视觉跳变(规则 7 的"先显示已有内容再增量刷新"口径)。
 *
 * 样式与 UserMessage 的 @file chip 同一套 token(--chat-input-chip-*),
 * inline-flex 不打断文本流;不硬编码颜色(规则 16)。
 */

import { useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { AppWindow, CornerDownRight } from 'lucide-react';
import { matchPath, UNSAFE_LocationContext, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { canonicalBotSessionId, getBotProfiles } from '@/features/bots/botStore';
import { readRemoteBots } from '@/features/bots/useRemoteBots';
import { openBotGlanceTab } from '@/features/right-sidebar/lib/openBotGlanceTab';
import { useRightSidebarHost } from '@/features/right-sidebar/lib/rightSidebarHostContext';

import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';

import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { parseSessionDeepLinkHref } from '@/lib/deepLink';
import { getSessionRouteOwnerId, resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { resolveSessionMessageText } from '@/lib/sessionMessageText';
import * as sessionService from '@/lib/sessionService';
import { remoteProjectsStore, useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import {
  useSessionNavigationIntent,
  useSessionNavigationMode,
} from '@/features/cc-agent/embeddedSessionNavigation';
import { InlineReferenceChip } from './InlineReferenceChip';
import { QuoteChip } from './QuoteChip';
import { toast } from '@/lib/toast';
import { useLinkContextMenu } from './useLinkContextMenu';
import { activateInlineLinkFromKeyboard, isSeparateLinkActivation } from './linkInteraction';

const MESSAGE_LINK_LABEL_MAX = 240;

export interface SessionLinkChipProps {
  href: string;
  /** 作者显式链接文案(`[label](…)`,label ≠ href 时传入);有值则不查标题。 */
  label?: string;
}

function compactMessageLinkLabel(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= MESSAGE_LINK_LABEL_MAX) return compact;
  return `${compact.slice(0, MESSAGE_LINK_LABEL_MAX - 1)}…`;
}

/** Shared task navigation for chat links and inert plugin-card links. */
export function useSessionLinkTarget(href: string) {
  const navigate = useNavigate();
  const pathname = useContext(UNSAFE_LocationContext)?.location.pathname;
  const localDeviceId = useOptionalAuthDeviceId();
  const navigationMode = useSessionNavigationMode();
  const reportSessionNavigation = useSessionNavigationIntent();
  const rightSidebarHost = useRightSidebarHost();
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
    if (pathname && !separate && !messageClientId && navigationMode !== 'sidebar-embedded' && rightSidebarHost) {
      const localBotRoute = matchPath('/bots/:botId/session/:sessionId', pathname);
      const remoteBotRoute = matchPath('/bots/remote/:deviceId/:botId/session/:sessionId', pathname);
      const hostSessionId = localBotRoute?.params.sessionId ?? remoteBotRoute?.params.sessionId;
      const hostBotId = localBotRoute?.params.botId ?? remoteBotRoute?.params.botId;
      const hostDeviceId = remoteBotRoute?.params.deviceId;
      if (hostSessionId && hostBotId && sessionId !== hostSessionId) {
        const localMatch = !hostDeviceId
          ? getBotProfiles().find((b) => b.id === hostBotId && canonicalBotSessionId(b) === hostSessionId)
          : undefined;
        const remoteMatch = hostDeviceId
          ? readRemoteBots().find((b) => b.id === hostBotId && b.deviceId === hostDeviceId)
          : undefined;
        const partner = localMatch
          ? {
              id: localMatch.id,
              name: localMatch.name,
              templateId: localMatch.templateId,
              avatar: localMatch.avatar,
              avatarColor: localMatch.avatarColor,
            }
          : remoteMatch
            ? {
                id: remoteMatch.id,
                name: remoteMatch.name,
                templateId: remoteMatch.templateId,
                deviceId: remoteMatch.deviceId,
                deviceName: remoteMatch.deviceName,
                avatar: remoteMatch.avatar,
                avatarColor: remoteMatch.avatarColor,
              }
            : null;
        if (partner) {
          const resolvedDeviceId =
            targetDeviceId && targetDeviceId !== 'local' && targetDeviceId !== localDeviceId
              ? targetDeviceId
              : (getStickySessionDeviceId(sessionId) ?? null);
          await openBotGlanceTab({
            sessionId: hostSessionId,
            bot: partner,
            selectedTaskId: sessionId,
            selectedTaskDeviceId: resolvedDeviceId,
            userInitiated: true,
          });
          return;
        }
      }
    }
    const navigationRequestVersion = ++navigationRequestVersionRef.current;
    const owner = getDataOwnerGeneration();
    const active = () => navigationRequestVersionRef.current === navigationRequestVersion && isDataOwnerGenerationCurrent(owner);
    const resolveTargetRoute = async () => {
      let deviceId = targetDeviceId ?? getStickySessionDeviceId(sessionId);
      if (targetDeviceId) {
        const selfDeviceId = localDeviceId ?? (await window.electronAPI.getDeviceId());
        if (!active()) return null;
        const known = getStickySessionDeviceId(sessionId);
        if (targetDeviceId === selfDeviceId || targetDeviceId === 'local') {
          if (known) throw new Error('Conflicting local session origin');
          deviceId = undefined;
        } else if (known && known !== deviceId) {
          throw new Error('Conflicting remote session origin');
        }
      }
      let remoteSession = null;
      if (!separate && deviceId) {
        if (!targetDeviceId) {
          // An ID-only link follows its established transport even during a disconnect.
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
      return resolveSessionRoute(sessionId, remoteSession, { remote: !!deviceId });
    };
    // device-link 远程会话本地无 row,resolveSessionRoute 内部的 sessionService.get
    // 会 miss → 远程 Orca 会话被当普通会话路由,后续 redirect 会丢 searchJump 锚点。
    // 把远程镜像里的 session 对象直接传入,让 Orca 路由一步到位(Codex review P2)。
    await resolveTargetRoute().then((route) => {
      if (!route || !active()) return;
      reportSessionNavigation?.(sessionId, getSessionRouteOwnerId(route) ?? sessionId);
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

export function SessionLinkChip({ href, label }: SessionLinkChipProps) {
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
    // 先清旧值:同一实例被复用渲染另一个 href(虚拟列表 / 消息 patch)时,
    // 不能让上一个会话的标题串到新链接上(Codex review P2)。
    setFetchedTitle(null);
    if (!sessionId || messageClientId || explicitLabel || targetsOtherDevice) return;
    let cancelled = false;
    sessionService
      .get(sessionId)
      .then((session) => {
        if (!cancelled && session.title?.trim()) setFetchedTitle(session.title.trim());
      })
      .catch(() => {
        // 本地库没有(远程 / 未知会话)→ 静默,走 remote 镜像 / 短 ID 降级。
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, messageClientId, explicitLabel, targetsOtherDevice]);

  useEffect(() => {
    setMessageText(null);
    if (!sessionId || !messageClientId) return;
    let cancelled = false;
    resolveSessionMessageText(sessionId, messageClientId)
      .then((text) => {
        if (!cancelled && text) setMessageText(text);
      })
      .catch(() => {
        // Missing/offline target: keep the compact client-id fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, messageClientId]);

  const remoteSession = remoteSessions.find((s) =>
    s.id === sessionId && (!targetDeviceId || s.deviceLinkDeviceId === targetDeviceId)) ?? null;
  const remoteTitle = fetchedTitle ? null : remoteSession?.title?.trim() || null;
  const handleMouseDown = (event: MouseEvent<HTMLElement>) => {
    // Shift extends the text selection on mousedown, before click opens the window.
    // Cancel only that gesture so ordinary text selection and copying still work.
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
  // 未起名会话过投影再显示:chip 直接摆在消息流里,原样会露出内部哨兵 "New Maker"。
  const resolvedTitle = fetchedTitle ?? remoteTitle;
  const display =
    explicitLabel ??
    (resolvedTitle
      ? projectDraftSessionTitle(resolvedTitle, t('ccAgent.common.unnamedSession'))
      : null) ??
    t('chat.userMessage.sessionLinkFallback');

  if (messageClientId) {
    // 原文读不到(对端离线 / 已删除 / 尚未加载)时给中性文字,不露内部 ID。
    const fullText = messageText ?? t('chat.userMessage.messageLinkFallback');
    const messageLabel = compactMessageLinkLabel(fullText);
    // An explicit markdown label is the author's chosen display text, even for
    // anchored links; the resolved message remains the navigation target.
    const visibleMessageLabel = explicitLabel ?? messageLabel;
    // 发给模型的上下文范围(条数 / 是否截断)不在气泡里展示:用户无从理解也无从操作。
    const messageContent = (
      <span className="inline-flex min-w-0 max-w-[min(240px,55vw)]">
        <QuoteChip quote={{ text: visibleMessageLabel }} className="underline underline-offset-2" />
      </span>
    );
    // items-center 保证 pill 保持自身高度(不被 align-items: stretch 撑成椭圆)。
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

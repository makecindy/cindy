import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import type {
  VoiceCallBot,
  VoiceCallCommand,
  VoiceCallStatus,
} from '@/../shared/voiceConversation';
import type { VoiceQuestionBridge } from '@/components/new-chat/voiceQuestionSelection';
import { useSessionBinding } from '@/hooks/useSessionBinding';
import { makerChatStore } from '@/lib/makerChatStore';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import {
  sectionCollapseDurationMs,
  SectionCollapse,
} from '../../cc-agent/sidebar/SectionCollapse';
import {
  CompanionVoicePanel,
  type VoiceCallControls,
  type VoicePresentation,
} from './CompanionVoicePanel';
import { CompanionVoiceToolbar } from './CompanionVoiceToolbar';
import {
  canStartFloatingVoiceDrag,
  clampFloatingVoicePoint,
  FLOATING_VOICE_KEYBOARD_LARGE_STEP_PX,
  FLOATING_VOICE_KEYBOARD_STEP_PX,
  resolveDefaultFloatingAnchor,
  resolveDefaultFloatingVoicePoint,
  resolveFloatingPopoverSide,
  type FloatingVoicePoint,
} from './floatingVoiceGeometry';
import {
  clearVoiceCallPageBlocked,
  installVoiceCallHost,
  notifyFloatingVoiceDragStart,
  publishVoiceCallStatus,
  registerVoiceCallSlot,
  remoteVoiceCallLevelSource,
  sendVoiceCallCommand,
  setFloatingVoicePopoverSide,
  useFloatingVoiceCallSlot,
  useFloatingVoiceCallSlotElement,
  useVoiceCallPageBlocked,
  useVoiceCallSlot,
  useVoiceCallStatus,
  useVoiceCallSummary,
} from './voiceCallStore';

const LEVEL_PUBLISH_INTERVAL_MS = 100;

const isOrdinarySessionCall = (bot: VoiceCallBot) => bot.kind === 'session' || !bot.id;
const conversationPath = (bot: VoiceCallBot, sessionId: string) =>
  isOrdinarySessionCall(bot)
    ? standardSessionRoute(sessionId, bot.deviceId)
    : bot.deviceId
      ? `/bots/remote/${encodeURIComponent(bot.deviceId)}/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(sessionId)}`
      : `/bots/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(sessionId)}`;
const settingsPath = (bot: VoiceCallBot, sessionId: string) =>
  isOrdinarySessionCall(bot) || bot.deviceId
    ? '/settings?tab=voice-input'
    : `${conversationPath(bot, sessionId)}?settings=1&settingsPage=voice`;

function useVoiceCallPublisher() {
  const lastStatus = useRef<VoiceCallStatus | null>(null);
  const activeInstance = useRef<number | null>(null);
  const latestLevel = useRef(0);
  const lastSentLevel = useRef(0);
  const levelTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearTimer = useCallback(() => {
    if (levelTimer.current !== undefined) {
      clearTimeout(levelTimer.current);
      levelTimer.current = undefined;
    }
  }, []);

  const publishStatus = useCallback(
    (instanceId: number | null, next: VoiceCallStatus | null) => {
      const api = window.electronAPI.voiceConversation;
      clearTimer();
      if (next === null || instanceId === null) {
        activeInstance.current = null;
        lastStatus.current = null;
        latestLevel.current = 0;
        lastSentLevel.current = 0;
        api.publishCallStatus?.({ status: null });
        return;
      }
      if (activeInstance.current !== instanceId) {
        activeInstance.current = instanceId;
        latestLevel.current = 0;
        lastSentLevel.current = 0;
      }
      const attachedLevel = next.open ? latestLevel.current : 0;
      if (!next.open) latestLevel.current = 0;
      const payload: VoiceCallStatus = {
        ...next,
        state: { ...next.state, level: attachedLevel },
      };
      lastStatus.current = payload;
      lastSentLevel.current = attachedLevel;
      api.publishCallStatus?.({ status: payload });
    },
    [clearTimer],
  );

  const publishLevel = useCallback((instanceId: number, rawLevel: number) => {
    if (activeInstance.current !== instanceId || !lastStatus.current?.open) return;
    const level = Number.isFinite(rawLevel) ? Math.max(0, Math.min(1, rawLevel)) : 0;
    latestLevel.current = level;
    if (levelTimer.current !== undefined || Object.is(lastSentLevel.current, level)) return;
    const api = window.electronAPI.voiceConversation;
    levelTimer.current = setTimeout(() => {
      levelTimer.current = undefined;
      if (activeInstance.current !== instanceId || !lastStatus.current?.open) return;
      if (Object.is(lastSentLevel.current, latestLevel.current)) return;
      lastSentLevel.current = latestLevel.current;
      api.publishCallStatus?.({ level: latestLevel.current });
    }, LEVEL_PUBLISH_INTERVAL_MS);
  }, []);

  return useMemo(() => ({ publishStatus, publishLevel }), [publishStatus, publishLevel]);
}

type HostedCallProps = {
  instanceId: number;
  bot: VoiceCallBot;
  sessionId: string;
  wakeEpoch?: number;
  open: boolean;
  suppressStatus?: boolean;
  controlsRef: React.RefObject<VoiceCallControls | null>;
  onClose(): void;
  onStatus(instanceId: number, status: VoiceCallStatus): void;
  onLevel(instanceId: number, level: number): void;
};

function HostedVoiceCall({
  instanceId,
  bot,
  sessionId,
  wakeEpoch,
  open,
  suppressStatus,
  controlsRef,
  onClose,
  onStatus,
  onLevel,
}: HostedCallProps) {
  const navigate = useNavigate();
  const light = useSyncExternalStore(
    (listener) => makerChatStore.subscribeLight(sessionId, listener),
    () => makerChatStore.getLightSnapshot(sessionId),
  );
  const { messages } = useSyncExternalStore(
    (listener) => makerChatStore.subscribe(sessionId, listener),
    () => makerChatStore.getSnapshot(sessionId),
  );
  const binding = useSessionBinding(bot.deviceId ? undefined : sessionId);
  const slot = useVoiceCallSlot(sessionId);
  const pageBlocked = useVoiceCallPageBlocked(sessionId);
  useEffect(() => () => clearVoiceCallPageBlocked(sessionId), [sessionId]);
  const floating = useFloatingVoiceCallSlot();
  const [callId, setCallId] = useState<string | null>(null);
  const frameRef = useRef<VoicePresentation | null>(null);
  const lastPublishedRef = useRef<{
    onStatus: HostedCallProps['onStatus'];
    status: VoiceCallStatus;
  } | null>(null);
  const blocked = Boolean(
    light.pendingPermission ||
    light.pendingPlanReview ||
    light.pendingPluginSetup ||
    light.pendingIssueConfirm ||
    light.pendingRenameSessionsConfirm ||
    light.pendingGhostGrantConfirm ||
    light.pendingRemoteDesktopConfirmation ||
    light.pendingInputHandoff ||
    binding.attached || binding.unavailable ||
    isQueueEffectivelyPaused(light) ||
    pageBlocked,
  );
  const questionAsked = light.pendingAskUser !== null;
  const questionVisible = !!slot?.questionBridge;
  const questionElsewhere = questionAsked && !questionVisible;
  const metaRef = useRef({
    instanceId,
    open,
    suppressStatus,
    bot,
    sessionId,
    callId,
    questionElsewhere,
    onStatus,
  });
  useLayoutEffect(() => {
    metaRef.current = {
      instanceId,
      open,
      suppressStatus,
      bot,
      sessionId,
      callId,
      questionElsewhere,
      onStatus,
    };
  });
  const emitStatus = useCallback((frame: VoicePresentation) => {
    const meta = metaRef.current;
    const next: VoiceCallStatus = {
      open: meta.open && !meta.suppressStatus,
      bot: meta.bot,
      sessionId: meta.sessionId,
      callId: meta.callId,
      ...frame,
      questionElsewhere: meta.questionElsewhere,
    };
    const prev = lastPublishedRef.current;
    if (
      prev &&
      prev.onStatus === meta.onStatus &&
      prev.status.open === next.open &&
      prev.status.bot === next.bot &&
      prev.status.sessionId === next.sessionId &&
      prev.status.callId === next.callId &&
      prev.status.state === next.state &&
      prev.status.loading === next.loading &&
      prev.status.blocked === next.blocked &&
      prev.status.configurationError === next.configurationError &&
      prev.status.questionPending === next.questionPending &&
      prev.status.questionElsewhere === next.questionElsewhere
    ) {
      return;
    }
    lastPublishedRef.current = { onStatus: meta.onStatus, status: next };
    meta.onStatus(meta.instanceId, next);
  }, []);
  const handlePresentation = useCallback(
    (frame: VoicePresentation) => {
      frameRef.current = frame;
      emitStatus(frame);
    },
    [emitStatus],
  );
  const handleLevel = useCallback(
    (level: number) => {
      onLevel(instanceId, level);
    },
    [instanceId, onLevel],
  );
  useEffect(() => {
    if (frameRef.current) emitStatus(frameRef.current);
  }, [instanceId, open, suppressStatus, bot, sessionId, callId, questionElsewhere, onStatus, emitStatus]);
  const openConversation = useCallback(
    () => navigate(conversationPath(bot, sessionId)),
    [navigate, bot, sessionId],
  );
  const openSettings = useCallback(
    () => navigate(settingsPath(bot, sessionId)),
    [navigate, bot, sessionId],
  );
  return (
    <CompanionVoicePanel
      open={open}
      bot={bot}
      sessionId={sessionId}
      wakeEpoch={wakeEpoch}
      messages={messages}
      blocked={blocked}
      questionPending={questionAsked && questionVisible}
      questionElsewhere={questionElsewhere}
      questionBridge={slot?.questionBridge}
      taskBusy={false}
      onSend={async () => false}
      onClose={onClose}
      onConfigure={() => {
        onClose();
        openSettings();
      }}
      onOpenSettings={openSettings}
      onOpenConversation={slot ? undefined : openConversation}
      onOpenTask={(clientId) => {
        if (slot) slot.openTask(clientId);
        else {
          openConversation();
          requestChatTaskFocus(sessionId, clientId);
        }
      }}
      onCallIdChange={setCallId}
      onPresentation={handlePresentation}
      onLevel={handleLevel}
      controlsRef={controlsRef}
      surface={slot?.element ?? floating}
    />
  );
}

type Hosted = {
  instanceId: number;
  bot: VoiceCallBot;
  sessionId: string;
  wakeEpoch?: number;
  phase: 'mounting' | 'open' | 'closing';
  tearingDown?: boolean;
};

export function GlobalVoiceCallHost() {
  const [hosted, setHosted] = useState<Hosted | null>(null);
  const hostedRef = useRef(hosted);
  const hostedCallIdRef = useRef<string | null>(null);
  hostedRef.current = hosted;
  const nextInstanceIdRef = useRef(0);
  const controlsRef = useRef<VoiceCallControls | null>(null);
  const publishRemote = useVoiceCallPublisher();
  const close = useCallback(() => {
    if (hostedRef.current) hostedRef.current = { ...hostedRef.current, phase: 'closing' };
    setHosted((value) => (value ? { ...value, phase: 'closing' } : value));
  }, []);
  const setTearingDown = useCallback((tearingDown: boolean) => {
    if (hostedRef.current) hostedRef.current = { ...hostedRef.current, tearingDown };
    setHosted((value) => (value ? { ...value, tearingDown } : value));
  }, []);
  const handleCommand = useCallback(
    (command: VoiceCallCommand): boolean => {
      const current = hostedRef.current;
      if (command.type === 'start') {
        if (current && current.phase !== 'closing') return false;
        hostedCallIdRef.current = null;
        const next: Hosted = {
          instanceId: ++nextInstanceIdRef.current,
          bot: command.bot,
          sessionId: command.sessionId,
          ...(command.wakeEpoch !== undefined ? { wakeEpoch: command.wakeEpoch } : {}),
          phase: 'mounting',
        };
        hostedRef.current = next;
        setHosted(next);
        return true;
      }
      if (!current || current.phase === 'closing' || current.sessionId !== command.sessionId)
        return false;
      const controls = controlsRef.current;
      if (command.type === 'end' && command.wakeEpoch !== undefined) {
        const callId = hostedCallIdRef.current;
        if (!callId || current.tearingDown) return false;
        setTearingDown(true);
        void window.electronAPI.voiceConversation
          .end(callId, command.wakeEpoch)
          .catch(() => false)
          .then((result) => {
            if (hostedRef.current?.instanceId !== current.instanceId || hostedRef.current.phase === 'closing') return;
            if (result !== false) close();
            else setTearingDown(false);
          });
      }
      else if (command.type === 'end') close();
      else if (command.type === 'mute') controls?.mute();
      else if (command.type === 'interrupt') controls?.interrupt();
      else if (command.type === 'send') controls?.send();
      else if (command.type === 'cancel-exit') controls?.cancelExit();
      else if (command.type === 'resume' && command.wakeEpoch !== undefined)
        controls?.resume(command.wakeEpoch);
      else controls?.resume();
      return true;
    },
    [close, setTearingDown],
  );
  useEffect(() => {
    const dispose = installVoiceCallHost(handleCommand);
    const removeCommands = window.electronAPI.voiceConversation.onCallCommand?.(handleCommand);
    window.electronAPI.voiceConversation.publishCallStatus?.({ ready: true });
    return () => {
      removeCommands?.();
      window.electronAPI.voiceConversation.publishCallStatus?.({ ready: false });
      dispose();
      publishRemote.publishStatus(null, null);
    };
  }, [handleCommand, publishRemote]);
  const phase = hosted?.phase;
  useEffect(() => {
    if (phase === 'mounting') setHosted((value) => (value ? { ...value, phase: 'open' } : value));
    if (phase !== 'closing') return;
    const timer = setTimeout(() => {
      setHosted(null);
      publishVoiceCallStatus(null);
      publishRemote.publishStatus(null, null);
    }, sectionCollapseDurationMs() + 50);
    return () => clearTimeout(timer);
  }, [phase, publishRemote]);
  const onStatus = useCallback(
    (instanceId: number, status: VoiceCallStatus) => {
      if (hostedRef.current?.instanceId !== instanceId) return;
      hostedCallIdRef.current = status.callId ?? null;
      publishVoiceCallStatus(status);
      publishRemote.publishStatus(instanceId, status);
    },
    [publishRemote],
  );
  const onLevel = useCallback(
    (instanceId: number, level: number) => {
      if (hostedRef.current?.instanceId !== instanceId) return;
      publishRemote.publishLevel(instanceId, level);
    },
    [publishRemote],
  );
  return hosted ? (
    <HostedVoiceCall
      key={`${hosted.instanceId}:${hosted.bot.deviceId ?? 'local'}:${hosted.bot.id}:${hosted.sessionId}`}
      instanceId={hosted.instanceId}
      bot={hosted.bot}
      sessionId={hosted.sessionId}
      wakeEpoch={hosted.wakeEpoch}
      open={hosted.phase === 'open'}
      suppressStatus={hosted.tearingDown === true}
      controlsRef={controlsRef}
      onClose={close}
      onStatus={onStatus}
      onLevel={onLevel}
    />
  ) : null;
}

export function RemoteVoiceCallSurface() {
  const navigate = useNavigate();
  const status = useVoiceCallStatus();
  const slot = useVoiceCallSlot(status?.sessionId);
  const floating = useFloatingVoiceCallSlot();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const surface = slot?.element ?? floating;
  if (!status || !surface) return null;
  const { bot, sessionId } = status;
  const send = (type: Exclude<VoiceCallCommand['type'], 'start'>) =>
    void sendVoiceCallCommand({ type, sessionId } as VoiceCallCommand).catch(() => undefined);
  const openConversation = () => navigate(conversationPath(bot, sessionId));
  return createPortal(
    <SectionCollapse
      collapsed={!status.open}
      inert={!status.open}
      className="companion-voice-presence"
      innerClassName="companion-voice-presence-content"
    >
      <CompanionVoiceToolbar
        callOpen={status.open}
        bot={bot}
        state={status.state}
        levelSource={remoteVoiceCallLevelSource}
        loading={status.loading}
        blocked={status.blocked}
        questionPending={status.questionPending}
        questionElsewhere={status.questionElsewhere}
        configurationError={status.configurationError}
        titleRef={titleRef}
        onResume={() => send('resume')}
        onMute={() => send('mute')}
        onInterrupt={() => send('interrupt')}
        onSend={() => send('send')}
        onCancelExit={() => send('cancel-exit')}
        onClose={() => send('end')}
        onConfigure={() => navigate(settingsPath(bot, sessionId))}
        onOpenConversation={slot ? undefined : openConversation}
        onOpenTask={(clientId) => {
          if (slot) slot.openTask(clientId);
          else {
            openConversation();
            requestChatTaskFocus(sessionId, clientId);
          }
        }}
      />
    </SectionCollapse>,
    surface,
  );
}

const FLOATING_TRANSITION_CLEAR_MS = 260;

export function VoiceCallFloatingSlot() {
  const summary = useVoiceCallSummary();
  const slot = useVoiceCallSlot(summary.sessionId);
  const location = useLocation();
  const setFloatingElement = useFloatingVoiceCallSlotElement();
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  const visible = Boolean(summary.sessionId && !slot);
  const defaultAnchor = resolveDefaultFloatingAnchor(location.pathname);

  const customPositionRef = useRef<FloatingVoicePoint | null>(null);
  const positionRef = useRef<FloatingVoicePoint>({ x: 0, y: 0 });
  const hasPositionedRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clickResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    customPositionRef.current = null;
  }, [summary.sessionId]);

  const attachRef = useCallback(
    (element: HTMLDivElement | null) => {
      setNode(element);
      setFloatingElement(element);
    },
    [setFloatingElement],
  );

  const measureGeometry = useCallback((element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      size: { width: rect.width, height: rect.height },
    };
  }, []);

  const clearTransitionTimer = useCallback(() => {
    if (transitionTimerRef.current !== null) {
      clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
  }, []);

  const applyPosition = useCallback(
    (
      element: HTMLElement,
      point: FloatingVoicePoint,
      anchorLabel: string,
      animate: boolean,
    ) => {
      const { viewport, size } = measureGeometry(element);
      const clamped = clampFloatingVoicePoint(point, viewport, size);
      positionRef.current = clamped;
      clearTransitionTimer();
      if (animate) {
        element.dataset.floatingTransition = 'true';
        transitionTimerRef.current = setTimeout(() => {
          transitionTimerRef.current = null;
          delete element.dataset.floatingTransition;
        }, FLOATING_TRANSITION_CLEAR_MS);
      } else {
        delete element.dataset.floatingTransition;
      }
      element.style.transform = `translate3d(${clamped.x}px, ${clamped.y}px, 0)`;
      element.dataset.floatingPositioned = 'true';
      element.dataset.floatingAnchor = anchorLabel;
      setFloatingVoicePopoverSide(resolveFloatingPopoverSide(clamped, viewport, size));
      return clamped;
    },
    [clearTransitionTimer, measureGeometry],
  );

  const syncLayoutPosition = useCallback(
    (element: HTMLElement, animate: boolean) => {
      const { viewport, size } = measureGeometry(element);
      if (customPositionRef.current) {
        customPositionRef.current = applyPosition(element, customPositionRef.current, 'custom', false);
        return;
      }
      const next = resolveDefaultFloatingVoicePoint(defaultAnchor, viewport, size);
      applyPosition(element, next, defaultAnchor, animate);
    },
    [applyPosition, defaultAnchor, measureGeometry],
  );

  useLayoutEffect(() => {
    if (!visible || !node) {
      hasPositionedRef.current = false;
      return;
    }
    const animate = hasPositionedRef.current && customPositionRef.current === null;
    syncLayoutPosition(node, animate);
    hasPositionedRef.current = true;
  }, [visible, node, syncLayoutPosition]);

  useEffect(() => {
    if (!visible || !node) return;

    const handleResize = () => syncLayoutPosition(node, false);
    window.addEventListener('resize', handleResize);
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handleResize) : null;
    resizeObserver?.observe(node);

    let pendingDrag: {
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startPoint: FloatingVoicePoint;
      thresholdPx: number;
      active: boolean;
    } | null = null;

    const clearClickResetTimer = () => {
      if (clickResetTimerRef.current !== null) {
        clearTimeout(clickResetTimerRef.current);
        clickResetTimerRef.current = null;
      }
    };

    const finishDrag = (pointerId: number) => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      if (pendingDrag?.active) {
        delete node.dataset.dragging;
        try {
          if (node.hasPointerCapture?.(pointerId)) node.releasePointerCapture(pointerId);
        } catch {
        }
        clearClickResetTimer();
        clickResetTimerRef.current = setTimeout(() => {
          clickResetTimerRef.current = null;
          suppressNextClickRef.current = false;
        }, 0);
      }
      pendingDrag = null;
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (!pendingDrag) return;
      const pointerId = event.pointerId ?? 0;
      if (pointerId !== pendingDrag.pointerId) return;
      const dx = event.clientX - pendingDrag.startClientX;
      const dy = event.clientY - pendingDrag.startClientY;
      if (!pendingDrag.active) {
        if (Math.hypot(dx, dy) < pendingDrag.thresholdPx) return;
        pendingDrag.active = true;
        suppressNextClickRef.current = true;
        delete node.dataset.floatingTransition;
        clearTransitionTimer();
        node.dataset.dragging = 'true';
        try {
          node.setPointerCapture?.(pointerId);
        } catch {
        }
        notifyFloatingVoiceDragStart();
      }
      event.preventDefault();
      const next = applyPosition(
        node,
        { x: pendingDrag.startPoint.x + dx, y: pendingDrag.startPoint.y + dy },
        'custom',
        false,
      );
      customPositionRef.current = next;
    };

    const handlePointerUp = (event: PointerEvent) => {
      if (!pendingDrag) return;
      const pointerId = event.pointerId ?? 0;
      if (pointerId !== pendingDrag.pointerId) return;
      finishDrag(pointerId);
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (pendingDrag || (event.button ?? 0) !== 0) return;
      const eligibility = canStartFloatingVoiceDrag(event.target);
      if (!eligibility.allowed) return;
      const pointerId = event.pointerId ?? 0;
      pendingDrag = {
        pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPoint: { ...positionRef.current },
        thresholdPx: eligibility.thresholdPx,
        active: false,
      };
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      window.addEventListener('pointercancel', handlePointerUp);
    };

    const handleClickCapture = (event: MouseEvent) => {
      if (!suppressNextClickRef.current) return;
      suppressNextClickRef.current = false;
      clearClickResetTimer();
      event.preventDefault();
      event.stopPropagation();
    };

    const handleDoubleClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('[data-voice-drag-handle]')) return;
      customPositionRef.current = null;
      syncLayoutPosition(node, true);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest('[data-voice-drag-handle]')) return;
      if (event.key === 'Home' || event.key === '0') {
        event.preventDefault();
        customPositionRef.current = null;
        syncLayoutPosition(node, true);
        return;
      }
      const step = event.shiftKey
        ? FLOATING_VOICE_KEYBOARD_LARGE_STEP_PX
        : FLOATING_VOICE_KEYBOARD_STEP_PX;
      let dx = 0;
      let dy = 0;
      if (event.key === 'ArrowLeft') dx = -step;
      else if (event.key === 'ArrowRight') dx = step;
      else if (event.key === 'ArrowUp') dy = -step;
      else if (event.key === 'ArrowDown') dy = step;
      else return;
      event.preventDefault();
      const next = applyPosition(
        node,
        { x: positionRef.current.x + dx, y: positionRef.current.y + dy },
        'custom',
        false,
      );
      customPositionRef.current = next;
    };

    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.target === node && event.propertyName === 'transform') {
        clearTransitionTimer();
        delete node.dataset.floatingTransition;
      }
    };

    node.addEventListener('pointerdown', handlePointerDown);
    node.addEventListener('click', handleClickCapture, true);
    node.addEventListener('dblclick', handleDoubleClick);
    node.addEventListener('keydown', handleKeyDown);
    node.addEventListener('transitionend', handleTransitionEnd);

    return () => {
      window.removeEventListener('resize', handleResize);
      resizeObserver?.disconnect();
      if (pendingDrag) finishDrag(pendingDrag.pointerId);
      node.removeEventListener('pointerdown', handlePointerDown);
      node.removeEventListener('click', handleClickCapture, true);
      node.removeEventListener('dblclick', handleDoubleClick);
      node.removeEventListener('keydown', handleKeyDown);
      node.removeEventListener('transitionend', handleTransitionEnd);
      delete node.dataset.dragging;
      delete node.dataset.floatingTransition;
      clearTransitionTimer();
      clearClickResetTimer();
    };
  }, [visible, node, applyPosition, clearTransitionTimer, syncLayoutPosition]);

  if (!visible) return null;
  return (
    <div
      ref={attachRef}
      className="companion-voice-floating-slot"
      data-no-drag
      style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
    />
  );
}

export function VoiceCallComposerSlot({
  sessionId,
  questionBridge,
  blocked,
  openTask,
}: {
  sessionId: string;
  questionBridge?: VoiceQuestionBridge;
  blocked: boolean;
  openTask(clientId: string): void;
}) {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const latestOpenTask = useRef(openTask);
  latestOpenTask.current = openTask;
  useEffect(() => {
    if (!element) return;
    return registerVoiceCallSlot(sessionId, {
      element,
      questionBridge,
      blocked,
      openTask: (clientId) => latestOpenTask.current(clientId),
    });
  }, [element, questionBridge, blocked, sessionId]);
  return <div ref={setElement} className="contents" />;
}

import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
    ? standardSessionRoute(sessionId)
    : `/bots/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(sessionId)}`;
const settingsPath = (bot: VoiceCallBot, sessionId: string) =>
  isOrdinarySessionCall(bot)
    ? '/settings?tab=voice-input'
    : `${conversationPath(bot, sessionId)}?settings=1&settingsPage=voice`;

function sameExceptLevel(a: VoiceCallStatus, b: VoiceCallStatus): boolean {
  const { state: stateA, ...restA } = a;
  const { state: stateB, ...restB } = b;
  return (
    (Object.keys(restA) as (keyof typeof restA)[]).every((key) => restA[key] === restB[key]) &&
    (Object.keys(stateA) as (keyof typeof stateA)[]).every(
      (key) => key === 'level' || stateA[key] === stateB[key],
    )
  );
}

/** Mirrors the host's call to the other windows, coalescing level-only updates. */
function useVoiceCallPublisher() {
  const last = useRef<VoiceCallStatus | null>(null);
  const levelTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  return useCallback((next: VoiceCallStatus | null) => {
    const api = window.electronAPI.voiceConversation;
    const previous = last.current;
    last.current = next;
    if (previous && next && sameExceptLevel(previous, next)) {
      if (previous.state.level === next.state.level || levelTimer.current) return;
      levelTimer.current = setTimeout(() => {
        levelTimer.current = undefined;
        if (last.current) api.publishCallStatus?.({ level: last.current.state.level });
      }, LEVEL_PUBLISH_INTERVAL_MS);
      return;
    }
    clearTimeout(levelTimer.current);
    levelTimer.current = undefined;
    api.publishCallStatus?.({ status: next });
  }, []);
}

type HostedCallProps = {
  bot: VoiceCallBot;
  sessionId: string;
  open: boolean;
  controlsRef: React.RefObject<VoiceCallControls | null>;
  onClose(): void;
  onStatus(status: VoiceCallStatus): void;
};

/** Reads task state from the shared store, because the task page may not be mounted. */
function HostedVoiceCall({
  bot,
  sessionId,
  open,
  controlsRef,
  onClose,
  onStatus,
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
  const binding = useSessionBinding(sessionId);
  const slot = useVoiceCallSlot(sessionId);
  const pageBlocked = useVoiceCallPageBlocked(sessionId);
  useEffect(() => () => clearVoiceCallPageBlocked(sessionId), [sessionId]);
  const floating = useFloatingVoiceCallSlot();
  const [callId, setCallId] = useState<string | null>(null);
  const [frame, setFrame] = useState<VoicePresentation | null>(null);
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
    // Page-local reasons stay part of the live state, so Resume cannot outrun them.
    pageBlocked,
  );
  const questionAsked = light.pendingAskUser !== null;
  // Only a card visible in this window can take a voice answer; a settings
  // drawer or another window covering it does not count.
  const questionVisible = !!slot?.questionBridge;
  const questionElsewhere = questionAsked && !questionVisible;
  useEffect(() => {
    if (frame) onStatus({ open, bot, sessionId, callId, ...frame, questionElsewhere });
  }, [open, bot, sessionId, callId, frame, questionElsewhere, onStatus]);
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
      messages={messages}
      blocked={blocked}
      questionPending={questionAsked && questionVisible}
      questionElsewhere={questionElsewhere}
      questionBridge={slot?.questionBridge}
      // Calls hand work over through submitTurn, which tracks its own activity.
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
      onPresentation={setFrame}
      controlsRef={controlsRef}
      surface={slot?.element ?? floating}
    />
  );
}

type Hosted = { bot: VoiceCallBot; sessionId: string; phase: 'mounting' | 'open' | 'closing' };

/**
 * The one live call of this app. It stays mounted across every route, so moving between
 * tasks, pages and windows only changes where the toolbar is drawn.
 */
export function GlobalVoiceCallHost() {
  const [hosted, setHosted] = useState<Hosted | null>(null);
  const hostedRef = useRef(hosted);
  hostedRef.current = hosted;
  const controlsRef = useRef<VoiceCallControls | null>(null);
  const publishRemote = useVoiceCallPublisher();
  const close = useCallback(() => {
    if (hostedRef.current) hostedRef.current = { ...hostedRef.current, phase: 'closing' };
    setHosted((value) => (value ? { ...value, phase: 'closing' } : value));
  }, []);
  const handleCommand = useCallback(
    (command: VoiceCallCommand): boolean => {
      const current = hostedRef.current;
      if (command.type === 'start') {
        // The call in progress keeps the line until the user ends it.
        if (current && current.phase !== 'closing') return false;
        // Reserve before React renders, so a second batched start sees this one.
        const next: Hosted = { bot: command.bot, sessionId: command.sessionId, phase: 'mounting' };
        hostedRef.current = next;
        setHosted(next);
        return true;
      }
      if (!current || current.phase === 'closing' || current.sessionId !== command.sessionId)
        return false;
      const controls = controlsRef.current;
      if (command.type === 'end') close();
      else if (command.type === 'mute') controls?.mute();
      else if (command.type === 'interrupt') controls?.interrupt();
      else if (command.type === 'send') controls?.send();
      else if (command.type === 'cancel-exit') controls?.cancelExit();
      else controls?.resume();
      return true;
    },
    [close],
  );
  useEffect(() => {
    const dispose = installVoiceCallHost(handleCommand);
    const removeCommands = window.electronAPI.voiceConversation.onCallCommand?.(handleCommand);
    // Only now can Main hand this window a start without it being dropped.
    window.electronAPI.voiceConversation.publishCallStatus?.({ ready: true });
    return () => {
      removeCommands?.();
      window.electronAPI.voiceConversation.publishCallStatus?.({ ready: false });
      dispose();
      publishRemote(null);
    };
  }, [handleCommand, publishRemote]);
  const phase = hosted?.phase;
  useEffect(() => {
    // Mount collapsed first, so the toolbar plays its normal entrance.
    if (phase === 'mounting') setHosted((value) => (value ? { ...value, phase: 'open' } : value));
    if (phase !== 'closing') return;
    const timer = setTimeout(() => {
      setHosted(null);
      publishVoiceCallStatus(null);
      publishRemote(null);
    }, sectionCollapseDurationMs() + 50);
    return () => clearTimeout(timer);
  }, [phase, publishRemote]);
  const onStatus = useCallback(
    (status: VoiceCallStatus) => {
      publishVoiceCallStatus(status);
      publishRemote(status);
    },
    [publishRemote],
  );
  return hosted ? (
    <HostedVoiceCall
      key={`${hosted.bot.id}:${hosted.sessionId}`}
      bot={hosted.bot}
      sessionId={hosted.sessionId}
      open={hosted.phase === 'open'}
      controlsRef={controlsRef}
      onClose={close}
      onStatus={onStatus}
    />
  ) : null;
}

/** A window without the call's capture draws the same toolbar and forwards its operations. */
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

/**
 * Out-of-flow, draggable window overlay where the voice toolbar renders while its own task
 * is not on screen. Because it is fixed-positioned outside document flow, entering Settings
 * or switching routes never shifts page layout or the Settings back button.
 */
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

  // Reset custom drag offset whenever a call ends or a new session call starts.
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
          // Ignore environments without active pointer capture.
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
          // Ignore synthetic pointer events in tests or unsupported environments.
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

/** Marks this task page's composer as the place to draw the call of its task. */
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

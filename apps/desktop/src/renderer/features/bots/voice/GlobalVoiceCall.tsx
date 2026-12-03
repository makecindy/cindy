import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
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
  clearVoiceCallPageBlocked,
  installVoiceCallHost,
  publishVoiceCallStatus,
  registerVoiceCallSlot,
  sendVoiceCallCommand,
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
    binding.attached ||
    light.queuePaused ||
    // Page-local reasons stay part of the live state, so Resume cannot outrun them.
    pageBlocked,
  );
  const questionAsked = light.pendingAskUser !== null;
  const taskRunning = Boolean(
    light.isStreaming ||
    light.agentStatus?.isRunning ||
    (light.steeringQueueClientIds?.length ?? 0) > 0 ||
    ((light.pendingQueue?.length ?? 0) > 0 && !light.queuePaused),
  );
  const stopTask = useCallback(() => {
    makerChatStore.stopSession?.(sessionId, { keepQueue: true, pauseQueue: true });
  }, [sessionId]);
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
      taskRunning={taskRunning}
      onStopTask={stopTask}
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
      else if (command.type === 'stop-task') controls?.stopTask?.();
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
        taskRunning={status.taskRunning}
        configurationError={status.configurationError}
        titleRef={titleRef}
        onResume={() => send('resume')}
        onMute={() => send('mute')}
        onInterrupt={() => send('interrupt')}
        onSend={() => send('send')}
        onCancelExit={() => send('cancel-exit')}
        onClose={() => send('end')}
        onStopTask={() => send('stop-task')}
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

/** Where the toolbar goes while the call's own task is not on screen in this window. */
export function VoiceCallFloatingSlot() {
  const summary = useVoiceCallSummary();
  const slot = useVoiceCallSlot(summary.sessionId);
  const setElement = useFloatingVoiceCallSlotElement();
  if (!summary.sessionId || slot) return null;
  return <div ref={setElement} className="companion-voice-floating-slot" data-no-drag />;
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

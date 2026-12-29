import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import i18n from '@/i18n';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getVoiceInputSettings, subscribeVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import type { ChatMessage } from '@/lib/makerChatStore';
import { WebMicAudioEngine } from '@/voice-input/WebMicAudioEngine';
import { playVoiceCallConnectCue, playVoiceDisconnectCue } from '@/voice-input/startCue';
import { getVoiceInputWorkletUrl } from '@/voice-input/workletUrl';
import type { VoiceCallBot } from '@/../shared/voiceConversation';
import { SectionCollapse } from '../../cc-agent/sidebar/SectionCollapse';
import { VoiceConversationController, type VoiceSnapshot } from './VoiceConversationController';
import { PcmSpeechPlayer } from './PcmSpeechPlayer';
import { readVoiceCallConfiguration } from './voiceConfiguration';
import { CompanionVoiceToolbar } from './CompanionVoiceToolbar';
import type { VoiceTaskFailure } from './VoiceReplyTracker';
import type { VoiceQuestionBridge } from '@/components/new-chat/voiceQuestionSelection';

export type VoicePresentation = {
  state: VoiceSnapshot;
  loading: boolean;
  blocked: boolean;
  configurationError: boolean;
  questionPending: boolean;
};
export type VoiceCallControls = {
  resume(wakeEpoch?: number): void;
  mute(): void;
  interrupt(): void;
  send(): void;
  cancelExit(): void;
};

type Props = {
  open: boolean;
  bot: VoiceCallBot;
  sessionId: string;
  wakeEpoch?: number;
  messages: readonly ChatMessage[];
  blocked: boolean;
  questionPending?: boolean;
  questionBridge?: VoiceQuestionBridge;
  taskBusy: boolean;
  taskFailure?: VoiceTaskFailure | null;
  onClose(): void;
  onConfigure(): void;
  onCallIdChange?(callId: string | null): void;
  onOpenTask?(clientId: string): void;
  onOpenSettings?(): void;
  onOpenConversation?(): void;
  questionElsewhere?: boolean;
  surface?: HTMLElement | null;
  controlsRef?: RefObject<VoiceCallControls | null>;
  onPresentation?(presentation: VoicePresentation): void;
  onLevel?(level: number): void;
  onSend(text: string, onCreated: (id: string) => void, isCurrent: () => boolean): Promise<boolean>;
};

export function CompanionVoicePanel(props: Props) {
  const latest = useRef(props);
  latest.current = props;
  const titleRef = useRef<HTMLHeadingElement>(null);
  const recordRef = useRef<import('@cindy/maker-core').VoiceCallRecord | undefined>(undefined);
  const remoteDeviceId = props.bot.deviceId;
  const ownsQuestion = () => {
    if (remoteDeviceId) return true;
    const input = latest.current.messages.findLast((message) => message.role === 'user');
    return (
      !window.electronAPI.voiceConversation.submitTurn ||
      !!recordRef.current?.handoffs.some((task) => task.id === input?.clientId)
    );
  };
  const [loading, setLoading] = useState(true);
  const [configurationError, setConfigurationError] = useState(false);
  const launchVersion = useRef(0);
  const effectiveBotId = props.bot.kind === 'session' || !props.bot.id ? undefined : props.bot.id;
  const controller = useMemo(
    () =>
      new VoiceConversationController({
        api: window.electronAPI.voiceConversation,
        botId: effectiveBotId,
        sessionId: props.sessionId,
        remoteDeviceId,
        locale: i18n.language,
        isTaskBusy: () =>
          window.electronAPI.voiceConversation.submitTurn
            ? !!recordRef.current?.handoffs.some(
                (task) => task.state === 'accepted' || task.state === 'sending',
              )
            : latest.current.taskBusy,
        isContinuousMode: () => {
          if (remoteDeviceId || !effectiveBotId || props.bot.kind === 'session') return false;
          const settings = getVoiceInputSettings();
          return settings.wakeWordEnabled === true && settings.wakeWordContinuousMode === true;
        },
        isQuestionPending: () => (latest.current.questionPending ?? false) && ownsQuestion(),
        getQuestionTarget: () =>
          ownsQuestion() ? (latest.current.questionBridge?.current ?? null) : null,
        onAutoEnd: () => latest.current.onClose(),
        onCallIdChange: (callId) => latest.current.onCallIdChange?.(callId),
        send: (...args) => latest.current.onSend(...args),
        microphone: (onInterrupted, onStateChange) =>
          new WebMicAudioEngine({
            workletUrl: getVoiceInputWorkletUrl(),
            deviceId: getVoiceInputSettings().microphoneDeviceId ?? undefined,
            chunkMs: 40,
            latencyMs: 10,
            keepAlive: false,
            audioProcessing: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: false,
            },
            onInterrupted,
            onStateChange,
          }),
        player: (onLevel) => new PcmSpeechPlayer(onLevel),
        playCue: (cue) => {
          if (getVoiceInputSettings().playInteractionSound === false) return false;
          if (cue === 'disconnect') {
            playVoiceDisconnectCue();
            return true;
          }
          return playVoiceCallConnectCue().then(() => true);
        },
      }),
    [effectiveBotId, props.sessionId, remoteDeviceId],
  );
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  recordRef.current = state.callRecord;
  const start = useCallback(async (wakeEpoch?: number) => {
    if (!latest.current.open) return;
    const version = ++launchVersion.current;
    setLoading(true);
    setConfigurationError(false);
    try {
      if (remoteDeviceId) {
        if (version !== launchVersion.current || !latest.current.open || latest.current.blocked)
          return;
        controller.setBlocked(false);
        await controller.startRemote();
        if (version === launchVersion.current && latest.current.open && !latest.current.blocked)
          controller.retryUnsent();
        return;
      }
      const { selection, sentencePlayback, openingGreeting } = await readVoiceCallConfiguration(
        window.electronAPI.voiceConversation,
        effectiveBotId,
      );
      if (version !== launchVersion.current || !latest.current.open || latest.current.blocked)
        return;
      if (!selection) {
        latest.current.onConfigure();
        return;
      }
      controller.setBlocked(false);
      await controller.start(selection, sentencePlayback, openingGreeting, wakeEpoch);
      if (version === launchVersion.current && latest.current.open && !latest.current.blocked)
        controller.retryUnsent();
    } catch {
      if (version === launchVersion.current) setConfigurationError(true);
    } finally {
      if (version === launchVersion.current) setLoading(false);
    }
  }, [controller, effectiveBotId, remoteDeviceId]);

  useEffect(() => {
    if (!props.open) return;
    titleRef.current?.focus();
    const wakeEpoch = latest.current.wakeEpoch;
    void start(wakeEpoch);
    return () => {
      ++launchVersion.current;
      controller.end(latest.current.open ? 'view_cleanup' : 'view_closed');
    };
  }, [controller, start, props.open]);
  useEffect(() => {
    if (!props.open) return;
    controller.setBlocked(props.blocked);
    if (props.blocked) {
      ++launchVersion.current;
      setLoading(false);
    }
  }, [controller, props.blocked, props.open]);
  useEffect(() => {
    if (props.open) controller.refreshQuestion();
  }, [controller, props.questionPending, props.messages, state.callRecord, props.open]);
  useEffect(() => {
    if (props.open && !window.electronAPI.voiceConversation.submitTurn)
      controller.updateMessages(props.messages, props.taskFailure ?? null);
  }, [controller, props.messages, props.taskFailure, props.open]);
  useEffect(() => {
    if (props.open) controller.refreshActivity();
  }, [controller, props.taskBusy, state.callRecord, props.open]);
  useEffect(() => {
    if (!props.open) return undefined;
    return subscribeVoiceInputSettings(() => controller.refreshActivity());
  }, [controller, props.open]);
  useEffect(() => {
    if (!props.open) return;
    const initialOwner = getDataOwnerGeneration();
    const owner = `${initialOwner.dataOwnerId}:${initialOwner.generation}`;
    const removeAuth = window.electronAPI.onAuthStateChange((next) => {
      if (next.ownerBoundaryPending || `${next.dataOwnerId}:${next.ownerGeneration}` !== owner) {
        ++launchVersion.current;
        controller.end('account_changed');
        latest.current.onClose();
      }
    });
    const removePower = window.electronAPI.voiceInput.onPowerStateChange(({ reason }) => {
      ++launchVersion.current;
      setLoading(false);
      controller.handlePowerRelease(reason);
    });
    return () => {
      removeAuth();
      removePower();
    };
  }, [controller, props.open]);
  const questionPending = (props.questionPending ?? false) && ownsQuestion();
  const liveFrame = useMemo<VoicePresentation>(
    () => ({ state, loading, blocked: props.blocked, configurationError, questionPending }),
    [state, loading, props.blocked, configurationError, questionPending],
  );
  const presentation = useRef(liveFrame);
  if (props.open) presentation.current = liveFrame;
  const frame = presentation.current;
  const levelSource = useMemo(
    () => ({
      getLevel: controller.getLevel,
      subscribe: controller.subscribeLevel,
    }),
    [controller],
  );
  const { onPresentation, onLevel } = props;
  useEffect(() => onPresentation?.(frame), [onPresentation, frame]);
  useEffect(() => {
    if (!props.open || !onLevel) return undefined;
    const unsubscribe = controller.subscribeLevel(() => onLevel(controller.getLevel()));
    onLevel(controller.getLevel());
    return unsubscribe;
  }, [controller, props.open, onLevel]);
  const actions = {
    resume: (wakeEpoch?: number) => {
      if (state.phase === 'sleeping') controller.wake(typeof wakeEpoch === 'number' ? wakeEpoch : undefined);
      else void start();
    },
    mute: () => void controller.toggleMute(),
    interrupt: () => controller.interrupt(),
    send: () => (state.transcript ? controller.finishUtterance() : controller.retryUnsent()),
    cancelExit: () => {
      controller.cancelExit();
      titleRef.current?.focus();
    },
  };
  if (props.controlsRef) {
    props.controlsRef.current = {
      ...actions,
    };
  }
  if (props.surface === null) return null;
  const toolbar = (
    <SectionCollapse
      collapsed={!props.open}
      inert={!props.open}
      className="companion-voice-presence"
      innerClassName="companion-voice-presence-content"
    >
      <CompanionVoiceToolbar
        callOpen={props.open}
        bot={props.bot}
        {...frame}
        levelSource={levelSource}
        questionElsewhere={props.questionElsewhere}
        titleRef={titleRef}
        onResume={() => actions.resume()}
        onMute={actions.mute}
        onInterrupt={actions.interrupt}
        onSend={actions.send}
        onCancelExit={actions.cancelExit}
        onClose={props.onClose}
        onConfigure={props.onOpenSettings ?? props.onConfigure}
        onOpenTask={props.onOpenTask}
        onOpenConversation={props.onOpenConversation}
      />
    </SectionCollapse>
  );
  return props.surface ? createPortal(toolbar, props.surface) : toolbar;
}

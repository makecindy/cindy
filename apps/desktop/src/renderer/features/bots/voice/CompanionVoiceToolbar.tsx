import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import {
  ArrowUpRight,
  AudioLines,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  GripVertical,
  Mic,
  MicOff,
  Moon,
  PhoneOff,
  Send,
  Settings2,
  VolumeX,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { BotAvatar } from '../BotAvatar';
import type { VoiceCallBot } from '@/../shared/voiceConversation';
import type { VoiceSnapshot } from './VoiceConversationController';
import './voiceConversation.css';
import { VoiceCallDuration, VoiceCallTranscript } from './VoiceCallTranscript';
import { useFloatingVoiceSurfaceState } from './voiceCallStore';

export type VoiceLevelSource = {
  getLevel(): number;
  subscribe(listener: () => void): () => void;
};

const METER_WEIGHTS = [0.45, 0.85, 1, 0.65] as const;

function VoiceMeter({
  compact,
  levelSource,
  fallbackLevel,
}: {
  compact: boolean;
  levelSource?: VoiceLevelSource;
  fallbackLevel: number;
}) {
  const barRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const effectiveFallback = levelSource ? 0 : fallbackLevel;
  useLayoutEffect(() => {
    const apply = (raw: number) => {
      const level = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
      for (let i = 0; i < METER_WEIGHTS.length; i += 1) {
        const bar = barRefs.current[i];
        if (bar) bar.style.transform = `scaleY(${0.16 + level * METER_WEIGHTS[i]! * 0.84})`;
      }
    };
    if (!levelSource) {
      apply(effectiveFallback);
      return undefined;
    }
    const unsubscribe = levelSource.subscribe(() => apply(levelSource.getLevel()));
    apply(levelSource.getLevel());
    return unsubscribe;
  }, [levelSource, effectiveFallback]);
  return (
    <div className={compact ? 'companion-voice-meter companion-voice-meter-mini' : 'companion-voice-meter'}>
      {METER_WEIGHTS.map((_weight, index) => (
        <span
          key={index}
          ref={(node) => {
            barRefs.current[index] = node;
          }}
        />
      ))}
    </div>
  );
}

type Props = {
  callOpen?: boolean;
  bot: VoiceCallBot;
  state: VoiceSnapshot;
  levelSource?: VoiceLevelSource;
  loading: boolean;
  blocked: boolean;
  questionPending?: boolean;
  questionElsewhere?: boolean;
  configurationError: boolean;
  titleRef: RefObject<HTMLHeadingElement | null>;
  onResume(): void;
  onMute(): void;
  onInterrupt(): void;
  onSend(): void;
  onCancelExit(): void;
  onClose(): void;
  onConfigure(): void;
  onOpenTask?(clientId: string): void;
  onOpenConversation?(): void;
};

type LiveSpeechPreview = {
  role: 'user' | 'assistant';
  speaker: string;
  text: string;
  live: boolean;
};

function collapseSingleLine(raw: string | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

function resolveLiveSpeechPreview(
  state: VoiceSnapshot,
  youLabel: string,
  assistantLabel: string,
): LiveSpeechPreview | null {
  const liveDraft = collapseSingleLine(state.transcript);
  if (liveDraft) {
    return { role: 'user', speaker: youLabel, text: liveDraft, live: true };
  }
  const questionDraft = collapseSingleLine(state.questionDraft);
  if (questionDraft) {
    return { role: 'user', speaker: youLabel, text: questionDraft, live: true };
  }
  const unsent = collapseSingleLine(state.unsent);
  if (unsent) {
    return { role: 'user', speaker: youLabel, text: unsent, live: false };
  }
  const turns = state.callRecord?.turns;
  if (turns && turns.length > 0) {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const turn = turns[i];
      const text = collapseSingleLine(turn?.text);
      if (turn && text) {
        const isAssistant = turn.role === 'assistant';
        return {
          role: turn.role,
          speaker: isAssistant ? assistantLabel : youLabel,
          text,
          live: !turn.complete || (isAssistant && state.phase === 'speaking'),
        };
      }
    }
  }
  return null;
}

export function CompanionVoiceToolbar(props: Props) {
  const { t } = useTranslation();
  const { state } = props;
  const labelId = useId();
  const detailsId = useId();
  const hintId = useId();
  const detailsButton = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const controlPointerDown = useRef<PointerEvent | null>(null);
  const [expanded, setExpanded] = useState(false);
  const callOpen = props.callOpen !== false;
  useEffect(() => {
    if (!callOpen) setExpanded(false);
  }, [callOpen]);
  const isOrdinarySession = props.bot.kind === 'session' || !props.bot.id;
  const assistantLabel = isOrdinarySession
    ? 'Cindy'
    : props.bot.name || t('bots.voiceMode.companion');
  const reconnecting = !props.blocked && Boolean(state.reconnecting);
  const disconnected =
    !props.blocked &&
    (state.phase === 'error' || Boolean(state.error) || props.configurationError);
  const active =
    !props.blocked &&
    (props.loading ||
      ['connecting', 'microphone', 'listening', 'thinking', 'preparing', 'speaking'].includes(
        state.phase,
      ));
  const sleeping = !props.blocked && !props.loading && state.phase === 'sleeping';
  const speechUnsupported = state.error === 'companionSpeechUnsupported';
  const status = props.blocked
    ? 'confirmation'
    : reconnecting
      ? 'reconnecting'
      : props.loading && state.phase === 'idle'
        ? 'loading'
        : state.muted && state.phase === 'listening'
          ? 'muted'
          : props.questionPending && state.phase === 'listening'
            ? 'question'
            : props.questionElsewhere && state.phase === 'listening'
              ? 'questionElsewhere'
              : speechUnsupported
                ? 'notStarted'
                : state.phase;
  const waiting = [
    'loading',
    'connecting',
    'reconnecting',
    'microphone',
    'thinking',
    'preparing',
  ].includes(status);
  const wave =
    status === 'listening' ||
    status === 'speaking' ||
    status === 'question' ||
    status === 'questionElsewhere';
  const canInterrupt = state.phase === 'speaking' || state.phase === 'preparing';
  const text = [state.unsent, state.questionDraft, state.transcript].filter(Boolean).join('\n');
  const detailsLabel = t(expanded ? 'bots.voiceMode.hideDetails' : 'bots.voiceMode.showDetails');
  const muteLabel = t(state.muted ? 'bots.voiceMode.unmute' : 'bots.voiceMode.mute');
  const hint = t(
    sleeping
      ? 'bots.voiceMode.sleepingHint'
      : state.exitCountdown
        ? state.muted
          ? 'bots.voiceMode.exit.mutedHint'
          : 'bots.voiceMode.exit.hint'
        : state.muted
          ? 'bots.voiceMode.mutedHint'
          : 'bots.voiceMode.hint',
  );
  const detailsHint = state.exitCountdown || state.muted || sleeping ? hint : null;
  const livePreview = !expanded
    ? resolveLiveSpeechPreview(state, t('bots.voiceMode.you'), assistantLabel)
    : null;
  const send = (iconOnly = false) =>
    text && active ? (
      <Button
        variant="secondary"
        tone="quiet"
        size="md"
        compact
        className={iconOnly ? 'w-8 px-0' : undefined}
        aria-label={t('bots.voiceMode.send')}
        disabled={state.microphonePending}
        onClick={props.onSend}
      >
        <Send size={14} aria-hidden="true" />
        {!iconOnly && t('bots.voiceMode.send')}
      </Button>
    ) : null;
  const compactSend = !expanded && !canInterrupt ? send(true) : null;
  const detailsSend = expanded ? send() : null;
  const isFloating = Boolean(props.onOpenConversation);
  const floatingSurface = useFloatingVoiceSurfaceState();
  const lastDragSeq = useRef(floatingSurface.dragStartSeq);
  useEffect(() => {
    if (!isFloating) {
      lastDragSeq.current = floatingSurface.dragStartSeq;
      return;
    }
    if (floatingSurface.dragStartSeq !== lastDragSeq.current) {
      lastDragSeq.current = floatingSurface.dragStartSeq;
      setExpanded(false);
    }
  }, [isFloating, floatingSurface.dragStartSeq]);
  const popoverSide = isFloating ? floatingSurface.popoverSide : 'top';
  const ExpandChevron = popoverSide === 'bottom' ? ChevronDown : ChevronUp;

  const meterBars = (compact: boolean) => (
    <VoiceMeter compact={compact} levelSource={props.levelSource} fallbackLevel={state.level} />
  );

  return (
    <Popover open={expanded && callOpen} onOpenChange={setExpanded}>
      <section
        className="companion-voice-toolbar"
        aria-labelledby={labelId}
        aria-describedby={hintId}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && expanded) {
            event.stopPropagation();
            setExpanded(false);
            detailsButton.current?.focus();
          }
        }}
      >
        <h2 ref={props.titleRef} tabIndex={-1} id={labelId} className="sr-only outline-none">
          {t('bots.voiceMode.title')}
        </h2>
        <p id={hintId} className="sr-only">
          {hint}
        </p>
        <PopoverContent
          id={detailsId}
          inert={!expanded || !callOpen}
          side={popoverSide}
          sideOffset={8}
          collisionPadding={12}
          className="companion-voice-details"
          aria-label={t('bots.voiceMode.callRecord')}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            if (!callOpen) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            const originalEvent = event.detail.originalEvent;
            if (
              originalEvent === controlPointerDown.current ||
              (event.target instanceof Node && bar.current?.contains(event.target))
            )
              event.preventDefault();
          }}
        >
          <div className="companion-voice-details-heading flex items-center gap-2 text-12 text-[var(--text-secondary)]">
            <span className="font-medium text-[var(--text-primary)]">
              {t('bots.voiceMode.callRecord')}
            </span>
            {state.callRecord && <VoiceCallDuration record={state.callRecord} live />}
            <div className="ml-auto flex items-center gap-1">
              {props.onOpenConversation ? (
                <Button
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  compact
                  aria-label={t('bots.voiceMode.openConversation')}
                  onClick={() => {
                    setExpanded(false);
                    props.onOpenConversation?.();
                  }}
                >
                  <ArrowUpRight size={14} aria-hidden="true" />
                  {t('bots.voiceMode.openConversation')}
                </Button>
              ) : null}
              <Button
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                aria-label={t('bots.voiceMode.openSettings')}
                onClick={() => {
                  setExpanded(false);
                  props.onConfigure();
                }}
              >
                <Settings2 size={14} aria-hidden="true" />
                {t('bots.voiceMode.openSettings')}
              </Button>
            </div>
          </div>
          <VoiceCallTranscript
            record={state.callRecord}
            live
            unsent={state.unsent}
            questionDraft={state.questionDraft}
            transcript={state.transcript}
            assistantLabel={isOrdinarySession ? 'Cindy' : props.bot.name || undefined}
            onOpenTask={
              props.onOpenTask
                ? (clientId) => {
                    setExpanded(false);
                    props.onOpenTask?.(clientId);
                    detailsButton.current?.focus();
                  }
                : undefined
            }
          />
          {(detailsHint || detailsSend) && (
            <div className="companion-voice-details-feedback flex items-center justify-end gap-2 text-12 text-[var(--text-secondary)]">
              {detailsHint && <span className="mr-auto">{detailsHint}</span>}
              {detailsSend}
            </div>
          )}
        </PopoverContent>
        <PopoverAnchor asChild>
          <div
            ref={bar}
            className="companion-voice-bar"
            data-state={disconnected ? 'error' : reconnecting ? 'reconnecting' : undefined}
            onPointerDownCapture={(event) => {
              controlPointerDown.current = event.nativeEvent;
            }}
          >
            {isFloating ? (
              <Tip text={t('bots.voiceMode.dragFloatingBar')}>
                <button
                  type="button"
                  data-voice-drag-handle
                  aria-label={t('bots.voiceMode.dragFloatingBar')}
                  className="companion-voice-drag-handle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <GripVertical size={14} aria-hidden="true" />
                </button>
              </Tip>
            ) : null}
            <PopoverTrigger asChild>
              <button
                ref={detailsButton}
                type="button"
                className="companion-voice-identity companion-voice-details-trigger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                aria-label={detailsLabel}
                aria-expanded={expanded}
                aria-controls={expanded ? detailsId : undefined}
              >
                {isOrdinarySession ? (
                  <div
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-hover)] text-[var(--text-primary)]"
                    aria-hidden="true"
                    data-activity={active ? status : undefined}
                  >
                    {active && waiting ? (
                      <Spinner size={15} />
                    ) : active && wave ? (
                      meterBars(false)
                    ) : active && state.muted ? (
                      <MicOff size={15} />
                    ) : sleeping ? (
                      <Moon size={15} />
                    ) : (
                      <AudioLines size={15} />
                    )}
                  </div>
                ) : (
                  <BotAvatar bot={props.bot} size="sm" className="h-8 w-8" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-12 font-medium text-[var(--text-secondary)]">
                      {props.bot.name}
                    </span>
                    {props.bot.deviceName || props.bot.projectName ? (
                      <span className="hidden shrink-0 truncate text-11 text-[var(--text-tertiary)] sm:inline">
                        {[props.bot.deviceName, props.bot.projectName].filter(Boolean).join(' · ')}
                      </span>
                    ) : null}
                    {state.serverModel ? (
                      <span
                        className="min-w-0 shrink truncate text-11 text-[var(--text-tertiary)]"
                        title={state.serverModel}
                      >
                        {state.serverModel}
                      </span>
                    ) : null}
                    <span className="shrink-0 text-11 text-[var(--text-tertiary)]" aria-hidden="true">
                      ·
                    </span>
                    {!isOrdinarySession && active && (waiting || wave) ? (
                      <span
                        className="companion-voice-activity shrink-0"
                        aria-hidden="true"
                        data-activity={status}
                      >
                        {waiting ? <Spinner size={12} /> : meterBars(true)}
                      </span>
                    ) : null}
                    <span
                      className={
                        disconnected
                          ? 'truncate text-11 font-medium text-[var(--error-fg)]'
                          : reconnecting
                            ? 'truncate text-11 font-medium text-[var(--warning-fg)]'
                            : 'truncate text-11 text-[var(--text-secondary)]'
                      }
                      role="status"
                      aria-live="polite"
                    >
                      {state.exitCountdown
                        ? t(
                            state.exitCountdown.waitingForSend
                              ? 'bots.voiceMode.exit.sending'
                              : `bots.voiceMode.exit.${state.exitCountdown.reason}`,
                          )
                        : reconnecting && state.reconnecting
                          ? t('bots.voiceMode.status.reconnecting', state.reconnecting)
                          : t(`bots.voiceMode.status.${status}`)}
                    </span>
                    <span className="companion-voice-expand-cue" aria-hidden="true">
                      <span>{t(expanded ? 'bots.voiceMode.collapse' : 'bots.voiceMode.expand')}</span>
                      <ExpandChevron
                        size={12}
                        className={expanded ? 'rotate-180' : undefined}
                      />
                    </span>
                  </div>
                  {state.exitCountdown && !state.exitCountdown.waitingForSend ? (
                    <p
                      role="timer"
                      aria-live="off"
                      className="mt-0.5 truncate text-12 tabular-nums text-[var(--text-secondary)]"
                    >
                      {t('bots.voiceMode.exit.countdown', {
                        seconds: state.exitCountdown.secondsRemaining,
                      })}
                    </p>
                  ) : !expanded && livePreview ? (
                    <p
                      className="companion-voice-live-line mt-0.5"
                      data-voice-call-live-preview={livePreview.role}
                    >
                      <span
                        className="companion-voice-speaker-tag"
                        data-live={livePreview.live ? 'true' : undefined}
                      >
                        {livePreview.speaker}
                      </span>
                      <span className="min-w-0 truncate">{livePreview.text}</span>
                    </p>
                  ) : !expanded && state.muted && status !== 'muted' ? (
                    <p className="mt-0.5 truncate text-12 text-[var(--text-tertiary)]">
                      {t('bots.voiceMode.microphoneMuted')}
                    </p>
                  ) : !expanded && state.speakerFiltered ? (
                    <p className="mt-0.5 truncate text-12 text-[var(--text-tertiary)]">
                      {t('voiceInputOverlay.speakerFiltered')}
                    </p>
                  ) : !expanded && sleeping ? (
                    <p className="mt-0.5 truncate text-12 text-[var(--text-tertiary)]">
                      {t('bots.voiceMode.sleepingHint')}
                    </p>
                  ) : !expanded && active ? (
                    <p className="mt-0.5 truncate text-12 text-[var(--text-tertiary)]">
                      {t('bots.voiceMode.tapForMoreHint')}
                    </p>
                  ) : null}
                </div>
              </button>
            </PopoverTrigger>
            <div className="companion-voice-actions">
              {state.exitCountdown ? (
                <Button variant="secondary" size="md" compact onClick={props.onCancelExit}>
                  {t('bots.voiceMode.exit.cancel')}
                </Button>
              ) : !active ? (
                <Button
                  variant={disconnected ? 'primary' : 'secondary'}
                  size="md"
                  compact
                  onClick={props.onResume}
                  disabled={props.loading || props.blocked}
                >
                  {t(
                    sleeping
                      ? 'bots.voiceMode.wake'
                      : state.unsent || state.questionDraft
                      ? 'bots.voiceMode.retrySend'
                      : speechUnsupported
                        ? 'bots.retry'
                        : disconnected
                          ? 'bots.voiceMode.reconnect'
                          : 'bots.voiceMode.resume',
                  )}
                </Button>
              ) : canInterrupt ? (
                <Tip text={t('bots.voiceMode.interrupt')}>
                  <Button
                    variant="secondary"
                    tone="quiet"
                    size="md"
                    className="w-8 px-0"
                    aria-label={t('bots.voiceMode.interrupt')}
                    onClick={props.onInterrupt}
                  >
                    <VolumeX size={16} aria-hidden="true" />
                  </Button>
                </Tip>
              ) : compactSend ? (
                <Tip text={t('bots.voiceMode.send')}>{compactSend}</Tip>
              ) : null}
              {active ? (
                <Tip text={muteLabel}>
                  <Button
                    variant="secondary"
                    tone={state.muted ? 'danger-surface' : 'quiet'}
                    size="md"
                    className="w-8 px-0"
                    aria-label={muteLabel}
                    aria-pressed={state.muted}
                    onClick={props.onMute}
                    loading={state.microphonePending}
                    disabled={
                      props.loading || state.phase === 'connecting' || state.phase === 'microphone'
                    }
                  >
                    {state.muted ? (
                      <MicOff size={16} aria-hidden="true" />
                    ) : (
                      <Mic size={16} aria-hidden="true" />
                    )}
                  </Button>
                </Tip>
              ) : null}
              <Tip text={t('bots.voiceMode.end')}>
                <Button
                  variant="secondary"
                  tone="danger-surface"
                  size="md"
                  className="w-8 px-0"
                  aria-label={t('bots.voiceMode.end')}
                  onClick={props.onClose}
                >
                  <PhoneOff size={16} aria-hidden="true" />
                </Button>
              </Tip>
            </div>
          </div>
        </PopoverAnchor>
        {state.error ? (
          <p role="alert" className="companion-voice-error">
            <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{t(`bots.voiceMode.errors.${state.error}`)}</span>
          </p>
        ) : null}
        {state.microphoneError ? (
          <p role="alert" className="companion-voice-error">
            <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{t('bots.voiceMode.microphoneResumeError')}</span>
          </p>
        ) : null}
        {props.configurationError ? (
          <p role="alert" className="companion-voice-error">
            <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{t('bots.voiceMode.preferenceError')}</span>
          </p>
        ) : null}
      </section>
    </Popover>
  );
}

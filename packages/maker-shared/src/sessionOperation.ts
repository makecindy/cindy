import {
  presentationText,
  type PresentationLocalizer,
} from './presentationLocalization.js';

export type ComposerVoiceState =
  | 'idle'
  | 'listening'
  | 'submitting'
  | 'refining'
  | 'done'
  | 'error';

export type SessionComposerSlot = 'missing-session' | 'pending-interaction' | 'read-only' | 'editable';
export type SessionMessageHistoryMode = 'hidden' | 'collapsed' | 'visible';
export type SessionComposerDensity = 'compact' | 'expanded';
export type SessionComposerPrimaryAction = 'none' | 'send' | 'stop';

const DESKTOP_SESSION_CHAT_PLACEHOLDER_ZH_CN = '继续聊一聊…';

export interface SessionComposerLayoutInput {
  attachmentBusy: boolean;
  attachmentCount: number;
  attachmentPickerOpen: boolean;
  canStop: boolean;
  draftText: string;
  queueBusy: boolean;
  quoteCount?: number;
  sendUnavailableReason?: string | null;
  sending: boolean;
  voiceState: ComposerVoiceState;
}

export interface SessionComposerLayout {
  attachment: {
    active: boolean;
    disabled: boolean;
    disabledReason: string | null;
    label: string;
    remove: {
      disabled: boolean;
      disabledReason: string | null;
    };
  };
  density: SessionComposerDensity;
  input: {
    disabled: boolean;
    disabledReason: string | null;
    placeholder: string;
  };
  primaryAction: SessionComposerPrimaryAction;
  send: {
    disabled: boolean;
    disabledReason: string | null;
    label: string;
    visible: boolean;
  };
  stop: {
    disabled: boolean;
    disabledReason: string | null;
    label: string;
    visible: boolean;
  };
  voice: {
    active: boolean;
    disabled: boolean;
    disabledReason: string | null;
    label: string;
  };
  guidanceText: string;
  statusText: string;
}

export interface SessionOperationLayoutInput {
  hasCurrentSession: boolean;
  hasActivePendingInteraction: boolean;
  pendingInteractionBlocksComposer?: boolean;
  remoteUnavailableReason?: string | null;
  readOnlyReason?: string | null;
}

export type SessionPendingInteractionPlacement = 'composer' | 'above-composer' | 'none';

export type SessionComposerDisabledReasonSource =
  | 'session-syncing'
  | 'pending-interaction'
  | 'caller-provided';

export interface SessionOperationLayout {
  canUseComposer: boolean;
  composerDisabledReason: string | null;
  composerDisabledReasonSource: SessionComposerDisabledReasonSource | null;
  composerSlot: SessionComposerSlot;
  messageHistoryMode: SessionMessageHistoryMode;
  pendingInteractionPlacement: SessionPendingInteractionPlacement;
  showPendingInteraction: boolean;
  showQueue: boolean;
}

export function composerVoiceStateLabel(
  state: ComposerVoiceState,
  localizer?: PresentationLocalizer,
): string {
  switch (state) {
    case 'listening':
      return presentationText(localizer, 'session.presentation.composer.voice.listening', '正在听');
    case 'submitting':
      return presentationText(localizer, 'session.presentation.composer.voice.submitting', '转写中');
    case 'refining':
      return presentationText(localizer, 'session.presentation.composer.voice.refining', '正在润色');
    case 'error':
      return presentationText(localizer, 'session.presentation.composer.voice.error', '语音出错');
    default:
      return presentationText(localizer, 'session.presentation.composer.voice.idle', '语音');
  }
}

function isVoiceInputBusy(state: ComposerVoiceState): boolean {
  return state === 'listening' || state === 'submitting' || state === 'refining';
}

function isVoiceInputProcessing(state: ComposerVoiceState): boolean {
  return state === 'submitting' || state === 'refining';
}

export function buildSessionComposerLayout(
  input: SessionComposerLayoutInput,
  localizer?: PresentationLocalizer,
): SessionComposerLayout {
  const hasDraft = input.draftText.trim().length > 0;
  const hasAttachments = input.attachmentCount > 0;
  const hasQuotes = (input.quoteCount ?? 0) > 0;
  const canSend = hasDraft || hasAttachments || hasQuotes;
  const voiceBusy = isVoiceInputBusy(input.voiceState);
  const sendVisible = canSend || input.sending || voiceBusy;
  const stopVisible = input.canStop || input.queueBusy;
  const stopWaitsForQueue = input.queueBusy && !input.canStop;
  const sendUnavailableReason = normalizeOptionalReason(input.sendUnavailableReason);
  const voiceLabel = composerVoiceStateLabel(input.voiceState, localizer);
  const attachmentDisabledReason = buildAttachmentDisabledReason(input, localizer);
  return {
    attachment: {
      active: input.attachmentPickerOpen || hasAttachments,
      disabled: attachmentDisabledReason !== null,
      disabledReason: attachmentDisabledReason,
      label: hasAttachments
        ? presentationText(
          localizer,
          'session.presentation.composer.attachment.count',
          `附件 ${input.attachmentCount}`,
          { count: input.attachmentCount },
        )
        : input.attachmentPickerOpen
          ? presentationText(localizer, 'session.presentation.composer.attachment.collapse', '收起附件')
          : presentationText(localizer, 'session.presentation.composer.attachment.label', '附件'),
      remove: {
        disabled: attachmentDisabledReason !== null,
        disabledReason: attachmentDisabledReason,
      },
    },
    density: shouldUseCompactComposer(input) ? 'compact' : 'expanded',
    input: {
      disabled: false,
      disabledReason: null,
      placeholder: buildComposerPlaceholder(input.voiceState, localizer),
    },
    primaryAction: resolveComposerPrimaryAction({
      canSend,
      canStop: input.canStop,
      queueBusy: input.queueBusy,
      sending: input.sending,
    }),
    send: {
      disabled: input.sending
        || input.attachmentBusy
        || sendUnavailableReason !== null
        || isVoiceInputProcessing(input.voiceState)
        || (!canSend && input.voiceState !== 'listening'),
      disabledReason: input.sending
        ? presentationText(localizer, 'session.presentation.composer.send.sendingReason', '消息正在发送到电脑端。')
        : input.attachmentBusy
          ? presentationText(localizer, 'session.presentation.composer.send.attachmentBusyReason', '附件上传中，完成后再发送。')
          : sendUnavailableReason
            ?? (isVoiceInputProcessing(input.voiceState)
              ? presentationText(localizer, 'session.presentation.composer.send.voiceBusyReason', '语音正在处理，完成后再发送。')
              : canSend || input.voiceState === 'listening'
                ? null
                : presentationText(localizer, 'session.presentation.composer.send.emptyReason', '输入文字、添加附件或引用后才能发送。')),
      label: input.sending
        ? presentationText(localizer, 'session.presentation.composer.send.sending', '发送中')
        : presentationText(localizer, 'session.presentation.composer.send.label', '发送'),
      visible: sendVisible,
    },
    stop: {
      disabled: !input.canStop,
      disabledReason: stopWaitsForQueue
        ? presentationText(localizer, 'session.presentation.composer.stop.queueBusyReason', '队列操作同步中，暂时不能停止。')
        : input.canStop
          ? null
          : presentationText(localizer, 'session.presentation.composer.stop.unavailableReason', '电脑端当前没有可停止的执行。'),
      label: stopWaitsForQueue
        ? presentationText(localizer, 'session.presentation.composer.stop.processing', '处理中')
        : presentationText(localizer, 'session.presentation.composer.stop.label', '停止'),
      visible: stopVisible,
    },
    voice: {
      active: input.voiceState === 'listening',
      disabled: input.sending || isVoiceInputProcessing(input.voiceState),
      disabledReason: input.sending
        ? presentationText(localizer, 'session.presentation.composer.voice.sendingReason', '消息正在发送到电脑端，完成后再录音。')
        : isVoiceInputProcessing(input.voiceState)
          ? presentationText(localizer, 'session.presentation.composer.voice.processingReason', '语音正在处理，完成后再录音。')
          : null,
      label: voiceLabel,
    },
    guidanceText: buildComposerGuidanceText(input, localizer),
    statusText: buildComposerStatusText({
      attachmentBusy: input.attachmentBusy,
      attachmentCount: input.attachmentCount,
      canStop: input.canStop,
      draftText: input.draftText,
      queueBusy: input.queueBusy,
      sending: input.sending,
      voiceLabel,
      voiceState: input.voiceState,
    }, localizer),
  };
}

function shouldUseCompactComposer(input: SessionComposerLayoutInput): boolean {
  return (input.voiceState === 'idle' || input.voiceState === 'done' || input.voiceState === 'error')
    && input.draftText.trim().length === 0
    && input.attachmentCount === 0
    && (input.quoteCount ?? 0) === 0
    && !input.attachmentPickerOpen
    && !input.attachmentBusy
    && !input.canStop
    && !input.queueBusy
    && !input.sending;
}

function buildAttachmentDisabledReason(
  input: SessionComposerLayoutInput,
  localizer?: PresentationLocalizer,
): string | null {
  if (input.attachmentBusy) {
    return presentationText(localizer, 'session.presentation.composer.attachment.busyReason', '附件处理中，完成后再继续添加。');
  }
  if (input.sending) {
    return presentationText(localizer, 'session.presentation.composer.attachment.sendingReason', '消息正在发送到电脑端，完成后再调整附件。');
  }
  return null;
}

function normalizeOptionalReason(reason: string | null | undefined): string | null {
  const normalized = reason?.trim();
  return normalized ? normalized : null;
}

export function buildSessionOperationLayout(
  input: SessionOperationLayoutInput,
  localizer?: PresentationLocalizer,
): SessionOperationLayout {
  if (!input.hasCurrentSession) {
    return {
      canUseComposer: false,
      composerDisabledReason: presentationText(
        localizer,
        'session.presentation.composer.operation.sessionSyncing',
        '当前任务还没有同步完成。',
      ),
      composerDisabledReasonSource: 'session-syncing',
      composerSlot: 'missing-session',
      messageHistoryMode: 'hidden',
      pendingInteractionPlacement: 'none',
      showPendingInteraction: false,
      showQueue: false,
    };
  }

  if (input.remoteUnavailableReason) {
    return {
      canUseComposer: false,
      composerDisabledReason: input.remoteUnavailableReason,
      composerDisabledReasonSource: 'caller-provided',
      composerSlot: 'editable',
      messageHistoryMode: 'visible',
      pendingInteractionPlacement: 'none',
      showPendingInteraction: false,
      showQueue: false,
    };
  }

  const blocksComposer = input.pendingInteractionBlocksComposer !== false;
  if (input.hasActivePendingInteraction && blocksComposer) {
    return {
      canUseComposer: false,
      composerDisabledReason: presentationText(
        localizer,
        'session.presentation.composer.operation.pendingInteraction',
        '先处理电脑端的待处理请求后才能继续输入。',
      ),
      composerDisabledReasonSource: 'pending-interaction',
      composerSlot: 'pending-interaction',
      messageHistoryMode: 'visible',
      pendingInteractionPlacement: 'composer',
      showPendingInteraction: true,
      showQueue: false,
    };
  }

  const placement: SessionPendingInteractionPlacement = input.hasActivePendingInteraction
    ? 'above-composer'
    : 'none';

  if (input.readOnlyReason) {
    return {
      canUseComposer: false,
      composerDisabledReason: input.readOnlyReason,
      composerDisabledReasonSource: 'caller-provided',
      composerSlot: 'read-only',
      messageHistoryMode: 'visible',
      pendingInteractionPlacement: placement,
      showPendingInteraction: placement !== 'none',
      showQueue: true,
    };
  }

  return {
    canUseComposer: true,
    composerDisabledReason: null,
    composerDisabledReasonSource: null,
    composerSlot: 'editable',
    messageHistoryMode: 'visible',
    pendingInteractionPlacement: placement,
    showPendingInteraction: placement !== 'none',
    showQueue: true,
  };
}

function resolveComposerPrimaryAction(input: {
  canSend: boolean;
  canStop: boolean;
  queueBusy: boolean;
  sending: boolean;
}): SessionComposerPrimaryAction {
  if (input.sending || input.canSend) return 'send';
  if (input.canStop || input.queueBusy) return 'stop';
  return 'none';
}

function buildComposerPlaceholder(
  voiceState: ComposerVoiceState,
  localizer?: PresentationLocalizer,
): string {
  if (voiceState === 'listening') {
    return presentationText(localizer, 'session.presentation.composer.placeholder.listening', '正在听……');
  }
  if (voiceState === 'submitting') {
    return presentationText(localizer, 'session.presentation.composer.placeholder.submitting', '正在转写语音');
  }
  if (voiceState === 'refining') {
    return presentationText(localizer, 'session.presentation.composer.placeholder.refining', '正在润色语音');
  }
  return presentationText(
    localizer,
    'session.presentation.composer.placeholder.default',
    DESKTOP_SESSION_CHAT_PLACEHOLDER_ZH_CN,
  );
}

function buildComposerGuidanceText(
  input: SessionComposerLayoutInput,
  localizer?: PresentationLocalizer,
): string {
  const hasDraft = input.draftText.trim().length > 0;
  const hasAttachments = input.attachmentCount > 0;
  const hasQuotes = (input.quoteCount ?? 0) > 0;
  if (input.sending) return presentationText(localizer, 'session.presentation.composer.guidance.sending', '消息正在写入桌面端队列，完成前请不要重复发送。');
  if (input.queueBusy) return presentationText(localizer, 'session.presentation.composer.guidance.queueBusy', '正在同步队列操作，完成后会刷新队列状态。');
  if (input.voiceState === 'listening' && hasDraft) {
    return presentationText(localizer, 'session.presentation.composer.guidance.listeningWithDraft', '点发送会结束语音并发送当前文字；点输入框会结束语音并弹出键盘。');
  }
  if (input.voiceState === 'listening') return presentationText(localizer, 'session.presentation.composer.guidance.listening', '正在听；点发送会结束语音并发送识别的文字，点输入框可结束语音并弹出键盘。');
  if (input.voiceState === 'submitting') return presentationText(localizer, 'session.presentation.composer.guidance.submitting', '正在转写语音，输入框会暂时锁定。');
  if (input.voiceState === 'refining') return presentationText(localizer, 'session.presentation.composer.guidance.refining', '正在润色语音，完成后会更新输入框。');
  if (input.attachmentBusy) return presentationText(localizer, 'session.presentation.composer.guidance.attachmentBusy', '正在检查或上传附件，完成后会出现在附件列表。');
  if (input.sendUnavailableReason && (hasDraft || hasAttachments || hasQuotes)) return input.sendUnavailableReason;
  if (hasAttachments && hasDraft) return presentationText(localizer, 'session.presentation.composer.guidance.attachmentsWithText', `将发送 ${input.attachmentCount} 个附件和输入框里的文字。`, { count: input.attachmentCount });
  if (hasAttachments) return presentationText(localizer, 'session.presentation.composer.guidance.attachmentsOnly', `将只发送 ${input.attachmentCount} 个附件，也可以补充说明后再发送。`, { count: input.attachmentCount });
  if (input.attachmentPickerOpen) return presentationText(localizer, 'session.presentation.composer.guidance.attachmentPickerOpen', '可以添加手机上的照片、截图或文件。');
  if (hasDraft) return presentationText(localizer, 'session.presentation.composer.guidance.draft', '点发送后会进入桌面端队列，按当前任务设置执行。');
  if (hasQuotes) return presentationText(localizer, 'session.presentation.composer.guidance.quotesOnly', `将发送 ${input.quoteCount} 处引用，也可以补充说明后再发送。`, { count: input.quoteCount });
  if (input.canStop) return presentationText(localizer, 'session.presentation.composer.guidance.canStop', '电脑端正在执行；可继续排队输入，或点停止保留当前队列。');
  return presentationText(localizer, 'session.presentation.composer.guidance.empty', '输入文字开始，使用 / 调命令，使用 @ 引用项目资源。');
}

function buildComposerStatusText(input: Pick<
  SessionComposerLayoutInput,
  'attachmentBusy' | 'attachmentCount' | 'canStop' | 'draftText' | 'queueBusy' | 'sending' | 'voiceState'
> & { voiceLabel: string }, localizer?: PresentationLocalizer): string {
  if (input.sending) return presentationText(localizer, 'session.presentation.composer.status.sending', '正在发送到电脑端');
  if (input.queueBusy) return presentationText(localizer, 'session.presentation.composer.status.queueBusy', '正在处理队列操作');
  if (isVoiceInputBusy(input.voiceState)) return input.voiceLabel;
  if (input.attachmentBusy) return presentationText(localizer, 'session.presentation.composer.status.attachmentBusy', '正在处理附件');
  return presentationText(localizer, 'session.presentation.composer.status.ready', '就绪');
}

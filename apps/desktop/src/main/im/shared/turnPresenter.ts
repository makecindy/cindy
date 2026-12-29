import {
  TELEGRAM_PERSONAL_CAPABILITIES,
  TELEGRAM_PROGRESS_FRAME_MAX_CHARS,
  type StreamingPlanSnapshot,
  type TelegramDriverCapabilities,
} from '@cindy/im';
import type { AgentEvent } from '@cindy/maker-core';
import {
  buildMessageRenderItems,
  type MessageRenderNormalizedMessage,
  type MessageRenderSourceMessageLike,
} from '@cindy/maker-shared/message-render';

import {
  applyPlanTerminalSnapshot,
  applyStatusTokenRate,
  applyToolResultToActivity,
  buildPlanSnapshot,
  createTurnActivity,
  markActivityWriting,
  pushThinkingStep,
  pushToolStep,
  renderActivity,
  seedActivityPlanHistory,
  setActivityNotice,
  setInteractionNotice,
  type TurnActivityState,
} from './turnActivity.js';
import { turnRetryNotice } from './turnRetryNotice.js';
import {
  EXTERNAL_IM_RENDER_CAPABILITIES,
  projectOutboundImText,
  type ClientRenderCapabilities,
} from './outboundRichAnswer.js';

export const PROGRESS_THROTTLE_MS = 1500;
export const PROGRESS_TICK_MS = 5000;
export const PROGRESS_SNAPSHOT_MAX_CHARS = TELEGRAM_PROGRESS_FRAME_MAX_CHARS;

export interface PresenterPolicy {
  intermediateThrottleMs: number;
  intermediateMaxRenderedChars: number;
  lazyPlaceholder: boolean;
}

export const DEFAULT_PRESENTER_POLICY: PresenterPolicy = {
  intermediateThrottleMs: PROGRESS_THROTTLE_MS,
  intermediateMaxRenderedChars: PROGRESS_SNAPSHOT_MAX_CHARS,
  lazyPlaceholder: true,
};

export type DriverPresentationCapabilities = TelegramDriverCapabilities;

export const PERSONAL_DRIVER_CAPABILITIES: DriverPresentationCapabilities =
  TELEGRAM_PERSONAL_CAPABILITIES;

export interface ProgressDedupeSlots {
  pending?: string;
  sending?: string;
  lastSent?: string;
}

export function progressDedupeBaseline(slots: ProgressDedupeSlots): string | undefined {
  return slots.pending ?? slots.sending ?? slots.lastSent;
}

export function shouldEmitProgressFrame(candidate: string, slots: ProgressDedupeSlots): boolean {
  return candidate !== progressDedupeBaseline(slots);
}

export interface ProgressEmitter {
  schedule(): void;
  flush(): void;
  ensureTicker(): void;
  stop(): void;
}

export interface TurnProgressMeta {
  textWithoutPlan: string;
  plan: StreamingPlanSnapshot | null;
}

export function createProgressEmitter(
  emit: (text: string, meta?: TurnProgressMeta) => void | Promise<void>,
  compose: () => string,
  policy: PresenterPolicy = DEFAULT_PRESENTER_POLICY,
  composeMeta?: () => TurnProgressMeta,
): ProgressEmitter {
  let lastEmitAt = 0;
  const slots: ProgressDedupeSlots = {};
  let pendingMeta: TurnProgressMeta | undefined;
  let pending: NodeJS.Timeout | null = null;
  let ticker: NodeJS.Timeout | null = null;
  let stopped = false;
  let sentPlan = false;
  let sendingPlan = false;

  const finishSend = (failed: boolean): void => {
    if (!failed && slots.sending !== undefined) {
      slots.lastSent = slots.sending;
      sentPlan = sendingPlan;
    }
    slots.sending = undefined;
    if (stopped) {
      slots.pending = undefined;
      pendingMeta = undefined;
      return;
    }
    if (slots.pending !== undefined) {
      const next = slots.pending;
      const nextMeta = pendingMeta;
      slots.pending = undefined;
      pendingMeta = undefined;
      if (shouldEmitProgressFrame(next, slots)) startSend(next, nextMeta);
    }
  };

  const startSend = (snapshot: string, meta?: TurnProgressMeta): void => {
    slots.sending = snapshot;
    sendingPlan = Boolean(meta?.plan);
    lastEmitAt = Date.now();
    const result = meta !== undefined ? emit(snapshot, meta) : emit(snapshot);
    if (result && typeof (result as Promise<void>).then === 'function') {
      (result as Promise<void>).then(
        () => finishSend(false),
        () => finishSend(true),
      );
    } else {
      finishSend(false);
    }
  };

  const fire = (): void => {
    if (stopped) return;
    const text = compose();
    const meta = composeMeta ? composeMeta() : undefined;
    const clearsPlan =
      meta?.plan === null && (sentPlan || (slots.sending !== undefined && sendingPlan));
    if (policy.lazyPlaceholder && text.length === 0 && !clearsPlan) return;
    const max = policy.intermediateMaxRenderedChars;
    const snapshot = text.length > max ? `${text.slice(0, max - 1)}…` : text;
    if (!shouldEmitProgressFrame(snapshot, slots)) return;
    if (slots.sending !== undefined) {
      slots.pending = snapshot;
      pendingMeta = meta;
      return;
    }
    startSend(snapshot, meta);
  };
  const schedule = (): void => {
    if (stopped || pending !== null) return;
    const wait = Math.max(0, lastEmitAt + policy.intermediateThrottleMs - Date.now());
    pending = setTimeout(() => {
      pending = null;
      fire();
    }, wait);
    pending.unref?.();
  };
  return {
    schedule,
    flush(): void {
      if (stopped) return;
      if (pending !== null) clearTimeout(pending);
      pending = null;
      fire();
    },
    ensureTicker(): void {
      if (stopped || ticker !== null) return;
      ticker = setInterval(schedule, PROGRESS_TICK_MS);
      ticker.unref?.();
    },
    stop(): void {
      stopped = true;
      if (pending !== null) clearTimeout(pending);
      if (ticker !== null) clearInterval(ticker);
      pending = null;
      ticker = null;
      slots.pending = undefined;
      pendingMeta = undefined;
    },
  };
}

export function composeProgressView(activityText: string, body: string): string {
  if (!activityText) return body;
  return body ? `${activityText}\n\n${body}` : activityText;
}

export type TurnPresenterMode = 'finalized-segments' | 'buffer-replace';

export type ProgressBodyMode = 'latest' | 'whole';

export interface TurnPresenterOptions {
  mode: TurnPresenterMode;
  startedAt?: number;
  onProgress?: (text: string, meta?: TurnProgressMeta) => void;
  progressBodyMode?: ProgressBodyMode;
  policy?: PresenterPolicy;
  renderCapabilities?: ClientRenderCapabilities;
  channel?: string;
}

export interface TurnPresenter {
  readonly activity: TurnActivityState;

  seedPlanHistory(messages: readonly MessageRenderSourceMessageLike[]): void;
  applyText(ev: AgentEvent): boolean;
  applyToolUse(ev: AgentEvent): boolean;
  applyToolResultFull(ev: AgentEvent): boolean;
  applyThinking(ev: AgentEvent): boolean;
  applyRetryNotice(ev: AgentEvent): boolean;
  applyStatus(ev: AgentEvent): boolean;
  applyDone(ev: AgentEvent): boolean;
  seal(): void;
  markInteractionBoundary(): void;
  setInteractionNotice(notice: string | null): boolean;

  progressBody(): string;
  wholeText(): string;
  finalText(): string;
  replaceBody(text: string): void;

  composeRunning(body: string, options?: { includePlan?: boolean }): string;
  planSnapshot(): StreamingPlanSnapshot | null;

  scheduleProgress(): void;
  flushProgress(): void;
  ensureProgressTicker(): void;
  stopProgress(): void;
}

interface BodyEngine {
  applyText(ev: AgentEvent): void;
  projectToolUse(toolName: string, input: unknown, toolUseId: string | undefined): void;
  projectThinking(ev: AgentEvent): void;
  seal(): void;
  projectInteractionBoundary(): void;
  progressBody(): string;
  wholeText(): string;
  finalText(): string;
  replaceBody(text: string): void;
}

function createBufferEngine(): BodyEngine {
  let buffer = '';
  return {
    applyText(ev: AgentEvent): void {
      const data = ev.data as { text: string; isFinal?: boolean };
      if (data.isFinal) buffer = data.text;
      else buffer += data.text;
    },
    projectToolUse(): void {
    },
    projectThinking(): void {
    },
    seal(): void {
    },
    projectInteractionBoundary(): void {
    },
    progressBody(): string {
      return buffer;
    },
    wholeText(): string {
      return buffer;
    },
    finalText(): string {
      return buffer;
    },
    replaceBody(text: string): void {
      buffer = text;
    },
  };
}

function createSegmentsEngine(): BodyEngine {
  const finalizedSegments: string[] = [];
  const finalizedRenderIndexes: number[] = [];
  let streamTail = '';
  let assistantText = '';
  let lastFinalUuid: string | undefined;
  const recomputeAssistantText = (): void => {
    const finalizedText = finalizedSegments.join('\n\n');
    const hasTail = streamTail.trim().length > 0;
    assistantText = hasTail
      ? finalizedText
        ? `${finalizedText}\n\n${streamTail}`
        : streamTail
      : finalizedText;
  };
  const renderMessages: MessageRenderNormalizedMessage[] = [];
  const thinkingRenderIndexes = new Map<string, number>();
  const renderClockBase = Date.now();
  let renderSequence = 0;
  let currentTurnRenderStart = 0;
  const nextRenderIdentity = (prefix: string): { key: string; createdAt: string } => {
    const sequence = renderSequence++;
    return {
      key: `hook-${prefix}-${sequence}`,
      createdAt: new Date(renderClockBase + sequence).toISOString(),
    };
  };
  const pushRenderMessage = (
    kind: MessageRenderNormalizedMessage['kind'],
    body: string,
    sourceExtra: Partial<MessageRenderNormalizedMessage['source']> = {},
  ): number => {
    const { key, createdAt } = nextRenderIdentity(kind);
    renderMessages.push({
      key,
      source: {
        id: key,
        clientId: key,
        role: kind === 'tool' ? 'tool_use' : kind,
        createdAt,
        ...sourceExtra,
      },
      kind,
      label: kind,
      body,
      createdAt,
    });
    return renderMessages.length - 1;
  };
  const pushFinalizedSegment = (segment: string, sameMessage: boolean): void => {
    if (sameMessage && finalizedSegments.length > 0) {
      const segmentIndex = finalizedSegments.length - 1;
      finalizedSegments[segmentIndex] += segment;
      const renderIndex = finalizedRenderIndexes[segmentIndex];
      const rendered = renderMessages[renderIndex];
      if (rendered) rendered.body = finalizedSegments[segmentIndex];
      return;
    }
    finalizedSegments.push(segment);
    finalizedRenderIndexes.push(pushRenderMessage('assistant', segment));
  };
  const finalizeStreamTail = (): void => {
    if (streamTail.trim().length === 0) return;
    pushFinalizedSegment(streamTail, false);
    streamTail = '';
    lastFinalUuid = undefined;
    recomputeAssistantText();
  };
  const progressAssistantText = (): string => {
    if (streamTail.trim().length > 0) return streamTail;
    return finalizedSegments[finalizedSegments.length - 1] ?? '';
  };
  const finalAnswerText = (): string => {
    const visible = buildMessageRenderItems(renderMessages, { isSessionStreaming: false })
      .flatMap((item) =>
        item.type === 'message'
        && item.message.kind === 'assistant'
        && item.message.body.trim().length > 0
          ? [item.message.body]
          : [],
      )
      .join('\n\n');
    return visible.trim().length > 0 ? visible : assistantText;
  };

  return {
    applyText(ev: AgentEvent): void {
      const data = ev.data as { text: string; isFinal?: boolean };
      if (data.isFinal) {
        const src = (ev as { source?: string }).source;
        const meta = (ev as { agentMeta?: { uuid?: unknown; requestId?: unknown } }).agentMeta;
        const claudeTail = src === 'claude-code' && meta === undefined;
        const segment = claudeTail
          ? streamTail + data.text
          : src === 'claude-code' || src === 'codex' || src === 'pi'
            ? data.text
            : data.text.startsWith(streamTail)
              ? data.text
              : streamTail + data.text;
        const messageId =
          src === 'claude-code'
            ? typeof meta?.uuid === 'string'
              ? meta.uuid
              : typeof meta?.requestId === 'string'
                ? meta.requestId
                : undefined
            : undefined;
        const sameMessage = messageId !== undefined && messageId === lastFinalUuid;
        pushFinalizedSegment(segment, sameMessage);
        lastFinalUuid = messageId;
        streamTail = '';
      } else {
        streamTail += data.text;
      }
      recomputeAssistantText();
    },
    projectToolUse(toolName: string, input: unknown, toolUseId: string | undefined): void {
      finalizeStreamTail();
      lastFinalUuid = undefined;
      pushRenderMessage('tool', '', {
        toolName,
        toolInput: input,
        ...(toolUseId !== undefined ? { toolUseId } : {}),
      });
    },
    projectThinking(ev: AgentEvent): void {
      const data = ev.data as {
        stage?: unknown;
        blockId?: unknown;
        text?: unknown;
        durationMs?: unknown;
        startedAt?: unknown;
      } | null;
      const blockId = typeof data?.blockId === 'string'
        ? data.blockId
        : `anonymous-${renderSequence}`;
      const content = data?.stage === 'redacted'
        ? { isRedacted: true }
        : {
            ...(typeof data?.text === 'string' ? { text: data.text } : {}),
            ...(typeof data?.durationMs === 'number' ? { durationMs: data.durationMs } : {}),
          };
      const existingIndex = thinkingRenderIndexes.get(blockId);
      if (existingIndex === undefined) {
        const renderIndex = pushRenderMessage('thinking', '', {
          clientId: blockId,
          content,
          ...(typeof data?.startedAt === 'number'
            ? { createdAt: new Date(data.startedAt).toISOString() }
            : {}),
        });
        thinkingRenderIndexes.set(blockId, renderIndex);
      } else {
        const rendered = renderMessages[existingIndex];
        if (rendered) rendered.source.content = content;
      }
    },
    seal(): void {
      finalizeStreamTail();
      for (let index = renderMessages.length - 1; index >= currentTurnRenderStart; index--) {
        const message = renderMessages[index];
        if (message.kind !== 'assistant' || message.body.trim().length === 0) continue;
        message.turnCompleted = true;
        break;
      }
      currentTurnRenderStart = renderMessages.length;
      lastFinalUuid = undefined;
    },
    projectInteractionBoundary(): void {
      finalizeStreamTail();
      lastFinalUuid = undefined;
      pushRenderMessage('system', '', { role: 'system', content: { kind: 'interaction' } });
    },
    progressBody(): string {
      return progressAssistantText();
    },
    wholeText(): string {
      return assistantText;
    },
    finalText(): string {
      return finalAnswerText();
    },
    replaceBody(): void {
      throw new Error('finalized-segments presenter does not support replaceBody');
    },
  };
}

export function createTurnPresenter(options: TurnPresenterOptions): TurnPresenter {
  const startedAt = options.startedAt ?? Date.now();
  const policy = options.policy ?? DEFAULT_PRESENTER_POLICY;
  const renderCapabilities = options.renderCapabilities ?? EXTERNAL_IM_RENDER_CAPABILITIES;
  const body: BodyEngine =
    options.mode === 'finalized-segments' ? createSegmentsEngine() : createBufferEngine();
  const activity = createTurnActivity(startedAt);
  const composeRunning = (b: string, composeOptions?: { includePlan?: boolean }): string =>
    composeProgressView(renderActivity(activity, Date.now(), composeOptions), b);
  const projectProgressBody = (raw: string): string =>
    projectOutboundImText(raw, {
      final: false,
      capabilities: renderCapabilities,
      hideLocalImages: !renderCapabilities.supportsCindyUi,
    });
  const selectProgressBody = (): string => {
    if (options.progressBodyMode !== 'whole') {
      return projectProgressBody(body.progressBody());
    }
    const projectedWhole = projectProgressBody(body.wholeText());
    const whole = composeRunning(projectedWhole);
    return whole.length <= policy.intermediateMaxRenderedChars
      ? projectedWhole
      : projectProgressBody(body.progressBody());
  };
  const composeProgress = (): string => composeRunning(selectProgressBody());
  const composeProgressMeta = (): TurnProgressMeta => {
    const raw = composeRunning(selectProgressBody(), { includePlan: false });
    const max = policy.intermediateMaxRenderedChars;
    const textWithoutPlan = raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
    return {
      textWithoutPlan,
      plan: buildPlanSnapshot(activity),
    };
  };
  const emitter = options.onProgress
    ? createProgressEmitter(options.onProgress, composeProgress, policy, composeProgressMeta)
    : null;

  return {
    activity,
    seedPlanHistory(messages: readonly MessageRenderSourceMessageLike[]): void {
      seedActivityPlanHistory(activity, messages);
      if (activity.plan.length > 0) emitter?.schedule();
    },
    applyText(ev: AgentEvent): boolean {
      const data = ev.data as { text?: string } | null;
      if (!data || typeof data.text !== 'string') return false;
      body.applyText(ev);
      markActivityWriting(activity);
      return true;
    },
    applyToolUse(ev: AgentEvent): boolean {
      const data = ev.data as { toolName?: unknown; toolUseId?: unknown; input?: unknown } | null;
      if (!data || typeof data.toolName !== 'string') return false;
      const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : undefined;
      body.projectToolUse(data.toolName, data.input, toolUseId);
      pushToolStep(activity, data.toolName, data.input, toolUseId);
      return true;
    },
    applyToolResultFull(ev: AgentEvent): boolean {
      const data = ev.data as { toolUseId?: unknown; fullText?: unknown } | null;
      if (!data || typeof data.fullText !== 'string') return false;
      const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : undefined;
      return applyToolResultToActivity(activity, toolUseId, data.fullText);
    },
    applyThinking(ev: AgentEvent): boolean {
      body.projectThinking(ev);
      return pushThinkingStep(activity, ev.data);
    },
    applyRetryNotice(ev: AgentEvent): boolean {
      const notice = turnRetryNotice(ev.data, { channel: options.channel });
      if (notice === null) return false;
      return setActivityNotice(activity, notice);
    },
    applyStatus(ev: AgentEvent): boolean {
      return applyStatusTokenRate(activity, ev.data);
    },
    applyDone(ev: AgentEvent): boolean {
      const data = ev.data as { plan?: unknown } | null;
      if (!data || !Array.isArray(data.plan)) return false;
      return applyPlanTerminalSnapshot(activity, data.plan);
    },
    seal(): void {
      body.seal();
    },
    markInteractionBoundary(): void {
      body.projectInteractionBoundary();
    },
    setInteractionNotice(notice: string | null): boolean {
      return setInteractionNotice(activity, notice);
    },
    progressBody(): string {
      return body.progressBody();
    },
    wholeText(): string {
      return body.wholeText();
    },
    finalText(): string {
      return body.finalText();
    },
    replaceBody(text: string): void {
      body.replaceBody(text);
    },
    composeRunning,
    planSnapshot(): StreamingPlanSnapshot | null {
      return buildPlanSnapshot(activity);
    },
    scheduleProgress(): void {
      emitter?.schedule();
    },
    flushProgress(): void {
      emitter?.flush();
    },
    ensureProgressTicker(): void {
      emitter?.ensureTicker();
    },
    stopProgress(): void {
      emitter?.stop();
    },
  };
}

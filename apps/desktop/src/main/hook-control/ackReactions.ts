import {
  DEFAULT_TELEGRAM_BEHAVIOR,
  HOOK_FEATURE_MESSAGE_OPS,
  makeMessageOp,
  type HookMessage,
  type MessageOpResultPayload,
  type TelegramEmojiReactions,
} from '@cindy/slack-hook-protocol';
import {
  PROCESSING_REACTION_POOL,
  EXPRESSIVE_ERROR_POOL,
  pickExpressiveReaction,
} from '@cindy/im';

const ACK_EMOJI = '👀';
const PROCESSING_EMOJI = '🤔';
const FAIL_EMOJI = '👎';

export interface AckReactionTask {
  connectionId: string;
  requestId: string;
  externalKey: string;
  triggerMessageId: string | null;
}

export interface AckReactions {
  onAccepted(task: AckReactionTask, send: (m: HookMessage) => boolean): void;
  onStarted(task: AckReactionTask, send: (m: HookMessage) => boolean): void;
  onFinished(
    task: AckReactionTask,
    status: 'ok' | 'error' | 'cancelled',
    send: (m: HookMessage) => boolean,
  ): void;
  onResult(
    payload: MessageOpResultPayload,
    sendFor?: (connectionId: string) => ((m: HookMessage) => boolean) | undefined,
  ): void;
  onReconnected(connectionId: string, send: (m: HookMessage) => boolean): void;
  supports(connectionId: string): boolean;
  onAccountTeardown(
    sendFor: (connectionId: string) => ((m: HookMessage) => boolean) | undefined,
  ): void;
  reset(): void;
}

type ReactOutcome = 'sent' | 'skipped' | 'failed';

export function createAckReactions(deps: {
  serverFeatures: ReadonlyMap<string, readonly string[]>;
  emojiReactions?: () => TelegramEmojiReactions | null;
  random?: () => number;
  log: { info(msg: string): void; warn(msg: string): void };
}): AckReactions {
  const { serverFeatures, log } = deps;
  const modeOf = (): TelegramEmojiReactions | null =>
    deps.emojiReactions === undefined
      ? DEFAULT_TELEGRAM_BEHAVIOR.emojiReactions
      : deps.emojiReactions();
  const random = deps.random ?? Math.random;

  const everSupported = new Set<string>();

  function supports(connectionId: string): boolean {
    const features = serverFeatures.get(connectionId);
    if (features === undefined) return false;
    const ok = features.includes(HOOK_FEATURE_MESSAGE_OPS);
    if (ok) everSupported.add(connectionId);
    else everSupported.delete(connectionId);
    return ok;
  }

  function react(
    task: AckReactionTask,
    suffix: 'ack' | 'processing' | 'processing-fallback' | 'final' | 'final-fallback',
    emoji: string,
    send: (m: HookMessage) => boolean,
  ): ReactOutcome {
    return reactWithOpId(task, `${task.requestId}:${suffix}`, emoji, send);
  }

  function reactWithOpId(
    task: AckReactionTask,
    opId: string,
    emoji: string,
    send: (m: HookMessage) => boolean,
  ): ReactOutcome {
    if (task.triggerMessageId === null) return 'skipped';
    if (!supports(task.connectionId) && !everSupported.has(task.connectionId)) return 'skipped';
    const mode = modeOf();
    if (mode === null) return 'skipped';
    if (mode === 'off' && emoji !== '') return 'skipped';
    return send(
      makeMessageOp({
        opId,
        requestId: task.requestId,
        scope: { externalKey: task.externalKey },
        action: { kind: 'react', targetMessageId: task.triggerMessageId, emoji },
      }),
    )
      ? 'sent'
      : 'failed';
  }

  const pendingFinals = new Map<
    string,
    { task: AckReactionTask; emoji: string; failed: boolean }
  >();
  const PENDING_FINALS_MAX = 500;

  function rememberPendingFinal(
    opId: string,
    entry: { task: AckReactionTask; emoji: string; failed: boolean },
  ): void {
    pendingFinals.set(opId, entry);
    if (pendingFinals.size <= PENDING_FINALS_MAX) return;
    const oldest = pendingFinals.keys().next().value;
    if (oldest !== undefined) {
      pendingFinals.delete(oldest);
      retryables.delete(oldest);
    }
  }
  const retryables = new Map<string, { task: AckReactionTask; phase: 'processing' | 'error' }>();
  const acked = new Map<string, AckReactionTask>();

  return {
    supports,
    onAccountTeardown(sendFor) {
      retryables.clear();
      for (const [opId, entry] of pendingFinals) {
        const send = sendFor(entry.task.connectionId);
        if (send !== undefined) reactWithOpId(entry.task, opId, entry.emoji, send);
      }
      for (const task of acked.values()) {
        const send = sendFor(task.connectionId);
        if (send !== undefined) react(task, 'final', '', send);
      }
    },
    reset() {
      pendingFinals.clear();
      retryables.clear();
      everSupported.clear();
      acked.clear();
    },
    onReconnected(connectionId, send) {
      const features = serverFeatures.get(connectionId);
      const capable = features?.includes(HOOK_FEATURE_MESSAGE_OPS) === true;
      if (capable) everSupported.add(connectionId);
      const definitelyIncapable = features !== undefined && !capable;
      if (definitelyIncapable) everSupported.delete(connectionId);
      for (const [opId, entry] of [...pendingFinals]) {
        if (entry.task.connectionId !== connectionId) continue;
        if (!capable) {
          if (definitelyIncapable) pendingFinals.delete(opId);
          continue;
        }
        if (modeOf() === 'off' && entry.emoji !== '') {
          entry.emoji = '';
          pendingFinals.set(opId, entry);
        }
        const outcome = reactWithOpId(entry.task, opId, entry.emoji, send);
        if (outcome === 'sent' && entry.failed && entry.emoji !== '' && modeOf() === 'expressive') {
          retryables.set(opId, { task: entry.task, phase: 'error' });
        }
      }
    },
    onAccepted(task, send) {
      if (react(task, 'ack', ACK_EMOJI, send) === 'sent') acked.set(task.requestId, task);
    },
    onStarted(task, send) {
      const emoji = pickExpressiveReaction(PROCESSING_REACTION_POOL, random);
      if (react(task, 'processing', emoji, send) === 'sent') {
        acked.set(task.requestId, task);
        if (emoji !== PROCESSING_EMOJI) {
          retryables.set(`${task.requestId}:processing`, { task, phase: 'processing' });
        }
      }
    },
    onFinished(task, status, send) {
      retryables.delete(`${task.requestId}:processing`);
      const failed = status === 'error';
      const mode = modeOf();
      const hadAck = acked.delete(task.requestId);
      if (mode === 'off' && !hadAck) return;
      const emoji = mode === 'off' || !failed
        ? ''
        : mode === 'expressive'
          ? pickExpressiveReaction(EXPRESSIVE_ERROR_POOL, random)
          : FAIL_EMOJI;
      const opId = `${task.requestId}:final`;
      const outcome = react(task, 'final', emoji, send);
      if (outcome !== 'skipped') rememberPendingFinal(opId, { task, emoji, failed });
      if (outcome === 'sent' && failed && mode === 'expressive') {
        retryables.set(opId, { task, phase: 'error' });
      }
    },
    onResult(payload, sendFor) {
      if (payload.ok) {
        pendingFinals.delete(payload.opId);
        retryables.delete(payload.opId);
        return;
      }
      const retry = retryables.get(payload.opId);
      retryables.delete(payload.opId);
      const send = retry !== undefined ? sendFor?.(retry.task.connectionId) : undefined;
      if (retry !== undefined && send !== undefined) {
        pendingFinals.delete(payload.opId);
        if (retry.phase === 'processing') {
          react(retry.task, 'processing-fallback', PROCESSING_EMOJI, send);
          return;
        }
        const fallback = FAIL_EMOJI;
        const fallbackOpId = `${retry.task.requestId}:final-fallback`;
        log.info(`msg.op ${payload.opId} reaction rejected; retrying with the base emoji`);
        if (react(retry.task, 'final-fallback', fallback, send) !== 'skipped') {
          rememberPendingFinal(fallbackOpId, {
            task: retry.task,
            emoji: fallback,
            failed: true,
          });
        }
        return;
      }
      pendingFinals.delete(payload.opId);
      log.warn(`msg.op ${payload.opId} failed: ${payload.error ?? 'unknown'}`);
    },
  };
}

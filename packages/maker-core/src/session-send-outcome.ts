import type { SessionSendResult } from './session.js';

export const ACP_IMAGE_PROMPT_TOO_LARGE = '[ACP_IMAGE_PROMPT_TOO_LARGE] Your message was not sent. Send fewer images at once or reduce their size and try again.';

export type SessionDispatchOutcome =
  | { dispatched: true }
  | {
      dispatched: false;
      reason: 'cancelled-before-dispatch' | 'provider-rejected-before-dispatch';
      message: string;
      context: string;
    };

export function toSessionDispatchOutcome(
  result: SessionSendResult,
  context: string,
): SessionDispatchOutcome {
  if (result.accepted) return { dispatched: true };
  if (result.reason === 'provider-rejected-before-dispatch' && result.diagnostic === 'acp-image-prompt-too-large') {
    return {
      dispatched: false,
      reason: result.reason,
      context,
      message: ACP_IMAGE_PROMPT_TOO_LARGE,
    };
  }
  if (result.reason === 'provider-rejected-before-dispatch' && result.diagnostic === 'pi-retry-history-frame-too-large') {
    return {
      dispatched: false,
      reason: result.reason,
      context,
      message: '[PI_RETRY_HISTORY_FRAME_TOO_LARGE] Your message was not sent. Pi could not read the history needed to retry after a frame exceeded the local 16 MiB limit. You can continue in a new task.',
    };
  }
  if (result.reason === 'provider-rejected-before-dispatch' && result.diagnostic === 'pi-retry-context-compaction-noop') {
    return {
      dispatched: false,
      reason: result.reason,
      context,
      message: '[PI_RETRY_CONTEXT_COMPACTION_NOOP] Your message was not sent. Pi found no history it could compact to make room. Continue in a new task.',
    };
  }
  if (result.reason === 'provider-rejected-before-dispatch' && result.diagnostic === 'pi-retry-context-unavailable') {
    return {
      dispatched: false,
      reason: result.reason,
      context,
      message: '[PI_RETRY_CONTEXT_UNAVAILABLE] Your message was not sent. Pi could not confirm enough context space to retry the incomplete response. Compact the task or continue in a new task.',
    };
  }
  if (result.reason === 'provider-rejected-before-dispatch' && result.diagnostic === 'pi-retry-history-unavailable') {
    const status = typeof result.upstreamStatus === 'number' ? ` (status ${result.upstreamStatus})` : '';
    return {
      dispatched: false,
      reason: result.reason,
      context,
      message: `[PI_RETRY_HISTORY_UNAVAILABLE] Your message was not sent. Pi could not read the history needed to send it${status}. You can retry, or continue in a new task.`,
    };
  }
  if (result.reason === 'provider-rejected-before-dispatch' && result.diagnostic === 'shared-turn-busy') {
    return {
      dispatched: false,
      reason: result.reason,
      context,
      message: '[SHARED_TURN_BUSY] Your message was not sent. The computer running the Agent is still handling the previous message. Try again in a moment.',
    };
  }
  if (result.reason === 'provider-rejected-before-dispatch' && result.diagnostic === 'shared-turn-stopped') {
    return {
      dispatched: false,
      reason: result.reason,
      context,
      message: '[SHARED_TURN_STOPPED] Your message was not sent. The computer running the Agent stopped this turn before it started.',
    };
  }
  const message = result.reason === 'provider-rejected-before-dispatch'
    ? `Provider rejected the Session send before dispatch: ${context}`
    : `Session send was cancelled before vendor dispatch: ${context}`;
  return {
    dispatched: false,
    reason: result.reason,
    context,
    message,
  };
}

export function assertSendDispatched(
  result: SessionSendResult,
  context: string,
): asserts result is { accepted: true } {
  const outcome = toSessionDispatchOutcome(result, context);
  if (!outcome.dispatched) {
    throw new Error(outcome.message);
  }
}

export const CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON = 'claude-gateway-opus-plan-mismatch';
export const CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON =
  'claude-subscription-opus-plan-mismatch';

export type ClaudeOpusPlanMismatchReason =
  | typeof CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON
  | typeof CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON;

const CLAUDE_PRO_OPUS_ERROR = /Claude Opus is not available with the Claude Pro plan/i;

export interface ClaudeGatewayErrorContext {
  modelId: string;
  requestRoute: 'gateway' | 'subscription';
  status: number;
  error: string;
}

function isClaudeProOpusPlanMismatch(context: ClaudeGatewayErrorContext): boolean {
  return (
    context.status === 400 &&
    context.modelId.startsWith('claude-opus-') &&
    CLAUDE_PRO_OPUS_ERROR.test(context.error)
  );
}

export function classifyClaudeGatewayError(
  context: ClaudeGatewayErrorContext,
): typeof CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON | null {
  return context.requestRoute === 'gateway' && isClaudeProOpusPlanMismatch(context)
    ? CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON
    : null;
}

export function classifyClaudeSubscriptionError(
  context: ClaudeGatewayErrorContext,
): typeof CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON | null {
  return context.requestRoute === 'subscription' && isClaudeProOpusPlanMismatch(context)
    ? CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON
    : null;
}

import { Buffer } from 'node:buffer';

import type { RecoveryRule } from './types.js';

const UNSUPPORTED_THINKING_TYPE_RE =
  /field Thinking\.Type invalid, should be one of: enabled, disabled/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function rewriteAdaptiveAnthropicThinking(body: unknown): Record<string, unknown> | null {
  if (!isRecord(body) || !Array.isArray(body.messages)) return null;
  const thinking = body.thinking;
  if (!isRecord(thinking) || thinking.type !== 'adaptive') return null;
  return { ...body, thinking: { ...thinking, type: 'enabled' } };
}

export function rewriteAdaptiveAnthropicThinkingBody(body: Buffer): Buffer | null {
  try {
    const next = rewriteAdaptiveAnthropicThinking(JSON.parse(body.toString('utf8')));
    return next ? Buffer.from(JSON.stringify(next), 'utf8') : null;
  } catch {
    return null;
  }
}

export function createAnthropicThinkingTypeCompatibilityRule(): RecoveryRule {
  return {
    id: 'anthropic_thinking_type_compat',
    enabled: () => true,
    matches: (errorText) => UNSUPPORTED_THINKING_TYPE_RE.test(errorText),
    strip: (body) => rewriteAdaptiveAnthropicThinkingBody(body),
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
  };
}

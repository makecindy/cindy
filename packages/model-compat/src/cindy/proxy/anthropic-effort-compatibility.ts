import type { RecoveryRule } from './types.js';

const UNSUPPORTED_REASONING_EFFORT_RE =
  /Unexpected reasoning effort [\w-]+\. Supported types are /i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function omitUnsupportedAnthropicEffort(body: unknown): object | null {
  if (!isRecord(body) || !Array.isArray(body.messages)) return null;
  const outputConfig = body.output_config;
  if (!isRecord(outputConfig) || typeof outputConfig.effort !== 'string') return null;
  const rest: Record<string, unknown> = { ...outputConfig };
  delete rest.effort;
  const next: Record<string, unknown> = { ...body };
  if (Object.keys(rest).length > 0) next.output_config = rest;
  else delete next.output_config;
  return next;
}

export function createAnthropicEffortCompatibilityRule(): RecoveryRule {
  return {
    id: 'anthropic_effort_compat',
    enabled: () => true,
    matches: (errorText) => UNSUPPORTED_REASONING_EFFORT_RE.test(errorText),
    strip: (body) => {
      try {
        const next = omitUnsupportedAnthropicEffort(JSON.parse(body.toString('utf8')));
        return next ? Buffer.from(JSON.stringify(next), 'utf8') : null;
      } catch {
        return null;
      }
    },
    applyOnUnmatchedRetry: false,
    allowExtraRules: false,
  };
}

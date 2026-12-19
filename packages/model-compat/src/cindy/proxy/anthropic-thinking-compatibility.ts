import { Buffer } from 'node:buffer';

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

import { describe, expect, it } from 'vitest';
import { createModelRequestFoldGuard } from '../modelRequestFoldGuard';

const SIZE = 30_000;
const ephemeral = { type: 'ephemeral' };

function anthropic(count: number, options: { tail?: 'tool' | 'text'; fixedAt?: number } = {}) {
  const messages: Record<string, unknown>[] = Array.from({ length: count }, (_, i) => ({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'id' + i, content: [{ type: 'text', text: String(i) + 'x'.repeat(SIZE) }],
      ...(i === options.fixedAt ? { cache_control: ephemeral } : {}) }],
  }));
  if (options.tail === 'tool') (messages[count - 1].content as Array<Record<string, unknown>>)[0].cache_control = ephemeral;
  if (options.tail === 'text') {
    messages.push({ role: 'user', content: [{ type: 'text', text: 'continue' }, { type: 'text', text: 'please', cache_control: ephemeral }] });
  }
  return { model: 'long', messages };
}

function coldStart(request: Record<string, unknown>) {
  const guard = createModelRequestFoldGuard()('owner', 'session', 'cc', request);
  return guard?.(request);
}

describe('modelRequestFoldGuard cache prefix', () => {
  it('blocks a cold start that leaves 32 large tool results unfolded', () => {
    expect(coldStart(anthropic(40))).toBe(true);
  });

  it('blocks an unfolded cold start behind a rolling tool-result tail', () => {
    expect(coldStart(anthropic(40, { tail: 'tool' }))).toBe(true);
  });

  it('blocks an unfolded cold start behind a rolling text tail', () => {
    expect(coldStart(anthropic(40, { tail: 'text' }))).toBe(true);
  });

  it('keeps only the prefix before a fixed breakpoint protected', () => {
    expect(coldStart(anthropic(40, { fixedAt: 34 }))).toBe(false);
    expect(coldStart(anthropic(74, { fixedAt: 34 }))).toBe(true);
  });

  it('treats a tail marker with extra cache options as a fixed breakpoint', () => {
    const request = anthropic(40, { tail: 'tool' });
    const last = (request.messages[39].content as Array<Record<string, unknown>>)[0];
    last.cache_control = { ...ephemeral, extra: true };
    expect(coldStart(request)).toBe(false);
    last.cache_control = { ...ephemeral, ttl: '1h' };
    expect(coldStart(request)).toBe(true);
  });
});

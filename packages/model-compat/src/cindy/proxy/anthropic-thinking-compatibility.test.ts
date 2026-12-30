import { Buffer } from 'node:buffer';

import { describe, expect, it } from 'vitest';

import {
  createAnthropicThinkingTypeCompatibilityRule,
  rewriteAdaptiveAnthropicThinking,
  rewriteAdaptiveAnthropicThinkingBody,
} from './anthropic-thinking-compatibility.js';

describe('Anthropic Messages adaptive thinking compatibility', () => {
  it('rewrites only the thinking type and preserves the remaining request', () => {
    const body = {
      model: 'sensenova-6.9-flash',
      thinking: { type: 'adaptive', display: 'updates', extra: 'keep' },
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 4096,
    };

    expect(rewriteAdaptiveAnthropicThinkingBody(Buffer.from(JSON.stringify(body), 'utf8'))).toEqual(
      Buffer.from(JSON.stringify({
        ...body,
        thinking: { type: 'enabled', display: 'updates', extra: 'keep' },
      }), 'utf8'),
    );
  });

  it('leaves supported or incomplete requests unchanged', () => {
    expect(rewriteAdaptiveAnthropicThinking({
      thinking: { type: 'enabled' },
      messages: [],
    })).toBeNull();
    expect(rewriteAdaptiveAnthropicThinking({
      thinking: { type: 'disabled' },
      messages: [],
    })).toBeNull();
    expect(rewriteAdaptiveAnthropicThinking({
      thinking: { type: 'adaptive' },
    })).toBeNull();
    expect(rewriteAdaptiveAnthropicThinkingBody(Buffer.from('{not-json', 'utf8'))).toBeNull();
  });

  it('only retries the upstream Thinking.Type rejection', () => {
    const rule = createAnthropicThinkingTypeCompatibilityRule();
    expect(rule.matches(JSON.stringify({ error: { message: 'field Thinking.Type invalid, should be one of: enabled, disabled' } }))).toBe(true);
    expect(rule.matches('field Thinking.Type invalid, should be one of: enabled, disabled')).toBe(true);
    expect(rule.matches('Unexpected reasoning effort high')).toBe(false);
    expect(rule.strip(Buffer.from(JSON.stringify({
      thinking: { type: 'adaptive', display: 'updates' },
      messages: [{ role: 'user', content: 'hello' }],
    }), 'utf8'))).toEqual(Buffer.from(JSON.stringify({
      thinking: { type: 'enabled', display: 'updates' },
      messages: [{ role: 'user', content: 'hello' }],
    }), 'utf8'));
  });
});

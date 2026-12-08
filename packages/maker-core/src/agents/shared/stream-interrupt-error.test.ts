import { describe, expect, it } from 'vitest';

import { isStreamInterruptedErrorMessage } from './stream-interrupt-error.js';

describe('isStreamInterruptedErrorMessage', () => {
  it('matches the observed Pi + LiteLLM envelope', () => {
    expect(
      isStreamInterruptedErrorMessage(
        'OpenAI API error (500): {"message":"litellm.APIError: Response API in-stream error","type":null,"param":null,"code":"500"}',
      ),
    ).toBe(true);
    expect(
      isStreamInterruptedErrorMessage('litellm.APIError: Response API in-stream error'),
    ).toBe(true);
  });

  it('matches Codex premature SSE stream close and in-stream failure without matching reconnect progress or bare wrapper', () => {
    expect(
      isStreamInterruptedErrorMessage(
        'stream disconnected before completion: stream closed before response.completed',
      ),
    ).toBe(true);
    expect(isStreamInterruptedErrorMessage('The request failed during streaming.')).toBe(true);
    expect(isStreamInterruptedErrorMessage('The request failed during streaming')).toBe(true);
    expect(
      isStreamInterruptedErrorMessage(
        'Reconnecting... 2/5 (stream disconnected before completion: stream closed before response.completed)',
      ),
    ).toBe(false);
    expect(
      isStreamInterruptedErrorMessage('Reconnecting... 2/5 (The request failed during streaming.)'),
    ).toBe(false);
    expect(isStreamInterruptedErrorMessage('stream disconnected before completion')).toBe(false);
    expect(isStreamInterruptedErrorMessage('stream disconnected before completion: timeout')).toBe(false);
  });

  it('does not treat ordinary 5xx / overload / overflow as a stream interrupt', () => {
    expect(isStreamInterruptedErrorMessage('provider 500 from upstream')).toBe(false);
    expect(isStreamInterruptedErrorMessage('HTTP status 529: overloaded')).toBe(false);
    expect(
      isStreamInterruptedErrorMessage(
        "This model's maximum prompt length is 500000 but the request contains 978177 tokens.",
      ),
    ).toBe(false);
    expect(isStreamInterruptedErrorMessage('OpenAI API error (400): invalid_prompt')).toBe(false);
    expect(isStreamInterruptedErrorMessage('OpenAI API error (400): The request failed during streaming.')).toBe(false);
    expect(isStreamInterruptedErrorMessage('')).toBe(false);
  });

  it.each([
    'stream disconnected before completion: stream closed before response.completed',
    'The request failed during streaming.',
  ])('keeps HTTP 502/503/504 out of stream-interrupt classification for %s', message => {
    expect(isStreamInterruptedErrorMessage(`  ${message}  \n`)).toBe(true);
    for (const status of [502, 503, 504]) {
      expect(isStreamInterruptedErrorMessage(`${message} (HTTP ${status})`)).toBe(false);
    }
  });
});

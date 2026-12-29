import { describe, expect, it } from 'vitest';

import {
  UPSTREAM_STREAM_INTERRUPTED_REASON,
  hasProviderErrorDetails,
  isStreamInterruptedErrorMessage,
  providerErrorExplanation,
  unwrapProviderErrorDisplay,
} from '@/utils/streamInterruptError';

function xaiRejectedEnvelope(innerMessage = 'Upstream rejected the request!'): string {
  return `OpenAI API error (400): ${JSON.stringify({
    message: `litellm.BadRequestError: XaiException - ${JSON.stringify({
      error: { message: innerMessage, type: 'invalid_request_error' },
    })}`,
    type: null,
    param: null,
    code: '400',
  })}`;
}

describe('isStreamInterruptedErrorMessage', () => {
  it('accepts the classified reason even when the message has been rewritten', () => {
    expect(isStreamInterruptedErrorMessage('anything', UPSTREAM_STREAM_INTERRUPTED_REASON)).toBe(
      true,
    );
  });

  it.each([
    'API Error: Server error mid-response. The response above may be incomplete.',
    'API Error: Connection closed mid-response. The response above may be incomplete.',
    'API Error: Connection closed mid-response.',
  ])('recognizes the full Claude Code interruption notice: %s', message => {
    expect(isStreamInterruptedErrorMessage(message)).toBe(true);
    expect(isStreamInterruptedErrorMessage(`Reconnecting... 2/5 (${message})`)).toBe(false);
    expect(isStreamInterruptedErrorMessage(`${message} Retrying...`)).toBe(false);
  });

  it.each([
    'API Error: Server error.',
    'The response above may be incomplete.',
    'InputValidationError: input could not be parsed as JSON.',
  ])('keeps unrelated failures separate from a Claude stream cut: %s', message => {
    expect(isStreamInterruptedErrorMessage(message)).toBe(false);
  });

  it('matches the observed LiteLLM envelope without a reason', () => {
    expect(
      isStreamInterruptedErrorMessage(
        'OpenAI API error (500): {"message":"litellm.APIError: Response API in-stream error","type":null,"param":null,"code":"500"}',
      ),
    ).toBe(true);
  });

  it('matches Codex premature SSE close and in-stream failure for legacy rows without stealing reconnect progress', () => {
    expect(
      isStreamInterruptedErrorMessage(
        'stream disconnected before completion: stream closed before response.completed',
      ),
    ).toBe(true);
    expect(isStreamInterruptedErrorMessage('The request failed during streaming.')).toBe(true);
    expect(
      isStreamInterruptedErrorMessage(
        'Reconnecting... 2/5 (stream disconnected before completion: stream closed before response.completed)',
      ),
    ).toBe(false);
    expect(
      isStreamInterruptedErrorMessage('Reconnecting... 2/5 (The request failed during streaming.)'),
    ).toBe(false);
    expect(isStreamInterruptedErrorMessage('stream disconnected before completion: timeout')).toBe(false);
  });

  it.each([
    'stream disconnected before completion: stream closed before response.completed',
    'The request failed during streaming.',
  ])('does not classify HTTP 502/503/504 suffix as stream interrupt for %s', message => {
    expect(isStreamInterruptedErrorMessage(`  ${message}  \n`)).toBe(true);
    for (const status of [502, 503, 504]) {
      expect(isStreamInterruptedErrorMessage(`${message} (HTTP ${status})`)).toBe(false);
    }
  });
});

describe('providerErrorExplanation', () => {
  it.each(['message', 'detail', 'user_message'])('keeps diagnostics collapsed for %s', (field) => {
    for (const diagnostic of [
      'Error: upstream failure\n    at request (/srv/provider/client.js:12:4)',
      '[{"type":"diagnostic"}]',
      '[{"message":"internal diagnostic"}]',
      '{"type":"diagnostic"}',
    ]) {
      expect(providerErrorExplanation(JSON.stringify({ [field]: diagnostic }))).toBeNull();
    }
  });

  it.each(['message', 'detail', 'user_message'])('preserves JSON examples in %s', (field) => {
    for (const explanation of [
      'Use {"type":"string"} and retry.',
      'Use {"message":"string"} and retry.',
      'Expected {"message":"string"}',
    ]) {
      expect(providerErrorExplanation(JSON.stringify({ [field]: explanation }))).toBe(explanation);
    }
  });

  it('does not extract JSON examples from bare top-level prose', () => {
    for (const explanation of [
      'Use {"type":"string"} and retry.',
      'Use {"message":"string"} and retry.',
      'Expected {"message":"string"}',
      'Use [{"message":"string"}] and retry.',
      'Invalid request: Use {"message":"string"} and retry.',
    ]) {
      expect(providerErrorExplanation(explanation)).toBeNull();
      expect(hasProviderErrorDetails(explanation)).toBe(false);
    }
  });

  it('does not extract a single diagnostic from a top-level array', () => {
    expect(providerErrorExplanation('  [{"message":"internal diagnostic"}]')).toBeNull();
  });

  it('retains raw provider detail detection for diagnostic arrays without promoting them to explanations', () => {
    for (const payload of [
      '[{"message":"internal diagnostic"}]',
      '  [{"message":"internal diagnostic"}]',
      '[{"message":"internal diagnostic"}] (HTTP 500)',
      'GoogleGenerativeAI Error: [400] [{"error":{"message":"internal diagnostic"}}]',
      '[{"message":"first diagnostic"},{"message":"second diagnostic"}]',
    ]) {
      expect(hasProviderErrorDetails(payload)).toBe(true);
      expect(providerErrorExplanation(payload)).toBeNull();
    }
    for (const nonDetail of ['[{"type":"diagnostic"}]', '["plain string"]', '[]', 'failed']) {
      expect(hasProviderErrorDetails(nonDetail)).toBe(false);
    }
  });

  it.each([
    '',
    '  ',
    'VendorException - ',
    'API Error: ',
    '400 ',
    '400: ',
    'API Error: Request rejected (429) · ',
    'GoogleGenerativeAI Error: [400] ',
    'OpenAI API error (400) ',
  ])('unwraps top-level and nested errors with trailing metadata after prefix "%s"', (prefix) => {
    const message = prefix + '{"error":{"message":"Try again later."}}, request ID: abc';
    expect(providerErrorExplanation(message)).toBe('Try again later.');
    expect(hasProviderErrorDetails(message)).toBe(true);
    expect(providerErrorExplanation(JSON.stringify({ message }))).toBe('Try again later.');
  });

  it('still unwraps a transport message containing a nested error', () => {
    expect(providerErrorExplanation(xaiRejectedEnvelope('Try again later.'))).toBe(
      'Try again later.',
    );
    expect(
      providerErrorExplanation(JSON.stringify({ message: 'Try again.\nCheck your settings.' })),
    ).toBe('Try again.\nCheck your settings.');
  });
});

describe('unwrapProviderErrorDisplay', () => {
  it('strips the OpenAI protocol prefix and LiteLLM JSON envelope', () => {
    expect(
      unwrapProviderErrorDisplay(
        'OpenAI API error (500): {"message":"litellm.APIError: Response API in-stream error","type":null,"param":null,"code":"500"}',
      ),
    ).toBe('Response API in-stream error');
  });

  it('unwraps a Grok overflow that was branded as OpenAI', () => {
    expect(
      unwrapProviderErrorDisplay(
        'OpenAI API error (400): {"message":"litellm.BadRequestError: XaiException - too long"}',
      ),
    ).toBe('XaiException - too long');
  });

  it('peels the nested xAI invalid_request JSON down to the inner message', () => {
    expect(unwrapProviderErrorDisplay(xaiRejectedEnvelope())).toBe(
      'Upstream rejected the request!',
    );
  });

  it('leaves unrelated messages alone', () => {
    expect(unwrapProviderErrorDisplay('Network error: fetch failed')).toBe(
      'Network error: fetch failed',
    );
  });

  it('does not strip a bare LiteLLM quota error used by ErrorBanner classification', () => {
    expect(
      unwrapProviderErrorDisplay('litellm.BadRequestError: insufficient_quota for this key'),
    ).toBe('litellm.BadRequestError: insufficient_quota for this key');
  });

  it('keeps genuine OpenAI / Azure OpenAI provenance and HTTP status', () => {
    expect(unwrapProviderErrorDisplay('OpenAI API error (400): invalid_prompt')).toBe(
      'OpenAI API error (400): invalid_prompt',
    );
    expect(unwrapProviderErrorDisplay('Azure OpenAI API error (401): invalid_api_key')).toBe(
      'Azure OpenAI API error (401): invalid_api_key',
    );
    expect(unwrapProviderErrorDisplay('OpenAI API error (400): {"message":"invalid_prompt"}')).toBe(
      'OpenAI API error (400): {"message":"invalid_prompt"}',
    );
  });

  it('does not rewrite the other Pi API error dialects', () => {
    const anthropic =
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}';
    const google = 'GoogleGenerativeAI Error: [400] Invalid JSON payload received';
    const completions = 'OpenAI API error (429): rate_limit_exceeded';
    expect(unwrapProviderErrorDisplay(anthropic)).toBe(anthropic);
    expect(unwrapProviderErrorDisplay(google)).toBe(google);
    expect(unwrapProviderErrorDisplay(completions)).toBe(completions);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';

import type { ResponseObserverCtx } from '@cindy/anthropic-compat-proxy';

import { classifyProviderError } from '../../../shared/providerErrors.js';
import {
  __resetCodexUpstreamIdentityLogThrottleForTests,
  buildCodexUpstreamIdentityDiagnostic,
  shouldLogCodexUpstreamIdentity,
  upstreamOriginatorCategory,
  upstreamRequestModel,
} from '../codex-upstream-identity-diagnostic.js';

const OFFICIAL_CLIENT_REJECTION_BODY =
  '{"error":{"message":"This account only allows Codex official clients","type":"invalid_request_error"}}';

function ctx(over: Partial<ResponseObserverCtx> = {}): ResponseObserverCtx {
  return {
    reqId: 7,
    method: 'POST',
    url: '/v1/responses',
    upstreamBase: 'https://relay.example',
    status: 422,
    requestHeaders: {},
    responseHeaders: {},
    requestBody: Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: 'Reply OK' })),
    ...over,
  };
}

describe('upstreamOriginatorCategory', () => {
  it('categorizes the outbound originator without keeping its raw value', () => {
    expect(upstreamOriginatorCategory(undefined)).toBe('absent');
    expect(upstreamOriginatorCategory({})).toBe('absent');
    expect(upstreamOriginatorCategory({ Originator: 'cindy' })).toBe('cindy');
    expect(upstreamOriginatorCategory({ originator: 'codex_cli_rs' })).toBe('codex_cli_rs');
    expect(upstreamOriginatorCategory({ originator: 'some-other-client' })).toBe('other');
  });
});

describe('upstreamRequestModel', () => {
  it('reads the target model from the outbound request body', () => {
    expect(upstreamRequestModel(ctx().requestBody)).toBe('gpt-6.3-astra');
    expect(upstreamRequestModel(Buffer.from('not json'))).toBeUndefined();
    expect(upstreamRequestModel(Buffer.alloc(0))).toBeUndefined();
  });

  it('reads the target model when it is far into the body', () => {
    const body = Buffer.from(JSON.stringify({ input: 'x'.repeat(4096), model: 'gpt-6.3-astra' }));
    expect(upstreamRequestModel(body)).toBe('gpt-6.3-astra');
  });

  it('extracts only a top-level model within the bounded head of an oversized body', () => {
    const huge = 'x'.repeat(300 * 1024);
    expect(upstreamRequestModel(Buffer.from(JSON.stringify({ model: 'gpt-6.3-astra', input: huge })))).toBe('gpt-6.3-astra');
    expect(upstreamRequestModel(Buffer.from(JSON.stringify({
      tools: [{ schema: { model: 'PRIVATE-TOOL-EXAMPLE' } }],
      model: 'gpt-6.3-astra',
      input: huge,
    })))).toBe('gpt-6.3-astra');
    expect(upstreamRequestModel(Buffer.from(JSON.stringify({
      tools: [{ schema: { model: 'PRIVATE-TOOL-EXAMPLE' } }],
      input: huge,
      model: 'gpt-6.3-astra',
    })))).toBeUndefined();
    expect(upstreamRequestModel(Buffer.from(`{"tools":[{"schema":{"model":"PRIVATE-TOOL-EXAMPLE"}}],"input":"${huge}"}`))).toBeUndefined();
  });

  it('omits the model for non-JSON bodies such as multipart forms with JSON-looking prompt text', () => {
    const boundary = '----cindy-boundary';
    const form = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="model"',
      '',
      'gpt-image-2',
      `--${boundary}`,
      'Content-Disposition: form-data; name="prompt"',
      '',
      'draw {"model":"PRIVATE-CUSTOMER-PROMPT"}',
      `--${boundary}--`,
      '',
    ].join('\r\n');
    expect(upstreamRequestModel(Buffer.from(form))).toBeUndefined();
    expect(upstreamRequestModel(Buffer.from(form.replace('draw ', `${'x'.repeat(300 * 1024)} {"model":"PRIVATE-CUSTOMER-PROMPT"} `)))).toBeUndefined();
  });
});

describe('buildCodexUpstreamIdentityDiagnostic', () => {
  it('correlates the rejected request with provider, route identity, status and code', () => {
    const classification = classifyProviderError({ status: 422, bodyText: OFFICIAL_CLIENT_REJECTION_BODY });
    const diagnostic = buildCodexUpstreamIdentityDiagnostic({
      ctx: ctx({ outboundHeaders: { authorization: 'Bearer fake-key', 'user-agent': 'cindy/0.1.188' } }),
      providerId: 'byok-openai-codex',
      providerSource: 'user',
      classification,
    });
    expect(diagnostic).toEqual({
      reqId: 7,
      providerId: 'byok-openai-codex',
      providerSource: 'user',
      model: 'gpt-6.3-astra',
      originator: 'absent',
      status: 422,
      code: 'PROVIDER_CLIENT_ADMISSION_REJECTED',
    });
    expect(JSON.stringify(diagnostic)).not.toContain('fake-key');
  });

  it('keeps the upstream body out of the diagnostic even when it echoes request input', () => {
    const bodyText = JSON.stringify({
      error: { message: 'invalid request', type: 'invalid_request_error' },
      detail: [{ input: 'user-secret-prompt', loc: ['input', 0] }],
    });
    const diagnostic = buildCodexUpstreamIdentityDiagnostic({
      ctx: ctx(),
      providerId: 'byok-openai-codex',
      providerSource: 'user',
      classification: classifyProviderError({ status: 422, bodyText }),
    });
    expect(JSON.stringify(diagnostic)).not.toContain('user-secret-prompt');
    expect(JSON.stringify(diagnostic)).not.toContain('invalid request');
  });

  it('distinguishes requests that did send the Cindy originator', () => {
    const diagnostic = buildCodexUpstreamIdentityDiagnostic({
      ctx: ctx({ outboundHeaders: { originator: 'cindy' } }),
      providerId: 'byok-org',
      providerSource: 'organization',
      classification: classifyProviderError({ status: 422, bodyText: OFFICIAL_CLIENT_REJECTION_BODY }),
    });
    expect(diagnostic.originator).toBe('cindy');
    expect(diagnostic.providerSource).toBe('organization');
  });

  it('omits unknown fields', () => {
    const diagnostic = buildCodexUpstreamIdentityDiagnostic({
      ctx: ctx({ requestBody: Buffer.from('{}') }),
      providerId: 'p',
      providerSource: undefined,
      classification: classifyProviderError({ status: 500, bodyText: 'x'.repeat(600) }),
    });
    expect(diagnostic.providerSource).toBe('unknown');
    expect(diagnostic.model).toBeUndefined();
    expect(diagnostic.originator).toBe('absent');
  });
});

describe('shouldLogCodexUpstreamIdentity', () => {
  beforeEach(() => {
    __resetCodexUpstreamIdentityLogThrottleForTests();
  });

  it('throttles repeated rejections for the same provider and code', () => {
    const start = 1_000;
    expect(shouldLogCodexUpstreamIdentity('byok-openai-codex', 'PROVIDER_CLIENT_ADMISSION_REJECTED', start)).toBe(true);
    expect(shouldLogCodexUpstreamIdentity('byok-openai-codex', 'PROVIDER_CLIENT_ADMISSION_REJECTED', start + 1_000)).toBe(false);
    expect(shouldLogCodexUpstreamIdentity('byok-openai-codex', 'PROVIDER_CLIENT_ADMISSION_REJECTED', start + 30_001)).toBe(true);
  });

  it('keeps different providers and codes independent', () => {
    const start = 2_000;
    expect(shouldLogCodexUpstreamIdentity('provider-a', 'AUTH_FORBIDDEN', start)).toBe(true);
    expect(shouldLogCodexUpstreamIdentity('provider-b', 'AUTH_FORBIDDEN', start + 1)).toBe(true);
    expect(shouldLogCodexUpstreamIdentity('provider-a', 'TIMEOUT', start + 2)).toBe(true);
    expect(shouldLogCodexUpstreamIdentity('provider-a', 'AUTH_FORBIDDEN', start + 3)).toBe(false);
  });
});

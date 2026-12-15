import { describe, expect, it } from 'vitest';

import {
  REMOTE_AGENT_MODEL_REQUEST_MAX_BYTES,
  REMOTE_AGENT_MODEL_REQUEST_MAX_ENCODED_BYTES,
  parseRemoteAgentCaps,
  parseRemoteAgentModelRequestGrant,
  parseRemoteAgentReply,
  parseRemoteAgentStreamItem,
} from '../index';

const requestId = '0f9c4a2e-6d1b-4c3a-9e8f-1a2b3c4d5e6f';
const generation = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d';
const body = { encoding: 'gzip-base64', bytes: 12, data: 'H4sIAAAA' };
const request = { type: 'model-request', version: 1, requestId, requestStartedAt: 1, generation, routeGeneration: 0, budgetMs: 800, body };
const item = (value: unknown) => JSON.stringify({ t: 'request', requestId, request: value });
const reply = { type: 'model-request', version: 1, requestId, generation, outcome: { action: 'allow' } };

describe('remote model request protocol', () => {
  it.each([[1, 1], [2, undefined], [true, undefined], [undefined, undefined]])('reads capability %s as %s', (value, expected) => {
    const caps = { version: 1, maxRuns: 1, uploadChunkBytes: 1024, maxPayloadBytes: 8192, modelRequestHooks: value };
    expect(parseRemoteAgentCaps(caps).modelRequestHooks).toBe(expected);
  });

  it('keeps only the defined request fields', () => {
    expect(parseRemoteAgentStreamItem(item({ ...request, sessionId: 'claimed', headers: { authorization: 'secret' },
      body: { ...body, path: '/private' } }))).toEqual({ t: 'request', requestId, request });
  });

  it.each([
    { version: 2 }, { requestId: '../task' }, { generation: 'short' }, { routeGeneration: -1 }, { budgetMs: 1_001 }, { budgetMs: 0.5 },
    { body: { ...body, encoding: 'identity' } }, { body: { ...body, data: '' } }, { body: { ...body, data: 'not base64!' } },
    { body: { ...body, bytes: REMOTE_AGENT_MODEL_REQUEST_MAX_BYTES + 1 } },
    { body: { ...body, data: 'A'.repeat(Math.ceil(REMOTE_AGENT_MODEL_REQUEST_MAX_ENCODED_BYTES / 3) * 4 + 4) } },
  ])('rejects an invalid request %#', change => {
    expect(() => parseRemoteAgentStreamItem(item({ ...request, ...change }))).toThrow('REMOTE_AGENT_INVALID');
  });

  it('parses every outcome and bounds the reason', () => {
    expect(parseRemoteAgentReply({ ...reply, extra: true })).toEqual(reply);
    expect(parseRemoteAgentReply({ ...reply, outcome: { action: 'transform', body, request: 'ignored' } }))
      .toEqual({ ...reply, outcome: { action: 'transform', body } });
    for (const action of ['skip', 'block']) {
      const parsed = parseRemoteAgentReply({ ...reply, outcome: { action, reason: 'r'.repeat(10_000) } });
      expect(parsed).toMatchObject({ outcome: { action } });
      expect((parsed as { outcome: { reason: string } }).outcome.reason.length).toBeLessThanOrEqual(2_048);
    }
  });

  it.each([{ version: 2 }, { requestId: 'x' }, { generation: null }, { outcome: { action: 'route' } }, { outcome: { action: 'transform' } }])(
    'rejects an invalid answer %#', change => {
      expect(() => parseRemoteAgentReply({ ...reply, ...change })).toThrow('REMOTE_AGENT_INVALID');
    });

  it('accepts a grant only with a known version, generation and failure choice', () => {
    const grant = { version: 1, generation, onFailure: 'block' };
    expect(parseRemoteAgentModelRequestGrant({ ...grant, extra: 1 })).toEqual(grant);
    for (const change of [{ version: 2 }, { generation: 'x' }, { onFailure: 'skip-optimization' }]) {
      expect(() => parseRemoteAgentModelRequestGrant({ ...grant, ...change })).toThrow('REMOTE_AGENT_INVALID');
    }
  });
});

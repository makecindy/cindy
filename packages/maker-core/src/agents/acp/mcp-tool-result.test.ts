import { describe, expect, it } from 'vitest';
import {
  ACP_MCP_INVOCATION_ID_META_KEY,
  createMcpToolResultBucket,
  readAcpMcpInvocationId,
} from './mcp-tool-result.js';

const invocationA = '51bc58bd-97eb-4530-bfaa-1b395d1fa5fa';
const invocationB = '713bf49e-8e66-46f7-ab03-b35e1e25caed';
const otherInvocation = 'a78200e1-36eb-40d2-a023-f38e87ce6224';
const tool = { serverName: 'cindy', toolName: 'ghost_call', input: { arg: 'same' } };

function receipt(owner: string) {
  return { fullText: JSON.stringify({ text: owner, xdt_card_id: `card-${owner}`, xdt_anchor_card_id: `anchor-${owner}` }), isError: false };
}

describe('ACP invocation receipts', () => {
  it('distinguishes absent, malformed and valid metadata', () => {
    expect(readAcpMcpInvocationId({})).toBeUndefined();
    expect(readAcpMcpInvocationId({ [ACP_MCP_INVOCATION_ID_META_KEY]: '' })).toBeNull();
    expect(readAcpMcpInvocationId({ [ACP_MCP_INVOCATION_ID_META_KEY]: invocationA.toUpperCase() })).toBe(invocationA);
  });

  it.each([[invocationA, invocationB], [invocationB, invocationA], [invocationB]])(
    'looks up only the matching invocation, regardless of which receipts arrived',
    (...ids) => {
      const bucket = createMcpToolResultBucket();
      for (const invocationId of ids) bucket.record({ ...tool, invocationId, ...receipt(invocationId) });
      expect(bucket.take(tool)).toBeNull();
      expect(bucket.take({ ...tool, serverName: 'different', invocationId: invocationB })).toBeNull();
      expect(bucket.take({ ...tool, toolName: 'different', invocationId: invocationB })).toBeNull();
      expect(bucket.take({ ...tool, invocationId: otherInvocation })).toBeNull();
      expect(bucket.take({ ...tool, invocationId: invocationA })).toEqual(ids.includes(invocationA) ? receipt(invocationA) : null);
      expect(bucket.take({ ...tool, input: undefined, invocationId: invocationB })).toEqual(receipt(invocationB));
    },
  );

  it('rejects duplicate IDs before and after consuming the receipt, including across tools and clear', () => {
    const bucket = createMcpToolResultBucket();
    bucket.record({ ...tool, invocationId: invocationA, ...receipt('first') });
    bucket.record({ ...tool, toolName: 'different', invocationId: invocationA.toUpperCase(), ...receipt('duplicate') });
    expect(bucket.take({ ...tool, invocationId: invocationA })).toBeNull();
    expect(bucket.take({ ...tool, toolName: 'different', invocationId: invocationA })).toBeNull();

    bucket.record({ ...tool, invocationId: invocationB, ...receipt('first B') });
    expect(bucket.take({ ...tool, invocationId: invocationB })).toEqual(receipt('first B'));
    bucket.clear();
    bucket.record({ ...tool, invocationId: invocationB, ...receipt('repeated B') });
    expect(bucket.take({ ...tool, invocationId: invocationB })).toBeNull();
  });

  it('does not fall back between tagged and untagged entries, including the legacy singleton fallback', () => {
    const bucket = createMcpToolResultBucket();
    bucket.record({ ...tool, invocationId: invocationA, ...receipt('tagged') });
    bucket.record({ ...tool, invocationId: 'invalid', ...receipt('malformed') });
    bucket.record({ ...tool, ...receipt('legacy') });
    expect(bucket.take({ ...tool, invocationId: invocationB })).toBeNull();
    expect(bucket.take({ ...tool, invocationId: 'invalid' })).toBeNull();
    expect(bucket.take({ ...tool, input: { different: 'arg' } })).toEqual(receipt('legacy'));
    expect(bucket.take(tool)).toBeNull();
    expect(bucket.take({ ...tool, invocationId: invocationA })).toEqual(receipt('tagged'));
  });

  it.each(['receipt already stored', 'receipt arrives after cancellation'] as const)(
    'discards the cancelled invocation when the %s',
    (timing) => {
      const bucket = createMcpToolResultBucket();
      const discard = { ...tool, invocationId: invocationA, discard: true };
      if (timing === 'receipt already stored') {
        bucket.record({ ...tool, invocationId: invocationA, ...receipt('A') });
      }
      expect(bucket.take(discard)).toBeNull();
      if (timing === 'receipt arrives after cancellation') {
        bucket.record({ ...tool, invocationId: invocationA, ...receipt('A') });
      }
      expect(bucket.size()).toBe(0);
      bucket.record({ ...tool, invocationId: invocationB, ...receipt('B') });
      expect(bucket.take({ ...tool, invocationId: invocationB })).toEqual(receipt('B'));
      expect(bucket.size()).toBe(0);
    },
  );
});

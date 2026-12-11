import { describe, expect, it } from 'vitest';
import { parseBoundCardCreate, parseHookMessage } from '../index';
import fixture from './fixtures/feishu-cards-v1.json';

describe('bound card creation wire contract', () => {
  const args = { bindingId: 'binding', externalKey: 'feishu:dm:app:owner:g1',
    requestId: 'bound:00000000-0000-4000-8000-000000000001', cardId: 'card', revision: 1,
    operationId: 'create', expiresAt: 10_000, card: { title: 'test' }, audience: { kind: 'respondent' } };
  it('extracts the verified-target reference separately from the original card operation', () => {
    expect(parseBoundCardCreate(args)).toMatchObject({ target: { bindingId: 'binding', externalKey: args.externalKey },
      request: { op: 'create', requestId: args.requestId, operationId: 'create' } });
  });
  it.each([{ requestId: 'dispatch' }, { chatId: 'oc_another' }, { revision: 2 }, { audience: { kind: 'anywhere' } },
    { card: { title: 'x', extra: 'x'.repeat(65536) } }])('rejects malformed or oversized args', overrides => {
    expect(parseBoundCardCreate({ ...args, ...overrides })).toBeNull();
  });
});

describe('Feishu card receipt wire contract', () => {
  it.each([{ status: 'rejected' }, { status: 'accepted', reason: 'invalid' }, { status: 'rejected', reason: 'other' }])(
    'rejects invalid receipt %j', status => {
      const frame = fixture.frames.find(f => f.type === 'feishu.card.receipt')!;
      expect(parseHookMessage(JSON.stringify({ ...frame, payload: { ...frame.payload, ...status } })).ok).toBe(false);
    });
});

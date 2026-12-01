import { describe, expect, it } from 'vitest';
import { parseHookMessage } from '../index';
import fixture from './fixtures/feishu-cards-v1.json';

describe('Feishu card receipt wire contract', () => {
  it.each([{ status: 'rejected' }, { status: 'accepted', reason: 'invalid' }, { status: 'rejected', reason: 'other' }])(
    'rejects invalid receipt %j', status => {
      const frame = fixture.frames.find(f => f.type === 'feishu.card.receipt')!;
      expect(parseHookMessage(JSON.stringify({ ...frame, payload: { ...frame.payload, ...status } })).ok).toBe(false);
    });
});

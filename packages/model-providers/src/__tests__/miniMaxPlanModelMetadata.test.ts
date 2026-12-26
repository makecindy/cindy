import { describe, expect, it } from 'vitest';

import { miniMaxPlanModelMetadata } from '../miniMaxPlanModelMetadata.js';
import { providerPresetOAuth } from '../providerPresetOAuth.js';

describe('miniMaxPlanModelMetadata', () => {
  it.each([
    ['https://api.minimaxi.com/anthropic', 'anthropic-messages', '/v1/messages'],
    ['https://api.minimaxi.com/v1', 'openai-responses', '/responses'],
  ])('ignores only trailing slashes on %s', (endpoint, wireProtocol, requestPath) => {
    const oauth = providerPresetOAuth('minimax-cn');
    const lookup = (baseUrl: string) =>
      miniMaxPlanModelMetadata('MiniMax-M2.7', oauth, { baseUrl, wireProtocol, requestPath });
    const expected = lookup(endpoint);
    expect(expected).toBeDefined();
    const slashes = '/'.repeat(100_000);
    expect(lookup(endpoint + slashes)).toEqual(expected);
    expect(lookup(endpoint + slashes + 'other')).toBeUndefined();
    expect(lookup(endpoint + '/ ')).toBeUndefined();
  });
});

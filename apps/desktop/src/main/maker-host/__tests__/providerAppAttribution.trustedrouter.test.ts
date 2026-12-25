import { describe, expect, it } from 'vitest';
import { withProviderAppAttribution } from '../provider-app-attribution.js';

describe('TrustedRouter app attribution', () => {
  it.each(['https://api.trustedrouter.com', 'https://api.trustedrouter.com/v1'])('names Cindy on %s', (upstream) => {
    expect(withProviderAppAttribution(upstream)).toEqual({ 'HTTP-Referer': 'https://cindy.app', 'X-Title': 'Cindy' });
  });

  it('keeps a user-set title and leaves lookalike hosts alone', () => {
    expect(withProviderAppAttribution('https://api.trustedrouter.com/v1', { 'X-Title': 'Mine' })['X-Title']).toBe('Mine');
    expect(withProviderAppAttribution('https://api.trustedrouter.com.evil.example/v1')).toEqual({});
  });
});

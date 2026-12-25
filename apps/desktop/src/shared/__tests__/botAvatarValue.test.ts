import { describe, expect, it } from 'vitest';
import { isManagedBotAvatarUrl, isSupportedBotAvatarValue, portableBotAvatarOrFallback } from '../botAvatarValue';

describe('managed buddy avatar values', () => {
  it('accepts a managed GIF blob URL', () => {
    const url = `cindy-media://blobs/${'a'.repeat(64)}.gif`;
    expect(isManagedBotAvatarUrl(url)).toBe(true);
    expect(isSupportedBotAvatarValue(url)).toBe(true);
    expect(portableBotAvatarOrFallback(url)).toBe('🤖');
  });

  it('still rejects unsupported managed blob extensions', () => {
    expect(isManagedBotAvatarUrl(`cindy-media://blobs/${'a'.repeat(64)}.svg`)).toBe(false);
    expect(isManagedBotAvatarUrl(`cindy-media://blobs/${'a'.repeat(64)}.bmp`)).toBe(false);
  });
});

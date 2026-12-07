import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createPluginMarketServerIconCache } from '../serverIconCache.js';

const PNG_BYTES = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const PNG_SHA256 = createHash('sha256').update(PNG_BYTES).digest('hex');

describe('createPluginMarketServerIconCache', () => {
  it('reuses cached icon across presigned URL rotations and verifies full-variant sha256', async () => {
    let nowMs = 1_000;
    const stored = new Map<string, string>();
    const fetchPublic = vi.fn(async () => ({ buffer: PNG_BYTES, mimeType: 'image/png' }));

    const cache = createPluginMarketServerIconCache({
      now: () => nowMs,
      scope: () => ({
        key: 'cloud:user-a',
        get: async (key) => stored.get(key) ?? null,
        put: async (key, bytes) => {
          const hash = createHash('sha256').update(bytes).digest('hex');
          const url = `cindy-media://blobs/${hash}.png`;
          stored.set(key, url);
          return url;
        },
      }),
      fetchPublic,
      sniff: (bytes) => (bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png' : null),
    });

    expect(
      await cache.resolve({
        sha256: PNG_SHA256,
        variant: 'full',
        url: 'https://cdn.example.test/icon.png?sig=v1',
        fetch: false,
      }),
    ).toBeNull();
    expect(fetchPublic).not.toHaveBeenCalled();

    const saved = await cache.resolve({
      sha256: PNG_SHA256,
      variant: 'full',
      url: 'https://cdn.example.test/icon.png?sig=v1',
      fetch: true,
    });
    expect(saved).toBe(`cindy-media://blobs/${PNG_SHA256}.png`);
    expect(fetchPublic).toHaveBeenCalledTimes(1);

    // Rotated presigned URL or expired (null) URL still hits local disk with zero network calls.
    const rotatedHit = await cache.resolve({
      sha256: PNG_SHA256,
      variant: 'full',
      url: 'https://cdn.example.test/icon.png?sig=v2-rotated',
      fetch: true,
    });
    expect(rotatedHit).toBe(saved);
    const expiredHit = await cache.resolve({
      sha256: PNG_SHA256,
      variant: 'full',
      url: null,
      fetch: false,
    });
    expect(expiredHit).toBe(saved);
    expect(fetchPublic).toHaveBeenCalledTimes(1);

    // Tampered bytes for full variant are rejected.
    const wrongSha = 'f'.repeat(64);
    expect(
      await cache.resolve({
        sha256: wrongSha,
        variant: 'full',
        url: 'https://cdn.example.test/tampered.png',
        fetch: true,
      }),
    ).toBeNull();
    nowMs += 1_000;
  });
});

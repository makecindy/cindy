import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadImageSourceBase64 } from '@/lib/annotationBurnIn';

afterEach(() => {
  vi.unstubAllGlobals();
});

const ONE_MB = 1024 * 1024;

function makeBase64OfDecodedSize(targetBytes: number): string {
  return 'A'.repeat(Math.ceil((targetBytes * 4) / 3));
}

describe('loadImageSourceBase64 — data: base64 分支', () => {
  it('小图正常返回 base64 与 mimeType', async () => {
    const payload = makeBase64OfDecodedSize(1024);
    const result = await loadImageSourceBase64(`data:image/png;base64,${payload}`);
    expect(result.mimeType).toBe('image/png');
    expect(result.base64).toBe(payload);
  });

  it('超过 100MB 上限时拒绝,不去 canvas 解码', async () => {
    const oversized = makeBase64OfDecodedSize(101 * ONE_MB);
    await expect(
      loadImageSourceBase64(`data:image/png;base64,${oversized}`),
    ).rejects.toThrow();
  });
});

describe('loadImageSourceBase64 — data: 非 base64 / 带 MIME 参数分支', () => {
  it('URL 长度超过 100MB 保守估算上限时拒绝,不发起 fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const oversizedUrl = `data:image/svg+xml;charset=utf-8,${'a'.repeat(101 * ONE_MB)}`;
    await expect(loadImageSourceBase64(oversizedUrl)).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

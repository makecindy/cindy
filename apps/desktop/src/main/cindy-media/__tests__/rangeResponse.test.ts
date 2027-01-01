import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ protocol: { handle: vi.fn() } }));

const { buildRangedMediaResponse } = await import('../rangeResponse');

const BUF = Buffer.from('0123456789');
const base = { buffer: BUF, mimeType: 'video/mp4', cacheControl: 'no-cache' };

describe('buildRangedMediaResponse', () => {
  it('copies just the selected bytes when the source uses shared memory', async () => {
    const backing = Buffer.from(new SharedArrayBuffer(24));
    backing.fill(35);
    const buffer = backing.subarray(5, 15);
    buffer.write('0123456789');
    const response = buildRangedMediaResponse({ ...base, buffer, rangeHeader: 'bytes=3-6' });
    backing.fill(0);
    expect(await response.text()).toBe('3456');
  });

  it('无 Range 头 → 200 全量,带 Accept-Ranges 与 Content-Length', async () => {
    const r = buildRangedMediaResponse({ ...base, rangeHeader: null });
    expect(r.status).toBe(200);
    expect(r.headers.get('Accept-Ranges')).toBe('bytes');
    expect(r.headers.get('Content-Length')).toBe('10');
    expect(r.headers.get('Content-Type')).toBe('video/mp4');
    expect(Buffer.from(await r.arrayBuffer()).toString()).toBe('0123456789');
  });

  it('合法 Range → 206 精确分片 + Content-Range', async () => {
    const r = buildRangedMediaResponse({ ...base, rangeHeader: 'bytes=2-5' });
    expect(r.status).toBe(206);
    expect(r.headers.get('Content-Range')).toBe('bytes 2-5/10');
    expect(r.headers.get('Content-Length')).toBe('4');
    expect(Buffer.from(await r.arrayBuffer()).toString()).toBe('2345');
  });

  it('共享媒体响应把超过 EOF 的结束位收窄到最后一个字节', async () => {
    const r = buildRangedMediaResponse({ ...base, rangeHeader: 'bytes=4-99' });

    expect(r.status).toBe(206);
    expect(r.headers.get('Content-Range')).toBe('bytes 4-9/10');
    expect(r.headers.get('Content-Length')).toBe('6');
    expect(Buffer.from(await r.arrayBuffer()).toString()).toBe('456789');
  });

  it('开区间 Range(bytes=8-)→ 206 到末尾;越界 → 416 带总长', async () => {
    const open = buildRangedMediaResponse({ ...base, rangeHeader: 'bytes=8-' });
    expect(open.status).toBe(206);
    expect(open.headers.get('Content-Range')).toBe('bytes 8-9/10');

    const bad = buildRangedMediaResponse({ ...base, rangeHeader: 'bytes=99-' });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('Content-Range')).toBe('bytes */10');
  });

  it('畸形 Range 头当没有处理(200 全量,不 500)', () => {
    const r = buildRangedMediaResponse({ ...base, rangeHeader: 'bytes=abc' });
    expect(r.status).toBe(200);
  });
});

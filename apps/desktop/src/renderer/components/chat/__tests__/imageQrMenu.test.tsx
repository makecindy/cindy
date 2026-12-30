// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as QRCode from 'qrcode';
import sharp from 'sharp';
import { i18n } from '@/i18n';
import { decodeImageQr } from '@/lib/decodeImageQr';
import { toast } from '@/lib/toast';
import { ChatImageView } from '../ChatImageView';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { ImageLightbox } from '../ImageLightbox';

vi.mock('@/contexts/AuthContext', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ user: { id: 'test-owner' } }),
}));

const openExternal = vi.fn();
const writeText = vi.fn();
const readImageBytes = vi.fn();
const decode = vi.fn();
const getImageData = vi.fn();
const url = 'https://example.test/qr';
const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

async function picture(text: string, inverted = false) {
  const width = 192;
  const raw = text
    ? await sharp(await QRCode.toBuffer(text, { width })).ensureAlpha().raw().toBuffer()
    : new Uint8Array(width * width * 4).fill(255);
  const data = new Uint8ClampedArray(raw);
  if (inverted) {
    for (let i = 0; i < data.length; i++) {
      if (i % 4 !== 3) data[i] = 255 - data[i];
    }
  }
  getImageData.mockReturnValue({ width, height: width, data });
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  vi.resetAllMocks();
  openExternal.mockResolvedValue({ success: true });
  vi.stubGlobal('electronAPI', { openExternal, readImageBytes });
  vi.stubGlobal('Image', class {
    naturalWidth = 192;
    naturalHeight = 192;
    decode = decode;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(), getImageData,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(toast, 'success').mockReturnValue('success');
  vi.spyOn(toast, 'error').mockReturnValue('error');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
  await i18n.changeLanguage('en');
});

describe('image QR recognition', () => {
  it.each([
    [url, 'link', url],
    ['weixin://scan/abc', 'link', null],
    ['javascript:alert(1)', 'text', null],
    ['扫码内容', 'text', null],
  ] as const)('decodes %s from RGBA pixels', async (text, kind, open) => {
    await picture(text, text === url);
    const qr = await decodeImageQr('blob:' + text);
    expect(qr?.text).toBe(text);
    expect(qr?.copyKind).toBe(kind);
    expect(qr?.openLink?.url ?? null).toBe(open);
  });

  it('retries unreadable pixels using the original image bytes and coalesces scans', async () => {
    await picture(url);
    const src = 'https://example.test/cross-origin.png';
    getImageData.mockImplementationOnce(() => { throw new DOMException('tainted', 'SecurityError'); });
    readImageBytes.mockResolvedValue({ mimeType: 'image/png', base64: 'YWJj' });
    const results = await Promise.all([decodeImageQr(src), decodeImageQr(src)]);
    expect(results.map(qr => qr?.text)).toEqual([url, url]);
    expect(readImageBytes).toHaveBeenCalledExactlyOnceWith({ url: src });
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it.each(['chat', 'lightbox', 'markdown'])('scans only on right click in %s and reuses the result', async (entry) => {
    await picture(url);
    const src = `cindy-media://blobs/${entry.charCodeAt(0).toString(16).repeat(32)}.png`;
    if (entry === 'lightbox') render(<ImageLightbox src={src} onClose={vi.fn()} />);
    else if (entry === 'markdown') render(<MarkdownRenderer workingDir="/fixture" content={`![QR](${src})`} />);
    else render(<ChatImageView src={src} filename="QR" variant="user-attached" />);
    const image = document.querySelector('img')!;
    expect(decode).not.toHaveBeenCalled();
    fireEvent.contextMenu(image);
    fireEvent.click(await screen.findByRole('menuitem', { name: '在本机打开 example.test' }));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.contextMenu(image);
    fireEvent.click(await screen.findByRole('menuitem', { name: '复制链接' }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
    expect(decode).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(i18n.t('inputHandoff.qr.copied')));
  });

  it('terminates a stalled worker and falls back to decoding its pixels locally', async () => {
    await picture(url);
    const terminate = vi.fn();
    const postMessage = vi.fn();
    vi.stubGlobal('Worker', class {
      terminate = terminate;
      postMessage = postMessage;
    });
    vi.useFakeTimers();
    try {
      const pending = decodeImageQr('blob:worker-timeout');
      await vi.advanceTimersByTimeAsync(4999);
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending)?.text).toBe(url);
      expect(terminate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['chat', 'lightbox', 'markdown'])('does not open an empty menu on a blank blob image in %s', async (entry) => {
    await picture('');
    const src = `blob:blank-${entry}`;
    if (entry === 'lightbox') render(<ImageLightbox src={src} onClose={vi.fn()} />);
    else if (entry === 'markdown') render(<MarkdownRenderer workingDir="/fixture" content="![QR](attachment.png)" resolveImageSrc={() => src} />);
    else render(<ChatImageView src={src} filename="QR" variant="user-attached" />);
    fireEvent.contextMenu(document.querySelector('img')!);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(decode).toHaveBeenCalledTimes(1);
    await act(async () => { expect(await decodeImageQr(src)).toBeNull(); });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('opens a QR-only menu after decoding a blob in the lightbox', async () => {
    await picture(url);
    render(<ImageLightbox src="blob:lightbox-qr" onClose={vi.fn()} />);
    fireEvent.contextMenu(document.querySelector('img')!);
    expect(screen.queryByRole('menu')).toBeNull();
    const open = await screen.findByRole('menuitem', { name: '在本机打开 example.test' });
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
    fireEvent.click(open);
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
  });

  it('cancels a pending blob menu after a click elsewhere', async () => {
    await picture(url);
    const pending = Promise.withResolvers<string>();
    render(<ChatImageView src="blob:pending" filename="QR" variant="user-attached" resolveImage={() => pending.promise} />);
    fireEvent.contextMenu(screen.getByAltText('QR'));
    fireEvent.pointerDown(document.body);
    await act(async () => { pending.resolve('blob:pending'); });
    expect(decode).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('offers only copy for text on a blob image and reports clipboard failure', async () => {
    await picture('纯文本');
    writeText.mockRejectedValue(new Error('denied'));
    render(<ChatImageView src="blob:sample" filename="QR" variant="tool-output" />);
    fireEvent.contextMenu(screen.getByAltText('QR'));
    const copy = await screen.findByRole('menuitem', { name: '复制内容' });
    expect(screen.queryByText(/在本机打开/)).toBeNull();
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledExactlyOnceWith('纯文本');
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(i18n.t('inputHandoff.qr.copyFailed')));
  });

  it('ignores the previous image if its source resolves after a new menu opens', async () => {
    await picture('new code');
    const pending = Promise.withResolvers<string>();
    const { rerender } = render(<ChatImageView src="https://example.test/first.png" filename="first" variant="user-attached" resolveImage={() => pending.promise} />);
    fireEvent.contextMenu(screen.getByAltText('first'));
    fireEvent.keyDown(await screen.findByRole('menu'), { key: 'Escape' });
    rerender(<ChatImageView src="blob:second" filename="second" variant="user-attached" />);
    fireEvent.contextMenu(screen.getByAltText('second'));
    await screen.findByRole('menuitem', { name: '复制内容' });
    await act(async () => { pending.resolve('blob:old'); });
    expect(decode).toHaveBeenCalledTimes(1);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('reports failed external opens', async () => {
    await picture(url);
    openExternal.mockResolvedValue({ success: false });
    render(<ChatImageView src="blob:denied" filename="QR" variant="user-attached" />);
    fireEvent.contextMenu(screen.getByAltText('QR'));
    fireEvent.click(await screen.findByRole('menuitem', { name: '在本机打开 example.test' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(i18n.t('inputHandoff.qr.openFailed')));
  });

  it('keeps the original menu when the image has no QR code and caches that result', async () => {
    await picture('');
    const src = 'https://example.test/blank.png';
    render(<ChatImageView src={src} filename="blank" variant="user-attached" />);
    fireEvent.contextMenu(screen.getByAltText('blank'));
    await screen.findByRole('menuitem', { name: i18n.t('chat.media.copyImage') });
    await act(async () => { expect(await decodeImageQr(src)).toBeNull(); });
    expect(screen.queryByRole('menuitem', { name: /在本机打开|复制链接|复制内容/ })).toBeNull();
    expect(decode).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

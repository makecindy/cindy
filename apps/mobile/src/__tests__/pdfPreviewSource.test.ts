import { beforeEach, describe, expect, it, vi } from 'vitest';
import { preparePdfPreviewSource } from '@/session/pdfPreviewSource';

const download = vi.hoisted(() => vi.fn());
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ withDownloadedRemoteMediaFile: download }));

describe('PDF preview native source', () => {
  beforeEach(() => { download.mockReset(); });

  it.each(['file:///existing/document.pdf', 'data:application/pdf;base64,JVBERg==', 'https://example.com/report.pdf'])(
    'holds a single staged copy of %s until release', async url => {
      const remove = vi.fn();
      const controller = new AbortController();
      download.mockImplementation(async (source, mime, limit, consume, signal, _overflow, options) => {
        expect(source).toBe(url);
        expect(mime).toBe('application/pdf');
        expect(limit).toBeUndefined();
        expect(signal).toBe(controller.signal);
        const uri = await consume({ uri: 'file:///cache/preview.pdf', size: 40 * 1024 * 1024 });
        options.retainUntil(uri).addEventListener('abort', remove);
        return uri;
      });
      const source = await preparePdfPreviewSource(url, controller.signal);
      expect(download).toHaveBeenCalledOnce();
      expect(source.uri).toBe('file:///cache/preview.pdf');
      expect(remove).not.toHaveBeenCalled();
      source.release();
      source.release();
      expect(remove).toHaveBeenCalledOnce();
    },
  );

  it('rejects unsupported sources and failed downloads before reaching WebView', async () => {
    await expect(preparePdfPreviewSource('data:text/html;base64,AA==')).rejects.toThrow('INVALID_PDF_URL');
    expect(download).not.toHaveBeenCalled();
    download.mockResolvedValue(null);
    await expect(preparePdfPreviewSource('https://example.com/report.pdf')).rejects.toThrow('PDF_DOWNLOAD_FAILED');
  });

  it('does not start an aborted request', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(preparePdfPreviewSource('file:///report.pdf', controller.signal)).rejects.toThrow('ABORTED');
    expect(download).not.toHaveBeenCalled();
  });

  it('drops the staged file when cancelled just before delivery', async () => {
    const controller = new AbortController();
    const remove = vi.fn();
    download.mockImplementation(async (_url, _mime, _limit, consume, _signal, _overflow, options) => {
      const uri = await consume({ uri: 'file:///cache/report.pdf' });
      options.retainUntil(uri).addEventListener('abort', remove);
      controller.abort();
      return uri;
    });
    await expect(preparePdfPreviewSource('https://example.com/report.pdf', controller.signal)).rejects.toThrow('ABORTED');
    expect(remove).toHaveBeenCalledOnce();
  });
});

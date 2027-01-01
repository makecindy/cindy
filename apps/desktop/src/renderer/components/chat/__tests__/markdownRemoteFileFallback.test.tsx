// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Tooltip } from '@/components/ui/tooltip';
import { i18n } from '@/i18n';
import { toast } from '@/lib/toast';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { parseRemoteMediaManualRetry, stripRemoteMediaRetry } from '../../../../shared/remoteMediaUrl';

vi.mock('../lazyPreviewLightboxes', () => ({
  TextLightbox: ({ filePath }: { filePath: string }) => <output>{filePath}</output>,
}));

const label = (key: string) => i18n.t(key);
const chatStat = vi.fn();

function renderMarkdown(content: string, origin: SessionFileOrigin, workingDir: string, localFileRefs?: { name: string; path: string }[]) {
  return render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ChatSessionFileProvider value={{ sessionId: 's1', workingDir, origin }}>
          <MarkdownRenderer content={content} workingDir={workingDir} currentSessionId="s1" localFileRefs={localFileRefs} />
        </ChatSessionFileProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

function renderStreamingMarkdown(content: string, origin: SessionFileOrigin, workingDir: string, localFileRefs?: { name: string; path: string }[]) {
  return render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ChatSessionFileProvider value={{ sessionId: 's1', workingDir, origin }}>
          <MarkdownRenderer
            content={content}
            workingDir={workingDir}
            currentSessionId="s1"
            isStreaming
            localFileRefs={localFileRefs}
          />
        </ChatSessionFileProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  chatStat.mockReset().mockResolvedValue({ verdict: 'nonfile' });
  vi.stubGlobal('electronAPI', {
    fileBrowser: { chatStat },
    readCachedImageAsBase64: vi.fn().mockResolvedValue({ base64: '', mimeType: 'image/png' }),
    readImageBytes: vi.fn().mockResolvedValue({ base64: '', mimeType: 'image/png' }),
    copyMediaToClipboard: vi.fn().mockResolvedValue({ success: true }),
    showItemInFolder: vi.fn().mockResolvedValue({ success: true }),
    saveMediaAs: vi.fn().mockResolvedValue({ canceled: false }),
    openMediaWithDefaultApp: vi.fn().mockResolvedValue(undefined),
  });
  vi.spyOn(toast, 'error').mockImplementation(() => 'error');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('remote references that cannot be fetched', () => {
  it('rewrites an SSH image outside the workdir via remote media and explains when fetch fails', async () => {
    renderMarkdown(
      '![截图](/remote/outside/design.png)',
      { kind: 'ssh', remoteHostId: 'host-1' },
      '/remote/project',
    );
    const img = await screen.findByAltText('截图');
    expect(img.getAttribute('src')).toMatch(/^cindy-remote-media:/);
    fireEvent.error(img);
    expect(await screen.findByText(label('chat.imageMissing.remote'))).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('explains that a device image lives on another device when the fetch fails', async () => {
    renderMarkdown(
      `![preview](cindy-media://blobs/${'a'.repeat(64)}.png)`,
      { kind: 'device', deviceId: 'dev-1' },
      '/work',
    );
    const img = await screen.findByAltText('preview');
    expect(img.getAttribute('src')).toMatch(/^cindy-remote-media:/);
    fireEvent.error(img);
    expect(await screen.findByText(label('chat.imageMissing.remote'))).toBeTruthy();
  });

  it('reports fileUnavailable when an SSH file link outside workdir returns nonfile from statAbs', async () => {
    renderMarkdown(
      '[查看报告](/remote/outside/report.md)',
      { kind: 'ssh', remoteHostId: 'host-1' },
      '/remote/project',
    );
    const link = await screen.findByText('查看报告');
    fireEvent.click(link);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(label('chat.markdownRenderer.fileUnavailable')),
    );
  });

  it.each(['ssh', 'device'] as const)('uses the attachment when a %s workspace path is absent', async (kind) => {
    const origin = kind === 'ssh' ? { kind, remoteHostId: 'host-1' } : { kind, deviceId: 'dev-1' };
    renderStreamingMarkdown('[文档](docs/guide.md)', origin, '/work', [{ name: 'guide.md', path: '/uploads/guide.md' }]);
    fireEvent.click(screen.getByRole('link', { name: '文档' }));
    expect(await screen.findByText('/uploads/guide.md')).toBeTruthy();
  });

  it('opens a matching attachment for an auto-linked remote path after a nonfile precheck', async () => {
    renderMarkdown('docs/guide.md', { kind: 'device', deviceId: 'auto-fallback' }, '/work', [
      { name: 'guide.md', path: '/uploads/guide.md' },
    ]);
    fireEvent.click(await screen.findByRole('link', { name: 'docs/guide.md' }));
    expect(await screen.findByText('/uploads/guide.md')).toBeTruthy();
  });

  it('does not fall back to an attachment when a remote workspace path is forbidden', async () => {
    chatStat.mockResolvedValue({ verdict: 'forbidden' });
    renderStreamingMarkdown('[文档](docs/guide.md)', { kind: 'ssh', remoteHostId: 'host-1' }, '/work', [
      { name: 'guide.md', path: '/uploads/guide.md' },
    ]);
    fireEvent.click(screen.getByRole('link', { name: '文档' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(label('chat.remoteFile.forbidden')));
    expect(screen.queryByText('/uploads/guide.md')).toBeNull();
  });

  it('keeps the retrying state instead of declaring a remote image unavailable', async () => {
    renderStreamingMarkdown(
      `![preview](cindy-media://blobs/${'b'.repeat(64)}.png)`,
      { kind: 'device', deviceId: 'dev-1' },
      '/work',
    );
    const img = await screen.findByAltText('preview');
    fireEvent.error(img);
    expect(await screen.findByText(label('chat.imageMissing.loading'))).toBeTruthy();
    expect(screen.queryByText(label('chat.imageMissing.remote'))).toBeNull();
  });

  it('decodes the remote media filename and exposes a working retry button when alt is empty', async () => {
    const hash = 'c'.repeat(64);
    const { container } = renderMarkdown(
      `![](cindy-media://blobs/${hash}.png)`,
      { kind: 'device', deviceId: 'dev-1' },
      '/work',
    );
    const img = await waitFor(() => {
      const el = container.querySelector('img');
      expect(el).toBeTruthy();
      return el!;
    });
    const initialSrc = img.getAttribute('src') ?? '';
    expect(parseRemoteMediaManualRetry(initialSrc)).toBeUndefined();
    fireEvent.error(img);
    expect(await screen.findByText(`${hash}.png`)).toBeTruthy();
    expect(screen.queryByText(/Y2luZHktbWVkaWE/)).toBeNull();
    const retryBtn = await screen.findByRole('button', { name: `${label('commonUi.retry')}: ${hash}.png` });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(container.querySelector('img')).toBeTruthy());
    const retriedSrc = container.querySelector('img')?.getAttribute('src') ?? '';
    expect(parseRemoteMediaManualRetry(retriedSrc)).toBeTruthy();
    expect(stripRemoteMediaRetry(retriedSrc)).toBe(initialSrc);
  });
});

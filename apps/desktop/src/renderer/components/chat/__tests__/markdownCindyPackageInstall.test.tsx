// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { Tooltip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { _clearRemotePathVerdictCache } from '@/lib/remoteFileOpen';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';

const chatStat = vi.fn();
const chatFetch = vi.fn();
const resolvePath = vi.fn();
const resolvePathBatch = vi.fn();
const openCindyFile = vi.fn();
const inspectGhost = vi.fn();
const installGhost = vi.fn();

function renderMessage(content: string, origin: SessionFileOrigin, workingDir: string) {
  return render(
    <MemoryRouter>
      <Tooltip.Provider>
        <ChatSessionFileProvider value={{ sessionId: 's1', workingDir, origin }}>
          <MarkdownRenderer content={content} workingDir={workingDir} currentSessionId="s1" />
        </ChatSessionFileProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  _clearSmartResolveCache();
  _clearRemotePathVerdictCache();
  chatStat.mockReset().mockResolvedValue({ verdict: 'file' });
  chatFetch.mockReset().mockResolvedValue({
    ok: true,
    cachePath: '/cache/eval-lab-1.0.0.cindy',
    size: 277_504,
    stale: false,
  });
  resolvePath.mockReset().mockResolvedValue({
    status: 'unique',
    candidates: ['/work/eval-lab-1.0.0.cindy'],
    kind: 'file',
  });
  resolvePathBatch.mockReset().mockResolvedValue({
    '/work/eval-lab-1.0.0.cindy': {
      status: 'unique',
      candidates: ['/work/eval-lab-1.0.0.cindy'],
      kind: 'file',
    },
  });
  openCindyFile.mockReset().mockResolvedValue({ type: 'plugin' });
  inspectGhost.mockReset().mockResolvedValue({
    manifest: { id: 'eval-lab', name: '评测工坊', version: '1.0.0' },
    packageSha256: 'a'.repeat(64),
  });
  installGhost.mockReset().mockResolvedValue({
    ghost: { manifest: { id: 'eval-lab', name: '评测工坊', version: '1.0.0' } },
  });
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    resolvePath,
    resolvePathBatch,
    openPath: vi.fn(),
    cindyFiles: { open: openCindyFile },
    ghosts: {
      inspect: inspectGhost,
      install: installGhost,
      listSync: () => ({ ghosts: [] }),
    },
    fileBrowser: { chatStat, chatFetch, onTransferProgress: () => () => {} },
    readCachedImageAsBase64: vi.fn().mockResolvedValue({ base64: '', mimeType: 'image/png' }),
    readImageBytes: vi.fn().mockResolvedValue({ base64: '', mimeType: 'image/png' }),
    copyMediaToClipboard: vi.fn().mockResolvedValue({ success: true }),
    showItemInFolder: vi.fn().mockResolvedValue({ success: true }),
    saveMediaAs: vi.fn().mockResolvedValue({ canceled: false }),
    openMediaWithDefaultApp: vi.fn().mockResolvedValue(undefined),
  });
  vi.spyOn(toast, 'success').mockImplementation(() => 'ok');
  vi.spyOn(toast, 'error').mockImplementation(() => 'err');
});

afterEach(() => {
  cleanup();
  _clearSmartResolveCache();
  _clearRemotePathVerdictCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('MarkdownRenderer .cindy package click', () => {
  it('installs a local .cindy file chip directly on click without opening a preview dialog', async () => {
    renderMessage(
      '安装包路径：[eval-lab-1.0.0.cindy](/work/eval-lab-1.0.0.cindy)',
      { kind: 'local' },
      '/work',
    );
    const chip = await screen.findByRole('button', { name: 'eval-lab-1.0.0.cindy' });
    fireEvent.click(chip);

    await waitFor(() =>
      expect(installGhost).toHaveBeenCalledExactlyOnceWith('/work/eval-lab-1.0.0.cindy', {
        enable: true,
        expectedPackageSha256: 'a'.repeat(64),
      }),
    );
    expect(openCindyFile).toHaveBeenCalledExactlyOnceWith('/work/eval-lab-1.0.0.cindy');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('fetches and installs a remote .cindy file chip directly on click', async () => {
    renderMessage(
      '安装包路径：[eval-lab-1.0.0.cindy](/remote/eval-lab-1.0.0.cindy)',
      { kind: 'device', deviceId: 'mac-studio' },
      '/remote',
    );
    const chip = await screen.findByRole('button', { name: 'eval-lab-1.0.0.cindy' });
    fireEvent.click(chip);

    await waitFor(() =>
      expect(installGhost).toHaveBeenCalledExactlyOnceWith('/cache/eval-lab-1.0.0.cindy', {
        enable: true,
        expectedPackageSha256: 'a'.repeat(64),
      }),
    );
    expect(chatFetch).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: { kind: 'device', deviceId: 'mac-studio' },
        workdir: '/remote',
        absPath: '/remote/eval-lab-1.0.0.cindy',
      }),
    );
    expect(openCindyFile).toHaveBeenCalledExactlyOnceWith('/cache/eval-lab-1.0.0.cindy');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

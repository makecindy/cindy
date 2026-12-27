// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { Tooltip } from '@/components/ui/tooltip';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { i18n } from '@/i18n';
import {
  _resetMediaPreviewOpenPreferenceForTests,
  MEDIA_PREVIEW_OPEN_STORAGE_KEY,
} from '@/hooks/useMediaPreviewOpenPreference';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

const readDocxPreview = vi.fn();
const readFile = vi.fn();

beforeEach(() => {
  localStorage.clear();
  _resetMediaPreviewOpenPreferenceForTests();
  readDocxPreview.mockReset();
  readFile.mockReset();
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  readDocxPreview.mockResolvedValue({
    blocks: [
      { kind: 'heading', level: 1, text: '季度总结' },
      { kind: 'paragraph', text: '本地 docx 正文。' },
    ],
    truncated: false,
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      readDocxPreview,
      openSystemPreview: vi.fn(async () => true),
      openPath: vi.fn(async () => ({ success: true })),
      showItemInFolder: vi.fn(async () => ({ success: true })),
      appShortcuts: {
        getState: () => ({ platform: 'darwin', overrides: {}, globalFailures: [] }),
        onChanged: () => () => undefined,
      },
      fileBrowser: {
        readFile,
        stat: vi.fn(async ({ relPath }: { relPath: string }) => ({
          relPath,
          type: 'file',
          size: 1234,
          mtimeMs: 1000,
        })),
        onEvent: () => () => undefined,
      },
    },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  _resetStore();
  _resetMediaPreviewOpenPreferenceForTests();
});

it('keeps the modal preview for a local docx by default and renders its body', async () => {
  expect(localStorage.getItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY)).toBeNull();
  render(
    <ChatSessionFileProvider
      value={{ sessionId: 's', workingDir: '/work/docs', origin: { kind: 'local' } }}
    >
      <FileLightbox filePath="/work/docs/brief.docx" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );

  expect(await screen.findByRole('heading', { name: '季度总结', level: 1 })).toBeTruthy();
  expect(screen.getByRole('dialog', { name: 'brief.docx' })).toBeTruthy();
  expect(screen.getByText('本地 docx 正文。')).toBeTruthy();
  expect(screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'))).toBeNull();
  expect(readDocxPreview).toHaveBeenCalledWith({ filePath: '/work/docs/brief.docx' });
});

it('opens a renderable docx in the sidebar file browser when preference is sidebar', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const onClose = vi.fn();
  render(
    <ChatSessionFileProvider
      value={{ sessionId: 's', workingDir: '/work/docs', origin: { kind: 'local' } }}
    >
      <FileLightbox filePath="/work/docs/brief.docx" onClose={onClose} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );

  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(getBucket('s').tabs).toMatchObject([
    { kind: 'file-browser', state: { selectedFilePath: 'brief.docx' } },
  ]);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(readDocxPreview).not.toHaveBeenCalled();
});

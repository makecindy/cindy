// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string }) =>
      typeof fallback === 'string' ? fallback : (fallback?.defaultValue ?? key),
  }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/features/cc-agent/workdir-browse/hooks/useFileContent', () => ({
  useFileContent: () => ({
    content: { kind: 'binary', stat: { relPath: 'archive.zip' } },
  }),
}));
vi.mock('@/features/cc-agent/workdir-browse/FileBodyView', () => ({
  FileBodyView: () => null,
}));

import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { FileLightbox } from '../FileLightbox';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('registers an unrenderable file preview as the active foreground layer', () => {
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    openSystemPreview: vi.fn(async () => true),
  });
  render(
    <ChatSessionFileProvider
      value={{ sessionId: 'task', workingDir: '/repo', origin: { kind: 'local' } }}
    >
      <FileLightbox filePath="/repo/archive.zip" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  const foreground = document.querySelector<HTMLElement>(
    '[data-lightbox-layer][data-preview-active]',
  );
  expect(foreground).not.toBeNull();
  expect(foreground?.getAttribute('role')).toBe('dialog');
});

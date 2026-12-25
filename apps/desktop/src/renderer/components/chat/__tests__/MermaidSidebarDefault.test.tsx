// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { TextLightbox } from '../TextLightbox';
import {
  _resetMediaPreviewOpenPreferenceForTests,
  MEDIA_PREVIEW_OPEN_STORAGE_KEY,
} from '@/hooks/useMediaPreviewOpenPreference';

vi.mock('@/features/right-sidebar/lib/detachedSidebarRouting', () => ({
  routeSidebarCommand: vi.fn(async () => 'attached'),
}));
vi.mock('@/lib/mermaidDiagram', () => ({
  renderMermaidDiagram: vi.fn(async () => '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'),
}));
vi.mock('@/lib/rasterizeToImage', () => ({
  resolveExportBackground: vi.fn(() => '#ffffff'),
  svgToPngBlob: vi.fn(async () => new Blob(['png'], { type: 'image/png' })),
}));
vi.mock('@/lib/annotationBurnIn', () => ({
  blobToDataUrl: vi.fn(async () => 'data:image/png;base64,AA=='),
}));

afterEach(() => {
  cleanup();
  _resetStore();
  localStorage.clear();
  _resetMediaPreviewOpenPreferenceForTests();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('opens a .mmd file as a rendered Mermaid preview in the sidebar when sidebar preview is the default', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const cacheMediaForSession = vi.fn(async () => ({
    url: 'cindy-media://blobs/mermaid.png',
    name: 'Mermaid.png',
    ext: '.png',
    mimeType: 'image/png',
    size: 3,
  }));
  vi.stubGlobal('electronAPI', {
    readTextFilePreview: vi.fn().mockResolvedValue({
      success: true,
      data: 'graph LR\nA-->B',
      size: 16,
    }),
    cacheMediaForSession,
  });
  const close = vi.fn();
  render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'local' }, localConfirmed: true }}>
      <TextLightbox filePath="/work/flow.mmd" fileName="flow.mmd" onClose={close} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(getBucket('s').tabs).toMatchObject([
    { kind: 'media-preview', state: { kind: 'image', src: 'cindy-media://blobs/mermaid.png', name: 'Mermaid.png' } },
  ]));
  expect(getBucket('s').tabs).toHaveLength(1);
  expect(cacheMediaForSession).toHaveBeenCalledOnce();
});

it('keeps a line-qualified .mmd reference in the modal when sidebar preview is the default', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const cacheMediaForSession = vi.fn(async () => ({
    url: 'cindy-media://blobs/mermaid.png',
    name: 'Mermaid.png',
    ext: '.png',
    mimeType: 'image/png',
    size: 3,
  }));
  vi.stubGlobal('electronAPI', {
    readTextFilePreview: vi.fn().mockResolvedValue({
      success: true,
      data: 'graph LR\nA-->B',
      size: 16,
    }),
    cacheMediaForSession,
  });
  const close = vi.fn();
  render(
    <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'local' }, localConfirmed: true }}>
      <TextLightbox filePath="/work/flow.mmd" fileName="flow.mmd" initialLine={2} onClose={close} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );
  await waitFor(() => expect(document.querySelector('[data-mermaid-lightbox-overlay]')).not.toBeNull());
  expect(getBucket('s').tabs).toEqual([]);
  expect(close).not.toHaveBeenCalled();
});

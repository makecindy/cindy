// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { Tooltip } from '@/components/ui/tooltip';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { AttachmentCollectionContext } from '../AttachmentCollectionContext';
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

it.each([
  { name: 'flow.mmd', multiple: false },
  { name: 'flow.mermaid', multiple: true },
])('opens $name as a rendered sidebar image (multiple attachments: $multiple)', async ({ name, multiple }) => {
  const source = `/work/${name}`;
  const items = multiple ? [
    { id: 'diagram', name, source, kind: attachmentPreviewKind(name) },
    { id: 'notes', name: 'notes.txt', source: '/work/notes.txt', kind: attachmentPreviewKind('notes.txt') },
  ] : null;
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
      <AttachmentCollectionContext.Provider value={items}>
        <TextLightbox filePath={source} fileName={name} onClose={close} />
      </AttachmentCollectionContext.Provider>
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

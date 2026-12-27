// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { LinkOpenSection } from '@/components/settings/LinkOpenSection';
import { Tooltip } from '@/components/ui/tooltip';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { _resetMediaPreviewOpenPreferenceForTests } from '@/hooks/useMediaPreviewOpenPreference';
import { i18n } from '@/i18n';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { _clearLocalGeneratedFileStatCache, GeneratedFilesCard } from '../GeneratedFilesCard';
import { MarkdownRenderer } from '../MarkdownRenderer';

beforeAll(async () => {
  await import('../TextLightbox');
  await import('../FileLightbox');
});

afterEach(() => {
  cleanup();
  _resetStore();
  _clearSmartResolveCache();
  _clearLocalGeneratedFileStatCache();
  localStorage.clear();
  _resetMediaPreviewOpenPreferenceForTests();
  vi.unstubAllGlobals();
});

function renderDocument(name: string, entry: 'card' | 'related' | 'link') {
  const path = '/work/' + name;
  const resolved = { status: 'unique', candidates: [path], kind: 'file' };
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    fsBrowse: { statPath: async () => ({ kind: 'file', birthtimeMs: 1001, mtimeMs: 1001 }) },
    resolvePath: async () => resolved,
    resolvePathBatch: async () => ({ [path]: resolved }),
    readTextFilePreview: async () => ({ success: true, data: 'x = 1', size: 5 }),
    fileBrowser: {
      readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
      stat: async () => ({ relPath: name, size: 1024, type: 'file', mtimeMs: 1001 }),
      onEvent: () => () => {},
    },
  });
  render(
    <MemoryRouter>
      <Tooltip.Provider>
        <LinkOpenSection />
        <ChatSessionFileProvider value={{ sessionId: 's', workingDir: '/work', origin: { kind: 'local' } }}>
          {entry !== 'link' ? (
            <GeneratedFilesCard
              renderItemKey="files"
              botArtifacts
              turnStartMs={1000}
              turnEndMs={null}
              files={[{ path, name, source: 'tool', ready: true }]}
            />
          ) : (
            <MarkdownRenderer content={`[${name}](${path})`} workingDir="/work" currentSessionId="s" />
          )}
        </ChatSessionFileProvider>
      </Tooltip.Provider>
    </MemoryRouter>,
  );
}

it.each([
  ['report.docx', 'card'],
  ['report.docx', 'link'],
  ['slides.pptx', 'card'],
  ['sheet.xls', 'card'],
  ['notes.DOC', 'link'],
  ['slides.ppt', 'link'],
  ['notes.rtf', 'card'],
  ['notes.rtf', 'link'],
  ['report.odt', 'card'],
  ['report.odt', 'link'],
  ['book.epub', 'card'],
  ['book.epub', 'link'],
  ['archive.zip', 'card'],
  ['archive.zip', 'link'],
  ['data.sqlite', 'related'],
  ['data.sqlite', 'link'],
  ['app.py', 'related'],
  ['app.py', 'link'],
  ['main.js', 'related'],
  ['main.js', 'link'],
  ['run.sh', 'related'],
  ['run.sh', 'link'],
  ['script.rb', 'related'],
  ['script.rb', 'link'],
] as const)('opens %s from the %s in the project file tab when requested', async (name, entry) => {
  renderDocument(name, entry);
  const media = screen.getByRole('radiogroup', { name: i18n.t('settings.linkOpen.preview.ariaLabel') });
  fireEvent.click(within(media).getByRole('radio', { name: i18n.t('settings.linkOpen.preview.options.sidebar') }));
  if (entry === 'related') {
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('chat.generatedFiles.relatedFiles', { count: 1 }) }));
  }
  fireEvent.click(await screen.findByRole('button', { name: label => label.includes(name) }));
  await waitFor(() => {
    expect(getBucket('s').tabs).toMatchObject([{ kind: 'file-browser', state: { selectedFilePath: name } }]);
  });
  expect(document.querySelector('[data-preview-scrim]')).toBeNull();
});

it('keeps the Office placeholder in a dialog by default', async () => {
  renderDocument('report.docx', 'card');
  fireEvent.click(await screen.findByRole('button', { name: /report\.docx/ }));
  const hint = await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'));
  expect(hint.closest('[role="dialog"]')).toBeTruthy();
  expect(getBucket('s').tabs).toHaveLength(0);
});

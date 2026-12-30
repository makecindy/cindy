// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { TextLightbox } from '../TextLightbox';
import { ChatSessionFileProvider, type ChatSessionFileContextValue } from '../ChatSessionFileContext';

vi.mock('../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <article data-testid="rendered-md">{content}</article>,
}));
vi.mock('../useCopyAsImage', () => ({ useCopyAsImage: () => ({ canAnnotate: false }) }));
vi.mock('@/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff', () => ({
  PlainUnifiedDiff: ({ diff }: { diff: { hunks: { header: string }[] } }) => <pre>{diff.hunks[0]?.header}</pre>,
}));

const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');

function mockFiles(files: Record<string, string>) {
  const readTextFilePreview = vi.fn(async ({ filePath }: { filePath: string }) => {
    const data = files[filePath];
    if (data === undefined) return { success: false, error: 'not found', size: 0 };
    return { success: true, data, size: data.length };
  });
  const stat = vi.fn(async ({ relPath }: { relPath: string }) =>
    relPath ? { type: 'file' } : { type: 'directory', resolvedPath: '/repo' },
  );
  const fileDiff = vi.fn(async ({ sessionId, path, source }: { sessionId: string; path: string; source: string }) => ({
    scope: { sessionId, repoRoot: '/repo' },
    diff: { id: `${source}:${path}`, source, path, kind: 'text', hunks: [{ header: `${source} ${path}` }] },
  }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      readTextFilePreview,
      setForegroundLightboxOpen: vi.fn(),
      fileBrowser: { stat },
      gitReview: { fileDiff },
    },
  });
  return { readTextFilePreview, stat, fileDiff };
}

function defaultContext(overrides: Partial<ChatSessionFileContextValue> = {}): ChatSessionFileContextValue {
  return {
    sessionId: 's1',
    workingDir: '/repo',
    localConfirmed: true,
    origin: { kind: 'local' },
    ...overrides,
  };
}

function renderLightbox(
  filePath: string,
  { onClose = vi.fn(), strict = false, context = defaultContext() }: {
    onClose?: () => void;
    strict?: boolean;
    context?: ChatSessionFileContextValue;
  } = {},
) {
  const node = (
    <ChatSessionFileProvider value={context}>
      <TextLightbox filePath={filePath} onClose={onClose} />
    </ChatSessionFileProvider>
  );
  return { onClose, ...render(strict ? <StrictMode>{node}</StrictMode> : node) };
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});

describe('TextLightbox search bar across view switches', () => {
  it('closes search when switching CSV back to table view via SegmentedControl and reopens with restored matches', async () => {
    mockFiles({ '/repo/data.csv': 'name,role\nAlice,dev\nBob,qa\nAlice,pm\n' });
    const onClose = vi.fn();
    renderLightbox('/repo/data.csv', { onClose });

    const findBtn = await screen.findByRole('button', { name: i18n.t('attachmentPreview.find') });
    await waitFor(() => expect((findBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(findBtn);

    const searchInput = await screen.findByPlaceholderText(i18n.t('ccAgent.workdirBrowse.docSearch.placeholder'));
    fireEvent.change(searchInput, { target: { value: 'Alice' } });
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());

    fireEvent.click(screen.getByRole('radio', { name: i18n.t('ccAgent.workdirBrowse.fileBody.spreadsheet.tableView') }));
    await waitFor(() => expect(document.querySelector('[data-doc-search-bar]')).toBeNull());
    expect(document.querySelector('.cm-editor')).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: i18n.t('ccAgent.workdirBrowse.fileBody.spreadsheet.sourceView') }));
    await waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull());
    expect(document.querySelector('[data-doc-search-bar]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.find') }));
    await screen.findByPlaceholderText(i18n.t('ccAgent.workdirBrowse.docSearch.placeholder'));
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());
    expect(document.querySelector('.cm-editor')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes search when switching CSV back to table view via more menu', async () => {
    mockFiles({ '/repo/data.csv': 'name,role\nAlice,dev\nAlice,pm\n' });
    renderLightbox('/repo/data.csv');

    const findBtn = await screen.findByRole('button', { name: i18n.t('attachmentPreview.find') });
    await waitFor(() => expect((findBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(findBtn);

    const searchInput = await screen.findByPlaceholderText(i18n.t('ccAgent.workdirBrowse.docSearch.placeholder'));
    fireEvent.change(searchInput, { target: { value: 'Alice' } });
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());

    fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: i18n.t('ccAgent.workdirBrowse.fileBody.spreadsheet.tableView') }));

    await waitFor(() => expect(document.querySelector('[data-doc-search-bar]')).toBeNull());
    expect(document.querySelector('.cm-editor')).toBeNull();
  });

  it('closes search when switching Markdown back to rendered view, lets Escape close lightbox, and reopens search cleanly', async () => {
    mockFiles({ '/repo/notes.md': '# Heading\nalpha one\nalpha two\n' });
    const onClose = vi.fn();
    renderLightbox('/repo/notes.md', { onClose });

    await screen.findByTestId('rendered-md');
    fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.find') }));

    const searchInput = await screen.findByPlaceholderText(i18n.t('ccAgent.workdirBrowse.docSearch.placeholder'));
    fireEvent.change(searchInput, { target: { value: 'alpha' } });
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());

    fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
    fireEvent.click(await screen.findByText(i18n.t('attachmentPreview.rendered')));

    await screen.findByTestId('rendered-md');
    expect(document.querySelector('[data-doc-search-bar]')).toBeNull();
    expect(document.querySelector('.cm-editor')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.find') }));
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());

    fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
    fireEvent.click(await screen.findByText(i18n.t('attachmentPreview.rendered')));
    await screen.findByTestId('rendered-md');
    expect(document.querySelector('[data-doc-search-bar]')).toBeNull();

    vi.useFakeTimers();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('keeps search open and navigable on plain code files and still closes when opening git diff', async () => {
    mockFiles({ '/repo/app.ts': 'const foo = 1;\nconst bar = foo + 2;\n' });
    renderLightbox('/repo/app.ts');

    await waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.find') }));

    const searchInput = await screen.findByPlaceholderText(i18n.t('ccAgent.workdirBrowse.docSearch.placeholder'));
    fireEvent.change(searchInput, { target: { value: 'foo' } });
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.docSearch.next') }));
    await waitFor(() => expect(screen.getByText('2/2')).toBeTruthy());

    fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
    fireEvent.click(await screen.findByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
    await screen.findByText('unstaged app.ts');
    expect(document.querySelector('[data-doc-search-bar]')).toBeNull();
  });

  it('closes search when filePath switches from an open code file to a rendered Markdown file', async () => {
    mockFiles({
      '/repo/app.ts': 'const foo = 1;\n',
      '/repo/notes.md': '# Title\nfoo line\n',
    });
    const ctx = defaultContext();
    const view = render(
      <ChatSessionFileProvider value={ctx}>
        <TextLightbox filePath="/repo/app.ts" onClose={vi.fn()} />
      </ChatSessionFileProvider>,
    );

    await waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.find') }));
    const searchInput = await screen.findByPlaceholderText(i18n.t('ccAgent.workdirBrowse.docSearch.placeholder'));
    fireEvent.change(searchInput, { target: { value: 'foo' } });
    await waitFor(() => expect(screen.getByText('1/1')).toBeTruthy());

    view.rerender(
      <ChatSessionFileProvider value={ctx}>
        <TextLightbox filePath="/repo/notes.md" onClose={vi.fn()} />
      </ChatSessionFileProvider>,
    );

    await screen.findByTestId('rendered-md');
    expect(document.querySelector('.cm-editor')).toBeNull();
    expect(document.querySelector('[data-doc-search-bar]')).toBeNull();
  });

  it('opens and closes search cleanly under React StrictMode remounts', async () => {
    mockFiles({ '/repo/notes.md': '# Strict\nmatch one\nmatch two\n' });
    renderLightbox('/repo/notes.md', { strict: true });

    await screen.findByTestId('rendered-md');
    fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.find') }));
    const searchInput = await screen.findByPlaceholderText(i18n.t('ccAgent.workdirBrowse.docSearch.placeholder'));
    fireEvent.change(searchInput, { target: { value: 'match' } });
    await waitFor(() => expect(screen.getByText('1/2')).toBeTruthy());

    fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
    fireEvent.click(await screen.findByText(i18n.t('attachmentPreview.rendered')));
    await screen.findByTestId('rendered-md');
    expect(document.querySelector('[data-doc-search-bar]')).toBeNull();
  });
});

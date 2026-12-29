// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { forwardRef, useImperativeHandle, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { deleteCachedContent, getCachedContent } from '../lib/skillContentCache';
import { refresh as refreshSkillhub } from '../hooks/useSkillhub';

const stableT = (key: string) => key;
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { membershipKind: 'personal', orgSlug: null } }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(true) }) }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ createSession: vi.fn() }) }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/markdown/PlaintextEditor', () => ({
  PlaintextEditor: forwardRef(function MockPlaintextEditor(
    { initialValue, onChange }: { initialValue: string; onChange?: (v: string) => void },
    ref,
  ) {
    const [val, setVal] = useState(initialValue);
    useImperativeHandle(ref, () => ({ getValue: () => val }), [val]);
    return (
      <textarea
        data-testid="plaintext-editor"
        value={val}
        onChange={(e) => {
          setVal(e.target.value);
          onChange?.(e.target.value);
        }}
      />
    );
  }),
}));
vi.mock('../hooks/useSkillhub', () => ({
  useSkillhub: () => ({ skills: [], bootstrapped: true, loading: false }),
  refresh: vi.fn().mockResolvedValue([]),
  clearHistory: vi.fn(),
  clearLastEntryId: vi.fn(),
  setLastEntryId: vi.fn(),
}));
vi.mock('../hooks/useSkillFolderHash', () => ({
  useSkillFolderHash: () => ({ folderHash: 'hash-1', loading: false }),
  invalidateHash: vi.fn(),
}));
vi.mock('../hooks/useSkillPublishComparison', () => ({
  useSkillPublishComparison: () => ({ comparison: { status: 'unavailable' }, refresh: vi.fn() }),
}));
vi.mock('../hooks/useRejectionFeedback', () => ({
  usePublicationFeedback: () => ({ result: null, setResult: vi.fn() }),
  useRejectionFeedback: () => ({ result: null, open: vi.fn(), dismiss: vi.fn() }),
}));
vi.mock('../hooks/useSkillSync', () => ({ triggerIncrementalSync: vi.fn() }));
vi.mock('../components/LocalSkillControls', () => ({ LocalSkillControls: () => null }));
vi.mock('../components/PlatformTagSelector', () => ({ PlatformTagSelector: () => null }));
vi.mock('../SkillhubDiffPanel', () => ({ SkillhubDiffPanel: () => null }));
vi.mock('../ScanResultDialog', () => ({ ScanResultDialog: () => null }));

import { SkillhubDetailView } from '../SkillhubDetailView';

function makeSkill(id = 'alpha-skill'): SkillhubSkill {
  return {
    id,
    urlKey: id,
    engine: 'claude-code',
    linkedEngines: [],
    kind: 'skill',
    scope: 'global',
    name: id,
    absolutePath: `/fixture/${id}`,
    mdPath: `/fixture/${id}/SKILL.md`,
    files: [
      { name: 'SKILL.md', kind: 'file' },
      { name: 'helper.txt', kind: 'file' },
    ],
    registryEntry: null,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('SkillhubDetailView save while typing and switching', () => {
  let writeFile: ReturnType<typeof vi.fn>;
  let readSkill: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    setDataOwnerGeneration('owner-a', 1);
    deleteCachedContent('/fixture/alpha-skill/SKILL.md');
    deleteCachedContent('/fixture/beta-skill/SKILL.md');
    writeFile = vi.fn().mockResolvedValue({ success: true });
    readSkill = vi.fn().mockImplementation(async ({ mdPath }: { mdPath: string }) => ({
      success: true,
      content: mdPath.includes('beta-skill') ? '# BETA SKILL MD' : '# ALPHA SKILL MD',
    }));
    vi.stubGlobal('electronAPI', {
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
      skillhub: {
        readSkill,
        readSiblingFile: vi.fn().mockResolvedValue({ success: true, content: 'helper original' }),
        readRaw: vi.fn().mockImplementation(async ({ filePath }: { filePath: string }) => ({
          success: true,
          content: filePath.includes('beta-skill') ? '# BETA SKILL MD' : '# ALPHA SKILL MD',
        })),
        writeFile,
        validateFrontmatter: vi.fn().mockResolvedValue({ success: true, issues: [] }),
        listChildren: vi.fn().mockResolvedValue({
          success: true,
          entries: [
            { name: 'SKILL.md', kind: 'file' },
            { name: 'helper.txt', kind: 'file' },
          ],
        }),
        info: vi.fn().mockResolvedValue({ success: false }),
        listPublishedVersions: vi.fn().mockResolvedValue({ success: false }),
        listCategories: vi.fn().mockResolvedValue({ success: true, categories: [] }),
        getUsageSummary: vi.fn().mockResolvedValue({ success: false, error: 'none' }),
        onUsageAnalyticsRefreshed: () => () => {},
        onPublishProgress: () => () => {},
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps newly typed edits and remains dirty when the user keeps typing during save', async () => {
    let resolveFirstWrite!: (res: { success: boolean }) => void;
    writeFile.mockImplementationOnce(
      () => new Promise<{ success: boolean }>((resolve) => { resolveFirstWrite = resolve; }),
    );
    readSkill.mockImplementation(async ({ mdPath }: { mdPath: string }) => ({
      success: true,
      content: mdPath.includes('beta-skill') ? '# BETA SKILL MD' : '# ALPHA v1',
    }));

    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('# ALPHA v1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const editor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# ALPHA v1' } });

    const saveBtn = screen.getByRole('button', { name: 'skillhub.detail.save' }) as HTMLButtonElement;
    fireEvent.click(saveBtn);
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    fireEvent.change(editor, { target: { value: '# ALPHA v1 + typed while saving' } });
    resolveFirstWrite({ success: true });

    await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'skillhub.detail.save' }) as HTMLButtonElement;
      expect(btn.disabled).toBe(false);
    });
    expect((screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value).toBe(
      '# ALPHA v1 + typed while saving',
    );

    readSkill.mockResolvedValueOnce({ success: true, content: '# ALPHA v1 + typed while saving' });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2));
    expect(writeFile).toHaveBeenLastCalledWith({
      filePath: '/fixture/alpha-skill/SKILL.md',
      content: '# ALPHA v1 + typed while saving',
    });
    await waitFor(() => expect(screen.queryByTestId('plaintext-editor')).toBeNull());
    expect(await screen.findByText('# ALPHA v1 + typed while saving')).toBeTruthy();
  });

  it('does not overwrite or exit the new skill when switching skills while a save is in flight', async () => {
    let resolveAlphaWrite!: (res: { success: boolean }) => void;
    writeFile.mockImplementationOnce(
      () => new Promise<{ success: boolean }>((resolve) => { resolveAlphaWrite = resolve; }),
    );

    const view = render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const alphaEditor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(alphaEditor, { target: { value: '# ALPHA SAVED LATE' } });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    view.rerender(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('beta-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# BETA SKILL MD')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const betaEditor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(betaEditor, { target: { value: '# BETA DRAFT' } });

    readSkill.mockImplementation(async ({ mdPath }: { mdPath: string }) => ({
      success: true,
      content: mdPath.includes('alpha-skill') ? '# ALPHA SAVED LATE' : '# BETA SKILL MD',
    }));
    resolveAlphaWrite({ success: true });
    await waitFor(() => expect(readSkill).toHaveBeenCalledWith({ mdPath: '/fixture/alpha-skill/SKILL.md' }));

    expect((screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value).toBe('# BETA DRAFT');
    expect((screen.getByRole('button', { name: 'skillhub.detail.save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('does not overwrite the new skill content in view mode when switching skills mid-save', async () => {
    let resolveAlphaWrite!: (res: { success: boolean }) => void;
    writeFile.mockImplementationOnce(
      () => new Promise<{ success: boolean }>((resolve) => { resolveAlphaWrite = resolve; }),
    );

    const view = render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const alphaEditor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(alphaEditor, { target: { value: '# ALPHA SAVED LATE' } });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    view.rerender(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('beta-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# BETA SKILL MD')).toBeTruthy();

    readSkill.mockImplementation(async ({ mdPath }: { mdPath: string }) => ({
      success: true,
      content: mdPath.includes('alpha-skill') ? '# ALPHA SAVED LATE' : '# BETA SKILL MD',
    }));
    resolveAlphaWrite({ success: true });
    await waitFor(() => expect(readSkill).toHaveBeenCalledWith({ mdPath: '/fixture/alpha-skill/SKILL.md' }));

    expect(screen.getByText('# BETA SKILL MD')).toBeTruthy();
    expect(screen.queryByText('# ALPHA SAVED LATE')).toBeNull();
  });

  it('ignores a stale save that finishes after exiting via back button and re-entering edit mode on the same file', async () => {
    let resolveStaleWrite!: (res: { success: boolean }) => void;
    writeFile.mockImplementationOnce(
      () => new Promise<{ success: boolean }>((resolve) => { resolveStaleWrite = resolve; }),
    );

    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const firstEditor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(firstEditor, { target: { value: '# ALPHA STALE SAVE' } });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.back.exitEdit' }));
    await waitFor(() => expect(screen.queryByTestId('plaintext-editor')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const secondEditor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(secondEditor, { target: { value: '# ALPHA FRESH SESSION' } });

    readSkill.mockResolvedValueOnce({ success: true, content: '# ALPHA STALE SAVE' });
    resolveStaleWrite({ success: true });
    await waitFor(() => expect(readSkill).toHaveBeenCalledTimes(2));

    expect((screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value).toBe('# ALPHA FRESH SESSION');
    expect((screen.getByRole('button', { name: 'skillhub.detail.save' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('keeps the text typed during a save that fails and saves the latest text on retry', async () => {
    let resolveWrite!: (res: { success: boolean; error?: string }) => void;
    writeFile.mockImplementationOnce(
      () => new Promise<{ success: boolean; error?: string }>((resolve) => { resolveWrite = resolve; }),
    );
    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const editor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# ALPHA FIRST' } });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    fireEvent.change(editor, { target: { value: '# ALPHA LATEST' } });

    resolveWrite({ success: false, error: 'disk full' });
    expect(await screen.findByText('skillhub.detail.saveFailedBanner')).toBeTruthy();
    expect((screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value).toBe('# ALPHA LATEST');

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenLastCalledWith({
      filePath: '/fixture/alpha-skill/SKILL.md',
      content: '# ALPHA LATEST',
    }));
  });

  it('reports a failed save after the user has left that edit without touching the new one', async () => {
    const toastError = vi.spyOn(toast, 'error');
    let resolveWrite!: (res: { success: boolean; error?: string }) => void;
    writeFile.mockImplementationOnce(
      () => new Promise<{ success: boolean; error?: string }>((resolve) => { resolveWrite = resolve; }),
    );
    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    fireEvent.change(await screen.findByTestId('plaintext-editor'), { target: { value: '# ALPHA FAILED SAVE' } });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.back.exitEdit' }));
    await waitFor(() => expect(screen.queryByTestId('plaintext-editor')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    fireEvent.change(await screen.findByTestId('plaintext-editor'), { target: { value: '# ALPHA NEW EDIT' } });

    resolveWrite({ success: false, error: 'disk full' });
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('disk full', {
      title: 'skillhub.detail.saveFailedDefault · alpha-skill',
    }));
    expect(screen.queryByText('skillhub.detail.saveFailedBanner')).toBeNull();
    expect((screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value).toBe('# ALPHA NEW EDIT');
  });

  it('shows the saved text when the save finishes after leaving edit mode on the same file', async () => {
    let resolveWrite!: (res: { success: boolean }) => void;
    writeFile.mockImplementationOnce(
      () => new Promise<{ success: boolean }>((resolve) => { resolveWrite = resolve; }),
    );
    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    fireEvent.change(await screen.findByTestId('plaintext-editor'), { target: { value: '# ALPHA SAVED AFTER BACK' } });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.back.exitEdit' }));
    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();

    readSkill.mockResolvedValueOnce({ success: true, content: '# ALPHA SAVED AFTER BACK' });
    resolveWrite({ success: true });
    expect(await screen.findByText('# ALPHA SAVED AFTER BACK')).toBeTruthy();
  });

  it('keeps the newer saved text when an older save of the same file finishes last', async () => {
    const finishRefresh: Array<() => void> = [];
    for (let i = 0; i < 2; i += 1) {
      vi.mocked(refreshSkillhub).mockImplementationOnce(
        () => new Promise((resolve) => { finishRefresh.push(() => resolve([])); }),
      );
    }
    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    for (const text of ['# ALPHA FIRST', '# ALPHA SECOND']) {
      if (text === '# ALPHA SECOND') fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.back.exitEdit' }));
      fireEvent.click(await screen.findByRole('button', { name: 'skillhub.detail.edit' }));
      fireEvent.change(await screen.findByTestId('plaintext-editor'), { target: { value: text } });
      readSkill.mockResolvedValue({ success: true, content: text });
      fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
      await waitFor(() => expect(finishRefresh).toHaveLength(text === '# ALPHA FIRST' ? 1 : 2));
    }

    const saved = vi.spyOn(toast, 'success');
    finishRefresh[1]();
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(getCachedContent('/fixture/alpha-skill/SKILL.md')).toBe('# ALPHA SECOND');
    readSkill.mockResolvedValue({ success: true, content: '# ALPHA FIRST' });
    finishRefresh[0]();
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
    expect(screen.getByText('# ALPHA SECOND')).toBeTruthy();
    expect(getCachedContent('/fixture/alpha-skill/SKILL.md')).toBe('# ALPHA SECOND');
  });

  it('ignores a late second edit read so the save in flight can still finish', async () => {
    const reads: Array<() => void> = [];
    for (let i = 0; i < 2; i += 1) {
      vi.mocked(window.electronAPI.skillhub.readRaw).mockImplementationOnce(
        () => new Promise((resolve) => { reads.push(() => resolve({ success: true, content: '# ALPHA SKILL MD' })); }),
      );
    }
    let resolveWrite!: (res: { success: boolean }) => void;
    writeFile.mockImplementationOnce(
      () => new Promise<{ success: boolean }>((resolve) => { resolveWrite = resolve; }),
    );
    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    const edit = screen.getByRole('button', { name: 'skillhub.detail.edit' });
    fireEvent.click(edit);
    fireEvent.click(edit);
    expect(reads).toHaveLength(2);

    reads[0]();
    fireEvent.change(await screen.findByTestId('plaintext-editor'), { target: { value: '# ALPHA SAVED' } });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    reads[1]();
    await flush();
    resolveWrite({ success: true });

    await waitFor(() => expect(screen.queryByTestId('plaintext-editor') === null).toBe(true));
  });

  it('does not open an editor when the edit read returns after switching skills', async () => {
    let resolveRead!: () => void;
    vi.mocked(window.electronAPI.skillhub.readRaw).mockImplementationOnce(
      () => new Promise((resolve) => { resolveRead = () => resolve({ success: true, content: '# ALPHA SKILL MD' }); }),
    );
    const view = render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    view.rerender(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('beta-skill')} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('# BETA SKILL MD')).toBeTruthy();
    resolveRead();
    await flush();
    expect(screen.queryByTestId('plaintext-editor') === null).toBe(true);
  });
});

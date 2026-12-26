// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { forwardRef, useImperativeHandle, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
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

describe('SkillhubDetailView viewing path stability', () => {
  const writeFile = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    setDataOwnerGeneration('owner-a', 1);
    writeFile.mockResolvedValue({ success: true });
    vi.stubGlobal('electronAPI', {
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
      skillhub: {
        readSkill: vi.fn().mockImplementation(async ({ mdPath }: { mdPath: string }) => ({
          success: true,
          content: mdPath.includes('beta-skill') ? '# BETA SKILL MD' : '# ALPHA SKILL MD',
        })),
        readSiblingFile: vi.fn().mockResolvedValue({ success: true, content: 'helper original' }),
        readRaw: vi.fn().mockImplementation(async ({ filePath }: { filePath: string }) => ({
          success: true,
          content: filePath.endsWith('helper.txt') ? 'helper original' : '# ALPHA SKILL MD',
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
    vi.unstubAllGlobals();
  });

  it('stays on the sibling file and writes back to it when the skill entry refreshes during editing', async () => {
    const view = render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText('helper.txt'));
    expect(await screen.findByText('helper original')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const editor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    expect(editor.value).toBe('helper original');
    fireEvent.change(editor, { target: { value: 'helper edited' } });

    view.rerender(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    expect((screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value).toBe('helper edited');
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    expect(writeFile).toHaveBeenCalledWith({
      filePath: '/fixture/alpha-skill/helper.txt',
      content: 'helper edited',
    });
  });

  it('stays on the sibling file when the skill entry refreshes in view mode', async () => {
    const view = render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText('helper.txt'));
    expect(await screen.findByText('helper original')).toBeTruthy();

    view.rerender(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('helper original')).toBeTruthy());
    expect(screen.queryByText('# ALPHA SKILL MD')).toBeNull();
  });

  it('switches to the new skill SKILL.md and exits edit mode when switching to another skill without remounting', async () => {
    const view = render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByText('helper.txt'));
    expect(await screen.findByText('helper original')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const editor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: 'alpha draft' } });

    view.rerender(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('beta-skill')} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('# BETA SKILL MD')).toBeTruthy();
    expect(screen.queryByTestId('plaintext-editor')).toBeNull();
    expect(screen.queryByRole('button', { name: 'skillhub.detail.save' })).toBeNull();
  });
});

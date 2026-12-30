// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { forwardRef, useImperativeHandle, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { deleteCachedContent, hasCachedContent, prefetchSkillContent } from '../lib/skillContentCache';

const refreshMock = vi.fn();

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
  refresh: (...args: unknown[]) => refreshMock(...args),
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

describe('SkillhubDetailView transient read failure caching and post-save refresh race', () => {
  let readSkill: ReturnType<typeof vi.fn>;
  let writeFile: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    setDataOwnerGeneration('owner-a', 1);
    deleteCachedContent('/fixture/alpha-skill/SKILL.md');
    deleteCachedContent('/fixture/alpha-skill/helper.txt');
    refreshMock.mockResolvedValue([]);
    writeFile = vi.fn().mockResolvedValue({ success: true });
    readSkill = vi.fn().mockResolvedValue({ success: true, content: '# ALPHA ORIGINAL' });

    vi.stubGlobal('electronAPI', {
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
      skillhub: {
        readSkill,
        readSiblingFile: vi.fn().mockResolvedValue({ success: true, content: 'helper text' }),
        readRaw: vi.fn().mockResolvedValue({ success: true, content: '# ALPHA ORIGINAL' }),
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

  it('does not cache transient authorization failure after save or during view, allowing later reads to succeed', async () => {
    let scanning = false;
    let resolveScan!: () => void;
    refreshMock.mockImplementationOnce(
      () => new Promise<SkillhubSkill[]>((resolve) => {
        scanning = true;
        resolveScan = () => {
          scanning = false;
          resolve([]);
        };
      }),
    );

    readSkill.mockImplementation(async () => {
      if (scanning) {
        return { success: false, error: 'Access denied: skill path is not authorized' };
      }
      return { success: true, content: '# ALPHA SAVED' };
    });

    readSkill.mockResolvedValueOnce({ success: true, content: '# ALPHA ORIGINAL' });

    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('# ALPHA ORIGINAL')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const editor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# ALPHA SAVED' } });
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));

    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
    resolveScan();

    expect(await screen.findByText('# ALPHA SAVED')).toBeTruthy();
    expect(screen.queryByText(/not authorized/i)).toBeNull();
  });

  it('does not cache read errors in view mode or prefetch so re-opening the file retries cleanly', async () => {
    readSkill.mockResolvedValueOnce({ success: false, error: 'Access denied: skill path is not authorized' });
    readSkill.mockResolvedValueOnce({ success: true, content: '# ALPHA RECOVERED' });

    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView entryOverride={makeSkill('alpha-skill')} />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Access denied: skill path is not authorized')).toBeTruthy();
    expect(hasCachedContent('/fixture/alpha-skill/SKILL.md')).toBe(false);

    fireEvent.click(await screen.findByText('helper.txt'));
    expect(await screen.findByText('helper text')).toBeTruthy();
    fireEvent.click(await screen.findByText('SKILL.md'));
    expect(await screen.findByText('# ALPHA RECOVERED')).toBeTruthy();

    deleteCachedContent('/fixture/alpha-skill/SKILL.md');
    readSkill.mockResolvedValueOnce({ success: false, error: 'Access denied: skill path is not authorized' });
    await prefetchSkillContent('/fixture/alpha-skill/SKILL.md');
    expect(hasCachedContent('/fixture/alpha-skill/SKILL.md')).toBe(false);
  });
});

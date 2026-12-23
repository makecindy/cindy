// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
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
vi.mock('@/components/markdown/PlaintextEditor', () => ({ PlaintextEditor: () => null }));
vi.mock('../hooks/useSkillhub', () => ({
  useSkillhub: () => ({ skills: [], bootstrapped: true, loading: false }),
  refresh: vi.fn().mockResolvedValue([]),
  clearHistory: vi.fn(),
  clearLastEntryId: vi.fn(),
  setLastEntryId: vi.fn(),
}));
vi.mock('../hooks/useSkillFolderHash', () => ({
  useSkillFolderHash: () => ({ folderHash: null, loading: false }),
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

const baseSkill: SkillhubSkill = {
  id: 'numeric-skill',
  urlKey: 'numeric-skill',
  engine: 'claude-code',
  linkedEngines: [],
  kind: 'skill',
  scope: 'global',
  name: 'numeric-skill',
  absolutePath: '/fixture/numeric-skill',
  mdPath: '/fixture/numeric-skill/SKILL.md',
  files: [],
  registryEntry: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a', 1);
  vi.stubGlobal('electronAPI', {
    openPath: vi.fn(),
    showItemInFolder: vi.fn(),
    skillhub: {
      readSkill: vi.fn().mockResolvedValue({ success: true, content: '# Body' }),
      listChildren: vi.fn().mockResolvedValue({ success: true, entries: [] }),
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

describe('SkillhubDetailView frontmatter resilience', () => {
  it('renders without crashing when YAML frontmatter version is a number', async () => {
    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView
          entryOverride={{ ...baseSkill, frontmatter: { version: 1.0, description: 'Numeric version skill' } }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { level: 2, name: 'numeric-skill' })).toBeTruthy();
    expect(await screen.findByText('# Body')).toBeTruthy();
  });

  it('falls back to entry name instead of crashing when frontmatter displayName or name is an object or Date', async () => {
    render(
      <MemoryRouter initialEntries={['/skillhub/detail']}>
        <SkillhubDetailView
          entryOverride={{
            ...baseSkill,
            frontmatter: {
              displayName: { en: 'Localized' },
              name: new Date('2026-01-01T00:00:00Z'),
              version: 1.0,
            },
          }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { level: 2, name: 'numeric-skill' })).toBeTruthy();
    expect(await screen.findByText('# Body')).toBeTruthy();
  });
});

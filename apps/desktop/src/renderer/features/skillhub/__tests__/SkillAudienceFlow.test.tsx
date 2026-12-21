// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { SkillPublishConfirmHost } from '../SkillPublishConfirmHost';
import { VisibilityEditorDialog } from '../components/VisibilityEditorDialog';

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { membershipKind: 'org', orgSlug: 'team' } }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../PublishDialog', () => ({ VisibilityCard: () => null }));

const audience = { type: 'matchAny', membershipIds: ['member'], emails: ['future@example.com'] };
const ownerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const card = { requestId: 'show', ownerStamp, initialAudience: audience, members: [], unresolved: [],
  facts: { name: 'demo', displayName: null, orgName: 'Team' } };
let show: (request: unknown) => void;
const resolvePublishConfirm = vi.fn(async () => ({ handled: true }));
const setPublishedVisibility = vi.fn(async () => ({ success: true }));

beforeEach(() => {
  setDataOwnerGeneration('owner-a', 1);
  vi.clearAllMocks();
  vi.stubGlobal('electronAPI', {
    pluginAuthor: { lookupColleagues: vi.fn(async () => []), departments: vi.fn(async () => []) },
    onAuthStateChange: () => () => {},
    skillhub: {
      getPublishedVisibility: vi.fn(async () => ({ success: true, audience, updatedAt: 'stamp' })),
      onPublishConfirm: (callback: typeof show) => { show = callback; return () => {}; },
      resolvePublishConfirm,
      setPublishedVisibility,
    },
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('preserves unresolved member IDs and an invited email when confirming a team publication', async () => {
  render(<SkillPublishConfirmHost />);
  act(() => show(card));
  expect(screen.getByText('future@example.com')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'skillhub.publishConfirm.confirm' }));
  await waitFor(() => expect(resolvePublishConfirm).toHaveBeenCalledWith('show', { confirmed: true, audience }));
});

it('declines an outdated confirmation when the active organization changed', () => {
  render(<SkillPublishConfirmHost />);
  setDataOwnerGeneration('owner-b', 2);
  act(() => show(card));
  expect(resolvePublishConfirm).toHaveBeenCalledWith('show', { confirmed: false });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('reads the saved rule before allowing a versioned change back to everyone', async () => {
  const saved = vi.fn();
  render(<VisibilityEditorDialog open skillName="demo" currentTier="team"
    onOpenChange={vi.fn()} onSaved={saved} onUnconfirmed={vi.fn()} />);
  expect(await screen.findByText('future@example.com')).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'settings.ghosts.audience.all' }));
  fireEvent.click(screen.getByRole('button', { name: 'skillhub.visibilityEditor.save' }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(setPublishedVisibility).toHaveBeenCalledWith({
    name: 'demo', previousCatalogScope: 'team', visibility: 'shared', audience: { type: 'all' },
    replaceIdentityAudience: true, expectedUpdatedAt: 'stamp',
  });
});

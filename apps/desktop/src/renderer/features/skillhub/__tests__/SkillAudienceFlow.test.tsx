// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
    pluginAuthor: { searchColleagues: vi.fn(async () => []), lookupColleagues: vi.fn(async () => []), departments: vi.fn(async () => []) },
    onAuthStateChange: () => () => {},
    skillhub: {
      getPublishedVisibility: vi.fn(async () => ({ success: true, audience, updatedAt: 'stamp' })),
      onPublishConfirm: (callback: typeof show) => { show = callback; return () => {}; },
      resolvePublishConfirm,
      setPublishedVisibility,
    },
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('blocks confirmation until the user reselects an unresolved legacy department', () => {
  render(<SkillPublishConfirmHost />);
  act(() => show({ ...card, initialAudience: { type: 'all' },
    unresolved: [{ kind: 'department', text: 'engineering', reason: 'not_found' }] }));
  const confirm = screen.getByRole('button', { name: 'skillhub.publishConfirm.confirm' });
  expect(confirm.hasAttribute('disabled')).toBe(true);
  fireEvent.click(confirm);
  expect(resolvePublishConfirm).not.toHaveBeenCalled();
});

it('preserves unresolved member IDs and an invited email when confirming a team publication', async () => {
  render(<SkillPublishConfirmHost />);
  act(() => show(card));
  expect(screen.getByText('future@example.com')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'skillhub.publishConfirm.confirm' }));
  await waitFor(() => expect(resolvePublishConfirm).toHaveBeenCalledWith('show', { confirmed: true, audience }));
});

it('rejects oversized manual Skill emails in the picker and submits the existing audience plus a 254-character address', async () => {
  vi.useFakeTimers();
  render(<SkillPublishConfirmHost />);
  act(() => show(card));
  const copy = 'settings.ghosts.audience';
  fireEvent.click(screen.getByRole('button', { name: `${copy}.add` }));
  const picker = within(screen.getByRole('dialog', { name: `${copy}.picker.title` }));
  const search = picker.getByRole('textbox', { name: `${copy}.picker.search` });
  const email = 'a'.repeat(242) + '@example.com';
  for (const value of ['b' + email, 'c'.repeat(66) + email]) {
    fireEvent.change(search, { target: { value } });
    expect(picker.queryByText(`${copy}.picker.addEmail`)).toBeNull();
    expect(picker.getByRole('alert').textContent).toBe(`${copy}.picker.emailTooLong`);
  }
  fireEvent.change(search, { target: { value: ' ' + email + ' ' } });
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  expect(picker.queryByRole('alert')).toBeNull();
  fireEvent.click(picker.getByRole('checkbox', { name: `${copy}.picker.addEmail` }));
  fireEvent.click(picker.getByRole('button', { name: `${copy}.picker.confirm` }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'skillhub.publishConfirm.confirm' })); });
  expect(resolvePublishConfirm).toHaveBeenCalledWith('show', {
    confirmed: true, audience: { ...audience, emails: [email, ...audience.emails] },
  });
});

it('drops expired and remotely answered cards, including queued cards, without submitting a second answer', () => {
  render(<SkillPublishConfirmHost />);
  act(() => {
    show(card);
    show({ ...card, requestId: 'second', facts: { ...card.facts, name: 'dropped' } });
    show({ ...card, requestId: 'third', facts: { ...card.facts, name: 'next' } });
  });
  expect(screen.getByText('demo')).toBeTruthy();
  act(() => show({ kind: 'settled', requestId: 'second' }));
  expect(screen.getByText('demo')).toBeTruthy();
  act(() => show({ kind: 'settled', requestId: 'show' }));
  expect(screen.getByText('next')).toBeTruthy();
  act(() => show({ kind: 'settled', requestId: 'third' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(resolvePublishConfirm).not.toHaveBeenCalled();
});

it('locks audience selection and picker access until the visibility save settles', async () => {
  const pending = Promise.withResolvers<{ success: boolean }>();
  setPublishedVisibility.mockReturnValueOnce(pending.promise);
  const saved = vi.fn();
  render(<VisibilityEditorDialog open skillName="demo" currentTier="team"
    onOpenChange={vi.fn()} onSaved={saved} onUnconfirmed={vi.fn()} />);
  const picker = await screen.findByRole('button', { name: 'settings.ghosts.audience.add' });
  const all = screen.getByRole('radio', { name: 'settings.ghosts.audience.all' });
  expect(picker.matches(':disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'skillhub.visibilityEditor.save' }));
  expect(picker.matches(':disabled')).toBe(true);
  expect(all.matches(':disabled')).toBe(true);
  expect(setPublishedVisibility).toHaveBeenCalledWith(expect.objectContaining({ audience }));
  await act(async () => pending.resolve({ success: true }));
  expect(saved).toHaveBeenCalledOnce();
  expect(picker.matches(':disabled')).toBe(false);
});

const conflictResult = { success: false, errorCode: 'SKILL_DISTRIBUTION_CONFLICT' };
const saveVisibility = () => screen.getByRole('button', { name: 'skillhub.visibilityEditor.save' });
const reloadVisibility = () => screen.getByRole('button', { name: 'skillhub.visibilityEditor.reload' });

it('blocks a stale save until the user reloads and reviews the latest audience and revision', async () => {
  const read = vi.mocked(window.electronAPI.skillhub.getPublishedVisibility);
  const saved = vi.fn();
  const close = vi.fn();
  const unknown = vi.fn();
  setPublishedVisibility.mockResolvedValueOnce(conflictResult);
  render(<VisibilityEditorDialog open skillName="demo" currentTier="team"
    onOpenChange={close} onSaved={saved} onUnconfirmed={unknown} />);
  const all = await screen.findByRole('radio', { name: 'settings.ghosts.audience.all' });
  fireEvent.click(all);
  fireEvent.click(saveVisibility());
  expect(await screen.findByText('skillhub.visibilityEditor.conflict')).toBeTruthy();
  expect(setPublishedVisibility).toHaveBeenCalledWith(expect.objectContaining({
    audience: { type: 'all' }, expectedUpdatedAt: 'stamp', replaceIdentityAudience: true,
  }));
  expect(screen.getByRole('radio', { name: 'settings.ghosts.audience.all', checked: true })).toBeTruthy();
  expect(all.matches(':disabled')).toBe(true);
  expect(saveVisibility().matches(':disabled')).toBe(true);
  fireEvent.click(saveVisibility());
  expect(read).toHaveBeenCalledOnce();
  expect(setPublishedVisibility).toHaveBeenCalledOnce();
  expect(saved).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(unknown).not.toHaveBeenCalled();

  const pending = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
  read.mockReturnValueOnce(pending.promise);
  const reload = reloadVisibility();
  fireEvent.click(reload);
  expect(reload.matches(':disabled')).toBe(true);
  expect(saveVisibility().matches(':disabled')).toBe(true);
  fireEvent.click(reload);
  expect(read).toHaveBeenCalledTimes(2);
  const latest = { type: 'matchAny' as const, departmentIds: ['d1'] };
  await act(async () => pending.resolve({ success: true, visibility: 'shared', audience: latest, updatedAt: 'new-stamp' }));
  expect(screen.queryByText('skillhub.visibilityEditor.conflict')).toBeNull();
  expect(screen.getByRole('radio', { name: 'settings.ghosts.audience.all', checked: false })).toBeTruthy();
  expect(setPublishedVisibility).toHaveBeenCalledOnce();
  fireEvent.click(saveVisibility());
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(setPublishedVisibility).toHaveBeenLastCalledWith({
    name: 'demo', previousCatalogScope: 'team', visibility: 'shared', audience: latest, expectedUpdatedAt: 'new-stamp',
  });
});

it('keeps the draft and conflict guard through failed or unversioned reloads and allows retry', async () => {
  const read = vi.mocked(window.electronAPI.skillhub.getPublishedVisibility);
  setPublishedVisibility.mockResolvedValueOnce(conflictResult);
  render(<VisibilityEditorDialog open skillName="demo" currentTier="team"
    onOpenChange={vi.fn()} onSaved={vi.fn()} onUnconfirmed={vi.fn()} />);
  await screen.findByText('future@example.com');
  fireEvent.click(saveVisibility());
  await screen.findByText('skillhub.visibilityEditor.conflict');
  read.mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ success: true, audience: { type: 'all' } })
    .mockResolvedValueOnce({ success: true, visibility: 'shared', audience: { type: 'all' }, updatedAt: 'fresh' });
  for (const message of ['Offline', 'skillhub.marketErrors.audienceUnsupported']) {
    fireEvent.click(reloadVisibility());
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByText('future@example.com')).toBeTruthy();
    expect(saveVisibility().matches(':disabled')).toBe(true);
    fireEvent.click(saveVisibility());
    expect(setPublishedVisibility).toHaveBeenCalledOnce();
  }
  fireEvent.click(reloadVisibility());
  await waitFor(() => expect(saveVisibility().matches(':disabled')).toBe(false));
  expect(screen.queryByText('future@example.com')).toBeNull();
  expect(read).toHaveBeenCalledTimes(4);
  expect(setPublishedVisibility).toHaveBeenCalledOnce();
});

it('declines an outdated confirmation when the active organization changed', () => {
  render(<SkillPublishConfirmHost />);
  setDataOwnerGeneration('owner-b', 2);
  act(() => show(card));
  expect(resolvePublishConfirm).toHaveBeenCalledWith('show', { confirmed: false });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  { sharedTeams: [{ id: 1, slug: 'team-a', name: 'Team A' }], visibleDepts: [], updatedAt: 'latest' },
  { audience: { type: 'all' as const } },
])('blocks organization writes without a safe versioned scope (%o)', async response => {
  vi.mocked(window.electronAPI.skillhub.getPublishedVisibility).mockResolvedValueOnce({ success: true, ...response });
  render(<VisibilityEditorDialog open skillName="demo" currentTier="team"
    onOpenChange={vi.fn()} onSaved={vi.fn()} onUnconfirmed={vi.fn()} />);
  expect(await screen.findByText('skillhub.marketErrors.audienceUnsupported')).toBeTruthy();
  expect(screen.queryByRole('radio', { name: 'settings.ghosts.audience.all' })).toBeNull();
  const save = screen.getByRole('button', { name: 'skillhub.visibilityEditor.save' });
  expect(save.matches(':disabled')).toBe(true);
  fireEvent.click(save);
  expect(setPublishedVisibility).not.toHaveBeenCalled();
});

it.each(['shared', undefined] as const)('keeps restricted access when the cached public tier is stale (visibility %s)', async visibility => {
  vi.mocked(window.electronAPI.skillhub.getPublishedVisibility).mockResolvedValueOnce({
    success: true, visibility, audience: { type: 'matchAny', membershipIds: ['member'], emails: ['future@example.com'] }, updatedAt: 'latest',
  });
  render(<VisibilityEditorDialog open skillName="demo" currentTier="public"
    onOpenChange={vi.fn()} onSaved={vi.fn()} onUnconfirmed={vi.fn()} />);
  expect(await screen.findByText('future@example.com')).toBeTruthy();
  const save = screen.getByRole('button', { name: 'skillhub.visibilityEditor.save' });
  expect(setPublishedVisibility).not.toHaveBeenCalled();
  fireEvent.click(save);
  await waitFor(() => expect(setPublishedVisibility).toHaveBeenCalledExactlyOnceWith({
    name: 'demo', previousCatalogScope: 'market', visibility: 'shared', audience,
    replaceIdentityAudience: true, expectedUpdatedAt: 'latest',
  }));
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

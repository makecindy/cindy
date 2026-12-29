/** @vitest-environment jsdom */
import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parsePluginAuthorUsage } from '@cindy/plugin-protocol';
import type {
  PluginReviewUpdate,
  PreparedPluginContribution,
  MyPluginDetailView,
  ContributionReleaseView,
  PluginContributionsApi,
} from '../../../../shared/pluginContributions';
import type { PluginMarketDetail } from '../../../../shared/pluginMarket';
import type { GhostPluginListItem } from '../lib/ghostPluginViewModel';
import { LEGACY_SCAFFOLD_ICON_DATA_URL } from './fixtures/legacyScaffoldIcon';
import { MyPluginsPage, type MyPluginsPageCache, type PluginSubmitOptions } from '../MyPluginsPage';
import type { TeamPublishingOption } from '../PluginPublishDialog';

vi.mock('react-i18next', () => ({
  Trans: ({ i18nKey, components }: { i18nKey: string; components: { reasonText: ReactNode } }) => (
    <><span>{i18nKey}</span>{components.reasonText}</>
  ),
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args?.version ? `${key} ${args.version}` : args?.value !== undefined ? `${key} ${args.value}` : key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));
const confirmation = vi.hoisted(() => ({ confirm: vi.fn(async () => true) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => confirmation }));
const auth = vi.hoisted(() => ({ owner: 'A', generation: 1, membershipKind: 'personal' }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    dataOwnerId: `owner-${auth.owner}`,
    dataOwnerGeneration: auth.generation,
    user: { id: `member-${auth.owner}`, membershipKind: auth.membershipKind },
    mode: 'cloud',
  }),
}));
vi.mock('@/components/sidebar/AccountSwitcherDialog', () => ({
  AccountSwitcherDialog: () => null,
}));
vi.mock('@/hooks/useSignInToCindy', () => ({ useSignInToCindy: () => vi.fn() }));
vi.mock('@/hooks/useMacFullscreen', () => ({ useMacFullscreen: () => ({ isMac: false }) }));

const reviews = vi.hoisted(() => ({ updates: [] as PluginReviewUpdate[], teamChangeToken: null as string | null, refresh: vi.fn(), markRead: vi.fn() }));
vi.mock('@/contexts/PluginReviewUpdatesContext', () => ({ usePluginReviewUpdates: () => reviews }));
const publishing = vi.hoisted(() => ({ entries: [], publishedSignal: 0, track: vi.fn(), dismiss: vi.fn() }));
vi.mock('@/contexts/TeamPublishProgressContext', () => ({ useTeamPublishProgress: () => publishing }));
const prefix = 'settings.ghosts.contribution';
const at = '2026-10-15T00:00:00.000Z';
const detail: MyPluginDetailView = {
  plugin: {
    pluginId: 'plugin-1',
    name: 'My Plugin',
    iconUrl: null,
    updatedAt: at,
    market: { state: 'available', version: '1.0.0', releaseId: 'old-release', reason: null },
    latestSubmission: {
      releaseId: 'new-release',
      version: '2.0.0',
      sha256: 'a'.repeat(64),
      revision: at,
      revisionState: 'current',
      submissionId: 'submission-1',
      reviewStatus: 'rejected',
      submittedAt: at,
      reviewedAt: at,
      reason: 'Full reason, line one\nFull reason, line two',
      source: 'manual',
      content: {
        name: 'My Plugin',
        description: 'Plugin description',
        iconUrl: null,
        permissions: [],
        manifestView: { releaseNotes: 'New version changes' },
      },
    },
    actions: { submitUpdate: true, viewMarket: true },
    localInstanceId: 'exact-instance',
    localVersion: '1.2.0',
    localInstallation: { state: 'installed', instanceId: 'exact-instance', version: '1.2.0', origin: 'local', enabled: true },
  },
  history: ['submitted', 'approved', 'disabled'].map((type, index) => ({
    eventId: `event-${index}`,
    type: type as 'submitted' | 'approved' | 'disabled',
    at,
    releaseId: 'old-release',
    version: '1.0.0',
    submissionId: null,
    reason: null,
    revision: { releaseId: 'old-release', sha256: 'b'.repeat(64), displayUpdatedAt: at },
  })),
  nextCursor: null,
  queriedAt: at,
};
function packagePreview(instanceId: string, version = '1.0.0'): PreparedPluginContribution {
  return { preparedId: 'chosen-snapshot', instanceId, pluginId: null, ghostId: 'demo',
    name: 'Local Plugin', description: 'Actual selected package', version,
    sha256: 'a'.repeat(64), sizeBytes: 100, expiresAt: '2099-01-01T00:00:00Z',
    preflight: { subject: { authority: 'https://issuer.test', membershipId: 'member-A' },
      queriedAt: at, policyVersion: 2, target: { pluginId: null, ghostId: 'demo', version, expectedRelease: null },
      pendingRelease: null, blockers: [], actions: { canSubmit: true } } };
}
function reader(): PluginContributionsApi {
  return {
    reviewUpdates: vi.fn().mockResolvedValue([]),
    markReviewRead: vi.fn(),
    prepare: vi.fn(async (instanceId: string) => packagePreview(instanceId, '1.2.0')),
    submit: vi.fn(),
    cancel: vi.fn(),
    cancelReview: vi.fn(),
    discard: vi.fn().mockResolvedValue(undefined),
    status: vi.fn(),
    submission: vi.fn(),
    releases: vi.fn().mockResolvedValue({ releases: [], nextCursor: null, queriedAt: at }),
    setAnonymity: vi.fn(),
    detail: vi.fn().mockResolvedValue(detail),
    list: vi.fn().mockResolvedValue({ plugins: [detail.plugin], nextCursor: null, queriedAt: at }),
  };
}
function view(
  api: PluginContributionsApi,
  selected = true,
  cache: MyPluginsPageCache = {},
  localPlugins: GhostPluginListItem[] = [{ id: 'exact-instance', name: 'Local Plugin', version: '1.2.0' } as GhostPluginListItem],
  onSubmitUpdate = vi.fn().mockResolvedValue(false),
  installedPluginCount = localPlugins.length,
  teamPublishing?: TeamPublishingOption,
) {
  return render(
    <StrictMode>
      <MemoryRouter
        initialEntries={[`/plugins?myPlugins=1${selected ? '&contribution=plugin-1' : ''}`]}
      >
        <MyPluginsPage
          localPlugins={localPlugins}
          teamPublishing={teamPublishing}
          installedPluginCount={installedPluginCount}
          reader={api}
          cache={cache}
          onSubmitUpdate={onSubmitUpdate}
          onViewLocal={vi.fn()}
        />
      </MemoryRouter>
    </StrictMode>,
  );
}
function findVersionRail() {
  return screen.findByRole('navigation', { name: `${prefix}.history` });
}
async function selectVersion(version: string, status?: string) {
  const rail = await findVersionRail();
  const row = status
    ? await within(rail).findByRole('button', { name: (name, button) =>
        name.includes(status) && button instanceof HTMLElement && Boolean(within(button).queryByText(version, { exact: true })) })
    : (await within(rail).findByText(version, { exact: true })).closest('button')!;
  fireEvent.click(row);
  return screen.findByRole('article', { name: version });
}
function openVersionRecord(card: HTMLElement, title: string) {
  const summary = within(card).getByText(title, { selector: 'summary span' }).closest('summary')!;
  fireEvent.click(summary);
  return summary.parentElement!;
}
async function waitForManagement() {
  await screen.findByRole('region', { name: `${prefix}.versionManagement` });
}
async function selectPublishingPlugin(label: string) {
  const option = within(screen.getByRole('dialog')).getByRole('button', { name: label });
  await waitFor(() => expect(option).toHaveProperty('disabled', false));
  fireEvent.click(option);
}
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('electronAPI', { pluginMarket: {
    authorUsage: vi.fn().mockResolvedValue(null),
    reviewTarget: vi.fn().mockResolvedValue({ pluginId: 'plugin-1', serverRoot: 'https://example.test', ownerKey: 'test', installedVersion: null }),
    reviews: vi.fn().mockResolvedValue({ items: [], summary: { count: 0, average: null }, nextCursor: null }),
  } });
  confirmation.confirm.mockClear();
  reviews.updates = []; reviews.refresh.mockReset(); reviews.markRead.mockReset();
  auth.owner = 'A';
  auth.generation = 1;
  auth.membershipKind = 'personal';
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('My Plugins facts', () => {
  it('requires choosing the exact coexisting installation before preparing and submitting an update', async () => {
    const api = reader();
    const candidates = [
      { instanceId: 'market-instance', version: '1.0.0', origin: 'public' as const, enabled: true },
      { instanceId: 'exact-instance', version: '1.2.0', origin: 'local' as const, enabled: true },
    ];
    const multiple = { ...detail, plugin: { ...detail.plugin, localInstanceId: null, localVersion: null,
      localInstallation: { state: 'unavailable' as const, candidates } } };
    vi.mocked(api.detail).mockResolvedValue(multiple);
    vi.mocked(api.list).mockResolvedValue({ plugins: [multiple.plugin], queriedAt: at, nextCursor: null });
    const preview = packagePreview('exact-instance', '1.2.0');
    vi.mocked(api.prepare).mockResolvedValue(preview);
    const submit = vi.fn().mockResolvedValue(false);
    view(api, true, {}, candidates.map(item => ({ id: item.instanceId, name: 'Plugin', version: item.version } as GhostPluginListItem)), submit);
    const picker = await screen.findByRole('combobox', { name: `${prefix}.localVersion` });
    expect(api.prepare).not.toHaveBeenCalled();
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole('option', { name: '1.2.0 · settings.ghosts.page.origin.local' }));
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.submitVersion 1.2.0` }));
    expect(submit).toHaveBeenCalledExactlyOnceWith('exact-instance', { prepared: preview, isCurrent: expect.any(Function) });
  });

  it.each(['personal', 'org'])('shows the actual new package notes to a %s member before submitting the same prepared package', async membershipKind => {
    auth.membershipKind = membershipKind;
    const api = reader();
    const preview = { ...packagePreview('exact-instance', '1.2.0'), releaseNotes: 'Not yet submitted: new package changes' };
    vi.mocked(api.prepare).mockResolvedValue(preview);
    const submit = vi.fn().mockResolvedValue(false);
    view(api, true, {}, [{ id: 'exact-instance', name: 'Local Plugin', version: '1.2.0' } as GhostPluginListItem], submit);
    const local = await selectVersion('1.2.0');
    await within(local).findByText(preview.releaseNotes);
    expect(within(local).queryByText('New version changes')).toBeNull();
    expect(api.submit).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.submitVersion 1.2.0` }));
    expect(submit).toHaveBeenCalledExactlyOnceWith('exact-instance', { prepared: preview, isCurrent: expect.any(Function) });
  });

  it('keeps the submission dialog available when release notes are required', async () => {
    const api = reader();
    const preview = packagePreview('exact-instance', '1.2.0');
    vi.mocked(api.prepare).mockResolvedValue({ ...preview, preflight: { ...preview.preflight!,
      blockers: [{ code: 'RELEASE_NOTES_REQUIRED', message: 'Missing notes' }], actions: { canSubmit: false } } });
    const submit = vi.fn();
    view(api, true, {}, undefined, submit);
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.submitUpdate` }));
    expect(confirmation.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: `${prefix}.errors.RELEASE_NOTES_REQUIRED`, showCancel: false,
    }));
    expect(submit).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('restores the older release page and manual collapse on return from plugin details', async () => {
    const api = reader();
    const cache: MyPluginsPageCache = {};
    const latest = detail.plugin.latestSubmission!;
    const older = { ...latest, releaseId: 'older', submissionId: 'older', version: '0.8.0' };
    vi.mocked(api.releases).mockImplementation(async (_, cursor) => ({
      releases: [cursor ? older : latest], nextCursor: cursor ? null : 'old-page', queriedAt: at,
    }));
    const first = view(api, true, cache);
    const rail = await findVersionRail();
    const more = await within(rail).findByRole('button', { name: `${prefix}.loadMore` });
    await waitFor(() => expect(more).toHaveProperty('disabled', false));
    fireEvent.click(more);
    await selectVersion(older.version);
    first.unmount();
    vi.mocked(api.detail).mockClear();
    const second = view(api, true, cache);
    reviews.updates = [{ pluginId: 'plugin-1', key: 'already-read', status: 'approved', unread: false } as PluginReviewUpdate];
    await waitFor(() => expect(api.detail).toHaveBeenCalled());
    await screen.findByRole('article', { name: older.version });
    fireEvent.click(within(await findVersionRail()).getByText(older.version, { selector: 'button span' }).closest('button')!);
    second.unmount();
    view(api, true, cache);
    await waitForManagement();
    expect(within(await findVersionRail()).getByText(older.version)).toBeTruthy();
    expect(screen.queryByRole('article', { name: older.version })).toBeNull();
  });

  it('explains a duplicate version found during preflight without submitting the package', async () => {
    const api = reader();
    const preview = packagePreview('exact-instance', '1.2.0');
    vi.mocked(api.prepare).mockResolvedValue({ ...preview, preflight: { ...preview.preflight!,
      blockers: [{ code: 'VERSION_ALREADY_SUBMITTED', message: 'This exact new package version is already submitted.' }], actions: { canSubmit: false } } });
    const submit = vi.fn();
    view(api, true, {}, undefined, submit);
    const local = await selectVersion('1.2.0');
    await within(local).findByText(`${prefix}.errors.VERSION_ALREADY_SUBMITTED`);
    expect(within(local).getByRole('heading', { name: `${prefix}.releaseNotes` })).toBeTruthy();
    expect(within(local).getByText(`${prefix}.noReleaseNotes`)).toBeTruthy();
    expect(within(local).getByText('settings.ghosts.detail.readmeTitle', { selector: 'summary span' })).toBeTruthy();
    expect(within(local).queryByText('This exact new package version is already submitted.')).toBeNull();
    expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.submitUpdate` }));
    expect(confirmation.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: `${prefix}.localVersion · v1.2.0`, description: `${prefix}.errors.VERSION_ALREADY_SUBMITTED`, showCancel: false,
    }));
    expect(submit).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('opens an independent management page with immediately visible versions and publishing controls', async () => {
    const api = reader();
    view(api);
    await waitForManagement();
    expect((await findVersionRail()).closest('details')).toBeNull();
    expect(await screen.findByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeTruthy();
    expect(screen.getByText('New version changes')).toBeTruthy();
    expect(screen.queryByText(`${prefix}.versionUpdates`)).toBeNull();
    expect(screen.queryByRole('switch', { name: 'settings.ghosts.enableAria' })).toBeNull();
    expect(api.prepare).toHaveBeenCalledWith('exact-instance');
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('shows publishing facts on a rejected row and opens management with a read-only package preview', async () => {
    const api = reader();
    vi.mocked(api.list).mockResolvedValue({
      plugins: [{
        ...detail.plugin, description: 'List description', publisherKind: 'personal', displayAuthor: 'Fixture author',
        latestSubmission: { ...detail.plugin.latestSubmission!, submittedAt: '2026-10-12T00:00:00.000Z' },
      }],
      nextCursor: null,
      queriedAt: at,
    });
    view(api, false);
    await screen.findByText('My Plugin', { exact: true });
    fireEvent.change(screen.getByRole('textbox', { name: `${prefix}.search` }), { target: { value: 'My' } });
    await waitFor(() => expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'My' })));
    const row = (await screen.findByText('My Plugin', { exact: true })).closest('button')!;
    expect(within(row).getByText(`${prefix}.review.rejected`)).toBeTruthy();
    const facts = within(row).getByText(`${prefix}.marketVersion 1.0.0 · ${prefix}.localState.installed 1.2.0 · Fixture author`);
    expect(facts.closest('.sr-only, [hidden], details:not([open])')).toBeNull();
    expect(within(row).getByText(`${prefix}.rejectionReasonLine`)).toBeTruthy();
    expect(within(row).getByText('Full reason, line one Full reason, line two')).toBeTruthy();
    expect(within(row).queryByText('List description')).toBeNull();
    const reviewed = within(row).getByText(new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(new Date(at)));
    expect(reviewed.getAttribute('datetime')).toBe(at);
    expect(reviewed.getAttribute('title')).toBe(new Date(at).toLocaleString('en'));
    fireEvent.click(row);
    await waitForManagement();
    expect(await within(await findVersionRail()).findByText('1.2.0')).toBeTruthy();
    expect(await screen.findByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeTruthy();
    expect(api.prepare).toHaveBeenCalledWith('exact-instance');
    expect(api.submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));
    expect(await screen.findByRole('button', { name: /My Plugin/ })).toBeTruthy();
  });

  it('shows the published summary and date once, and keeps older list rows readable', async () => {
    const api = reader();
    const approvedAt = '2026-10-22T00:00:00.000Z';
    vi.mocked(api.list).mockResolvedValue({
      plugins: [
        {
          ...detail.plugin, description: 'Description from the list',
          latestSubmission: { ...detail.plugin.latestSubmission!, releaseId: 'old-release', version: '1.0.0', reviewStatus: 'approved', approvedAt },
        },
        {
          ...detail.plugin, pluginId: 'older', name: 'Older Plugin', latestSubmission: null,
          market: { state: 'not_listed', version: null, releaseId: null, reason: null },
          localInstallation: { state: 'missing' },
        },
      ],
      nextCursor: null,
      queriedAt: at,
    });
    view(api, false);
    const row = await screen.findByRole('button', { name: /My Plugin.*review\.published/ });
    expect(within(row).getByText('Description from the list')).toBeTruthy();
    expect(within(row).queryByText(new RegExp(`${prefix}\\.marketVersion`))).toBeNull();
    expect(within(row).getByText(new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' }).format(new Date(approvedAt)))
      .getAttribute('datetime')).toBe(approvedAt);
    const older = await screen.findByRole('button', { name: /Older Plugin.*noSubmission/ });
    expect(within(older).getByText(`${prefix}.market.not_listed · ${prefix}.localState.missing`)).toBeTruthy();
    expect(older.querySelector('time')).toBeNull();
    expect(api.detail).not.toHaveBeenCalled();
  });

  it('keeps management readable without a submission action after publishing grant revocation', async () => {
    const api = reader();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin,
      actions: { submitUpdate: false, viewMarket: true }, authorSettings: { anonymous: true, canEdit: true } } });
    view(api);
    await waitForManagement();
    expect(screen.getByText('New version changes')).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeNull();
    expect(api.setAnonymity).not.toHaveBeenCalled();
  });
  it('hides submission while a version is pending without hiding its management details', async () => {
    const api = reader();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin,
      latestSubmission: { ...detail.plugin.latestSubmission!, reviewStatus: 'pending' } } });
    view(api);
    await waitForManagement();
    expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeNull();
    expect(screen.getByText('New version changes')).toBeTruthy();
    const local = await selectVersion('1.2.0');
    expect(within(local).getByText(`${prefix}.errors.PLUGIN_PENDING_RELEASE_EXISTS`)).toBeTruthy();
    expect(within(local).queryByRole('heading', { name: `${prefix}.releaseNotes` })).toBeNull();
    expect(within(local).queryByText('settings.ghosts.detail.readmeTitle', { selector: 'summary span' })).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it('keeps the update button and explains why the rejected local version cannot be submitted again', async () => {
    const api = reader();
    const submit = vi.fn();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin,
      latestSubmission: { ...detail.plugin.latestSubmission!, version: '1.2.0' } } });
    view(api, true, {}, undefined, submit);
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.submitUpdate` }));
    expect(confirmation.confirm).toHaveBeenCalledWith({
      title: `${prefix}.localVersion · v1.2.0`, description: `${prefix}.errors.VERSION_ALREADY_SUBMITTED`,
      confirmText: 'common.dismiss', showCancel: false,
    });
    expect(api.prepare).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('hides both update actions when the local package no longer matches the installation record', async () => {
    const api = reader();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin, localVersion: '2.0.0', localInstallation: { state: 'installed', instanceId: 'exact-instance', version: '2.0.0', origin: 'local', enabled: true } } });
    view(api);
    await waitForManagement();
    expect(screen.queryByRole('button', { name: `${prefix}.submitUpdate` })).toBeNull();
    expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeNull();
    expect(screen.getByText('New version changes')).toBeTruthy();
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it('keeps cached history readable but hides submission after the current permission read fails', async () => {
    const api = reader();
    view(api);
    await waitForManagement();
    const update = await screen.findByRole('button', { name: `${prefix}.submitVersion 1.2.0` });
    await waitFor(() => expect(update).toHaveProperty('disabled', false));
    vi.mocked(api.detail).mockRejectedValueOnce(new Error('[PERMISSION_DENIED] revoked'));
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.refreshDetail` }));
    await waitFor(() => expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeNull());
    expect(screen.getByText('New version changes')).toBeTruthy();
    expect(api.submit).not.toHaveBeenCalled();
    expect(api.setAnonymity).not.toHaveBeenCalled();
  });
  it('shows server submissions without querying or reconstructing an upload history', async () => {
    const api = reader();
    view(api, false);
    fireEvent.click(await screen.findByRole('button', { name: /My Plugin/ }));
    await waitForManagement();
    expect(screen.getAllByText('Full reason, line one Full reason, line two')).toHaveLength(2);
    expect(screen.queryByText(`${prefix}.resume`)).toBeNull();
    expect(screen.queryByText(`${prefix}.retryPublish`)).toBeNull();
    expect(api.status).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('keeps the exact publishing selection and package preview in the dialog until submission', async () => {
    const api = reader();
    vi.mocked(api.list).mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: at });
    const submit = vi.fn().mockResolvedValue(false);
    const prepared = packagePreview('exact-instance-b');
    vi.mocked(api.prepare).mockResolvedValue(prepared);
    vi.mocked(api.discard).mockResolvedValue(undefined);
    const installations = ['exact-instance-a', 'exact-instance-b'].map(
      (id) =>
        ({
          id,
          name: 'Same Name',
          version: '1.0.0',
        }) as GhostPluginListItem,
    );
    view(api, false, {}, installations, submit);
    await screen.findByText(`${prefix}.empty`);
    expect(screen.queryByRole('textbox', { name: `${prefix}.search` })).toBeNull();
    expect(screen.queryByRole('button', { name: `${prefix}.viewLocal` })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.goPublish` }));
    const picker = screen.getByRole('dialog');
    expect(submit).not.toHaveBeenCalled();
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
    await selectPublishingPlugin('Same Name · 1.0.0 · exact-instance-b');
    await within(picker).findByText('Actual selected package');
    expect(api.prepare).toHaveBeenCalledWith('exact-instance-b');
    expect(api.submit).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBe(picker);
    fireEvent.click(within(picker).getByRole('button', { name: `${prefix}.submitVersion 1.0.0` }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith('exact-instance-b', expect.objectContaining({ prepared, isCurrent: expect.any(Function) })));
    expect(screen.getByRole('dialog')).toBe(picker);
  });

  it('lets an organization member publish a local plugin to team sharing first', async () => {
    const api = reader();
    const onStart = vi.fn(async () => true);
    const team = {
      orgName: 'Acme',
      plugins: [{ id: 'team-instance', ghostId: 'acme.team-plugin', name: 'Team Plugin', version: '0.3.0', description: 'Routes tickets.' } as GhostPluginListItem],
      onStart,
    };
    view(api, false, {}, undefined, undefined, undefined, team);
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    const picker = screen.getByRole('dialog');
    expect(within(picker).getByRole('radio', { name: new RegExp(`${prefix}.target.team`) }).getAttribute('aria-checked')).toBe('true');
    expect(within(picker).getByText(`${prefix}.target.publicHint`)).toBeTruthy();
    expect(within(picker).queryByRole('button', { name: 'Local Plugin · 1.2.0 · exact-instance' })).toBeNull();
    const publish = within(picker).getByRole('button', { name: 'settings.ghosts.publish.confirm' });
    expect(publish).toHaveProperty('disabled', true);
    fireEvent.click(within(picker).getByRole('button', { name: 'Team Plugin · 0.3.0 · team-instance' }));
    expect(within(picker).getByRole('region', { name: `${prefix}.publishingVersion 0.3.0` }).textContent).toContain('Team Plugin · 0.3.0');
    expect(within(picker).getByText('Routes tickets.')).toBeTruthy();
    fireEvent.click(publish);
    await waitFor(() => expect(onStart).toHaveBeenCalledWith('team-instance'));
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    const again = await screen.findByRole('dialog');
    fireEvent.click(within(again).getByRole('radio', { name: new RegExp(`${prefix}.target.public`) }));
    await selectPublishingPlugin('Local Plugin · 1.2.0 · exact-instance');
    await waitFor(() => expect(api.prepare).toHaveBeenCalled());
  });

  it('marks team plugins with a version under review or already submitted from the list the page already read', async () => {
    const listPlugins = vi.fn(async () => ({ nextCursor: null, plugins: [
      { id: 'team-1', ghostId: 'acme.expense', name: 'Expense Check', myRole: 'creator', status: 'disabled',
        currentRelease: null, latestRelease: { id: 'r1', version: '0.3.0', reviewStatus: 'pending' },
        pendingRelease: { id: 'r1', version: '0.3.0', reviewStatus: 'pending' } },
      { id: 'team-2', ghostId: 'acme.router', name: 'Ticket Router', myRole: 'maintainer', status: 'active',
        currentRelease: { id: 'r2', version: '1.0.0', reviewStatus: 'approved' },
        latestRelease: { id: 'r3', version: '1.1.0', reviewStatus: 'pending' }, pendingRelease: null },
      { id: 'team-3', ghostId: 'acme.weekly', name: 'Weekly Report', myRole: 'creator', status: 'active',
        currentRelease: { id: 'r4', version: '1.2.0', reviewStatus: 'approved' },
        latestRelease: { id: 'r5', version: '1.3.0', reviewStatus: 'rejected' }, pendingRelease: null },
      { id: 'team-4', ghostId: 'acme.crm', name: 'CRM Sync', myRole: 'creator', status: 'disabled',
        currentRelease: null, latestRelease: { id: 'r6', version: '0.2.1', reviewStatus: 'rejected' }, pendingRelease: null },
    ] }));
    Object.assign(window, { electronAPI: { pluginAuthor: { listPlugins, plugin: vi.fn(), maintainers: vi.fn(async () => []),
      releases: vi.fn(async () => ({ nextCursor: null, releases: [] })) } } });
    const onStart = vi.fn(async () => true);
    const team = {
      orgName: 'Acme',
      plugins: [
        { id: 'expense-instance', ghostId: 'acme.expense', name: 'Expense Check', version: '0.3.0' },
        { id: 'router-instance', ghostId: 'acme.router', name: 'Ticket Router', version: '1.2.0' },
        { id: 'weekly-instance', ghostId: 'acme.weekly', name: 'Weekly Report', version: '1.4.0' },
        { id: 'crm-instance', ghostId: 'acme.crm', name: 'CRM Sync', version: '0.2.1' },
      ] as GhostPluginListItem[],
      onStart,
    };
    try {
      auth.membershipKind = 'org';
      view(reader(), false, {}, undefined, undefined, undefined, team);
      await screen.findByText('Weekly Report');
      const reads = listPlugins.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
      const picker = screen.getByRole('dialog');
      const expense = within(picker).getByRole('button', { name: 'Expense Check · 0.3.0 · expense-instance' });
      expect(expense).toHaveProperty('disabled', true);
      expect(within(expense).getByText(`${prefix}.unavailable.teamReviewing 0.3.0`)).toBeTruthy();
      expect(within(expense).queryByText('acme.expense')).toBeNull();
      const router = within(picker).getByRole('button', { name: 'Ticket Router · 1.2.0 · router-instance' });
      expect(router).toHaveProperty('disabled', true);
      expect(within(router).getByText(`${prefix}.unavailable.teamOtherReviewing 1.1.0`)).toBeTruthy();
      const weekly = within(picker).getByRole('button', { name: 'Weekly Report · 1.4.0 · weekly-instance' });
      expect(weekly).toHaveProperty('disabled', false);
      const crm = within(picker).getByRole('button', { name: 'CRM Sync · 0.2.1 · crm-instance' });
      expect(crm).toHaveProperty('disabled', true);
      expect(within(crm).getByText(`${prefix}.errors.VERSION_ALREADY_SUBMITTED 0.2.1`)).toBeTruthy();
      fireEvent.click(expense);
      expect(within(picker).getByRole('button', { name: 'settings.ghosts.publish.confirm' })).toHaveProperty('disabled', true);
      fireEvent.click(weekly);
      fireEvent.click(within(picker).getByRole('button', { name: 'settings.ghosts.publish.confirm' }));
      await waitFor(() => expect(onStart).toHaveBeenCalledWith('weekly-instance'));
      expect(listPlugins.mock.calls.length).toBe(reads);

      cleanup();
      listPlugins.mockRejectedValue(new Error('[INTERNAL] offline'));
      view(reader(), false, {}, undefined, undefined, undefined, team);
      await waitFor(() => expect(listPlugins.mock.calls.length).toBeGreaterThan(reads));
      fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
      const unread = screen.getByRole('dialog');
      expect(within(unread).getByRole('button', { name: 'Expense Check · 0.3.0 · expense-instance' })).toHaveProperty('disabled', false);
      expect(within(unread).queryByText(new RegExp(`${prefix}.unavailable.team`))).toBeNull();
    } finally {
      auth.membershipKind = 'personal';
      Object.assign(window, { electronAPI: undefined });
    }
  });

  it('reloads the public list for public review results only', async () => {
    const api = reader();
    const { rerender } = view(api, false);
    await waitFor(() => expect(api.list).toHaveBeenCalled());
    const before = vi.mocked(api.list).mock.calls.length;
    reviews.updates = [{ pluginId: 'org:team-1', key: 'team-key', status: 'rejected', unread: true } as PluginReviewUpdate];
    rerender(<StrictMode><MemoryRouter initialEntries={['/plugins?myPlugins=1']}>
      <MyPluginsPage localPlugins={[]} installedPluginCount={0} reader={api} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
    </MemoryRouter></StrictMode>);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(vi.mocked(api.list).mock.calls.length).toBe(before);
  });

  it('groups public market and team shared plugins for an organization member', async () => {
    const third = { id: 'team-3', ghostId: 'expense-check', name: 'Expense Check', myRole: 'creator', status: 'active',
      currentRelease: { id: 'r7', version: '2.0.0', reviewStatus: 'approved' },
      latestRelease: { id: 'r7', version: '2.0.0', reviewStatus: 'approved' }, pendingRelease: null };
    const listPlugins = vi.fn(async (cursor?: string) => cursor ? { nextCursor: null, plugins: [third] } : { nextCursor: 'c2', plugins: [
      { id: 'team-1', ghostId: 'meeting-notes', name: 'Meeting Notes', myRole: 'maintainer', status: 'active',
        currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved', icon: { url: 'https://cdn.example.test/icon.png' } },
        latestRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' }, pendingRelease: null },
      { id: 'team-2', ghostId: 'ticket-router', name: 'Ticket Router', myRole: 'creator', status: 'disabled',
        currentRelease: null, latestRelease: { id: 'r9', version: '0.1.0', reviewStatus: 'pending' },
        pendingRelease: { id: 'r9', version: '0.1.0', reviewStatus: 'pending' } },
    ] });
    const plugin = vi.fn(async () => new Promise(() => undefined));
    Object.assign(window, { electronAPI: { pluginAuthor: { listPlugins, plugin, maintainers: vi.fn(async () => []), releases: vi.fn(async () => ({ nextCursor: null, releases: [] })) } } });
    try {
      auth.membershipKind = 'org';
      reviews.updates = [{ pluginId: 'org:team-2', key: 'k', status: 'rejected', unread: true } as PluginReviewUpdate];
      const api = reader();
      view(api, false);
      const teamGroup = await screen.findByRole('region', { name: 'settings.ghosts.page.origin.organization' });
      expect(within(teamGroup).getByText('Meeting Notes')).toBeTruthy();
      expect(within(teamGroup).getByText('Ticket Router')).toBeTruthy();
      expect(teamGroup.querySelector('img[src="https://cdn.example.test/icon.png"]')).not.toBeNull();
      const ticketRow = within(teamGroup).getByText('Ticket Router').closest('button')!;
      expect(within(ticketRow).getByRole('img', { name: `${prefix}.unreadReview` })).toBeTruthy();
      expect(within(within(teamGroup).getByText('Meeting Notes').closest('button')!).queryByRole('img', { name: `${prefix}.unreadReview` })).toBeNull();
      expect(within(teamGroup).getByRole('heading', { level: 2 }).textContent).toBe('settings.ghosts.page.origin.organization2+');
      listPlugins.mockRejectedValueOnce(new Error('[INTERNAL] offline'));
      fireEvent.click(within(teamGroup).getByRole('button', { name: `${prefix}.loadMore` }));
      expect(await within(teamGroup).findByRole('alert')).toBeTruthy();
      fireEvent.click(within(teamGroup).getByRole('button', { name: `${prefix}.loadMore` }));
      expect(await within(teamGroup).findByText('Expense Check')).toBeTruthy();
      expect(listPlugins.mock.calls.slice(-2)).toEqual([['c2'], ['c2']]);
      const headings = screen.getAllByRole('heading', { level: 2 }).map(item => item.textContent);
      expect(headings.indexOf(`${prefix}.target.public1`)).toBeLessThan(headings.indexOf('settings.ghosts.page.origin.organization3'));

      fireEvent.click(screen.getByRole('combobox', { name: `${prefix}.filterLabel` }));
      fireEvent.click(await screen.findByRole('option', { name: `${prefix}.filter.pending` }));
      await waitFor(() => expect(within(teamGroup).queryByText('Meeting Notes')).toBeNull());
      expect(within(teamGroup).getByText('Ticket Router')).toBeTruthy();
      fireEvent.click(within(teamGroup).getByText('Ticket Router'));
      await waitFor(() => expect(plugin).toHaveBeenCalledWith('team-2'));

      cleanup();
      listPlugins.mockClear();
      auth.membershipKind = 'personal';
      view(reader(), false);
      await screen.findByRole('heading', { level: 1, name: `${prefix}.myPlugins` });
      await waitFor(() => expect(api.list).toHaveBeenCalled());
      expect(screen.queryByRole('region', { name: 'settings.ghosts.page.origin.organization' })).toBeNull();
      expect(listPlugins).not.toHaveBeenCalled();
    } finally {
      Object.assign(window, { electronAPI: undefined });
    }
  });

  it('clears the retained team list row icon when a refreshed release has no icon', async () => {
    const iconUrl = 'https://cdn.example.test/team-removed-icon.png?sig=1';
    const withIcon = { id: 'team-icon-removal', ghostId: 'icon-removal-notes', namespace: 'acme', name: 'Icon Removal Notes', description: '',
      myRole: 'creator', status: 'active', disabledByAdmin: false, latestReviewEvent: null, visibilityAudience: { type: 'all' },
      currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved', icon: { url: iconUrl } },
      latestRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' }, pendingRelease: null };
    const withoutIcon = { ...withIcon,
      currentRelease: { id: 'r2', version: '1.1.0', reviewStatus: 'approved' },
      latestRelease: { id: 'r2', version: '1.1.0', reviewStatus: 'approved' } };
    const listPlugins = vi.fn(async () => ({ nextCursor: null, plugins: [withIcon] as unknown[] }));
    Object.assign(window, { electronAPI: { pluginAuthor: { listPlugins, plugin: vi.fn(), maintainers: vi.fn(async () => []), releases: vi.fn(async () => ({ nextCursor: null, releases: [] })) } } });
    const page = (api: ReturnType<typeof reader>) => <StrictMode><MemoryRouter initialEntries={['/plugins?myPlugins=1']}>
      <MyPluginsPage localPlugins={[]} installedPluginCount={0} reader={api} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
    </MemoryRouter></StrictMode>;
    try {
      auth.membershipKind = 'org';
      reviews.teamChangeToken = '["t",1]';
      const api = reader();
      const { rerender } = render(page(api));
      const teamGroup = await screen.findByRole('region', { name: 'settings.ghosts.page.origin.organization' });
      const rowImg = teamGroup.querySelector(`img[src="${iconUrl}"]`);
      expect(rowImg).not.toBeNull();
      fireEvent.load(rowImg!);
      const reads = listPlugins.mock.calls.length;
      listPlugins.mockResolvedValue({ nextCursor: null, plugins: [withoutIcon] });
      reviews.teamChangeToken = '["t",2]';
      rerender(page(api));
      await waitFor(() => expect(listPlugins.mock.calls.length).toBeGreaterThan(reads));
      await waitFor(() => expect(within(teamGroup).queryByText('Icon Removal Notes')).toBeTruthy());
      await waitFor(() => expect(teamGroup.querySelector('img')).toBeNull());
      expect(teamGroup.querySelector('svg')).not.toBeNull();
    } finally {
      reviews.teamChangeToken = null;
      Object.assign(window, { electronAPI: undefined });
    }
  });

  it('clears the retained icon in the publish detail hero when the refreshed plugin has no icon', async () => {
    const api = reader();
    const iconUrl = 'https://oss.example.test/my-plugin-removed.png?sig=1';
    const withIcon: MyPluginDetailView = {
      ...detail,
      plugin: { ...detail.plugin, iconUrl, localInstanceId: null, localVersion: null, localInstallation: { state: 'missing' } },
    };
    const withoutIcon: MyPluginDetailView = { ...withIcon, plugin: { ...withIcon.plugin, iconUrl: null } };
    vi.mocked(api.detail).mockResolvedValueOnce(withIcon).mockResolvedValue(withoutIcon);
    const page = () => <StrictMode><MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage localPlugins={[]} installedPluginCount={0} reader={api} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
    </MemoryRouter></StrictMode>;
    const view = render(page());
    await waitForManagement();
    const heroImg = document.querySelector('.plugin-detail-identity-icon img');
    expect(heroImg?.getAttribute('src')).toBe(iconUrl);
    fireEvent.load(heroImg!);
    const reads = vi.mocked(api.detail).mock.calls.length;
    reviews.updates = [{ pluginId: 'plugin-1', key: 'review-key', status: 'approved', unread: false } as PluginReviewUpdate];
    view.rerender(page());
    await waitFor(() => expect(vi.mocked(api.detail).mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(document.querySelector('.plugin-detail-identity-icon img')).toBeNull());
    expect(document.querySelector('.plugin-detail-identity-icon svg')).not.toBeNull();
  });

  it('ignores a legacy scaffold local icon when the refreshed publish detail has no remote icon', async () => {
    const api = reader();
    const iconUrl = 'https://oss.example.test/my-plugin-legacy-placeholder.png?sig=1';
    const withIcon: MyPluginDetailView = {
      ...detail,
      plugin: { ...detail.plugin, iconUrl },
    };
    const withoutIcon: MyPluginDetailView = { ...withIcon, plugin: { ...withIcon.plugin, iconUrl: null } };
    vi.mocked(api.detail).mockResolvedValueOnce(withIcon).mockResolvedValue(withoutIcon);
    const localPlugins = [{ id: 'exact-instance', name: 'Local Plugin', iconDataUrl: LEGACY_SCAFFOLD_ICON_DATA_URL } as GhostPluginListItem];
    const page = () => <StrictMode><MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage localPlugins={localPlugins} installedPluginCount={1} reader={api} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
    </MemoryRouter></StrictMode>;
    const view = render(page());
    await waitForManagement();
    const heroImg = document.querySelector('.plugin-detail-identity-icon img');
    expect(heroImg?.getAttribute('src')).toBe(iconUrl);
    fireEvent.load(heroImg!);
    const reads = vi.mocked(api.detail).mock.calls.length;
    reviews.updates = [{ pluginId: 'plugin-1', key: 'review-key', status: 'approved', unread: false } as PluginReviewUpdate];
    view.rerender(page());
    await waitFor(() => expect(vi.mocked(api.detail).mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(document.querySelector('.plugin-detail-identity-icon img')).toBeNull());
    expect(document.querySelector('.plugin-detail-identity-icon svg')).not.toBeNull();
  });

  it('reads the team list again when the change signal moves or a team publish succeeds, not the public list', async () => {
    const fresh = { id: 'team-9', ghostId: 'new-plugin', name: 'New Plugin', myRole: 'creator', status: 'active',
      currentRelease: null, latestRelease: { id: 'r1', version: '0.1.0', reviewStatus: 'pending' },
      pendingRelease: { id: 'r1', version: '0.1.0', reviewStatus: 'pending' } };
    const listPlugins = vi.fn(async () => ({ nextCursor: null, plugins: [] as unknown[] }));
    Object.assign(window, { electronAPI: { pluginAuthor: { listPlugins, plugin: vi.fn(), maintainers: vi.fn(async () => []), releases: vi.fn(async () => ({ nextCursor: null, releases: [] })) } } });
    const page = (api: ReturnType<typeof reader>) => <StrictMode><MemoryRouter initialEntries={['/plugins?myPlugins=1']}>
      <MyPluginsPage localPlugins={[]} installedPluginCount={0} reader={api} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
    </MemoryRouter></StrictMode>;
    try {
      auth.membershipKind = 'org';
      reviews.teamChangeToken = '["t",1]';
      const api = reader();
      const { rerender } = view(api, false);
      await waitFor(() => expect(listPlugins).toHaveBeenCalled());
      await waitFor(() => expect(api.list).toHaveBeenCalled());
      const publicReads = vi.mocked(api.list).mock.calls.length;
      const teamReads = listPlugins.mock.calls.length;
      listPlugins.mockResolvedValue({ nextCursor: null, plugins: [fresh] });
      reviews.teamChangeToken = '["t",2]';
      rerender(page(api));
      const teamGroup = await screen.findByRole('region', { name: 'settings.ghosts.page.origin.organization' });
      expect(await within(teamGroup).findByText('New Plugin')).toBeTruthy();
      expect(listPlugins.mock.calls.length).toBeGreaterThan(teamReads);
      const afterSignal = listPlugins.mock.calls.length;
      publishing.publishedSignal = 1;
      rerender(page(api));
      await waitFor(() => expect(listPlugins.mock.calls.length).toBeGreaterThan(afterSignal));
      expect(vi.mocked(api.list).mock.calls.length).toBe(publicReads);
    } finally {
      reviews.teamChangeToken = null;
      publishing.publishedSignal = 0;
      Object.assign(window, { electronAPI: undefined });
    }
  });

  it('reads the open team detail again after a team publish or a change signal', async () => {
    const base = { id: 'team-1', ghostId: 'meeting-notes', namespace: 'acme', name: 'Meeting Notes', description: '',
      myRole: 'creator', status: 'active', disabledByAdmin: false, latestReviewEvent: null,
      visibilityAudience: { type: 'all' }, visibilityAudienceMembers: [],
      currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' } };
    const idle = { ...base, latestRelease: base.currentRelease, pendingRelease: null };
    const submitted = { ...base, latestRelease: { id: 'r2', version: '1.2.0', reviewStatus: 'pending' },
      pendingRelease: { id: 'r2', version: '1.2.0', reviewStatus: 'pending', publishedAt: '2026-11-24T00:00:00.000Z' } };
    const plugin = vi.fn(async (): Promise<unknown> => idle);
    Object.assign(window, { electronAPI: { pluginAuthor: { listPlugins: vi.fn(), plugin, maintainers: vi.fn(async () => []), releases: vi.fn(async () => ({ nextCursor: null, releases: [] })) } } });
    const local = [{ id: 'local-1', ghostId: 'meeting-notes', name: 'Meeting Notes', version: '1.2.0' } as GhostPluginListItem];
    const team = { orgName: 'Acme', plugins: local, onStart: vi.fn(async () => true) };
    const page = (api: ReturnType<typeof reader>) => <StrictMode><MemoryRouter initialEntries={['/plugins?myPlugins=1&teamPlugin=team-1']}>
      <MyPluginsPage localPlugins={local} installedPluginCount={1} reader={api} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} teamPublishing={team} />
    </MemoryRouter></StrictMode>;
    const detailCopy = 'settings.ghosts.contribution';
    try {
      auth.membershipKind = 'org';
      const api = reader();
      const { rerender } = render(page(api));
      expect(await screen.findByRole('button', { name: `${detailCopy}.submitVersion 1.2.0` })).toBeTruthy();
      const topBar = screen.getByTestId('plugin-detail-top-bar');
      expect(within(topBar).getByText(`${detailCopy}.backToPublish`)).toBeTruthy();
      expect(within(topBar).getByRole('button', { name: `${detailCopy}.refreshDetail` })).toBeTruthy();
      expect(document.querySelector('[data-v5-detail-header]')?.textContent).toContain('Meeting Notes');
      const reads = plugin.mock.calls.length;
      plugin.mockResolvedValue(submitted);
      publishing.publishedSignal = 1;
      rerender(page(api));
      expect(await screen.findByText(`${detailCopy}.review.pending`)).toBeTruthy();
      expect(plugin.mock.calls.length).toBeGreaterThan(reads);
      expect(screen.queryByRole('button', { name: `${detailCopy}.submitVersion 1.2.0` })).toBeNull();
      const afterPublish = plugin.mock.calls.length;
      reviews.teamChangeToken = '["t",3]';
      rerender(page(api));
      await waitFor(() => expect(plugin.mock.calls.length).toBeGreaterThan(afterPublish));
    } finally {
      reviews.teamChangeToken = null;
      publishing.publishedSignal = 0;
      Object.assign(window, { electronAPI: undefined });
    }
  });

  it('does not read team data while the window is hidden and reads once when it is shown again', async () => {
    let hidden: ((value: boolean) => void) | null = null;
    const listPlugins = vi.fn(async () => ({ nextCursor: null, plugins: [] as unknown[] }));
    const detail = { id: 'team-1', ghostId: 'meeting-notes', namespace: 'acme', name: 'Meeting Notes', description: '',
      myRole: 'creator', status: 'active', disabledByAdmin: false, latestReviewEvent: null, visibilityAudience: { type: 'all' },
      currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' }, latestRelease: null, pendingRelease: null };
    const plugin = vi.fn(async (): Promise<unknown> => detail);
    Object.assign(window, { electronAPI: {
      pluginAuthor: { listPlugins, plugin, maintainers: vi.fn(async () => []), releases: vi.fn(async () => ({ nextCursor: null, releases: [] })) },
      onWindowHiddenChange: (callback: (value: boolean) => void) => { hidden = callback; return () => { hidden = null; }; },
    } });
    const page = (api: ReturnType<typeof reader>, entry: string) => <StrictMode><MemoryRouter initialEntries={[entry]}>
      <MyPluginsPage localPlugins={[]} installedPluginCount={0} reader={api} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
    </MemoryRouter></StrictMode>;
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    try {
      auth.membershipKind = 'org';
      for (const [entry, read] of [['/plugins?myPlugins=1', listPlugins], ['/plugins?myPlugins=1&teamPlugin=team-1', plugin]] as const) {
        cleanup();
        reviews.teamChangeToken = '["t",1]';
        publishing.publishedSignal = 0;
        const api = reader();
        const { rerender } = render(page(api, entry));
        await waitFor(() => expect(read).toHaveBeenCalled());
        await settle();
        const reads = read.mock.calls.length;
        act(() => hidden?.(true));
        publishing.publishedSignal = 1;
        rerender(page(api, entry));
        reviews.teamChangeToken = '["t",2]';
        rerender(page(api, entry));
        await settle();
        expect(read.mock.calls.length).toBe(reads);
        act(() => hidden?.(false));
        await waitFor(() => expect(read.mock.calls.length).toBe(reads + 1));
        await settle();
        expect(read.mock.calls.length).toBe(reads + 1);
      }
    } finally {
      reviews.teamChangeToken = null;
      publishing.publishedSignal = 0;
      Object.assign(window, { electronAPI: undefined });
    }
  });

  it('shows team rows in the redesigned row with the role and a delisted latest version as delisted', async () => {
    const listPlugins = vi.fn(async () => ({ nextCursor: null, plugins: [
      { id: 'team-room', ghostId: 'room', name: 'Room Booking', description: 'Books rooms.', myRole: 'creator', status: 'disabled', disabledByAdmin: true,
        currentRelease: { id: 'r8', version: '0.8.0', reviewStatus: 'approved' },
        latestRelease: { id: 'r8', version: '0.8.0', reviewStatus: 'approved' }, pendingRelease: null },
      { id: 'team-weekly', ghostId: 'weekly', name: 'Weekly Report', myRole: 'maintainer', status: 'active',
        currentRelease: { id: 'r12', version: '1.2.0', reviewStatus: 'approved' },
        latestRelease: { id: 'r13', version: '1.3.0', reviewStatus: 'rejected', publishedAt: '2026-11-19T06:00:00.000Z' }, pendingRelease: null },
    ] }));
    Object.assign(window, { electronAPI: { pluginAuthor: { listPlugins, plugin: vi.fn(), maintainers: vi.fn(async () => []) } } });
    try {
      auth.membershipKind = 'org';
      const local = [{ id: 'weekly-instance', ghostId: 'weekly', name: 'Weekly Report', version: '1.3.0' } as GhostPluginListItem];
      const { container } = view(reader(), false, {}, local, undefined, undefined,
        { orgName: 'Acme', plugins: local, onStart: vi.fn(async () => true) });
      const teamGroup = await screen.findByRole('region', { name: 'settings.ghosts.page.origin.organization' });
      const room = (await within(teamGroup).findByText('Room Booking')).closest('button')!;
      expect(within(room).getByText('Books rooms.')).toBeTruthy();
      expect(within(room).getByText(`${prefix}.market.disabled`)).toBeTruthy();
      expect(room.querySelector('.plugin-publish-list-revision-meta')?.textContent).toBe('0.8.0');
      expect(within(room).getByText(`${prefix}.localState.missing · ${prefix}.team.role.creator`)).toBeTruthy();
      const weekly = within(teamGroup).getByText('Weekly Report').closest('button')!;
      expect(within(weekly).getByText(`${prefix}.review.rejected`)).toBeTruthy();
      expect(within(weekly).getByText(`${prefix}.marketVersion 1.2.0 · ${prefix}.localState.installed 1.3.0 · ${prefix}.team.role.maintainer`)).toBeTruthy();
      expect(weekly.querySelector('.plugin-publish-list-revision-meta time')?.getAttribute('dateTime')).toBe('2026-11-19T06:00:00.000Z');
      expect(container.querySelector('.my-plugins-columns')).toBeNull();
      for (const heading of screen.getAllByRole('heading', { level: 2 }).filter(item => item.closest('section, main')?.querySelector('.plugin-publish-list-row'))) {
        if (heading.textContent?.startsWith('settings.ghosts.page.origin') || heading.textContent?.startsWith(`${prefix}.target`)) expect(heading.querySelector('svg')).not.toBeNull();
      }
    } finally {
      Object.assign(window, { electronAPI: undefined });
    }
  });

  it('retains the publishing choices and preview throughout the close animation', async () => {
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    const computedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation(element => {
      const style = computedStyle(element);
      if (element.getAttribute('role') === 'dialog') {
        Object.defineProperty(style, 'animationName', {
          get: () => element.getAttribute('data-state') === 'closed' ? 'modal-fade-out' : 'modal-panel-in',
        });
      }
      return style;
    });
    const api = reader();
    view(api, false);
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    await selectPublishingPlugin('Local Plugin · 1.2.0 · exact-instance');
    const picker = screen.getByRole('dialog');
    await within(picker).findByText('Actual selected package');

    fireEvent.click(within(picker).getByRole('button', { name: 'settings.ghosts.detail.closeDialog' }));
    expect(picker.isConnected).toBe(true);
    expect(within(picker).getByText('Local Plugin')).toBeTruthy();
    expect(within(picker).getByText('Actual selected package')).toBeTruthy();
    expect(within(picker).queryByText(`${prefix}.loading`)).toBeNull();
    expect(within(picker).queryByText(`${prefix}.preparing`)).toBeNull();

    const end = new Event('animationend', { bubbles: true });
    Object.defineProperty(end, 'animationName', { value: 'modal-fade-out' });
    fireEvent(picker, end);
    await waitFor(() => expect(picker.isConnected).toBe(false));
    await waitFor(() => expect(api.discard).toHaveBeenCalledWith('chosen-snapshot'));
  });

  it('explains official GitHub publishing in management and the picker despite a submission grant', async () => {
    const api = reader();
    const official = { ...detail.plugin, publisherKind: 'official' as const };
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: official });
    vi.mocked(api.list).mockResolvedValue({ plugins: [official], nextCursor: null, queriedAt: at });
    view(api);
    await waitForManagement();
    expect(screen.getByText(`${prefix}.unavailable.officialGithubRequired`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    const picker = screen.getByRole('dialog');
    const option = within(picker).getByRole('button', { name: 'Local Plugin · 1.2.0 · exact-instance' });
    expect(await within(option).findByText(`${prefix}.unavailable.officialGithubRequired`)).toBeTruthy();
    expect(option).toHaveProperty('disabled', true);
    fireEvent.click(option);
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('explains GitHub publishing for an official plugin that is not installed on this computer', async () => {
    const api = reader();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin,
      publisherKind: 'official', localInstanceId: null, localVersion: null, localInstallation: { state: 'missing' } } });
    view(api);
    await waitForManagement();
    expect(screen.getByText(`${prefix}.unavailable.officialGithubRequired`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'pending', 'denied'] as const)(
    'explains an unavailable %s version before it can be selected', async state => {
      const api = reader();
      const plugin = { ...detail.plugin,
        market: { state: 'not_listed' as const, version: null, releaseId: null, reason: null },
        actions: { submitUpdate: state !== 'denied', viewMarket: false },
        latestSubmission: { ...detail.plugin.latestSubmission!,
          version: state === 'pending' ? '1.1.0' : '1.0.0',
          reviewStatus: state === 'cancelled' ? 'cancelled' as const : 'pending' as const } };
      vi.mocked(api.list).mockResolvedValue({ plugins: [plugin], nextCursor: null, queriedAt: at });
      const local = { id: 'exact-instance', name: 'Local Plugin', version: '1.0.0' } as GhostPluginListItem;
      view(api, false, {}, [local]);
      fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
      const picker = screen.getByRole('dialog');
      const option = within(picker).getByRole('button', { name: 'Local Plugin · 1.0.0 · exact-instance' });
      const reason = state === 'denied' ? `${prefix}.permissionDenied`
        : `${prefix}.errors.${state === 'pending' ? 'PLUGIN_PENDING_RELEASE_EXISTS' : 'VERSION_ALREADY_SUBMITTED'}`;
      expect(await within(option).findByText(reason)).toBeTruthy();
      expect(option).toHaveProperty('disabled', true);
      fireEvent.click(option);
      expect(api.prepare).not.toHaveBeenCalled();
      expect(api.submit).not.toHaveBeenCalled();
      expect(within(picker).queryByRole('button', { name: `${prefix}.submitVersion 1.0.0` })).toBeNull();
    },
  );

  it('keeps an older-version preflight blocker outside the scrollable package summary', async () => {
    const api = reader();
    const local = { id: 'exact-instance', name: 'Local Plugin', version: '0.9.0' } as GhostPluginListItem;
    const prepared = packagePreview(local.id, local.version);
    prepared.preflight!.actions.canSubmit = false;
    prepared.preflight!.blockers = [{ code: 'VERSION_ALREADY_SUBMITTED', message: 'This earlier version was already submitted' }];
    vi.mocked(api.prepare).mockResolvedValue(prepared);
    view(api, false, {}, [local]);
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    await selectPublishingPlugin('Local Plugin · 0.9.0 · exact-instance');
    const picker = screen.getByRole('dialog');
    const reason = await within(picker).findByText(`${prefix}.errors.VERSION_ALREADY_SUBMITTED`);
    expect(within(picker).queryByText('This earlier version was already submitted')).toBeNull();
    const summary = within(picker).getByRole('region', { name: `${prefix}.publishingVersion 0.9.0` });
    expect(summary.contains(reason)).toBe(false);
    expect(reason.getAttribute('role')).toBe('status');
    expect(within(picker).queryByRole('button', { name: `${prefix}.submitVersion 0.9.0` })).toBeNull();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('keeps choices unavailable when reading all submission pages fails', async () => {
    const api = reader();
    vi.mocked(api.list).mockImplementation(async options => {
      if (options?.cursor) throw new Error('Next page unavailable');
      return { plugins: [], nextCursor: 'unread-page', queriedAt: at };
    });
    const local = { id: 'exact-instance', name: 'Local Plugin', version: '1.0.0' } as GhostPluginListItem;
    view(api, false, {}, [local]);
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    const picker = screen.getByRole('dialog');
    expect(await within(picker).findByRole('alert')).toHaveProperty('textContent', `${prefix}.loadFailed`);
    const option = within(picker).getByRole('button', { name: 'Local Plugin · 1.0.0 · exact-instance' });
    expect(option).toHaveProperty('disabled', true);
    fireEvent.click(option);
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('explains a reserved community plugin ID and checks again without submitting', async () => {
    const api = reader();
    vi.mocked(api.list).mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: at });
    const local = {
      id: 'exact-instance',
      ghostId: 'cindy-test',
      name: 'Local Plugin',
      version: '1.0.0',
    } as GhostPluginListItem;
    const prepared = packagePreview(local.id, local.version);
    prepared.preflight!.actions.canSubmit = false;
    prepared.preflight!.blockers = [{ code: 'PLUGIN_GHOST_ID_RESERVED', message: 'Reserved' }];
    vi.mocked(api.prepare).mockResolvedValue(prepared);
    view(api, false, {}, [local]);

    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    const picker = screen.getByRole('dialog');
    await selectPublishingPlugin('Local Plugin · 1.0.0 · cindy-test');
    expect(await within(picker).findByText(`${prefix}.errors.PLUGIN_GHOST_ID_RESERVED`)).toBeTruthy();
    expect(within(picker).queryByText(`${prefix}.confirmPublic`)).toBeNull();
    expect(within(picker).queryByRole('button', { name: `${prefix}.submitVersion 1.0.0` })).toBeNull();

    fireEvent.click(within(picker).getByRole('button', { name: `${prefix}.refreshSummary` }));
    await waitFor(() => expect(api.prepare).toHaveBeenCalledTimes(2));
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('discards a snapshot that arrives after closing and reopening the same selection', async () => {
    const api = reader();
    vi.mocked(api.list).mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: at });
    const local = { id: 'exact-instance', name: 'Local Plugin', version: '1.0.0' } as GhostPluginListItem;
    let finish!: (value: Awaited<ReturnType<PluginContributionsApi['prepare']>>) => void;
    const old = new Promise<Awaited<ReturnType<PluginContributionsApi['prepare']>>>(resolve => { finish = resolve; });
    const current = { ...packagePreview(local.id), preparedId: 'current-package', description: 'Current package preview' };
    vi.mocked(api.prepare).mockReturnValueOnce(old).mockResolvedValue(current);
    view(api, false, {}, [local]);
    const choose = async () => {
      fireEvent.click(await screen.findByRole('button', { name: `${prefix}.goPublish` }));
      await selectPublishingPlugin('Local Plugin · 1.0.0 · exact-instance');
    };
    await choose();
    await waitFor(() => expect(api.prepare).toHaveBeenCalledTimes(1));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'settings.ghosts.detail.closeDialog' }));
    await choose();
    await screen.findByText('Current package preview');
    await act(async () => { finish({ ...current, preparedId: 'abandoned-package', description: 'Abandoned package preview' }); });
    expect(screen.queryByText('Abandoned package preview')).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(api.discard).toHaveBeenCalledWith('abandoned-package');
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('keeps a reopened dialog when an earlier submission finishes', async () => {
    const api = reader();
    vi.mocked(api.list).mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: at });
    const local = { id: 'exact-instance', name: 'Local Plugin', version: '1.0.0' } as GhostPluginListItem;
    const prepared = packagePreview(local.id);
    vi.mocked(api.prepare).mockResolvedValue(prepared);
    let finish!: (submitted: boolean) => void;
    const submit = vi.fn<(id: string, options?: PluginSubmitOptions) => Promise<boolean>>().mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
    view(api, false, {}, [local], submit);
    const choose = async () => {
      fireEvent.click(await screen.findByRole('button', { name: `${prefix}.goPublish` }));
      await selectPublishingPlugin('Local Plugin · 1.0.0 · exact-instance');
      return within(screen.getByRole('dialog')).findByRole('button', { name: `${prefix}.submitVersion 1.0.0` });
    };
    fireEvent.click(await choose());
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'settings.ghosts.detail.closeDialog' }));
    await choose();
    await act(async () => { finish(true); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(submit.mock.calls[0][1]?.isCurrent?.()).toBe(false);
  });

  it.each([
    { installed: 0, expected: 'noLocalPlugins', absent: 'noPublishablePlugins' },
    { installed: 3, expected: 'noPublishablePlugins', absent: 'noLocalPlugins' },
  ])(
    'distinguishes an empty publishing selection with $installed installed plugins',
    async ({ installed, expected, absent }) => {
      const api = reader();
      const open = vi.fn();
      view(api, false, {}, [], open, installed);
      fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
      const picker = screen.getByRole('dialog');
      expect(within(picker).getByText(`${prefix}.${expected}`)).toBeTruthy();
      expect(within(picker).queryByText(`${prefix}.${absent}`)).toBeNull();
      expect(within(picker).getAllByRole('button')).toHaveLength(1);
      expect(open).not.toHaveBeenCalled();
      expect(api.prepare).not.toHaveBeenCalled();
      expect(api.submit).not.toHaveBeenCalled();
    },
  );

  it('closes the local selection on an owner change without opening an old installation', async () => {
    const api = reader();
    const cache: MyPluginsPageCache = {};
    const open = vi.fn();
    const localPlugins = [
      { id: 'private-A', name: 'Owner A', version: '1' } as GhostPluginListItem,
    ];
    const element = () => (
      <MemoryRouter initialEntries={['/plugins?myPlugins=1']}>
        <MyPluginsPage
          reader={api}
          cache={cache}
          localPlugins={localPlugins}
          installedPluginCount={localPlugins.length}
          onSubmitUpdate={vi.fn()}
          onViewLocal={vi.fn()}
        />
      </MemoryRouter>
    );
    const rendered = render(element());
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    auth.owner = 'B';
    auth.generation++;
    rendered.rerender(element());
    expect(screen.queryByRole('dialog')).toBeNull();
    auth.owner = 'A';
    auth.generation++;
    rendered.rerender(element());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps an available old market version separate from the latest rejected version', async () => {
    const api = reader();
    view(api);
    await waitForManagement();
    const rail = await findVersionRail();
    expect(within(rail).getAllByText('1.0.0')).toHaveLength(2);
    expect(await within(rail).findByText('1.2.0')).toBeTruthy();
    expect(within(rail).queryByRole('button', { name: /review\.pending/ })).toBeNull();
    const rejected = screen.getByRole('article', { name: '2.0.0' });
    expect(within(rejected).getByText(`${prefix}.review.rejected`)).toBeTruthy();
    expect(within(rejected).getByText(`${prefix}.rejectionReason`)).toBeTruthy();
    expect(within(rejected).getByText('Full reason, line one Full reason, line two')).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${prefix}.viewMarket` })).toBeNull();
    expect(screen.queryByRole('button', { name: `${prefix}.openLocal` })).toBeNull();
    expect(await screen.findByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeTruthy();
    expect(within(rail).getByRole('button', { name: /^2\.0\.0/ }).getAttribute('aria-current')).toBe('true');
    const older = await selectVersion('1.0.0', `${prefix}.event.disabled`);
    const technical = openVersionRecord(older, `${prefix}.technicalDetails`);
    for (const event of ['submitted', 'approved', 'disabled']) {
      expect(within(technical).getByText(`${prefix}.event.${event}`)).toBeTruthy();
    }
  });

  it('rechecks Main association before enabling submission after installation replacement', async () => {
    const api = reader();
    const element = (revision: string) => <MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[{ id: 'exact-instance', name: 'Local Plugin', version: '1.2.0' } as GhostPluginListItem]} installedPluginCount={1} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()}
        installedRevision={revision} />
    </MemoryRouter>;
    const rendered = render(element('original-approved-package'));
    await waitFor(() => expect(screen.getByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toHaveProperty('disabled', false));
    let finish!: (value: MyPluginDetailView) => void;
    vi.mocked(api.detail).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const reads = vi.mocked(api.detail).mock.calls.length;
    vi.mocked(api.prepare).mockClear();
    rendered.rerender(element('replacement-package'));
    expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })?.hasAttribute('disabled') ?? true).toBe(true);
    await waitFor(() => expect(vi.mocked(api.detail).mock.calls.length).toBeGreaterThan(reads));
    await act(async () => { finish({ ...detail, plugin: { ...detail.plugin, localInstanceId: null, localVersion: null, localInstallation: { state: 'missing' } } }); });
    expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })?.hasAttribute('disabled') ?? true).toBe(true);
    expect(within(await findVersionRail()).getByText(`${prefix}.localState.missing`)).toBeTruthy();
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it.each(['unchanged', 'replacement', 'other-owner'] as const)(
    'does not enable submission from offline cached management data (%s)', async scenario => {
      const api = reader(); vi.mocked(api.detail).mockRejectedValue(new Error('Offline'));
      const cache: MyPluginsPageCache = { ownerKey: JSON.stringify(['owner-A', 1, 'member-A', 'cloud']),
        detail, installationRevision: 'approved-installation' };
      if (scenario === 'other-owner') { auth.owner = 'B'; auth.generation++; }
      render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
        <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={cache}
          onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} installedRevision={scenario === 'replacement' ? 'replaced' : 'approved-installation'}
          />
      </MemoryRouter>);
      await waitFor(() => expect(api.detail).toHaveBeenCalled());
      expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })?.hasAttribute('disabled') ?? true).toBe(true);
      expect(Boolean(screen.queryByRole('heading', { name: 'My Plugin' }))).toBe(scenario !== 'other-owner');
      expect(api.prepare).not.toHaveBeenCalled();
    },
  );

  it.each(['approved-installation', 'replacement'])('only opens the matching cached installation after a failed refresh (%s)', async revision => {
    const api = reader();
    vi.mocked(api.detail).mockRejectedValue(new Error('Offline'));
    const onViewPlugin = vi.fn();
    const cache: MyPluginsPageCache = { ownerKey: JSON.stringify(['owner-A', 1, 'member-A', 'cloud']),
      detail, installationRevision: 'approved-installation' };
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={1} cache={cache} installedRevision={revision}
        onSubmitUpdate={vi.fn()} onViewPlugin={onViewPlugin} onViewLocal={vi.fn()} />
    </MemoryRouter>);
    await waitFor(() => expect(api.detail).toHaveBeenCalled());
    const current = revision === 'approved-installation';
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.${current ? 'viewPlugin' : 'previewMarket'}` }));
    expect(onViewPlugin).toHaveBeenCalledWith('plugin-1', current ? 'exact-instance' : undefined);
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it('refreshes the current installation generation when the plugin is installed elsewhere', async () => {
    const api = reader();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin, localInstanceId: null, localVersion: null, localInstallation: { state: 'missing' } } });
    const element = (revision: string) => <MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}}
        onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} installedRevision={revision} />
    </MemoryRouter>;
    const rendered = render(element('not-installed'));
    await waitForManagement();
    vi.mocked(api.detail).mockResolvedValue(detail);
    rendered.rerender(element('new-approved-installation'));
    expect(await within(await findVersionRail()).findByText('1.2.0')).toBeTruthy();
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it('refreshes a confirmed submission in place without replacing the management page', async () => {
    const api = reader();
    const cache: MyPluginsPageCache = {};
    const tree = (revision: number) => (
      <MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
        <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={1} cache={cache}
          onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} submissionRevision={revision} />
      </MemoryRouter>
    );
    const rendered = render(tree(0));
    await waitForManagement();
    const heading = screen.getByRole('heading', { name: 'My Plugin' });
    const reads = vi.mocked(api.detail).mock.calls.length;
    const pending = { ...detail.plugin.latestSubmission!, releaseId: 'confirmed-submission',
      version: '2.1.0', reviewStatus: 'pending' as const, reviewedAt: null, reason: null };
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin, latestSubmission: pending } });
    vi.mocked(api.releases).mockResolvedValue({ releases: [pending], nextCursor: null, queriedAt: at });
    rendered.rerender(tree(1));
    await waitFor(() => expect(vi.mocked(api.detail).mock.calls.length).toBeGreaterThan(reads));
    await screen.findByRole('article', { name: '2.1.0' });
    expect(screen.getByRole('heading', { name: 'My Plugin' })).toBe(heading);
    const rail = await findVersionRail();
    expect(within(rail).getByRole('button', { name: /^1\.0\.0.*review\.published/ })).toBeTruthy();
    expect(within(rail).getByText('1.2.0')).toBeTruthy();
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('retains this account snapshot after a failed foreground read and labels it as cached', async () => {
    const api = reader();
    view(api);
    await waitForManagement();
    const rail = await findVersionRail();
    vi.mocked(api.detail).mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      screen.getByRole('button', { name: `${prefix}.refreshDetail` }).click();
    });
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain(`${prefix}.cachedResult`),
    );
    expect(within(rail).getByRole('button', { name: /^1\.0\.0.*review\.published/ })).toBeTruthy();
  });
  it('selects an exact historical version with its own notes, decision and timestamps', async () => {
    const api = reader();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, history: [] });
    const historic: ContributionReleaseView = {
      ...detail.plugin.latestSubmission!,
      releaseId: 'old-release',
      version: '1.0.0',
      submissionId: 'old-submission',
      sha256: 'b'.repeat(64),
      reviewStatus: 'approved',
      approvedAt: '2026-10-11T09:00:00.000Z',
      submittedAt: '2026-10-10T08:00:00.000Z',
      reviewedAt: '2026-10-11T09:00:00.000Z',
      reason: null,
      content: null,
    };
    vi.mocked(api.releases).mockResolvedValue({
      releases: [detail.plugin.latestSubmission!, historic],
      nextCursor: null,
      queriedAt: at,
    });
    vi.mocked(api.submission).mockResolvedValue({
      ...historic,
      content: {
        name: 'Old plugin content',
        description: 'Old description',
        permissions: [],
        iconUrl: null,
        manifestView: { releaseNotes: 'First released functionality' },
      },
    });
    view(api);
    await waitForManagement();
    const rail = await findVersionRail();
    expect(within(rail).getByRole('button', { name: /^2\.0\.0/ }).getAttribute('aria-current')).toBe('true');
    expect(api.submission).not.toHaveBeenCalled();
    const olderVersion = await within(rail).findByRole('button', { name: /^1\.0\.0.*review\.published/ });
    const version = await selectVersion('1.0.0');
    expect(await within(version).findByText('First released functionality')).toBeTruthy();
    const introduction = openVersionRecord(version, 'settings.ghosts.detail.readmeTitle');
    expect(within(introduction).getByText('Old description')).toBeTruthy();
    expect(api.submission).toHaveBeenCalledWith('plugin-1', 'old-submission');
    expect(
      within(version).getByTitle(new Date(historic.submittedAt!).toLocaleString('en')),
    ).toBeTruthy();
    expect(
      within(version).getByTitle(new Date(historic.approvedAt!).toLocaleString('en')),
    ).toBeTruthy();
    expect(within(version).queryByText('New version changes')).toBeNull();
    expect(olderVersion.getAttribute('aria-current')).toBe('true');
    expect(within(await selectVersion('2.0.0')).getByText('New version changes')).toBeTruthy();
  });

  it('refreshes the selected decision without letting cached package content restore an old result', async () => {
    const api = reader();
    const pending = {
      ...detail.plugin.latestSubmission!,
      content: null,
      reviewStatus: 'pending' as const,
      reviewedAt: null,
      reason: null,
    };
    vi.mocked(api.detail).mockResolvedValue({
      ...detail,
      plugin: { ...detail.plugin, latestSubmission: pending },
    });
    vi.mocked(api.releases).mockResolvedValue({
      releases: [pending],
      nextCursor: null,
      queriedAt: at,
    });
    vi.mocked(api.submission).mockResolvedValue({
      ...pending,
      content: detail.plugin.latestSubmission!.content,
    });
    view(api);
    await waitForManagement();
    await screen.findByText('New version changes');
    const approved = {
      ...pending,
      reviewStatus: 'approved' as const,
      approvedAt: at,
      reviewedAt: '2026-10-16T09:00:00.000Z',
    };
    const newAt = '2026-10-16T10:00:00.000Z';
    vi.mocked(api.detail).mockResolvedValue({
      ...detail,
      queriedAt: newAt,
      plugin: { ...detail.plugin, latestSubmission: approved },
    });
    vi.mocked(api.releases).mockResolvedValue({
      releases: [approved],
      nextCursor: null,
      queriedAt: newAt,
    });
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.refreshDetail` }));
    expect(await within(screen.getByRole('article', { name: pending.version })).findByText(`${prefix}.review.approved`)).toBeTruthy();
    expect(screen.queryByText(`${prefix}.review.pending`)).toBeNull();
    expect(screen.getByText('New version changes')).toBeTruthy();
    expect(api.releases).toHaveBeenLastCalledWith('plugin-1', undefined);
  });

  it('advances both cursors with one control while merging the exact listed release', async () => {
    const api = reader();
    vi.mocked(api.detail).mockImplementation(async (_id, cursor) => ({
      ...detail,
      nextCursor: cursor ? null : 'older-history',
    }));
    vi.mocked(api.releases).mockResolvedValue({
      releases: [detail.plugin.latestSubmission!],
      nextCursor: 'older',
      queriedAt: at,
    });
    view(api);
    await waitForManagement();
    const rail = await findVersionRail();
    const more = await within(rail).findByRole('button', { name: `${prefix}.loadMore` });
    await selectVersion('1.0.0', `${prefix}.review.published`);
    vi.mocked(api.releases).mockResolvedValue({
      releases: [
        detail.plugin.latestSubmission!,
        {
          ...detail.plugin.latestSubmission!,
          releaseId: 'old-release',
          version: '1.0.0',
          submissionId: 'older',
          reviewStatus: 'approved',
        },
      ],
      nextCursor: null,
      queriedAt: at,
    });
    fireEvent.click(more);
    await waitFor(() => expect(api.detail).toHaveBeenCalledWith('plugin-1', 'older-history'));
    const versionCall = vi.mocked(api.releases).mock.calls.findIndex(([, cursor]) => cursor === 'older');
    const historyCall = vi.mocked(api.detail).mock.calls.findIndex(([, cursor]) => cursor === 'older-history');
    expect(versionCall).toBeGreaterThanOrEqual(0);
    expect(vi.mocked(api.releases).mock.invocationCallOrder[versionCall]).toBeLessThan(
      vi.mocked(api.detail).mock.invocationCallOrder[historyCall],
    );
    expect(within(rail).getByRole('button', { name: /^1\.0\.0/ }).getAttribute('aria-current')).toBe('true');
    expect(within(rail).getAllByRole('button', { name: /^2\.0\.0/ })).toHaveLength(1);
  });

  it('drops a late version page after the owner generation changes', async () => {
    const api = reader();
    let finish!: (value: Awaited<ReturnType<PluginContributionsApi['releases']>>) => void;
    vi.mocked(api.releases).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const cache: MyPluginsPageCache = {};
    const tree = () => (
      <MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
        <MyPluginsPage
          reader={api}
          cache={cache}
          localPlugins={[]}
          installedPluginCount={0}
          onSubmitUpdate={vi.fn()}
          onViewLocal={vi.fn()}
        />
      </MemoryRouter>
    );
    const mounted = render(tree());
    await screen.findByText('New version changes');
    auth.owner = 'B';
    auth.generation++;
    vi.mocked(api.releases).mockResolvedValue({ releases: [], nextCursor: null, queriedAt: at });
    mounted.rerender(tree());
    await waitFor(() => expect(api.releases).toHaveBeenCalledTimes(2));
    await act(async () =>
      finish({
        releases: [{ ...detail.plugin.latestSubmission!, version: 'SECRET-OLD-OWNER' }],
        nextCursor: null,
        queriedAt: at,
      }),
    );
    expect(screen.queryByText('SECRET-OLD-OWNER')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });
  it.each(['approved', 'rejected'] as const)(
    'shows the actual %s decision instead of a historical submitted outcome',
    async (reviewStatus) => {
      const api = reader();
      vi.mocked(api.list).mockResolvedValue({
        plugins: [
          {
            ...detail.plugin,
            latestSubmission: { ...detail.plugin.latestSubmission!, reviewStatus },
          },
        ],
        nextCursor: null,
        queriedAt: at,
      });
      view(api, false);
      const row = (await screen.findByText('My Plugin', { exact: true })).closest('button')!;
      expect(within(row).getByText(`${prefix}.review.${reviewStatus}`)).toBeTruthy();
      expect(within(row).getByText(/^2\.0\.0(?: ·|$)/)).toBeTruthy();
      expect(screen.queryByText('Finished upload')).toBeNull();
      expect(screen.queryByText(`${prefix}.outcome.submitted_for_review`)).toBeNull();
      expect(screen.queryByText(`${prefix}.review.published`)).toBeNull();
    },
  );
  it.each(['loaded', 'pending'] as const)(
    'clears %s submission snapshots and their loading state across owners',
    async (state) => {
      const api = reader();
      const ownDetail = structuredClone(detail);
      ownDetail.history = [{ ...ownDetail.history[0], releaseId: ownDetail.plugin.latestSubmission!.releaseId,
        version: ownDetail.plugin.latestSubmission!.version, submissionId: 'same-submission-id' }];
      vi.mocked(api.detail).mockResolvedValue(ownDetail);
      const snapshot = (name: string) => ({
        ...ownDetail.plugin.latestSubmission!,
        submissionId: 'same-submission-id',
        content: { name, description: '', iconUrl: null, permissions: [], manifestView: {} },
      });
      let finishOld!: (value: ReturnType<typeof snapshot>) => void;
      const old = new Promise<ReturnType<typeof snapshot>>((resolve) => {
        finishOld = resolve;
      });
      vi.mocked(api.submission).mockReturnValueOnce(old);
      const cache: MyPluginsPageCache = {};
      const tree = () => (
        <MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
          <MyPluginsPage
            localPlugins={[]}
            installedPluginCount={0}
            reader={api}
            cache={cache}
            onSubmitUpdate={vi.fn()}

            onViewLocal={vi.fn()}
          />
        </MemoryRouter>
      );
      const rendered = render(tree());
      await waitForManagement();
      const oldTechnical = openVersionRecord(await screen.findByRole('article', { name: '2.0.0' }), `${prefix}.technicalDetails`);
      expect(api.submission).not.toHaveBeenCalled();
      openVersionRecord(oldTechnical, `${prefix}.submittedContent`);
      await waitFor(() => expect(api.submission).toHaveBeenCalledTimes(1));
      if (state === 'loaded') {
        await act(async () => {
          finishOld(snapshot('OldOwnerSnapshot'));
        });
        await screen.findByText('OldOwnerSnapshot');
      }
      auth.owner = 'B';
      auth.generation++;
      vi.mocked(api.detail).mockResolvedValue({
        ...ownDetail,
        plugin: {
          ...ownDetail.plugin,
          name: 'Current Owner Plugin',
          latestSubmission: {
            ...ownDetail.plugin.latestSubmission!,
            reason: 'Current owner reason',
          },
        },
      });
      vi.mocked(api.submission).mockResolvedValueOnce(snapshot('CurrentOwnerSnapshot'));
      rendered.rerender(tree());
      await screen.findByText('Current Owner Plugin');
      await waitForManagement();
      const newTechnical = openVersionRecord(await screen.findByRole('article', { name: '2.0.0' }), `${prefix}.technicalDetails`);
      expect(screen.queryByText('OldOwnerSnapshot')).toBeNull();
      expect(JSON.stringify(cache)).not.toContain('Full reason, line one');
      openVersionRecord(newTechnical, `${prefix}.submittedContent`);
      await screen.findByText('CurrentOwnerSnapshot');
      expect(api.submission).toHaveBeenCalledTimes(2);
      if (state === 'pending') {
        await act(async () => {
          finishOld(snapshot('OldOwnerSnapshot'));
        });
        expect(screen.queryByText('OldOwnerSnapshot')).toBeNull();
      }
    },
  );
});


describe('lists hidden behind a detail', () => {
  const team1 = { id: 'team-1', ghostId: 'meeting-notes', name: 'Meeting Notes', myRole: 'creator', status: 'active',
    currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' },
    latestRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' }, pendingRelease: null };
  const teamDetail = { ...team1, namespace: 'acme', description: '', disabledByAdmin: false, latestReviewEvent: null,
    visibilityAudience: { type: 'all' }, visibilityAudienceMembers: [] };
  let listPlugins: ReturnType<typeof vi.fn>;
  let plugin: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    listPlugins = vi.fn(async () => ({ nextCursor: null, plugins: [team1] }));
    plugin = vi.fn(async () => teamDetail);
    Object.assign(window.electronAPI, { pluginAuthor: { listPlugins, plugin, maintainers: vi.fn(async () => []),
      releases: vi.fn(async () => ({ nextCursor: null, releases: [] })) } });
    auth.membershipKind = 'org';
  });
  afterEach(() => {
    auth.membershipKind = 'personal';
    reviews.updates = [];
    reviews.teamChangeToken = null;
    publishing.publishedSignal = 0;
    Object.assign(window, { electronAPI: undefined });
  });
  const page = (api: PluginContributionsApi, entry: string) => <StrictMode><MemoryRouter initialEntries={[entry]}>
    <MyPluginsPage localPlugins={[]} installedPluginCount={0} reader={api} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
  </MemoryRouter></StrictMode>;
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const publicResult = (key: string) => {
    reviews.updates = [{ pluginId: 'plugin-1', key, status: 'approved', unread: true } as PluginReviewUpdate];
  };
  const back = () => fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));

  it('does not read the public list behind a team detail opened directly and reads it once on return', async () => {
    const api = reader();
    const { rerender } = render(page(api, '/plugins?myPlugins=1&teamPlugin=team-1'));
    await waitFor(() => expect(plugin).toHaveBeenCalled());
    await settle();
    expect(api.list).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new Event('focus')); });
    publicResult('k1');
    rerender(page(api, '/plugins?myPlugins=1&teamPlugin=team-1'));
    await settle();
    expect(api.list).not.toHaveBeenCalled();
    expect(listPlugins).not.toHaveBeenCalled();
    back();
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(listPlugins).toHaveBeenCalledTimes(1));
    await settle();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(listPlugins).toHaveBeenCalledTimes(1);
  });

  it('reads a list hidden behind a detail on return only when something moved meanwhile', async () => {
    const api = reader();
    const entry = '/plugins?myPlugins=1';
    const { rerender } = render(page(api, entry));
    await waitFor(() => expect(api.list).toHaveBeenCalled());
    await waitFor(() => expect(listPlugins).toHaveBeenCalled());
    await settle();
    const teamGroup = () => screen.getByRole('region', { name: 'settings.ghosts.page.origin.organization' });
    let publicReads = vi.mocked(api.list).mock.calls.length;
    let teamReads = listPlugins.mock.calls.length;

    fireEvent.click(within(teamGroup()).getByText('Meeting Notes'));
    await waitFor(() => expect(plugin).toHaveBeenCalled());
    await settle();
    expect(vi.mocked(api.list).mock.calls.length).toBe(publicReads);
    expect(listPlugins.mock.calls.length).toBe(teamReads);
    back();
    await waitFor(() => expect(listPlugins.mock.calls.length).toBe(teamReads + 1));
    await settle();
    expect(vi.mocked(api.list).mock.calls.length).toBe(publicReads);
    expect(listPlugins.mock.calls.length).toBe(teamReads + 1);

    fireEvent.click(within(teamGroup()).getByText('Meeting Notes'));
    await waitFor(() => expect(screen.getByRole('button', { name: `${prefix}.backToPublish` })).toBeTruthy());
    publicResult('k2');
    rerender(page(api, entry));
    await settle();
    expect(vi.mocked(api.list).mock.calls.length).toBe(publicReads);
    back();
    await waitFor(() => expect(vi.mocked(api.list).mock.calls.length).toBe(publicReads + 1));
    await settle();
    expect(vi.mocked(api.list).mock.calls.length).toBe(publicReads + 1);

    teamReads = listPlugins.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /My Plugin/ }));
    await waitFor(() => expect(api.detail).toHaveBeenCalled());
    await settle();
    back();
    await waitFor(() => expect(teamGroup()).toBeTruthy());
    await settle();
    expect(listPlugins.mock.calls.length).toBe(teamReads);

    fireEvent.click(screen.getByRole('button', { name: /My Plugin/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: `${prefix}.backToPublish` })).toBeTruthy());
    publishing.publishedSignal = 1;
    rerender(page(api, entry));
    reviews.teamChangeToken = '["t",2]';
    rerender(page(api, entry));
    await settle();
    expect(listPlugins.mock.calls.length).toBe(teamReads);
    publicReads = vi.mocked(api.list).mock.calls.length;
    back();
    await waitFor(() => expect(listPlugins.mock.calls.length).toBe(teamReads + 1));
    await settle();
    expect(listPlugins.mock.calls.length).toBe(teamReads + 1);
  });
});

describe('team list reads, recovery and scrolling', () => {
  const team1 = { id: 'team-1', ghostId: 'meeting-notes', name: 'Meeting Notes', myRole: 'creator', status: 'active',
    currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' },
    latestRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' }, pendingRelease: null };
  const team2 = { ...team1, id: 'team-2', ghostId: 'ticket-router', name: 'Ticket Router' };
  const teamDetail = { ...team1, namespace: 'acme', description: '', disabledByAdmin: false, latestReviewEvent: null,
    visibilityAudience: { type: 'all' }, visibilityAudienceMembers: [] };
  const local = [{ id: 'local-1', ghostId: 'meeting-notes', name: 'Meeting Notes', version: '1.0.0' } as GhostPluginListItem];
  const teamPublishing = { orgName: 'Acme', plugins: local, onStart: vi.fn(async () => true) };
  let listPlugins: ReturnType<typeof vi.fn>;
  let hidden: ((value: boolean) => void) | null;
  beforeEach(() => {
    hidden = null;
    listPlugins = vi.fn(async () => ({ nextCursor: null, plugins: [team1] }));
    Object.assign(window, { electronAPI: {
      pluginAuthor: { listPlugins, plugin: vi.fn(async () => teamDetail), maintainers: vi.fn(async () => []),
        releases: vi.fn(async () => ({ nextCursor: null, releases: [] })) },
      onWindowHiddenChange: (callback: (value: boolean) => void) => { hidden = callback; return () => { hidden = null; }; },
    } });
    auth.membershipKind = 'org';
  });
  afterEach(() => {
    auth.membershipKind = 'personal';
    auth.owner = 'A';
    Object.assign(window, { electronAPI: undefined });
  });
  const page = (api: PluginContributionsApi) => <StrictMode><MemoryRouter initialEntries={['/plugins?myPlugins=1']}>
    <MyPluginsPage localPlugins={[]} installedPluginCount={0} reader={api} cache={{}} onSubmitUpdate={vi.fn()}
      onViewLocal={vi.fn()} teamPublishing={teamPublishing} />
  </MemoryRouter></StrictMode>;
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const teamGroup = () => screen.getByRole('region', { name: 'settings.ghosts.page.origin.organization' });
  const deferred = () => {
    let settleWith!: { resolve: (value: unknown) => void; reject: (error: Error) => void };
    const promise = new Promise((resolve, reject) => { settleWith = { resolve, reject }; });
    return { promise, ...settleWith };
  };

  it('keeps the team list while re-reading, replaces it once read and keeps it when the read fails', async () => {
    render(page(reader()));
    expect(await within(teamGroup()).findByText('Meeting Notes')).toBeTruthy();
    await settle();
    const before = listPlugins.mock.calls.length;
    const next = deferred();
    listPlugins.mockImplementationOnce(() => next.promise);
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.refreshList` }));
    await waitFor(() => expect(listPlugins).toHaveBeenCalledTimes(before + 1));
    expect(within(teamGroup()).getByText('Meeting Notes')).toBeTruthy();
    expect(within(teamGroup()).queryByText(`${prefix}.loading`)).toBeNull();
    await act(async () => next.resolve({ nextCursor: null, plugins: [team1, team2] }));
    expect(await within(teamGroup()).findByText('Ticket Router')).toBeTruthy();
    expect(within(teamGroup()).getAllByText('Meeting Notes')).toHaveLength(1);
    listPlugins.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline'));
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.refreshList` }));
    expect(await within(teamGroup()).findByRole('alert')).toBeTruthy();
    expect(within(teamGroup()).getByText('Meeting Notes')).toBeTruthy();
    expect(within(teamGroup()).getByText('Ticket Router')).toBeTruthy();
  });

  it('keeps the publish dialog marks while the team list is re-read', async () => {
    render(page(reader()));
    expect(await within(teamGroup()).findByText('Meeting Notes')).toBeTruthy();
    await settle();
    const before = listPlugins.mock.calls.length;
    listPlugins.mockImplementationOnce(() => new Promise(() => undefined));
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.refreshList` }));
    await waitFor(() => expect(listPlugins).toHaveBeenCalledTimes(before + 1));
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishPlugin` }));
    const option = within(screen.getByRole('dialog')).getByRole('button', { name: 'Meeting Notes · 1.0.0 · local-1' });
    expect(option).toHaveProperty('disabled', true);
  });

  it('does not show the previous account team list after switching accounts', async () => {
    const view = render(page(reader()));
    expect(await within(teamGroup()).findByText('Meeting Notes')).toBeTruthy();
    listPlugins.mockImplementation(() => new Promise(() => undefined));
    auth.owner = 'B';
    view.rerender(page(reader()));
    await settle();
    expect(screen.queryByText('Meeting Notes')).toBeNull();
  });

  it('reads a failed team list again once when the page recovers, and not while the window is hidden', async () => {
    listPlugins.mockRejectedValue(new Error('[NETWORK_UNREACHABLE] offline'));
    render(page(reader()));
    expect(await within(teamGroup()).findByRole('alert')).toBeTruthy();
    await settle();
    const failedReads = listPlugins.mock.calls.length;
    act(() => hidden?.(true));
    act(() => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(listPlugins.mock.calls.length).toBe(failedReads);
    act(() => hidden?.(false));
    await waitFor(() => expect(listPlugins.mock.calls.length).toBe(failedReads + 1));
    await settle();
    expect(listPlugins.mock.calls.length).toBe(failedReads + 1);
    expect(await within(teamGroup()).findByRole('alert')).toBeTruthy();
    listPlugins.mockResolvedValue({ nextCursor: null, plugins: [team1] });
    act(() => {
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(await within(teamGroup()).findByText('Meeting Notes')).toBeTruthy();
    await settle();
    expect(listPlugins.mock.calls.length).toBe(failedReads + 2);
    act(() => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(listPlugins.mock.calls.length).toBe(failedReads + 2);
  });

  it('opens the team detail at the top and returns the list to where it was', async () => {
    render(page(reader()));
    expect(await within(teamGroup()).findByText('Meeting Notes')).toBeTruthy();
    await settle();
    const list = screen.getByRole('main');
    fireEvent.scroll(list, { target: { scrollTop: 640 } });
    const before = listPlugins.mock.calls.length;
    listPlugins.mockImplementationOnce(() => new Promise(() => undefined));
    fireEvent.click(within(teamGroup()).getByText('Meeting Notes'));
    const detail = await screen.findByTestId('team-detail-scroll');
    expect(detail.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));
    await waitFor(() => expect(listPlugins).toHaveBeenCalledTimes(before + 1));
    expect(within(teamGroup()).getByText('Meeting Notes')).toBeTruthy();
    expect(screen.getByRole('main').scrollTop).toBe(640);
  });
});

describe('cancelling a version review', () => {
  it.each(['cancelled', 'approved'] as const)('reports %s above the history without closing a paginated record', async status => {
    const api = reader();
    let current: ContributionReleaseView = { ...detail.plugin.latestSubmission!, reviewStatus: 'pending', canCancelReview: true, reason: null };
    const older: ContributionReleaseView = { ...current, releaseId: 'older', version: '0.9.0', submissionId: 'older-submission',
      reviewStatus: 'approved', canCancelReview: false };
    vi.mocked(api.detail).mockImplementation(async () => ({ ...detail, plugin: { ...detail.plugin, latestSubmission: current } }));
    vi.mocked(api.releases).mockImplementation(async (_, cursor) => cursor
      ? { releases: [older], nextCursor: null, queriedAt: at }
      : { releases: [current], nextCursor: 'old-page', queriedAt: at });
    vi.mocked(api.cancelReview).mockImplementation(async () => {
      current = { ...current, reviewStatus: status, canCancelReview: false };
      return current;
    });
    view(api);
    const rail = await findVersionRail();
    const more = await within(rail).findByRole('button', { name: `${prefix}.loadMore` });
    await waitFor(() => expect(more).toHaveProperty('disabled', false));
    fireEvent.click(more);
    const record = await selectVersion(older.version);
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.cancelReview` }));
    await waitFor(() => expect(screen.queryByRole('button', { name: `${prefix}.cancelReview` })).toBeNull());
    expect(screen.getByRole('article', { name: older.version })).toBe(record);
    const message = screen.getByText(`${prefix}.${status === 'cancelled' ? 'cancelReviewCompleted' : 'cancelReviewAlreadyFinal'} ${current.version}`);
    expect(message.getAttribute('role')).toBe('status');
    expect(message.compareDocumentPosition(rail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(['cancelled', 'approved'] as const)('shows the actual %s outcome and sends the displayed revision only', async status => {
    const api = reader();
    const pending = { ...detail.plugin.latestSubmission!, reviewStatus: 'pending' as const, canCancelReview: true, };
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin, latestSubmission: pending } });
    vi.mocked(api.releases).mockResolvedValue({ releases: [pending], nextCursor: null, queriedAt: at });
    vi.mocked(api.submission).mockResolvedValue(pending);
    vi.mocked(api.cancelReview).mockResolvedValue({ ...pending, reviewStatus: status, canCancelReview: false, cancelledAt: status === 'cancelled' ? at : null, approvedAt: status === 'approved' ? at : null });
    view(api);
    await waitForManagement();
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.cancelReview` }));
    await waitFor(() => expect(api.cancelReview).toHaveBeenCalledExactlyOnceWith('plugin-1', { releaseId: pending.releaseId, sha256: pending.sha256, revision: pending.revision }));
    expect(await screen.findByText(`${prefix}.${status === 'cancelled' ? 'cancelReviewCompleted' : 'cancelReviewAlreadyFinal'} ${pending.version}`)).toBeTruthy();
    expect(confirmation.confirm).toHaveBeenCalledWith(expect.objectContaining({ description: `${prefix}.cancelReviewDescription ${pending.version}` }));
  });
});

describe('review result indicators in My Plugins', () => {
  const result = (): PluginReviewUpdate => ({ pluginId: 'plugin-1', key: 'exact-review', releaseId: 'new-release',
    version: '2.0.0', sha256: 'a'.repeat(64), revision: at, status: 'rejected', decidedAt: at, unread: true });
  it('shows an unread dot on the plugin row without acknowledging the list', async () => {
    reviews.updates = [result()];
    view(reader(), false);
    expect(await screen.findByRole('img', { name: `${prefix}.unreadReview` })).toBeTruthy();
    expect(reviews.markRead).not.toHaveBeenCalled();
  });
  it('acknowledges only the exact decision displayed in the version result', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    reviews.updates = [result()];
    view(reader());
    await waitForManagement();
    expect((await findVersionRail()).closest('details')).toBeNull();
    await waitFor(() => expect(reviews.markRead).toHaveBeenCalledWith('plugin-1', 'exact-review'));
    const count = reviews.markRead.mock.calls.length;
    await act(async () => {});
    expect(reviews.markRead.mock.calls.length).toBe(count);
  });
  it('does not clear an older unread decision when viewing a newer pending version; opens its exact paginated version', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    reviews.updates = [{ ...result(), releaseId: 'older', sha256: 'b'.repeat(64), version: '1.0.0', status: 'approved' }];
    const api = reader();
    const pending = { ...detail.plugin.latestSubmission!, reviewStatus: 'pending' as const, reviewedAt: null };
    const older = { ...detail.plugin.latestSubmission!, releaseId: 'older', sha256: 'b'.repeat(64), version: '1.0.0',
      reviewStatus: 'approved' as const, reason: null, submissionId: 'older-submission' };
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin, latestSubmission: pending } });
    vi.mocked(api.releases).mockImplementation(async (_id, cursor) => cursor
      ? { releases: [older], nextCursor: null, queriedAt: at }
      : { releases: [pending], nextCursor: 'older-page', queriedAt: at });
    view(api);
    await waitForManagement();
    const link = await screen.findByRole('button', { name: `${prefix}.viewReviewResult 1.0.0` });
    expect(reviews.markRead).not.toHaveBeenCalled();
    await waitFor(() => expect((link as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(link);
    await waitFor(() => expect(reviews.markRead).toHaveBeenCalledWith('plugin-1', 'exact-review'));
    expect(api.releases).toHaveBeenCalledWith('plugin-1', 'older-page');
    const rail = await findVersionRail();
    expect(within(rail).getByText('1.2.0')).toBeTruthy();
    expect(within(rail).getByRole('button', { name: /^2\.0\.0.*review\.pending/ })).toBeTruthy();
    expect(within(rail).getByRole('button', { name: /^1\.0\.0.*review\.approved/ }).getAttribute('aria-current')).toBe('true');
  });
});


describe('installation state and published content', () => {
  const publicDetail = (releaseId = 'old-release'): PluginMarketDetail => ({
    pluginId: 'plugin-1', ghostId: 'plugin', name: 'Public name', description: 'Published purpose',
    author: null, scope: 'public', organizationId: null, defaultInstall: false,
    releaseId, version: '1.0.0', publishedAt: at, icon: null, installState: 'not-installed',
    enabled: null, sourceType: 'server', sourceMarketName: null,
    downloadStatistics: { requestCount: '2000', last7DaysRequestCount: '35' },
    usageStatistics: { usageCount: '9000', usageCountLast7Days: '27', asOf: at },
    manifest: { schemaVersion: 2, id: 'plugin', name: 'Public name', version: '1.0.0', kind: 'chip',
      entry: 'main.js', description: 'Published purpose', releaseNotes: 'Published changes' },
  });
  it('keeps public notes when expanding a historical approval without a submission snapshot', async () => {
    const api = reader();
    const release: ContributionReleaseView = { ...detail.plugin.latestSubmission!, releaseId: 'prior-release',
      version: '0.9.0', submissionId: null, reviewStatus: 'approved', reason: null, content: null };
    vi.mocked(api.releases).mockResolvedValue({ releases: [release], nextCursor: null, queriedAt: at });
    const readPublished = vi.fn().mockResolvedValue({ ...publicDetail(),
      updates: [{ version: '0.9.0', publishedAt: at, releaseNotes: 'Previous public changes' }] });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={readPublished} />
    </MemoryRouter>);
    fireEvent.click(await screen.findByText('Previous public changes'));
    expect(within(await screen.findByRole('article', { name: '0.9.0' })).getByText('Previous public changes')).toBeTruthy();
    expect(screen.queryByText('Published changes', { selector: 'p' })).toBeNull();
  });
  it.each(['missing', 'unavailable', undefined] as const)(
    'reports %s local state without offering installation', async state => {
      const api = reader();
      vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin,
        localInstanceId: null, localVersion: null, localInstallation: state ? { state } : undefined } });
      render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
        <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
      </MemoryRouter>);
      await waitForManagement();
      expect(await within(await findVersionRail()).findByText(`${prefix}.localState.${state ?? 'unavailable'}`)).toBeTruthy();
      expect(screen.queryByRole('button', { name: `${prefix}.installPublished` })).toBeNull();
      expect(screen.queryByRole('button', { name: `${prefix}.submitVersion 1.2.0` })).toBeNull();
      expect(api.prepare).not.toHaveBeenCalled();
    },
  );
  it.each(['exact', 'different-release', 'failed'] as const)(
    'keeps the published version fact while handling %s published content', async result => {
      const api = reader();
      const readPublished = result === 'failed' ? vi.fn().mockRejectedValue(new Error('Unavailable'))
        : vi.fn().mockResolvedValue(publicDetail(result === 'exact' ? 'old-release' : 'newer-release'));
      render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
        <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} onReadPublished={readPublished} />
      </MemoryRouter>);
      await waitForManagement();
      const banner = document.querySelector<HTMLElement>('[data-v5-detail-header]')!;
      expect(within(banner).getByText(`${prefix}.listedVersion`)).toBeTruthy();
      expect(within(banner).queryByRole('switch')).toBeNull();
      const latest = within(await findVersionRail()).getByRole('button', { name: /^2\.0\.0/ });
      if (latest.getAttribute('aria-expanded') === 'false') fireEvent.click(latest);
      expect(within(screen.getByRole('article', { name: '2.0.0' })).getByText('New version changes')).toBeTruthy();
      const published = await selectVersion('1.0.0', `${prefix}.review.published`);
      if (result === 'exact') {
        expect(await within(published).findByText('Published changes')).toBeTruthy();
        expect(within(openVersionRecord(published, 'settings.ghosts.detail.readmeTitle')).getByText('Published purpose')).toBeTruthy();
        expect(screen.queryByRole('group', { name: /^settings\.ghosts\.usage\./ })).toBeNull();
        expect(screen.queryByText(/heroWeeklyUsage/)).toBeNull();
        expect(await screen.findByRole('button', { name: 'sharing.title' })).toBeTruthy();
      } else {
        expect(await within(published).findByText(`${prefix}.publishedContentUnavailable`)).toBeTruthy();
        expect(within(published).queryByText('Published changes')).toBeNull();
        expect(screen.queryByRole('group', { name: /^settings\.ghosts\.usage\./ })).toBeNull();
      }
      expect(within(published).queryByText('New version changes')).toBeNull();
      expect(within(await selectVersion('2.0.0')).getByText('New version changes')).toBeTruthy();
    },
  );
  it('keeps sharing, author stats and reviews usable while market details load and after they fail', async () => {
    const api = reader();
    let fail!: (error: Error) => void;
    const readPublished = vi.fn(() => new Promise<PluginMarketDetail>((_, reject) => { fail = reject; }));
    const market = window.electronAPI.pluginMarket;
    const days = Array.from({ length: 14 }, (_, i) => ({
      date: `2026-10-${String(i + 1).padStart(2, '0')}`, counts: { installs: 1, updates: 0, uninstalls: 0 },
    }));
    vi.mocked(market.authorUsage).mockResolvedValue({ schemaVersion: 2, timeZone: 'UTC', asOf: at, days });
    Object.assign(market, { reviews: vi.fn().mockResolvedValue({
      items: [{ id: 'review', stars: 4, version: '1.0.0', text: 'Great update', updatedAt: at }],
      summary: { count: 1, average: 4 }, nextCursor: null,
    }) });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={readPublished} />
    </MemoryRouter>);
    await waitFor(() => expect(readPublished).toHaveBeenCalled());
    const share = await screen.findByRole('button', { name: 'sharing.title' });
    const stats = await screen.findByRole('button', { name: /contribution\.installs/ });
    expect(stats.textContent).toContain('7');
    await screen.findByText('Great update');
    fireEvent.click(screen.getByText(`${prefix}.currentRatings`));
    await act(async () => { fail(new Error('Unavailable')); });
    expect(screen.getAllByText(`${prefix}.publishedContentUnavailable`).length).toBeGreaterThan(0);
    expect(screen.queryByText(`${prefix}.updatedOn`)).toBeNull();
    expect(screen.getByRole('button', { name: 'sharing.title' })).toBe(share);
    expect(screen.getByRole('button', { name: /contribution\.installs/ })).toBe(stats);
    expect(screen.getByText('Great update')).toBeTruthy();
    expect(market.authorUsage).toHaveBeenCalledExactlyOnceWith('plugin-1');
    expect(market.reviews).toHaveBeenCalledTimes(1);
  });

  it('keeps author shortcuts private when market viewing is not allowed', async () => {
    const api = reader();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin,
      actions: { ...detail.plugin.actions, viewMarket: false } } });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    await waitForManagement();
    expect(screen.queryByRole('button', { name: 'sharing.title' })).toBeNull();
    expect(window.electronAPI.pluginMarket.authorUsage).not.toHaveBeenCalled();
    expect(window.electronAPI.pluginMarket.reviewTarget).not.toHaveBeenCalled();
  });

  it.each(['missing', 'zero'] as const)('hides %s shared counters and only shows the author series', async state => {
    const api = reader(), value = publicDetail();
    value.downloadStatistics = state === 'zero' ? { requestCount: '0' } : undefined;
    value.usageStatistics = state === 'zero' ? { usageCount: '0', asOf: at } : undefined;
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(value)} />
    </MemoryRouter>);
    await screen.findByRole('button', { name: 'sharing.title' });
    expect(screen.queryByRole('group', { name: /^settings\.ghosts\.usage\./ })).toBeNull();
    expect(screen.queryByText(/heroWeeklyUsage/)).toBeNull();
    expect(window.electronAPI.pluginMarket.authorUsage).toHaveBeenCalledWith('plugin-1');
    expect(screen.queryByText(`${prefix}.installs`)).toBeNull();
    expect(await screen.findByText(`${prefix}.invite`)).toBeTruthy();
  });

  it('hides disabled metrics without a missing-data warning and keeps the remaining trend selected', async () => {
    const api = reader();
    const days = Array.from({ length: 14 }, (_, i) => ({
      date: `2026-10-${String(i + 1).padStart(2, '0')}`,
      counts: { installs: 3, updates: 0, uninstalls: null },
    }));
    const read = vi.mocked(window.electronAPI.pluginMarket.authorUsage)
      .mockResolvedValueOnce({ schemaVersion: 2, timeZone: 'UTC', asOf: at, metrics: ['installs', 'updates'], days })
      .mockResolvedValue({ schemaVersion: 2, timeZone: 'UTC', asOf: at, metrics: ['updates'],
        days: days.map(day => ({ ...day, counts: { installs: null, updates: 0, uninstalls: null } })) });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    const overview = (await screen.findByText(`${prefix}.installs`)).closest('.plugin-author-overview') as HTMLElement;
    const stats = within(overview);
    expect(stats.queryByText(`${prefix}.uninstalls`)).toBeNull();
    expect(stats.getByLabelText('2026-10-14 · 3')).toBeTruthy();
    expect(stats.queryByText(`${prefix}.missingDays`)).toBeNull();
    vi.mocked(api.detail).mockResolvedValue({ ...detail, queriedAt: '2026-10-16T00:00:00Z' });
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.refreshDetail` }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(stats.queryByText(`${prefix}.installs`)).toBeNull());
    expect(stats.queryByText(`${prefix}.installSources`)).toBeNull();
    expect(stats.getByRole('button', { name: /contribution\.updates/ }).getAttribute('aria-pressed')).toBe('true');
    expect(stats.getByText(`${prefix}.noOperations`)).toBeTruthy();
    expect(stats.queryByText(`${prefix}.missingDays`)).toBeNull();
    expect(stats.getByText(`${prefix}.feedback`)).toBeTruthy();
  });

  it('keeps reviews accessible when a legacy server lacks author statistics after retry', async () => {
    const read = vi.mocked(window.electronAPI.pluginMarket.authorUsage).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(null);
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={reader()} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    expect(await screen.findByText(`${prefix}.statsUnavailable`)).toBeTruthy();
    expect(screen.queryByText(`${prefix}.installs`)).toBeNull();
    fireEvent.click(screen.getByText('settings.ghosts.remote.retry'));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(`${prefix}.trend`)).toBeNull());
    expect(screen.queryByText(`${prefix}.statsUnavailable`)).toBeNull();
    expect(screen.getByText(`${prefix}.feedback`).closest('.plugin-author-overview')?.childElementCount).toBe(1);
  });

  it('leaves a gap only in the damaged metric and keeps real zeroes and other totals visible', async () => {
    const days = Array.from({ length: 14 }, (_, i) => ({
      date: `2026-10-${String(i + 1).padStart(2, '0')}`,
      counts: { installs: 2, updates: i === 10 ? 'invalid' : 1, uninstalls: 0 },
    }));
    vi.mocked(window.electronAPI.pluginMarket.authorUsage).mockResolvedValue(parsePluginAuthorUsage({
      schemaVersion: 2, timeZone: 'UTC', asOf: '2026-10-15T00:00:00.000Z', days,
    }));
    view(reader());
    const installs = await screen.findByRole('button', { name: /contribution\.installs/ });
    const updates = screen.getByRole('button', { name: /contribution\.updates/ });
    expect(installs.textContent).toContain('14');
    expect(updates.textContent).toContain('—');
    expect(screen.getByRole('button', { name: /contribution\.uninstalls/ }).textContent).toContain('0');
    expect(screen.getByLabelText('2026-10-11 · 2')).toBeTruthy();
    fireEvent.click(updates);
    expect(screen.getByLabelText('2026-10-10 · 1')).toBeTruthy();
    expect(screen.getByLabelText('2026-10-11 · —')).toBeTruthy();
    expect(screen.getByLabelText('2026-10-12 · 1')).toBeTruthy();
    expect(updates.closest('section')?.querySelectorAll('svg g line')).toHaveLength(4);
    expect(screen.queryByText(`${prefix}.weekChange`)).toBeNull();
    fireEvent.click(installs);
    expect(screen.getByLabelText('2026-10-11 · 2')).toBeTruthy();
    expect(screen.queryByText(`${prefix}.missingDays`)).toBeNull();
  });

  it.each([0, null])('distinguishes %s installs from missing figures and leaves the other metrics usable', async installs => {
    const days = Array.from({ length: 14 }, (_, i) => ({
      date: `2026-10-${String(i + 1).padStart(2, '0')}`,
      counts: { installs, updates: 1, uninstalls: 0 },
    }));
    vi.mocked(window.electronAPI.pluginMarket.authorUsage).mockResolvedValue({ schemaVersion: 2, timeZone: 'UTC', asOf: at, days });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={reader()} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    const button = await screen.findByRole('button', { name: /contribution\.installs/ });
    expect(button.textContent).toContain(installs === null ? '—' : '0');
    expect(screen.getByText(`${prefix}.${installs === null ? 'statsUnavailable' : 'noOperations'}`)).toBeTruthy();
    expect(screen.queryByText(`${prefix}.daily`)).toBeNull();
    expect(screen.queryByText(`${prefix}.installSources`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /contribution\.updates/ }));
    expect(screen.getByLabelText('2026-10-14 · 1')).toBeTruthy();
  });

  it('fits reviews in public order to the trend, remeasures on resize and keeps the full list independent', async () => {
    const days = Array.from({ length: 7 }, (_, i) => ({
      date: `2026-10-1${i}`, counts: { installs: 1, updates: 0, uninstalls: 0 },
    }));
    vi.mocked(window.electronAPI.pluginMarket.authorUsage).mockResolvedValue({ schemaVersion: 2, timeZone: 'UTC', asOf: at, days });
    let trendHeight = 240;
    let resize = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(element: Element) {
        if (element.matches('.plugin-author-overview > section:first-child')) resize = this.callback;
      }
      disconnect() {}
    });
    const getRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('.plugin-author-overview > section:first-child')) return new DOMRect(0, 0, 400, trendHeight);
      if (this.matches('.plugin-author-reviews')) return new DOMRect(420, 40, 300, 400);
      if (this.matches('.plugin-author-reviews p')) return new DOMRect(420, 0, 300, 40);
      if (this.matches('.plugin-author-reviews > div')) {
        const index = Array.from(this.parentElement!.children).indexOf(this);
        return new DOMRect(420, 40 + index * 100, 300, 100);
      }
      return getRect.call(this);
    });
    const items = ['Works offline', '', 'Please add shortcuts', 'Easy to set up'].map((text, i) => ({
      id: String(i), version: '1.0.0', stars: 4, text, updatedAt: at, isMine: i === 1,
    }));
    Object.assign(window.electronAPI.pluginMarket, { reviews: vi.fn().mockResolvedValue({
      items, summary: { count: items.length, average: 4 }, nextCursor: null,
    }) });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={reader()} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: /settings\.ghosts\.reviews\.all.*4/ });
    const ratings = () => screen.getAllByRole('img', { name: 'settings.ghosts.reviews.stars' });
    expect(ratings()).toHaveLength(2);
    expect(screen.getByText('Works offline')).toBeTruthy();
    expect(document.querySelector('.plugin-author-reviews > div:nth-child(2)')?.contains(screen.getByText('settings.ghosts.reviews.mine'))).toBe(true);
    expect(screen.queryByText('Please add shortcuts')).toBeNull();
    expect(screen.queryByText('Easy to set up')).toBeNull();
    trendHeight = 340;
    act(() => resize());
    expect(ratings()).toHaveLength(3);
    expect(screen.getByText('Please add shortcuts')).toBeTruthy();
    expect(screen.queryByText('Easy to set up')).toBeNull();
    fireEvent.click(toggle);
    expect(ratings()).toHaveLength(4);
    expect(screen.getByText('Easy to set up')).toBeTruthy();
    const reviewList = () => screen.getByText('Works offline').closest('.plugin-author-reviews')!;
    reviewList().scrollTop = 120;
    trendHeight = 140;
    fireEvent.click(toggle);
    expect(reviewList().scrollTop).toBe(0);
    expect(ratings()).toHaveLength(1);
    const first = screen.getByText('Works offline');
    first.style.lineHeight = '20px';
    trendHeight = 120;
    act(() => resize());
    const excerpt = screen.getByRole('button', { name: 'Works offline' });
    expect(within(excerpt).getByText('Works offline').style.webkitLineClamp).toBe('1');
    fireEvent.click(excerpt);
    expect(ratings()).toHaveLength(4);
    expect(screen.queryByRole('button', { name: 'Works offline' })).toBeNull();
    trendHeight = 40;
    fireEvent.click(toggle);
    expect(ratings()).toHaveLength(4);
    expect(screen.queryByRole('button', { name: /settings\.ghosts\.reviews\.all/ })).toBeNull();
  });

  it('only shows the last seven days and uses the previous week for comparison without refetching', async () => {
    const days = Array.from({ length: 14 }, (_, i) => ({
      date: `2026-10-${String(i + 1).padStart(2, '0')}`,
      counts: { installs: i < 7 ? 1 : 3, updates: 1, uninstalls: 0, views: i === 0 ? null : 10,
        sources: { home: i < 7 ? 0 : 2, browse: 0, search: 1, share: 0, proactive: 0, chat: 0 } },
    }));
    vi.mocked(window.electronAPI.pluginMarket.authorUsage).mockResolvedValue({ schemaVersion: 2, timeZone: 'UTC', asOf: at, days });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={reader()} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    const installs = await screen.findByRole('button', { name: /contribution\.installs/ });
    expect(screen.queryByRole('button', { name: /contribution\.views/ })).toBeNull();
    expect(screen.getByText(`${prefix}.trendPeriod`).closest('button')).toBeNull();
    expect(installs.textContent).toContain('21');
    expect(screen.getByText('+14')).toBeTruthy();
    const reads = vi.mocked(window.electronAPI.pluginMarket.authorUsage).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: /contribution\.updates/ }));
    expect(screen.queryByLabelText('2026-10-07 · 1')).toBeNull();
    expect(screen.getByLabelText('2026-10-08 · 1')).toBeTruthy();
    expect(screen.getByLabelText('2026-10-14 · 1')).toBeTruthy();
    expect(screen.queryByText(`${prefix}.daily`)).toBeNull();
    expect(screen.queryByText(`${prefix}.installSources`)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /contribution\.uninstalls/ }));
    expect(screen.queryByText(`${prefix}.daily`)).toBeNull();
    expect(screen.queryByText(`${prefix}.installSources`)).toBeNull();
    fireEvent.click(installs);
    expect(screen.queryByText(`${prefix}.daily`)).toBeNull();
    expect(screen.queryByText(`${prefix}.installSources`)).toBeNull();
    expect(screen.getByLabelText('2026-10-14 · 3')).toBeTruthy();
    expect(installs.textContent).toContain('21');
    expect(window.electronAPI.pluginMarket.authorUsage).toHaveBeenCalledTimes(reads);
  });

  it('marks my public review in place only after its page loads without requesting a private review', async () => {
    const mine = { id: 'mine', version: '0.9.0', stars: 5, text: 'My public review', updatedAt: at, isMine: true };
    const other = { id: 'other', version: '1.0.0', stars: 1, text: 'Missing shortcuts', updatedAt: at };
    const summary = { count: 2, average: 3 };
    const market = window.electronAPI.pluginMarket;
    vi.mocked(market.reviewTarget).mockResolvedValue({ pluginId: 'plugin-1', serverRoot: 'https://example.test',
      ownerKey: 'test', installedVersion: null, canReadOwnReview: true });
    Object.assign(market, {
      myReview: vi.fn().mockResolvedValue({ review: mine }),
      reviews: vi.fn().mockResolvedValueOnce({ items: [other], summary, nextCursor: 'more' })
        .mockResolvedValue({ items: [mine], summary, nextCursor: null }),
    });
    view(reader());
    expect(await screen.findByText('Missing shortcuts')).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.reviews.mine')).toBeNull();
    expect(market.reviews).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /settings\.ghosts\.reviews\.all.*2/ }));
    fireEvent.click(screen.getByText(`${prefix}.loadMore`));
    const label = await screen.findByText('settings.ghosts.reviews.mine');
    const list = document.querySelector('.plugin-author-reviews')!;
    expect(list.children).toHaveLength(2);
    expect(list.firstElementChild?.contains(screen.getByText('Missing shortcuts'))).toBe(true);
    expect(list.lastElementChild?.contains(label)).toBe(true);
    expect(list.lastElementChild?.contains(screen.getByText('My public review'))).toBe(true);
    for (const filter of ['currentRatings', 'lowRatings']) {
      fireEvent.click(screen.getByText(`${prefix}.${filter}`));
      expect(screen.queryByText('settings.ghosts.reviews.mine')).toBeNull();
      expect(screen.getByText('Missing shortcuts')).toBeTruthy();
    }
    expect(market.reviews).toHaveBeenCalledTimes(2);
    expect(market.myReview).not.toHaveBeenCalled();
    expect(market.reviews).toHaveBeenLastCalledWith(expect.objectContaining({ pluginId: 'plugin-1' }), 'more', false);
  });

  it.each(['pending', 'rejected'] as const)('does not read or insert my %s review when the plugin is installed', async status => {
    const mine = { id: 'mine', version: '1.0.0', stars: 2, text: 'My private note', updatedAt: at, textModerationStatus: status };
    const market = window.electronAPI.pluginMarket;
    vi.mocked(market.reviewTarget).mockResolvedValue({ pluginId: 'plugin-1', serverRoot: 'https://example.test',
      ownerKey: 'test', installedVersion: '1.0.0', canReadOwnReview: true });
    const summary = { count: 2, average: 3, distribution: { 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 } };
    Object.assign(market, {
      myReview: vi.fn().mockResolvedValue({ review: mine }),
      reviews: vi.fn().mockResolvedValueOnce({ items: [{ id: 'high', version: '1.0.0', stars: 5, text: 'Great', updatedAt: at }], summary, nextCursor: 'older' })
        .mockResolvedValue({ items: [{ id: 'low', version: '1.0.0', stars: 1, text: 'Public feedback', updatedAt: at }], summary, nextCursor: null }),
    });
    view(reader());
    expect(await screen.findByText('Great')).toBeTruthy();
    expect(market.myReview).not.toHaveBeenCalled();
    expect(screen.queryByText('My private note')).toBeNull();
    expect(screen.getByText('3.0')).toBeTruthy();
    expect(screen.getByRole('button', { name: /settings\.ghosts\.reviews\.all.*2/ })).toBeTruthy();
    fireEvent.click(screen.getByText(`${prefix}.lowRatings`));
    expect(await screen.findByText('Public feedback')).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.reviews.mine')).toBeNull();
    expect(market.myReview).not.toHaveBeenCalled();
  });

  it('restores a filtered preview found by manually paging before leaving publishing', async () => {
    const cache: MyPluginsPageCache = {};
    const api = reader();
    const reviews = vi.fn(async (_, cursor) => ({
      items: [{ id: cursor || 'first', text: cursor || 'First', version: '1.0.0', stars: cursor === 'Third rating' ? 1 : 4, updatedAt: at }],
      summary: { count: 3, average: 3, distribution: { 1: 1, 2: 0, 3: 0, 4: 2, 5: 0 } },
      nextCursor: !cursor ? 'Second rating' : cursor === 'Second rating' ? 'Third rating' : null,
    }));
    Object.assign(window.electronAPI.pluginMarket, { reviews });
    const first = view(api, true, cache);
    fireEvent.click(await screen.findByText(`${prefix}.lowRatings`));
    fireEvent.click(await screen.findByText(`${prefix}.loadMore`));
    await screen.findByText('Third rating');
    first.unmount();
    view(api, true, cache);
    expect(await screen.findByText('Third rating')).toBeTruthy();
  });

  it('restores expanded low ratings through the previously loaded page on return', async () => {
    const cache: MyPluginsPageCache = {};
    const api = reader();
    const reviews = vi.fn(async (_, cursor) => ({
      items: [{ id: cursor || 'first', text: cursor ? 'Second rating' : 'First rating', version: '1.0.0', stars: 1, updatedAt: at }],
      summary: { count: 2, average: 1, distribution: { 1: 2, 2: 0, 3: 0, 4: 0, 5: 0 } }, nextCursor: cursor ? null : 'more',
    }));
    Object.assign(window.electronAPI.pluginMarket, { reviews });
    const first = view(api, true, cache);
    fireEvent.click(await screen.findByText(`${prefix}.lowRatings`));
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.descriptionExpand' }));
    fireEvent.click(screen.getByText(`${prefix}.loadMore`));
    await screen.findByText('Second rating');
    first.unmount();
    view(api, true, cache);
    await screen.findByText('First rating');
    await screen.findByText('Second rating');
  });

  it('avoids paging when there are no low ratings and refreshes the filtered reviews', async () => {
    const api = reader();
    const reviews = vi.fn().mockResolvedValue({
      items: [{ id: 'high', version: '1.0.0', stars: 4, text: 'First', updatedAt: at }],
      summary: { count: 2, average: 4, distribution: { 1: 0, 2: 0, 3: 0, 4: 2, 5: 0 } }, nextCursor: 'older',
    });
    Object.assign(window.electronAPI.pluginMarket, { reviews });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    await screen.findByText('First');
    const calls = reviews.mock.calls.length;
    fireEvent.click(screen.getByText(`${prefix}.lowRatings`));
    expect(await screen.findByText(`${prefix}.noMatchingReviews`)).toBeTruthy();
    expect(reviews).toHaveBeenCalledTimes(calls);
    expect(screen.queryByText(`${prefix}.invite`)).toBeNull();
    reviews.mockResolvedValue({
      items: [{ id: 'low', version: '1.0.0', stars: 1, text: 'New review', updatedAt: at }],
      summary: { count: 3, average: 3, distribution: { 1: 1, 2: 0, 3: 0, 4: 2, 5: 0 } }, nextCursor: 'older',
    });
    vi.mocked(api.detail).mockResolvedValue({ ...detail, queriedAt: '2026-10-16T00:00:00Z' });
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.refreshDetail` }));
    expect(await screen.findByText('New review')).toBeTruthy();
    expect(screen.getByText(`${prefix}.lowRatings`).getAttribute('aria-pressed')).toBe('true');
  });

  it('finds low ratings beyond the first page and filters by the listed version', async () => {
    const review = (id: string, stars: number, version: string) => ({ id, version, stars, text: id, updatedAt: at });
    const summary = { count: 2, average: 3 };
    const reviews = vi.fn().mockResolvedValueOnce({ items: [review('previous', 4, '0.9.0')], summary, nextCursor: 'older' })
      .mockResolvedValue({ items: [review('current', 2, '1.0.0')], summary, nextCursor: null });
    Object.assign(window.electronAPI.pluginMarket, { reviews });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={reader()} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    await screen.findByText('previous');
    fireEvent.click(screen.getByText(`${prefix}.lowRatings`));
    expect(await screen.findByText('current')).toBeTruthy();
    expect(screen.queryByText('previous')).toBeNull();
    fireEvent.click(screen.getByText(`${prefix}.currentRatings`));
    expect(screen.getByText('current')).toBeTruthy();
    expect(screen.queryByText('previous')).toBeNull();
    fireEvent.click(screen.getByText(`${prefix}.allRatings`));
    expect(screen.getByText('previous')).toBeTruthy();
  });

  it('switches operations, keeps gaps distinct from zero and opens the reviewed release', async () => {
    const days = Array.from({ length: 14 }, (_, i) => ({
      date: `2026-10-${String(i + 1).padStart(2, '0')}`,
      counts: i === 7 ? null : { installs: 3, updates: 1, uninstalls: 0 },
    }));
    vi.mocked(window.electronAPI.pluginMarket.authorUsage).mockResolvedValue({ schemaVersion: 2, timeZone: 'UTC', asOf: at, days });
    Object.assign(window.electronAPI.pluginMarket, { reviews: vi.fn().mockResolvedValue({
      items: [{ id: 'r1', version: '1.0.0', stars: 4, text: 'Works offline', updatedAt: at }],
      summary: { count: 1, average: 4 }, nextCursor: null,
    }) });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={reader()} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()}
        onViewLocal={vi.fn()} onReadPublished={vi.fn().mockResolvedValue(publicDetail())} />
    </MemoryRouter>);
    const installs = await screen.findByRole('button', { name: /contribution\.installs/ });
    expect(installs.textContent).toContain('—');
    fireEvent.click(screen.getByRole('button', { name: /contribution\.updates/ }));
    expect(screen.getByLabelText('2026-10-14 · 1')).toBeTruthy();
    expect(screen.getByLabelText('2026-10-08 · —')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /contribution\.uninstalls/ }));
    expect(screen.getByLabelText('2026-10-08 · —')).toBeTruthy();
    expect(screen.getByLabelText('2026-10-09 · 0')).toBeTruthy();
    expect(await screen.findByText('Works offline')).toBeTruthy();
    fireEvent.click(screen.getByText(`${prefix}.viewChanges`));
    expect(await screen.findByRole('article', { name: '1.0.0' })).toBeTruthy();
  });
  it('does not read or display shared counters before the plugin is listed', async () => {
    const api = reader(), readPublished = vi.fn().mockResolvedValue(publicDetail());
    const latest = detail.plugin.latestSubmission!;
    vi.mocked(api.detail).mockResolvedValue({ ...detail, plugin: { ...detail.plugin,
      localInstallation: { state: 'missing' },
      latestSubmission: { ...latest, reviewStatus: 'pending', content: { ...latest.content!, manifestView: {} } },
      market: { state: 'not_listed', version: null, releaseId: null, reason: null } } });
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} onReadPublished={readPublished} />
    </MemoryRouter>);
    await waitForManagement();
    const pending = screen.getByRole('article', { name: latest.version });
    expect(within(pending).getByText(`${prefix}.noReleaseNotes`)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: `${prefix}.market.not_listed` })).toBeNull();
    expect(readPublished).not.toHaveBeenCalled();
    expect(window.electronAPI.pluginMarket.authorUsage).not.toHaveBeenCalled();
    expect(window.electronAPI.pluginMarket.reviewTarget).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'sharing.title' })).toBeNull();
    expect(screen.queryByRole('group', { name: /^settings\.ghosts\.usage\./ })).toBeNull();
  });
  it('keeps the same published content mounted during a refresh of that exact release', async () => {
    const api = reader(), readPublished = vi.fn().mockResolvedValue(publicDetail());
    render(<MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin-1']}>
      <MyPluginsPage reader={api} localPlugins={[]} installedPluginCount={0} cache={{}} onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} onReadPublished={readPublished} />
    </MemoryRouter>);
    const published = await selectVersion('1.0.0', `${prefix}.review.published`);
    const notes = await within(published).findByText('Published changes');
    const calls = readPublished.mock.calls.length;
    readPublished.mockImplementation(() => new Promise(() => {}));
    vi.mocked(api.detail).mockResolvedValue({ ...detail, queriedAt: '2026-10-16T00:00:00Z' });
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.refreshDetail` }));
    await waitFor(() => expect(readPublished.mock.calls.length).toBeGreaterThan(calls));
    expect(screen.getByText('Published changes')).toBe(notes);
    expect(notes.isConnected).toBe(true);
    expect(within(published).queryByText(`${prefix}.loading`)).toBeNull();
  });

  it('keeps the loaded icon URL when navigating into detail and back to the list with rotated signed URLs', async () => {
    const api = reader();
    const initialIconUrl = 'https://oss.example.test/my-plugin.png?sig=initial';
    const detailIconUrl = 'https://oss.example.test/my-plugin.png?sig=detail';
    const returnedIconUrl = 'https://oss.example.test/my-plugin.png?sig=returned';
    const freshAt = new Date().toISOString();
    let listCall = 0;
    vi.mocked(api.list).mockImplementation(async () => {
      listCall += 1;
      return {
        plugins: [{ ...detail.plugin, iconUrl: listCall === 1 ? initialIconUrl : returnedIconUrl }],
        nextCursor: null,
        queriedAt: freshAt,
      };
    });
    vi.mocked(api.detail).mockResolvedValue({
      ...detail,
      plugin: {
        ...detail.plugin,
        iconUrl: detailIconUrl,
        latestSubmission: {
          ...detail.plugin.latestSubmission!,
          content: { ...detail.plugin.latestSubmission!.content!, iconUrl: detailIconUrl },
        },
      },
      queriedAt: freshAt,
    });
    const { container } = render(
      <MemoryRouter initialEntries={['/plugins?myPlugins=1']}>
        <MyPluginsPage
          reader={api}
          localPlugins={[]}
          installedPluginCount={0}
          cache={{}}
          onSubmitUpdate={vi.fn()}
          onViewLocal={vi.fn()}
        />
      </MemoryRouter>,
    );

    const rowButton = await screen.findByRole('button', { name: /My Plugin/ });
    const listImg = rowButton.querySelector('img');
    expect(listImg?.getAttribute('src')).toBe(initialIconUrl);
    fireEvent.load(listImg!);

    fireEvent.click(rowButton);
    await waitForManagement();
    const detailImg = container.querySelector('.plugin-detail-identity-icon img');
    expect(detailImg?.getAttribute('src')).toBe(initialIconUrl);
    const introSection = openVersionRecord(screen.getByRole('article', { name: '2.0.0' }), 'settings.ghosts.detail.readmeTitle');
    const introImg = introSection.querySelector('img');
    expect(introImg?.getAttribute('src')).toBe(initialIconUrl);

    fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));
    await waitFor(() => expect(listCall).toBeGreaterThanOrEqual(2));
    const returnedRow = await screen.findByRole('button', { name: /My Plugin/ });
    const returnedImg = returnedRow.querySelector('img');
    expect(returnedImg?.getAttribute('src')).toBe(initialIconUrl);
    expect(returnedImg?.className).not.toContain('opacity-0');
  });

  it('reuses the newly loaded detail icon URL when returning to the list after a revision update', async () => {
    const api = reader();
    const v1IconUrl = 'https://oss.example.test/my-plugin-v1.png?sig=list-1';
    const v2DetailIconUrl = 'https://oss.example.test/my-plugin-v2.png?sig=detail-2';
    const v2ListIconUrl = 'https://oss.example.test/my-plugin-v2.png?sig=list-2';
    const freshAt = new Date().toISOString();
    const nextUpdatedAt = '2026-10-16T00:00:00.000Z';
    let listCall = 0;
    const v2Plugin = {
      ...detail.plugin,
      updatedAt: nextUpdatedAt,
      latestSubmission: {
        ...detail.plugin.latestSubmission!,
        releaseId: 'newer-release',
        version: '2.1.0',
      },
    };
    vi.mocked(api.list).mockImplementation(async () => {
      listCall += 1;
      return {
        plugins: [
          listCall === 1
            ? { ...detail.plugin, iconUrl: v1IconUrl }
            : { ...v2Plugin, iconUrl: v2ListIconUrl },
        ],
        nextCursor: null,
        queriedAt: freshAt,
      };
    });
    vi.mocked(api.detail).mockResolvedValue({
      ...detail,
      plugin: { ...v2Plugin, iconUrl: v2DetailIconUrl },
      queriedAt: freshAt,
    });
    render(
      <MemoryRouter initialEntries={['/plugins?myPlugins=1']}>
        <MyPluginsPage
          reader={api}
          localPlugins={[]}
          installedPluginCount={0}
          cache={{}}
          onSubmitUpdate={vi.fn()}
          onViewLocal={vi.fn()}
        />
      </MemoryRouter>,
    );

    const rowButton = await screen.findByRole('button', { name: /My Plugin/ });
    fireEvent.load(rowButton.querySelector('img')!);
    fireEvent.click(rowButton);
    await waitForManagement();

    fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));
    await waitFor(() => expect(listCall).toBeGreaterThanOrEqual(2));
    const returnedRow = await screen.findByRole('button', { name: /My Plugin/ });
    expect(returnedRow.querySelector('img')?.getAttribute('src')).toBe(v2DetailIconUrl);
  });

  it('does not resurrect an expired list icon URL via a fresher detail queriedAt', async () => {
    const api = reader();
    const expiredIconUrl = 'https://oss.example.test/my-plugin-expired.png?sig=old';
    const freshListIconUrl = 'https://oss.example.test/my-plugin-expired.png?sig=fresh';
    const expiredAt = new Date(Date.now() - 5 * 60_000).toISOString();
    const recentAt = new Date(Date.now() - 60_000).toISOString();
    let listCall = 0;
    vi.mocked(api.list).mockImplementation(async () => {
      listCall += 1;
      return {
        plugins: [
          { ...detail.plugin, iconUrl: listCall === 1 ? expiredIconUrl : freshListIconUrl },
        ],
        nextCursor: null,
        queriedAt: listCall === 1 ? expiredAt : new Date().toISOString(),
      };
    });
    vi.mocked(api.detail).mockResolvedValue({
      ...detail,
      plugin: { ...detail.plugin, iconUrl: expiredIconUrl },
      queriedAt: recentAt,
    });
    render(
      <MemoryRouter initialEntries={['/plugins?myPlugins=1']}>
        <MyPluginsPage
          reader={api}
          localPlugins={[]}
          installedPluginCount={0}
          cache={{}}
          onSubmitUpdate={vi.fn()}
          onViewLocal={vi.fn()}
        />
      </MemoryRouter>,
    );

    const rowButton = await screen.findByRole('button', { name: /My Plugin/ });
    fireEvent.load(rowButton.querySelector('img')!);
    fireEvent.click(rowButton);
    await waitForManagement();

    fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));
    await waitFor(() => expect(listCall).toBeGreaterThanOrEqual(2));
    const returnedRow = await screen.findByRole('button', { name: /My Plugin/ });
    expect(returnedRow.querySelector('img')?.getAttribute('src')).toBe(freshListIconUrl);
  });
});

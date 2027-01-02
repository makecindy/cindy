/** @vitest-environment jsdom */
import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { registerPluginContributionsIpc } from '../../../../main/plugin-contributions/registerIpc';
import type { ContributionReleaseView, PluginContributionsApi, PluginReviewUpdate } from '../../../../shared/pluginContributions';
import { MyPluginsPage } from '../MyPluginsPage';

const review = vi.hoisted(() => ({ updates: [] as PluginReviewUpdate[], markRead: vi.fn(), refresh: vi.fn() }));
vi.mock('@/contexts/PluginReviewUpdatesContext', () => ({ usePluginReviewUpdates: () => review }));
const host = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => Promise<unknown>>(),
  cancelReview: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: (event: unknown, raw: unknown) => Promise<unknown>) => host.handlers.set(name, handler) },
}));
vi.mock('../../../../main/appSessionState', () => ({
  activeOwnerScopeKey: () => 'synthetic:1',
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../../../main/security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../../../main/plugin-contributions/host', () => ({
  cancelPluginReview: host.cancelReview,
  setPluginAnonymity: vi.fn(),
  prepareContribution: vi.fn(),
  submitContribution: vi.fn(),
  contributionTransferStatus: vi.fn(),
  cancelContribution: vi.fn(),
  discardContribution: vi.fn(),
  listMyPlugins: vi.fn(),
  myPluginSubmission: vi.fn(),
  myPluginReleases: vi.fn(),
  myPluginDetail: vi.fn(),
  mapContributionError: (error: unknown) => { throw error; },
}));
vi.mock('../../../../main/plugin-contributions/reviewUpdates', () => ({ reviewUpdates: vi.fn(), markReviewRead: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'owner', dataOwnerGeneration: 1, user: { id: 'member', membershipKind: 'personal' }, mode: 'cloud' }),
}));
vi.mock('@/components/sidebar/AccountSwitcherDialog', () => ({ AccountSwitcherDialog: () => null }));
vi.mock('@/hooks/useSignInToCindy', () => ({ useSignInToCindy: () => vi.fn() }));
vi.mock('@/hooks/useMacFullscreen', () => ({ useMacFullscreen: () => ({ isMac: false }) }));

const prefix = 'settings.ghosts.contribution';
const at = '2026-10-16T00:00:00.000Z';
const pending: ContributionReleaseView = {
  releaseId: 'release', version: '1.1.0', sha256: 'a'.repeat(64), revision: at,
  reviewStatus: 'pending', revisionState: 'current', submissionId: 'submission',
  submittedAt: at, reviewedAt: null, approvedAt: null, cancelledAt: null,
  canCancelReview: true, reason: null, source: 'manual',
  content: { name: 'My Plugin', description: 'Description', iconUrl: null, permissions: [], manifestView: { releaseNotes: 'Complete version changes' } },
};

const frame = { parent: null };
const trustedEvent = { senderFrame: frame, sender: { mainFrame: frame, isDestroyed: () => false, on: vi.fn() } };
const scope = { assertCurrent: expect.any(Function) };

function view(options: { delist?: boolean; delistPending?: boolean; keepPendingRelease?: boolean; market?: 'disabled' | 'archived'; queriedAt?: string } = {}) {
  let current = (options.delist || options.delistPending) && !options.keepPendingRelease
    ? { ...pending, reviewStatus: 'approved' as const, canCancelReview: false, approvedAt: at }
    : pending;
  let requested = Boolean(options.delistPending);
  const localInstall = options.delistPending
    ? { state: 'installed' as const, instanceId: 'local-1', version: '1.2.0', origin: 'local' as const, enabled: true }
    : undefined;
  const plugin = () => ({
    ...(requested ? { delistRequest: { status: 'pending' as const } } : options.delist ? { listingRevision: 'a'.repeat(64) } : {}),
    pluginId: 'plugin', name: 'My Plugin', iconUrl: null, updatedAt: at,
    market: options.delist || options.delistPending
      ? { state: 'available' as const, name: 'Listed name', version: '1.0.0', releaseId: 'r0', reason: null }
      : { state: options.market ?? 'not_listed' as const, version: null, releaseId: null, reason: options.market ? '停止维护，现已归档' : null },
    latestSubmission: current, actions: { submitUpdate: true, viewMarket: false },
    localInstanceId: localInstall ? localInstall.instanceId : null,
    ...(localInstall ? { localInstallation: localInstall, localVersion: localInstall.version } : {}),
  });
  const api: PluginContributionsApi = {
    reviewUpdates: async () => [], markReviewRead: vi.fn(), delist: vi.fn(async () => {
      requested = true;
      return { status: 'pending' as const, eventId: '1', version: '1.0.0', submittedAt: at };
    }),
    prepare: vi.fn(), submit: vi.fn(), cancel: vi.fn(), discard: vi.fn(), status: vi.fn(),
    list: async () => ({ plugins: [plugin()], nextCursor: null, queriedAt: at }),
    setAnonymity: vi.fn(),
    detail: async () => ({ plugin: plugin(), history: options.market ? [{ eventId: 'archive', type: 'disabled', ...(options.market === 'archived' ? { pluginStatus: 'archived' as const } : {}), at, releaseId: null, version: null, submissionId: null, revision: null, reason: '归档处理原因' }] : [], nextCursor: null, queriedAt: options.queriedAt ?? at }),
    releases: async () => ({ releases: [current], nextCursor: null, queriedAt: at }),
    submission: async () => current,
    cancelReview: vi.fn(async (pluginId, release) => {
      const result = await host.handlers.get('plugin-contributions:cancel-review')!(trustedEvent, { pluginId, release });
      current = result as ContributionReleaseView;
      return current;
    }),
  };
  render(
    <StrictMode>
      <MemoryRouter initialEntries={['/plugins?myPlugins=1&contribution=plugin']}>
        <ConfirmDialogProvider>
          <MyPluginsPage reader={api}
            localPlugins={localInstall ? [{ id: localInstall.instanceId, name: 'My Plugin', version: localInstall.version } as never] : []}
            installedPluginCount={localInstall ? 1 : 0} cache={{}}
            onSubmitUpdate={vi.fn()} onViewLocal={vi.fn()} />
        </ConfirmDialogProvider>
      </MemoryRouter>
    </StrictMode>,
  );
  return api;
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  registerPluginContributionsIpc();
});
beforeEach(() => { host.cancelReview.mockReset(); review.updates = []; review.markRead.mockReset().mockResolvedValue(undefined); review.refresh.mockReset().mockResolvedValue(undefined); vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible'); });
afterEach(() => vi.restoreAllMocks());
afterEach(cleanup);

describe('review cancellation through the real confirmation and IPC validation', () => {
  it('only offers delisting when the server supplies an owner-bound listing revision', async () => {
    const api = view({ delist: true });
    const trigger = await screen.findByRole('button', { name: `${prefix}.delist.more` });
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: `${prefix}.delist.action` }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Listed name · 1.0.0');
    expect(dialog.textContent).not.toContain('My Plugin');
    const submit = within(dialog).getByRole('button', { name: `${prefix}.delist.confirm` }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('combobox', { name: `${prefix}.delist.reason` }));
    fireEvent.click(await screen.findByRole('option', { name: `${prefix}.delist.other` }));
    const input = within(dialog).getByRole('textbox');
    fireEvent.change(input, { target: { value: '   ' } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '  不再维护  ' } });
    fireEvent.click(submit);
    expect(api.delist).toHaveBeenCalledWith({ pluginId: 'plugin', reason: '不再维护',
      expectedListingRevision: 'a'.repeat(64), idempotencyKey: expect.any(String) });
    await screen.findByText(`${prefix}.delist.reviewing`);
    expect(screen.queryByRole('button', { name: `${prefix}.delist.more` })).toBeNull();
  });

  it('retains a draft during foreground refresh but prevents submitting until the same listing is verified', async () => {
    const api = view({ delist: true });
    fireEvent.keyDown(await screen.findByRole('button', { name: `${prefix}.delist.more` }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: `${prefix}.delist.action` }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByRole('combobox', { name: `${prefix}.delist.reason` }));
    fireEvent.click(await screen.findByRole('option', { name: `${prefix}.delist.other` }));
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: '保留这段说明' } });
    const submit = dialog.getByRole('button', { name: `${prefix}.delist.confirm` }) as HTMLButtonElement;
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const detail = api.detail;
    const refresh = vi.spyOn(api, 'detail').mockImplementationOnce(async (...args) => {
      await wait;
      return detail(...args);
    });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    fireEvent.focus(window);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).not.toBeNull();
    expect(submit.disabled).toBe(true);
    resume();
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(screen.getByDisplayValue('保留这段说明')).toBeTruthy();
    expect(api.delist).not.toHaveBeenCalled();
  });

  it('only requests text for Other and does not send hidden drafts with preset reasons', async () => {
    const api = view({ delist: true });
    fireEvent.keyDown(await screen.findByRole('button', { name: `${prefix}.delist.more` }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: `${prefix}.delist.action` }));
    const dialog = within(await screen.findByRole('dialog'));
    const choose = async (key: string) => {
      fireEvent.click(dialog.getByRole('combobox', { name: `${prefix}.delist.reason` }));
      fireEvent.click(await screen.findByRole('option', { name: `${prefix}.delist.${key}` }));
    };
    const submit = dialog.getByRole('button', { name: `${prefix}.delist.confirm` }) as HTMLButtonElement;
    await choose('other');
    fireEvent.change(dialog.getByRole('textbox'), { target: { value: '已有用户迁移方案' } });
    for (const key of ['maintenance', 'replacement', 'mistake', 'security']) {
      await choose(key);
      expect(dialog.queryByRole('textbox')).toBeNull();
      expect(submit.disabled).toBe(false);
    }
    expect(api.delist).not.toHaveBeenCalled();
    fireEvent.click(submit);
    expect(api.delist).toHaveBeenCalledWith({ pluginId: 'plugin', reason: `${prefix}.delist.security`,
      expectedListingRevision: 'a'.repeat(64), idempotencyKey: expect.any(String) });
  });

  it('blocks submitting a new version while a delist request is pending', async () => {
    const api = view({ delistPending: true });
    expect(await screen.findByText(`${prefix}.delist.reviewing`)).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.submitUpdate` }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(`${prefix}.errors.PLUGIN_PENDING_DELIST_EXISTS`)).toBeTruthy();
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it('hides the delist action while a version review is pending', async () => {
    view({ delist: true, keepPendingRelease: true });
    await screen.findByRole('button', { name: `${prefix}.cancelReview` });
    expect(screen.queryByRole('button', { name: `${prefix}.delist.more` })).toBeNull();
  });

  it('keeps the review when the user dismisses the confirmation and enables the opener again', async () => {
    const api = view();
    await screen.findByRole('region', { name: `${prefix}.versionManagement` });
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.cancelReview` }));
    const dialog = await screen.findByRole('alertdialog');
    expect(host.cancelReview).not.toHaveBeenCalled();
    const keep = within(dialog).getByRole('button', { name: `${prefix}.keepReview` });
    await waitFor(() => expect(document.activeElement).toBe(keep));
    fireEvent.click(keep);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.cancelReview).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: `${prefix}.cancelReview` }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(['cancelled', 'approved'] as const)('sends only the frozen revision and displays the actual %s result after confirmation', async status => {
    host.cancelReview.mockResolvedValue({ ...pending, reviewStatus: status, canCancelReview: false, cancelledAt: status === 'cancelled' ? at : null, approvedAt: status === 'approved' ? at : null });
    const api = view();
    await screen.findByRole('region', { name: `${prefix}.versionManagement` });
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.cancelReview` }));
    const dialog = await screen.findByRole('alertdialog');
    expect(api.cancelReview).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: `${prefix}.cancelReview` }));
    await waitFor(() => expect(host.cancelReview).toHaveBeenCalledExactlyOnceWith('plugin', {
      releaseId: pending.releaseId, sha256: pending.sha256, revision: pending.revision,
    }, undefined, scope));
    expect(await screen.findByText(`${prefix}.${status === 'cancelled' ? 'cancelReviewCompleted' : 'cancelReviewAlreadyFinal'}`)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: `${prefix}.cancelReview` })).toBeNull());
  });

  it('shows a rejected cancellation and allows the user to try again without losing the pending version', async () => {
    host.cancelReview.mockRejectedValue(new Error('[PERMISSION_DENIED] Permission changed'));
    view();
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.cancelReview` }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: `${prefix}.cancelReview` }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(`${prefix}.permissionDenied`);
    expect(host.cancelReview).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('button', { name: `${prefix}.cancelReview` }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('Complete version changes')).toBeTruthy();
  });
});

describe('market result visibility', () => {
  it('shows the market reason and compatible archive event, and acknowledges it after a fresh detail read', async () => {
    review.updates = [{ pluginId: 'plugin', key: 'archive', status: 'archived', decidedAt: at, unread: true,
      releaseId: null, version: null, sha256: null, revision: null }];
    view({ market: 'archived' });
    expect(await screen.findByText('停止维护，现已归档')).toBeTruthy();
    await waitFor(() => expect(review.markRead).toHaveBeenCalledWith('plugin', 'archive'));
    expect(await screen.findByRole('heading', { name: /market\.archived/ })).toBeTruthy();
    expect(screen.getByText('归档处理原因')).toBeTruthy();
    expect(screen.queryByRole('button', { name: new RegExp(`${prefix}.marketChanges`) })).toBeNull();
  });
  it('keeps a market result unread when the displayed detail predates that event', async () => {
    review.updates = [{ pluginId: 'plugin', key: 'disabled', status: 'disabled', decidedAt: '2026-10-17T00:00:00.000Z', unread: true,
      releaseId: null, version: null, sha256: null, revision: null }];
    view({ market: 'disabled', queriedAt: at });
    await screen.findByText('停止维护，现已归档');
    expect(review.markRead).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: `${prefix}.viewMarketResult` })).toBeTruthy();
  });
});

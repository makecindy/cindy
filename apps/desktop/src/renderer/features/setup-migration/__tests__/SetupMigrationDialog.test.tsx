// @vitest-environment jsdom
/**
 * New-computer setup wizard: pick a computer, review, confirm plugin permissions once,
 * apply, then show what must still be done on this computer.
 *
 * Grounded in docs/product-rules/new-device-setup-migration.md: plugin permissions are
 * confirmed in one batch before anything installs; only the Main-computed facts the user
 * saw are approved; renderer-owned items go through the existing settings APIs.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';

import enCommon from '@/i18n/locales/en/common.json';

import type {
  SetupMigrationApplyRequest,
  SetupMigrationApplyResponse,
  SetupMigrationFirstRunGuide,
  SetupMigrationPlan,
  SetupMigrationReloadResume,
  SetupMigrationProgress,
} from '../../../../shared/setupMigration';
import { buildReviewGroups, SetupMigrationDialog } from '../SetupMigrationDialog';
import { SetupMigrationHost } from '../SetupMigrationHost';
import { SetupMigrationSection } from '@/components/settings/SetupMigrationSection';
import {
  clearSetupMigrationOfferBanner,
  closeSetupMigration,
  openSetupMigration,
  showSetupMigrationOfferBanner,
  startSetupMigrationWalkthrough,
  stopSetupMigrationWalkthrough,
} from '../setupMigrationStore';
import { closeFirstRunGuide, getFirstRunGuideState, openFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';

const signedIn = { mode: 'cloud', dataOwnerId: 'owner', dataOwnerGeneration: 3, isAuthenticated: true, isInitializing: false };
const signedOut = { mode: 'signed-out', dataOwnerId: null, isAuthenticated: false, isInitializing: false };
const auth = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth.current ?? signedIn }));
vi.mock('../SetupMigrationWalkthroughBar', () => ({ SetupMigrationWalkthroughBar: () => null }));

const createCustomProvider = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
const translation = vi.hoisted(() => ({
  t: (key: string, _options?: Record<string, unknown>): string => key,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translation.t }),
}));
vi.mock('@/lib/customProviders', () => ({ createCustomProvider }));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: () => {} }));

afterEach(() => {
  vi.useRealTimers();
  act(() => closeSetupMigration());
  act(() => clearSetupMigrationOfferBanner());
  act(() => stopSetupMigrationWalkthrough());
  closeFirstRunGuide();
  cleanup();
  translation.t = (key) => key;
  auth.current = null;
});

const plan: SetupMigrationPlan = {
  planId: 'plan-1',
  source: { deviceId: 'd1', name: 'Mac mini', platform: 'darwin' },
  createdAt: 0,
  plugins: [
    {
      key: 'plugin:_root:gmail',
      state: 'ready',
      ghostId: 'gmail',
      name: 'Gmail',
      version: '2.0.0',
      namespace: null,
      pluginId: 'plg_gmail',
      source: 'market',
      marketName: null,
      enabledOnSource: true,
      consent: {
        kind: 'install',
        ghostId: 'gmail',
        name: 'Gmail',
        version: '2.0.0',
        permissions: [{ key: 'network:gmail', kind: 'network', labelKey: 'networkHost', labelArgs: { host: 'gmail.googleapis.com' } }],
      },
    },
  ],
  skills: [],
  settings: [{ key: 'settings:collaboration', id: 'collaboration', changeCount: 2, keptCount: 0, state: 'ready' }],
  rendererPrefs: null,
  providers: [
    {
      key: 'provider:or',
      state: 'ready',
      provider: { id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', name: 'OpenRouter', runtimes: {} } },
    },
  ],
  mcpServers: [],
  builtinTools: [],
  access: [{ key: 'access:remote-control', id: 'remote-control', state: 'ready' }],
  secrets: null,
  sshHosts: [],
  checklist: [{ id: 'provider-key:or', kind: 'provider-key', label: 'OpenRouter', ref: 'or' }],
  unavailable: [],
};

function installApi() {
  const setupMigration = {
    sources: vi.fn(async () => [
      { deviceId: 'd1', name: 'Mac mini', platform: 'darwin', online: true, lastSeenAt: null },
      { deviceId: 'd2', name: 'Office PC', platform: 'win32', online: false, lastSeenAt: null, unavailable: 'offline' },
    ]),
    preview: vi.fn(async () => plan),
    apply: vi.fn(async (_request: SetupMigrationApplyRequest): Promise<SetupMigrationApplyResponse> => ({
      results: [
        { key: 'plugin:_root:gmail', outcome: 'done' },
        { key: 'settings:collaboration', outcome: 'done' },
      ],
      checklist: [
        { id: 'plugin-setup:_root__gmail', kind: 'plugin-setup', label: 'Gmail', ref: '_root__gmail', details: ['Google account'] },
        { id: 'provider-key:or', kind: 'provider-key', label: 'OpenRouter', ref: 'or' },
      ],
      handledKeys: [],
    })),
    state: vi.fn(),
    reloadResume: vi.fn<(generation: number) => Promise<SetupMigrationReloadResume | null>>(async () => null),
    dismiss: vi.fn(),
    firstRunGuide: vi.fn(async (): Promise<SetupMigrationFirstRunGuide> => ({
      show: true,
      migration: true,
      legacyMigrated: false,
    })),
    onProgress: vi.fn((_listener: (progress: SetupMigrationProgress) => void) => () => {}),
    host: { ready: vi.fn(), reply: vi.fn(), onRequest: vi.fn(() => () => {}) },
  };
  const deviceLink = { listDevices: vi.fn(async () => ({ devices: [{ deviceId: 'self', name: 'This Mac', isSelf: true }] })), setEnabled: vi.fn(async () => ({ remoteControlEnabled: true })), setKeepAwake: vi.fn() };
  Object.assign(window, {
    electronAPI: {
      setupMigration,
      deviceLink,
      maker: {
        plugins: { list: vi.fn(async () => []), setEnabled: vi.fn() },
        createCustomMcpServer: vi.fn(),
      },
    },
  });
  return { setupMigration, deviceLink };
}

async function openAndChooseSource() {
  act(() => openSetupMigration());
  const radios = await screen.findAllByRole('radio');
  // When exactly one source is available, it is preselected (still requires explicit Next click).
  if (!(radios[0] as HTMLInputElement).checked) fireEvent.click(radios[0]);
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.source.next' }));
}

describe('SetupMigrationDialog', () => {
  it('confirms plugin permissions once, applies the selection and lists what is left', async () => {
    const { setupMigration, deviceLink } = installApi();
    render(<SetupMigrationDialog />);
    act(() => openSetupMigration());

    await screen.findByText('Mac mini');
    // An offline computer is shown with its reason but cannot be picked.
    expect((screen.getAllByRole('radio')[1] as HTMLInputElement).disabled).toBe(true);
    // Single available source is preselected without triggering a preview until Next is clicked.
    expect(setupMigration.preview).not.toHaveBeenCalled();
    expect((screen.getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.source.next' }));

    await screen.findByText('Gmail');
    expect(setupMigration.preview).toHaveBeenCalledWith('d1');
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.review.start' }));

    // Batch confirmation shows the permissions Main computed before anything installs.
    await screen.findByText('setupMigration.permissions.description');
    expect(setupMigration.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.permissions.confirm' }));

    await waitFor(() => expect(setupMigration.apply).toHaveBeenCalledTimes(1));
    expect(setupMigration.apply).toHaveBeenCalledWith({
      planId: 'plan-1',
      keys: ['plugin:_root:gmail', 'settings:collaboration', 'provider:or', 'access:remote-control'],
      approvedPluginKeys: ['plugin:_root:gmail'],
    });
    await waitFor(() => expect(deviceLink.setEnabled).toHaveBeenCalledWith(true));
    expect(createCustomProvider).toHaveBeenCalledWith({ id: 'or', name: 'OpenRouter', runtimes: {} }, {});

    await screen.findByText('setupMigration.done.checklistTitle');
    expect(screen.getByText('setupMigration.checklist.plugin-setup.title')).toBeTruthy();
    expect(screen.getByText('setupMigration.checklist.provider-key.title')).toBeTruthy();
  });

  it('skips the permission step and approves nothing when no plugin is selected', async () => {
    const { setupMigration } = installApi();
    render(<SetupMigrationDialog />);
    await openAndChooseSource();

    await screen.findByText('Gmail');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Gmail' }));
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.review.start' }));

    await waitFor(() => expect(setupMigration.apply).toHaveBeenCalledTimes(1));
    expect(setupMigration.apply).toHaveBeenCalledWith(
      expect.objectContaining({ approvedPluginKeys: [], keys: expect.not.arrayContaining(['plugin:_root:gmail']) }),
    );
  });

  it('writes no renderer-owned item when Main refuses the plan', async () => {
    const { setupMigration, deviceLink } = installApi();
    setupMigration.apply.mockRejectedValueOnce(
      Object.assign(new Error('[SETUP_PLAN_EXPIRED] account changed'), { code: 'SETUP_PLAN_EXPIRED' }),
    );
    createCustomProvider.mockClear();
    render(<SetupMigrationDialog />);
    await openAndChooseSource();

    await screen.findByText('Gmail');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Gmail' }));
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.review.start' }));

    await screen.findByText('setupMigration.done.applyFailed');
    expect(createCustomProvider).not.toHaveBeenCalled();
    expect(deviceLink.setEnabled).not.toHaveBeenCalled();
    expect(screen.getAllByText('setupMigration.failure.SETUP_PLAN_EXPIRED')).toHaveLength(3);
  });

  // Keys step (§2): a connection Main created with its copied key must not be created again
  // without it by this window. Minimal input: one provider handled by Main.
  it('leaves connections created with copied keys to Main', async () => {
    const { setupMigration } = installApi();
    setupMigration.preview.mockResolvedValueOnce({
      ...plan,
      plugins: [],
      settings: [],
      access: [],
      secrets: { key: 'secrets', state: 'ready', items: [{ kind: 'provider', ref: 'or', name: 'OpenRouter' }] },
    });
    setupMigration.apply.mockResolvedValueOnce({
      results: [
        { key: 'secrets', outcome: 'done' },
        { key: 'provider:or', outcome: 'done' },
      ],
      checklist: [{ id: 'provider-key:or', kind: 'provider-key', label: 'OpenRouter', ref: 'or', done: true }],
      handledKeys: ['provider:or'],
    });
    render(<SetupMigrationDialog />);
    await openAndChooseSource();

    fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.review.start' }));
    await waitFor(() =>
      expect(setupMigration.apply).toHaveBeenCalledWith({ planId: 'plan-1', keys: ['provider:or', 'secrets'], approvedPluginKeys: [] }),
    );
    await screen.findByText('setupMigration.done.finish');
    expect(createCustomProvider).not.toHaveBeenCalled();
  });

  it('continues with only a checklist so it is saved and shown on the done page', async () => {
    const { setupMigration } = installApi();
    setupMigration.preview.mockResolvedValueOnce({
      ...plan,
      plugins: [],
      settings: [],
      providers: [],
      access: [],
      checklist: [{ id: 'skill-manual:notes', kind: 'skill-manual', label: 'notes', ref: 'notes' }],
    });
    setupMigration.apply.mockResolvedValueOnce({
      results: [],
      checklist: [{ id: 'skill-manual:notes', kind: 'skill-manual', label: 'notes', ref: 'notes' }],
      handledKeys: [],
    });
    render(<SetupMigrationDialog />);
    await openAndChooseSource();

    fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.review.continue' }));
    await waitFor(() => expect(setupMigration.apply).toHaveBeenCalledWith({ planId: 'plan-1', keys: [], approvedPluginKeys: [] }));
    await screen.findByText('setupMigration.checklist.skill-manual.title');
  });

  it('explains why another computer cannot be read and lets the user try again', async () => {
    const { setupMigration } = installApi();
    setupMigration.preview.mockRejectedValueOnce(
      Object.assign(new Error('[SETUP_SOURCE_OUTDATED] update'), { code: 'SETUP_SOURCE_OUTDATED' }),
    );
    render(<SetupMigrationDialog />);
    await openAndChooseSource();

    await screen.findByText('setupMigration.errors.SETUP_SOURCE_OUTDATED');
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.source.readAgain' }));
    await screen.findByText('Gmail');
  });
});

// #6473 B2: a saved-but-failed MCP must remain failed and never be created twice.
// Component tier, fake IPC with the real dialog/helper; old coverage only handled a provider.
// Minimal input: one MCP handled by Main with a credential failure. Not run in edit window.
it('shows a handled MCP failure without retrying renderer creation', async () => {
  const { setupMigration } = installApi();
  setupMigration.preview.mockResolvedValueOnce({
    ...plan, plugins: [], providers: [], settings: [], access: [], checklist: [],
    mcpServers: [{ key: 'mcp:docs', state: 'ready', server: { id: 'docs', name: 'Docs', transport: 'http', url: 'https://example.test/mcp', headers: {}, hasToken: true } }],
    secrets: { key: 'secrets', state: 'ready', items: [{ kind: 'mcp', ref: 'docs', name: 'Docs' }] },
  });
  setupMigration.apply.mockResolvedValueOnce({
    results: [
      { key: 'secrets', outcome: 'failed', code: 'CREDENTIAL_STORAGE_FAILED' },
      { key: 'mcp:docs', outcome: 'failed', code: 'PERMISSION_DENIED' },
    ],
    checklist: [], handledKeys: ['mcp:docs'],
  });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.review.start' }));
  await screen.findByText('setupMigration.done.finish');
  expect(setupMigration.apply).toHaveBeenCalledTimes(1);
  expect(window.electronAPI.maker.createCustomMcpServer).not.toHaveBeenCalled();
  expect(screen.getByText('setupMigration.failure.CREDENTIAL_STORAGE_FAILED')).toBeTruthy();
  expect(screen.getByText('setupMigration.failure.PERMISSION_DENIED')).toBeTruthy();
});

// Rule: first-run-guide.md §2 (when the guide is shown). Component tier, real Host; fake IPC and clock.
// Counterexamples: a session restored at startup must stay quiet (an upgrade is not a first
// sign-in); a sign-in made in this run asks Main once and hands its answer to the guide.
it('stays quiet for a session restored at startup, while keeping the preferences host ready', async () => {
  const { setupMigration } = installApi();
  vi.useFakeTimers();
  const first = render(<SetupMigrationHost />);
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  first.unmount();
  render(<SetupMigrationHost />);
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  expect(setupMigration.firstRunGuide).not.toHaveBeenCalled();
  expect(getFirstRunGuideState().open).toBe(false);
  expect(setupMigration.host.ready).toHaveBeenCalledTimes(2);
});

it('opens the get-started guide once after a sign-in, on the path Main decided', async () => {
  const { setupMigration } = installApi();
  vi.useFakeTimers();
  auth.current = signedOut;
  const view = render(<SetupMigrationHost />);
  auth.current = signedIn;
  view.rerender(<SetupMigrationHost />);
  expect(setupMigration.firstRunGuide).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  expect(setupMigration.firstRunGuide).toHaveBeenCalledTimes(1);
  expect(getFirstRunGuideState()).toMatchObject({ open: true, manual: false, migration: true, legacyMigrated: false });
  // The guide leads; the assistant itself opens only from the guide's migration step.
  expect(screen.queryByRole('dialog')).toBeNull();
  // Signing out and back in during the same run does not ask again.
  closeFirstRunGuide();
  auth.current = signedOut;
  view.rerender(<SetupMigrationHost />);
  auth.current = signedIn;
  view.rerender(<SetupMigrationHost />);
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  expect(setupMigration.firstRunGuide).toHaveBeenCalledTimes(1);
});

it('preselects only on first load and never substitutes a source after refresh', async () => {
  const { setupMigration } = installApi();
  const available = (await setupMigration.sources())[0];
  setupMigration.sources.mockResolvedValue([available]);
  render(<SetupMigrationDialog />);
  act(() => openSetupMigration());
  const radio = await screen.findByRole('radio');
  expect((radio as HTMLInputElement).checked).toBe(true);
  expect((screen.getByRole('button', { name: 'setupMigration.source.next' }) as HTMLButtonElement).disabled).toBe(false);
  expect(setupMigration.preview).not.toHaveBeenCalled();

  setupMigration.sources.mockResolvedValue([{ ...available, deviceId: 'd3', name: 'Studio' }]);
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.source.refresh' }));
  const replacement = await screen.findByRole('radio', { name: /Studio/ });
  expect((replacement as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole('button', { name: 'setupMigration.source.next' }) as HTMLButtonElement).disabled).toBe(true);

  // With two available sources, neither is preselected.
  act(() => closeSetupMigration());
  setupMigration.sources.mockResolvedValue([
    available,
    { deviceId: 'd3', name: 'Studio', platform: 'darwin', online: true, lastSeenAt: null },
  ]);
  act(() => openSetupMigration());
  const radios = await screen.findAllByRole('radio');
  expect((radios[0] as HTMLInputElement).checked).toBe(false);
  expect((radios[1] as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole('button', { name: 'setupMigration.source.next' }) as HTMLButtonElement).disabled).toBe(true);
  expect(setupMigration.preview).not.toHaveBeenCalled();
});

it('reopens review with only failed connections and their keys selected after transfer refusal', async () => {
  const { setupMigration } = installApi();
  const retryPlan: SetupMigrationPlan = {
    ...plan,
    plugins: [],
    secrets: { key: 'secrets', state: 'ready', items: [{ kind: 'provider', ref: 'or', name: 'OpenRouter' }] },
  };
  setupMigration.preview.mockResolvedValueOnce(retryPlan).mockResolvedValueOnce({ ...retryPlan, planId: 'plan-2' });
  setupMigration.apply.mockResolvedValueOnce({
    results: [
      { key: 'secrets', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' },
      { key: 'provider:or', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' },
      { key: 'settings:collaboration', outcome: 'done' },
    ],
    checklist: [],
    handledKeys: ['provider:or'],
  });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.review.start' }));
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.done.retryFailed' }));
  const retryStart = await screen.findByRole('button', { name: 'setupMigration.review.start' });
  expect(setupMigration.apply).toHaveBeenCalledTimes(1);
  fireEvent.click(retryStart);
  await waitFor(() => expect(setupMigration.apply).toHaveBeenCalledTimes(2));
  expect(setupMigration.apply.mock.calls[1]?.[0]).toMatchObject({ planId: 'plan-2', keys: ['provider:or', 'secrets'] });
});

// Component tier: opening Settings must stay quiet, and cancelling an explicit
// migration must not read another device. Earlier Host-only coverage missed entry wiring.
it('opens only from the Settings action and can cancel without reading a source', async () => {
  const { setupMigration } = installApi();
  setupMigration.state.mockResolvedValue({ lastRun: null });
  render(<><SetupMigrationSection /><SetupMigrationHost /></>);
  await waitFor(() => expect(setupMigration.state).toHaveBeenCalled());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(setupMigration.sources).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.settings.start' }));
  await screen.findAllByRole('radio');
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(setupMigration.preview).not.toHaveBeenCalled();
});

it('requires explicit selection after recovering from a source-list failure', async () => {
  const { setupMigration, deviceLink } = installApi();
  setupMigration.sources.mockRejectedValueOnce(new Error('directory unavailable'));
  deviceLink.listDevices.mockRejectedValueOnce(new Error('directory unavailable'));
  render(<SetupMigrationDialog />);
  act(() => openSetupMigration());
  await screen.findByText('setupMigration.source.loadFailed');
  expect((screen.getByRole('button', { name: 'setupMigration.source.next' }) as HTMLButtonElement).disabled).toBe(true);
  expect(setupMigration.preview).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.source.reload' }));
  const [choice] = await screen.findAllByRole('radio');
  expect((choice as HTMLInputElement).checked).toBe(false);
  expect((screen.getByRole('button', { name: 'setupMigration.source.next' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(choice);
  expect((screen.getByRole('button', { name: 'setupMigration.source.next' }) as HTMLButtonElement).disabled).toBe(false);
});

// Two activations in one render turn must create only one preview plan. A slow
// preview is the minimal race; button disabled state alone updates too late.
it('reads the selected source once when Next is activated twice before rendering', async () => {
  const { setupMigration } = installApi();
  render(<SetupMigrationDialog />);
  act(() => openSetupMigration());
  fireEvent.click((await screen.findAllByRole('radio'))[0]);
  const next = screen.getByRole('button', { name: 'setupMigration.source.next' });
  act(() => { next.click(); next.click(); });
  await screen.findByText('Gmail');
  expect(setupMigration.sources).toHaveBeenCalledTimes(1);
  expect(setupMigration.preview).toHaveBeenCalledTimes(1);
});

it.each(['NOT_FOUND', 'SETUP_SOURCE_UNAVAILABLE'])(
  'refreshes only after Main rejects the chosen source with %s, without substituting', async (code) => {
    const locale = createInstance();
    await locale.init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: enCommon } } });
    translation.t = (key, options) => locale.t(key, options);
    const { setupMigration } = installApi();
    render(<SetupMigrationDialog />);
    act(() => openSetupMigration());
    fireEvent.click((await screen.findAllByRole('radio'))[0]);
    setupMigration.preview.mockRejectedValueOnce(Object.assign(new Error('source unavailable'), { code }));
    setupMigration.sources.mockResolvedValue([{ deviceId: 'd3', name: 'Another Mac', platform: 'darwin', online: true, lastSeenAt: null }]);
    fireEvent.click(screen.getByRole('button', { name: locale.t('setupMigration.source.next') }));
    await screen.findByText('Another Mac');
    expect(screen.getByText(locale.t('setupMigration.errors.SETUP_SOURCE_UNAVAILABLE', { name: 'Mac mini' }))).toBeTruthy();
    expect((screen.getByRole('radio') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('button', { name: locale.t('setupMigration.source.next') }) as HTMLButtonElement).disabled).toBe(true);
    expect(setupMigration.sources).toHaveBeenCalledTimes(2);
    expect(setupMigration.preview).toHaveBeenCalledTimes(1);
    expect(setupMigration.preview).toHaveBeenCalledWith('d1');
    expect(setupMigration.apply).not.toHaveBeenCalled();
  },
);

// Same-name source regression, component tier: the picker disambiguated identities
// but access, key-copy and SSH confirmations lost the suffix. Use real locale
// interpolation and the real Dialog; only IPC and the React translation hook are fake.
it('keeps the chosen same-name source in every confirmation description', async () => {
  const locale = createInstance();
  await locale.init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: enCommon } } });
  translation.t = (key, options) => locale.t(key, options);
  const { setupMigration } = installApi();
  setupMigration.sources.mockResolvedValue([
    { deviceId: 'd1', name: 'Same Mac', platform: 'darwin', online: true, lastSeenAt: null },
    { deviceId: 'd2', name: 'Same Mac', platform: 'darwin', online: true, lastSeenAt: null },
  ]);
  const reviewPlan: SetupMigrationPlan = {
    ...plan,
    source: { deviceId: 'd2', name: 'Same Mac', platform: 'darwin' },
    access: [
      { key: 'access:remote-control', id: 'remote-control', state: 'ready' },
      { key: 'access:keep-awake', id: 'keep-awake', state: 'ready' },
    ],
    secrets: { key: 'secrets', state: 'ready', items: [{ kind: 'provider', ref: 'or', name: 'OpenRouter' }] },
    sshHosts: [{ key: 'ssh:web', id: 'web', displayName: 'Web', hostname: 'web.example.test', port: 22, user: 'deploy', state: 'ready' }],
  };
  setupMigration.preview.mockResolvedValue(reviewPlan);
  render(<SetupMigrationDialog />);
  act(() => openSetupMigration());
  const source = await screen.findByRole('radio', { name: /Same Mac \(2\)/ });
  expect(screen.getByRole('radio', { name: /Same Mac \(1\)/ })).toBeTruthy();
  fireEvent.click(source);
  fireEvent.click(screen.getByRole('button', { name: locale.t('setupMigration.source.next') }));
  await screen.findByText(locale.t('setupMigration.review.description', { name: 'Same Mac (2)' }));
  expect(setupMigration.preview).toHaveBeenCalledWith('d2');
  for (const key of [
    'setupMigration.review.access.remote-controlHint',
    'setupMigration.review.access.keep-awakeHint',
    'setupMigration.review.secrets.description',
    'setupMigration.review.sshDescription',
  ]) {
    expect(screen.getByText(locale.t(key, { name: 'Same Mac (2)' }))).toBeTruthy();
    expect(screen.queryByText(locale.t(key, { name: 'Same Mac' }))).toBeNull();
  }

  // Three-argument callers keep their previous presentation contract; the
  // display-only override must not rewrite the plan or its routing identity.
  const legacyGroups = buildReviewGroups(reviewPlan, locale.t, new Map());
  expect(legacyGroups.find((group) => group.id === 'access')?.rows[0].meta)
    .toBe(locale.t('setupMigration.review.access.remote-controlHint', { name: 'Same Mac' }));
  expect(legacyGroups.find((group) => group.id === 'secrets')?.description)
    .toBe(locale.t('setupMigration.review.secrets.description', { name: 'Same Mac' }));
  expect(legacyGroups.find((group) => group.id === 'ssh')?.description)
    .toBe(locale.t('setupMigration.review.sshDescription', { name: 'Same Mac' }));
  expect(reviewPlan.source).toEqual({ deviceId: 'd2', name: 'Same Mac', platform: 'darwin' });
});

it('uses thisComputer fallback before directory loads, supports Refresh, diffs rendererPrefs, and shows unavailable sections + local skills/MCP', async () => {
  const locale = createInstance();
  await locale.init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: enCommon } } });
  translation.t = (key, options) => locale.t(key, options);
  const { setupMigration, deviceLink } = installApi();
  deviceLink.listDevices.mockResolvedValueOnce({ devices: [] });
  window.localStorage.setItem('theme', 'light');
  try {
    const richPlan: SetupMigrationPlan = {
      ...plan,
      skills: [{ key: 'skill:my-notes', state: 'ready', name: 'my-notes', version: null, catalogScope: null, enabledOnSource: true, localTransfer: true }],
      mcpServers: [{ key: 'mcp:blender', state: 'unavailable', reason: 'local-only', server: { id: 'blender', name: 'Blender MCP', transport: 'http', url: 'http://127.0.0.1:9877', headers: {}, hasToken: false } }],
      rendererPrefs: { key: 'renderer-prefs', state: 'ready', values: { theme: 'dark' } },
      unavailable: ['rendererPrefs', 'skills'],
    };
    setupMigration.preview.mockResolvedValue(richPlan);
    render(<SetupMigrationDialog />);
    act(() => openSetupMigration());
    await screen.findAllByRole('radio');
    expect(screen.getByText(locale.t('setupMigration.source.receivingOn', { name: locale.t('setupMigration.source.thisComputer') }))).toBeTruthy();

    // Refresh reloads both sources and device directory.
    deviceLink.listDevices.mockResolvedValueOnce({ devices: [{ deviceId: 'self', name: 'New Studio', isSelf: true }] });
    fireEvent.click(screen.getByRole('button', { name: locale.t('setupMigration.source.refresh') }));
    await screen.findByText(locale.t('setupMigration.source.receivingOn', { name: 'New Studio' }));
    expect(setupMigration.sources).toHaveBeenCalledTimes(2);
    expect(deviceLink.listDevices).toHaveBeenCalledTimes(2);

    fireEvent.click((await screen.findAllByRole('radio'))[0]);
    fireEvent.click(screen.getByRole('button', { name: locale.t('setupMigration.source.next') }));
    await screen.findByText('my-notes');
    expect(screen.getByText(locale.t('setupMigration.review.skillLocalTransfer', { name: 'Mac mini' }))).toBeTruthy();
    expect(screen.getByText('Blender MCP')).toBeTruthy();
    expect(screen.getByText(locale.t('setupMigration.review.reason.local-only'))).toBeTruthy();
    // Local theme differs from source -> rendererPrefs resolves to 'kept', not 'ready'.
    expect(screen.getByText(locale.t('setupMigration.review.kept'))).toBeTruthy();
    // Unavailable sections are named explicitly.
    const expectedSections = [locale.t('setupMigration.sections.rendererPrefs'), locale.t('setupMigration.sections.skills')].join(locale.t('setupMigration.listSeparator'));
    expect(screen.getByText(locale.t('setupMigration.review.partialSections', { sections: expectedSections }))).toBeTruthy();
  } finally {
    window.localStorage.removeItem('theme');
  }
});

it('auto-previews when opened from the guide, updates secrets/checklist live, allows per-plugin opt-out, and retries failed items', async () => {
  const { setupMigration } = installApi();
  const multiPlan: SetupMigrationPlan = {
    ...plan,
    plugins: [
      plan.plugins[0],
      {
        ...plan.plugins[0],
        key: 'plugin:_root:slack',
        ghostId: 'slack',
        name: 'Slack',
        pluginId: 'plg_slack',
        consent: {
          kind: 'install',
          ghostId: 'slack',
          name: 'Slack',
          version: '1.0.0',
          permissions: [],
        },
      },
    ],
    settings: [
      { key: 'settings:a', id: 'a', changeCount: 1, keptCount: 0, state: 'ready' },
      { key: 'settings:b', id: 'b', changeCount: 1, keptCount: 0, state: 'ready' },
      { key: 'settings:c', id: 'c', changeCount: 1, keptCount: 0, state: 'ready' },
      { key: 'settings:d', id: 'd', changeCount: 1, keptCount: 0, state: 'ready' },
    ],
    secrets: { key: 'secrets', state: 'ready', items: [{ kind: 'provider', ref: 'or', name: 'OpenRouter' }] },
    checklist: [
      { id: 'provider-key:or', kind: 'provider-key', label: 'OpenRouter', ref: 'or' },
      { id: 'computer-use', kind: 'computer-use', label: 'computer', ref: 'computer' },
    ],
  };
  setupMigration.preview.mockResolvedValue(multiPlan);
  setupMigration.apply.mockResolvedValueOnce({
    results: [
      { key: 'plugin:_root:gmail', outcome: 'failed', code: 'NETWORK' },
      { key: 'settings:a', outcome: 'done' },
    ],
    checklist: [{ id: 'computer-use', kind: 'computer-use', label: 'computer', ref: 'computer' }],
    handledKeys: [],
  });

  render(<SetupMigrationDialog />);
  act(() => openSetupMigration({ initialDeviceId: 'd1', autoPreview: true }));
  await screen.findByText('Gmail');
  expect(setupMigration.preview).toHaveBeenCalledWith('d1');

  // Settings group (> 3 rows) starts collapsed and expands on demand.
  expect(screen.getByRole('button', { name: 'setupMigration.review.expandDetails' })).toBeTruthy();

  // While secrets is checked, provider-key:or is omitted from the review checklist.
  expect(screen.queryByText('setupMigration.checklist.provider-key.title')).toBeNull();
  // Unchecking secrets immediately reveals provider-key:or in the review checklist.
  fireEvent.click(screen.getByRole('checkbox', { name: 'setupMigration.review.secrets.title' }));
  expect(screen.getByText('setupMigration.checklist.provider-key.title')).toBeTruthy();

  // Enter permissions step and opt out of Slack while keeping Gmail.
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.review.start' }));
  await screen.findByText('setupMigration.permissions.description');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Slack' }));
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.permissions.confirm' }));

  await waitFor(() => expect(setupMigration.apply).toHaveBeenCalledTimes(1));
  const applyArg = setupMigration.apply.mock.calls[0]?.[0];
  expect(applyArg).toMatchObject({
    approvedPluginKeys: ['plugin:_root:gmail'],
  });
  expect(applyArg?.keys).not.toContain('plugin:_root:slack');

  // Done page shows Retry Failed button which refreshes the plan with forceRefresh: true.
  const retryBtn = await screen.findByRole('button', { name: 'setupMigration.done.retryFailed' });
  fireEvent.click(retryBtn);
  await waitFor(() => expect(setupMigration.preview).toHaveBeenCalledWith('d1', { forceRefresh: true }));
});

it('shows progress bar and countdown during transfer confirmation and clears code when cleared by Main', async () => {
  const { setupMigration } = installApi();
  let progressCb: ((p: { planId: string; key: string; phase: 'running' | 'done'; completed: number; total: number; confirmCode?: string; confirmDeadlineAt?: number }) => void) | null = null;
  setupMigration.onProgress.mockImplementation((cb) => {
    progressCb = cb;
    return () => { progressCb = null; };
  });
  let resolveApply!: (value: SetupMigrationApplyResponse) => void;
  setupMigration.apply.mockImplementationOnce(
    () => new Promise<SetupMigrationApplyResponse>((resolve) => { resolveApply = resolve; }),
  );
  setupMigration.preview.mockResolvedValueOnce({
    ...plan,
    plugins: [],
    settings: [{ key: 'settings:collaboration', id: 'collaboration', changeCount: 1, keptCount: 0, state: 'ready' }],
    providers: [],
    access: [],
    secrets: { key: 'secrets', state: 'ready', items: [{ kind: 'builtin', ref: 'gemini', name: 'Gemini' }] },
    checklist: [],
  });
  render(<SetupMigrationDialog />);
  act(() => openSetupMigration({ initialDeviceId: 'd1', autoPreview: true }));
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.review.start' }));

  await waitFor(() => expect(screen.getByRole('progressbar')).toBeTruthy());
  act(() => {
    progressCb?.({
      planId: 'plan-1',
      key: 'secrets',
      phase: 'running',
      completed: 0,
      total: 2,
      confirmCode: '654321',
      confirmDeadlineAt: Date.now() + 95_000,
    });
  });
  expect(screen.getByText('654321')).toBeTruthy();
  expect(screen.getByText('setupMigration.running.confirmRemaining')).toBeTruthy();

  // Main emits cleared event (no confirmCode) once source confirmation completes.
  act(() => {
    progressCb?.({ planId: 'plan-1', key: 'secrets', phase: 'running', completed: 0, total: 2 });
  });
  expect(screen.queryByText('654321')).toBeNull();

  await act(async () => {
    resolveApply({ results: [{ key: 'secrets', outcome: 'done' }], checklist: [], handledKeys: [] });
  });
  await screen.findByText('setupMigration.done.finish');
});

it('resumes the first-run guide after a preference-apply page reload and surfaces deferred pendingMigrationOffer banner', async () => {
  const { setupMigration } = installApi();
  setupMigration.reloadResume.mockResolvedValueOnce({
    action: 'guide',
    manual: false, migration: true, legacyMigrated: false, hasOtherDesktops: true,
  });
  render(<SetupMigrationHost />);
  await waitFor(() => expect(getFirstRunGuideState()).toMatchObject({ open: true, initialStep: 'migration' }));
  expect(setupMigration.reloadResume).toHaveBeenCalledExactlyOnceWith(3);

  // Restored startup with pendingMigrationOffer surfaces non-intrusive offer banner once desktop comes online.
  cleanup();
  closeFirstRunGuide();
  vi.useFakeTimers();
  setupMigration.state.mockResolvedValue({ lastRun: null, pendingMigrationOffer: true });
  setupMigration.firstRunGuide.mockResolvedValueOnce({
    show: true,
    migration: true,
    legacyMigrated: false,
    recommendedSource: {
      deviceId: 'd1',
      name: 'Mac mini',
      platform: 'darwin',
      plugins: 1,
      skills: 0,
      providers: 0,
      mcpServers: 0,
      sshHosts: 0,
      settings: 0,
    },
  });
  render(<SetupMigrationHost />);
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(setupMigration.firstRunGuide).toHaveBeenCalledWith({ pendingOnly: true });
  expect(screen.getByText('firstRunGuide.offerBanner.ready')).toBeTruthy();
  expect(getFirstRunGuideState().open).toBe(false);
});

it('degrades sign-in guide to a non-intrusive offer banner when the user is already typing', async () => {
  const { setupMigration } = installApi();
  vi.useFakeTimers();
  auth.current = signedOut;
  const input = document.createElement('textarea');
  input.value = 'draft message in progress';
  document.body.appendChild(input);
  input.focus();
  try {
    const view = render(<SetupMigrationHost />);
    auth.current = signedIn;
    view.rerender(<SetupMigrationHost />);
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(setupMigration.firstRunGuide).toHaveBeenCalledTimes(1);
    expect(getFirstRunGuideState().open).toBe(false);
    expect(screen.getByText('firstRunGuide.offerBanner.generic')).toBeTruthy();
  } finally {
    input.remove();
  }
});

it('hides SetupMigrationOfferBanner reactively when a dialog, guide, or walkthrough opens after mount', async () => {
  installApi();
  render(<SetupMigrationHost />);
  act(() => {
    showSetupMigrationOfferBanner({
      kind: 'returning-offer',
      persistent: false,
      guide: { show: true, migration: false, legacyMigrated: false },
    });
  });
  expect(screen.getByText('firstRunGuide.offerBanner.generic')).toBeTruthy();

  act(() => openFirstRunGuide({ manual: false, migration: false, legacyMigrated: false }));
  expect(screen.queryByText('firstRunGuide.offerBanner.generic')).toBeNull();
  act(() => closeFirstRunGuide());
  expect(screen.getByText('firstRunGuide.offerBanner.generic')).toBeTruthy();

  act(() => startSetupMigrationWalkthrough(['provider-sign-in:anthropic']));
  expect(screen.queryByText('firstRunGuide.offerBanner.generic')).toBeNull();
  act(() => stopSetupMigrationWalkthrough());
  expect(screen.getByText('firstRunGuide.offerBanner.generic')).toBeTruthy();

  act(() => openSetupMigration());
  expect(screen.queryByText('firstRunGuide.offerBanner.generic')).toBeNull();
});

it('disables permissions CTA when unchecking all consent plugins leaves only empty plugin secrets, and preserves prefsChanged across retryFailed', async () => {
  const { setupMigration } = installApi();
  // Case 1: Only consent plugin + plugin-only secret, no checklist -> unchecking plugin disables CTA.
  setupMigration.preview.mockResolvedValueOnce({
    ...plan,
    settings: [],
    providers: [],
    access: [],
    checklist: [],
    secrets: { key: 'secrets', state: 'ready', items: [{ kind: 'plugin', ref: 'plugin:_root:gmail', name: 'Gmail' }] },
  });
  render(<SetupMigrationDialog />);
  act(() => openSetupMigration({ initialDeviceId: 'd1', initialSourceName: 'Mac mini', autoPreview: true }));
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.review.start' }));
  await screen.findByText('setupMigration.permissions.description');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Gmail' }));
  expect((screen.getByRole('button', { name: 'setupMigration.permissions.skipAll' }) as HTMLButtonElement).disabled).toBe(true);

  // Case 2: Run 1 changes rendererPrefs and has a failed item; Retry preserves finishReload.
  act(() => closeSetupMigration());
  window.localStorage.removeItem('theme');
  setupMigration.preview.mockResolvedValueOnce({
    ...plan,
    plugins: [],
    providers: [],
    access: [],
    checklist: [],
    rendererPrefs: { key: 'renderer-prefs', state: 'ready', values: { theme: 'dark' } },
  });
  setupMigration.apply.mockResolvedValueOnce({
    results: [{ key: 'settings:collaboration', outcome: 'failed', code: 'NETWORK' }],
    checklist: [],
    handledKeys: [],
  });
  setupMigration.preview.mockResolvedValueOnce({
    ...plan,
    plugins: [],
    providers: [],
    access: [],
    checklist: [],
    rendererPrefs: null,
  });
  setupMigration.apply.mockResolvedValueOnce({
    results: [{ key: 'settings:collaboration', outcome: 'done' }],
    checklist: [],
    handledKeys: [],
  });
  try {
    act(() => openSetupMigration({ initialDeviceId: 'd1', initialSourceName: 'Mac mini', autoPreview: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.review.start' }));
    await screen.findByRole('button', { name: 'setupMigration.done.finishReload' });
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.done.retryFailed' }));
    await waitFor(() => expect(setupMigration.apply).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: 'setupMigration.done.finishReload' })).toBeTruthy();
  } finally {
    window.localStorage.removeItem('theme');
  }
});

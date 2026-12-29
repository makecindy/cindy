// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';

import enCommon from '@/i18n/locales/en/common.json';

import type {
  SetupMigrationApplyRequest,
  SetupMigrationApplyResponse,
  SetupMigrationChecklistItem,
  SetupMigrationFirstRunGuide,
  SetupMigrationPlan,
  SetupMigrationReloadResume,
  SetupMigrationProgress,
} from '../../../../shared/setupMigration';
import { buildReviewGroups, SetupMigrationDialog } from '../SetupMigrationDialog';
import { SetupMigrationHost } from '../SetupMigrationHost';
import { HomeMigrationHint } from '../HomeMigrationHint';
import { SetupMigrationSection } from '@/components/settings/SetupMigrationSection';
import {
  clearSetupMigrationOfferBanner,
  closeSetupMigration,
  getSetupMigrationState,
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
    dismiss: vi.fn().mockResolvedValue({ lastRun: null }),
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
  if (!(radios[0] as HTMLInputElement).checked) fireEvent.click(radios[0]);
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.source.next' }));
}

describe('SetupMigrationDialog', () => {
  it('opens projects independently from settings, without requesting a transfer on selection', async () => {
    const { setupMigration, deviceLink } = installApi();
    const transport = vi.fn(async (device: string | null, request: { action: string }) => {
      if (request.action !== 'caps') throw Error('unexpected transfer');
      return { projectCopy: true, projectBatch: true, projects: device ? ['/old/project'] : [] };
    });
    Object.assign(deviceLink, { taskMigration: transport });
    render(<SetupMigrationDialog />);
    act(() => openSetupMigration());
    const choose = await screen.findByRole('button', { name: 'setupMigration.projects.choose' });
    expect(transport).not.toHaveBeenCalled();
    fireEvent.click(choose);
    await screen.findByRole('checkbox', { name: '/old/project' });
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: 'setupMigration.source.next' })).toBeNull();
    expect(transport.mock.calls).toEqual([['d1', { action: 'caps' }], [null, { action: 'caps' }]]);
    expect(setupMigration.preview).not.toHaveBeenCalled();
    expect(setupMigration.apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.back' }));
    await screen.findByRole('button', { name: 'setupMigration.source.next' });
    expect((screen.getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true);
  });

  it('keeps the project picker usable after a settings read fails', async () => {
    const { setupMigration, deviceLink } = installApi();
    setupMigration.preview.mockRejectedValueOnce(new Error('SETUP_READ_FAILED'));
    const transport = vi.fn(async () => ({ projectCopy: true, projects: ['/old/git'] }));
    Object.assign(deviceLink, { taskMigration: transport });
    render(<SetupMigrationDialog />);
    await openAndChooseSource();
    fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
    await screen.findByRole('checkbox', { name: '/old/git' });
    expect(setupMigration.preview).toHaveBeenCalledTimes(1);
    expect(setupMigration.apply).not.toHaveBeenCalled();
  });

  it('confirms plugin permissions once, applies the selection and lists what is left', async () => {
    const { setupMigration, deviceLink } = installApi();
    render(<SetupMigrationDialog />);
    act(() => openSetupMigration());

    await screen.findByText('Mac mini');
    expect((screen.getAllByRole('radio')[1] as HTMLInputElement).disabled).toBe(true);
    expect(setupMigration.preview).not.toHaveBeenCalled();
    expect((screen.getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.source.next' }));

    await screen.findByText('Gmail');
    expect(setupMigration.preview).toHaveBeenCalledWith('d1');
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.review.start' }));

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

it('keeps the original introduction for a new account without another computer', async () => {
  const { setupMigration } = installApi();
  setupMigration.firstRunGuide.mockResolvedValueOnce({ show: true, migration: false, legacyMigrated: false });
  vi.useFakeTimers();
  auth.current = signedOut;
  const view = render(<SetupMigrationHost />);
  auth.current = signedIn;
  view.rerender(<SetupMigrationHost />);
  expect(setupMigration.firstRunGuide).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  expect(setupMigration.firstRunGuide).toHaveBeenCalledTimes(1);
  expect(getFirstRunGuideState()).toMatchObject({ open: true, manual: false, migration: false, legacyMigrated: false });
  expect(screen.queryByRole('dialog')).toBeNull();
  act(() => closeFirstRunGuide());
  auth.current = signedOut;
  view.rerender(<SetupMigrationHost />);
  auth.current = signedIn;
  view.rerender(<SetupMigrationHost />);
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  expect(setupMigration.firstRunGuide).toHaveBeenCalledTimes(1);
});

it.each([true, false])('keeps migration off the release notes and opens the chooser only on request (ready=%s)', async (ready) => {
  const { setupMigration } = installApi();
  vi.useFakeTimers();
  setupMigration.firstRunGuide.mockResolvedValueOnce({
    show: true, migration: ready, hasOtherDesktops: true, legacyMigrated: false,
    recommendedSource: ready ? {
      deviceId: 'd1', name: 'Mac mini', platform: 'darwin', plugins: 1, skills: 0,
      providers: 0, mcpServers: 0, sshHosts: 0, settings: 0,
    } : null,
  });
  const home = (notice: boolean, ownerId = 'owner') => (
    <>
      <SetupMigrationHost />
      <HomeMigrationHint ownerId={ownerId} suspended={notice} />
      {notice && <div role="alertdialog"><button>Release notes</button></div>}
    </>
  );
  auth.current = signedOut;
  const view = render(home(true));
  const confirm = screen.getByRole('button', { name: 'Release notes' });
  confirm.focus();
  auth.current = signedIn;
  view.rerender(home(true));
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  expect(document.activeElement).toBe(confirm);
  expect(getFirstRunGuideState().open).toBe(false);
  expect(screen.queryByText('firstRunGuide.steps.migration')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  view.rerender(home(false, 'another-account'));
  expect(screen.queryByText('firstRunGuide.steps.migration')).toBeNull();
  expect(setupMigration.dismiss).not.toHaveBeenCalled();
  view.rerender(home(false));
  expect(screen.getByText('firstRunGuide.steps.migration')).toBeTruthy();
  expect(getSetupMigrationState().open).toBe(false);
  expect(setupMigration.sources).not.toHaveBeenCalled();
  expect(setupMigration.preview).not.toHaveBeenCalled();
  view.rerender(home(true));
  expect(screen.queryByText('firstRunGuide.steps.migration')).toBeNull();
  view.rerender(home(false));
  if (ready) expect(setupMigration.dismiss).not.toHaveBeenCalled();
  else expect(setupMigration.dismiss).toHaveBeenCalledExactlyOnceWith({ kind: 'pending-offer' });
  vi.useRealTimers();
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.steps.migration' }));
  await screen.findByText('Mac mini');
  expect(getSetupMigrationState()).toEqual({ open: true, session: expect.any(Number) });
  expect(setupMigration.preview).not.toHaveBeenCalled();
  expect(setupMigration.apply).not.toHaveBeenCalled();
  act(() => closeSetupMigration());
  expect(screen.queryByText('firstRunGuide.steps.migration')).toBeNull();
});

it.each(['switch', 'manual'] as const)('drops a delayed migration suggestion after a %s action', async (action) => {
  const { setupMigration } = installApi();
  vi.useFakeTimers();
  let resolveGuide!: (guide: SetupMigrationFirstRunGuide) => void;
  setupMigration.firstRunGuide.mockReturnValueOnce(new Promise((resolve) => { resolveGuide = resolve; }));
  const home = () => <><SetupMigrationHost /><HomeMigrationHint ownerId="owner" /></>;
  auth.current = signedOut;
  const view = render(home());
  auth.current = signedIn;
  view.rerender(home());
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(setupMigration.firstRunGuide).toHaveBeenCalledTimes(1);
  if (action === 'switch') {
    auth.current = { ...signedIn, dataOwnerId: 'different-owner', dataOwnerGeneration: 4 };
    view.rerender(home());
  } else {
    act(() => { openSetupMigration(); closeSetupMigration(); });
  }
  await act(async () => {
    resolveGuide({ show: true, hasOtherDesktops: true, migration: false, legacyMigrated: false });
  });
  expect(screen.queryByText('firstRunGuide.steps.migration')).toBeNull();
  expect(getFirstRunGuideState().open).toBe(false);
  expect(getSetupMigrationState().open).toBe(false);
  expect(setupMigration.dismiss).not.toHaveBeenCalled();
  expect(setupMigration.preview).not.toHaveBeenCalled();
});

it('allows a fresh start without opening the assistant and does not remind on another login', async () => {
  const { setupMigration } = installApi();
  vi.useFakeTimers();
  auth.current = signedOut;
  const home = () => <><SetupMigrationHost /><HomeMigrationHint ownerId="owner" /></>;
  const view = render(home());
  auth.current = signedIn;
  view.rerender(home());
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.close' }));
  expect(screen.queryByText('firstRunGuide.steps.migration')).toBeNull();
  auth.current = signedOut;
  view.rerender(home());
  auth.current = signedIn;
  view.rerender(home());
  await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
  expect(setupMigration.firstRunGuide).toHaveBeenCalledTimes(1);
  expect(getFirstRunGuideState().open).toBe(false);
  expect(screen.queryByText('firstRunGuide.steps.migration')).toBeNull();
  expect(setupMigration.preview).not.toHaveBeenCalled();
  expect(setupMigration.apply).not.toHaveBeenCalled();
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

it('shows this computer\'s live checklist completion after Settings marks another item done', async () => {
  const { setupMigration } = installApi();
  const computer = { id: 'computer-use:computer', kind: 'computer-use', label: 'Computer use', ref: 'computer' } as const;
  const remote = { id: 'remote-desktop', kind: 'remote-desktop', label: 'Remote desktop' } as const;
  const provider = { id: 'provider-key:or', kind: 'provider-key', label: 'OpenRouter', ref: 'or', done: true } as const;
  const lastRun = (checklist: SetupMigrationChecklistItem[]) => ({ lastRun: { sourceName: 'Old Mac', finishedAt: 1, checklist } });
  setupMigration.state
    .mockResolvedValueOnce(lastRun([{ ...computer, done: true }, remote, provider]))
    .mockResolvedValue(lastRun([{ ...computer, done: true }, { ...remote, done: true }, provider]));
  setupMigration.dismiss.mockResolvedValue(lastRun([computer, { ...remote, done: true }, provider]));
  render(<SetupMigrationSection />);
  const [markDone, ...others] = await screen.findAllByRole('button', { name: 'setupMigration.checklist.markDone' });
  expect(others).toHaveLength(0);
  fireEvent.click(markDone);
  await waitFor(() => expect(setupMigration.dismiss).toHaveBeenCalledWith({ kind: 'checklist-item', id: remote.id }));
  await waitFor(() => expect(setupMigration.state).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryAllByRole('button', { name: 'setupMigration.checklist.markDone' })).toHaveLength(0));
});

it('keeps the checklist hidden after Settings closes it and rereads this computer\'s state', async () => {
  const { setupMigration } = installApi();
  const remote = { id: 'remote-desktop', kind: 'remote-desktop', label: 'Remote desktop' } as const;
  setupMigration.state
    .mockResolvedValueOnce({ lastRun: { sourceName: 'Old Mac', finishedAt: 1, checklist: [remote] } })
    .mockResolvedValue({ lastRun: null });
  setupMigration.dismiss.mockResolvedValue({ lastRun: null });
  render(<SetupMigrationSection />);
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.settings.closeChecklist' }));
  await waitFor(() => expect(setupMigration.dismiss).toHaveBeenCalledWith({ kind: 'checklist' }));
  await waitFor(() => expect(setupMigration.state).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('button', { name: 'setupMigration.settings.closeChecklist' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'setupMigration.checklist.markDone' })).toBeNull();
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

it.each(['SETUP_LOCAL_CONNECTION_UNAVAILABLE', 'SETUP_READ_FAILED'])(
  'shows %s and leaves the chosen source available for retry', async (code) => {
    const locale = createInstance();
    await locale.init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: enCommon } } });
    translation.t = (key, options) => locale.t(key, options);
    const { setupMigration } = installApi();
    render(<SetupMigrationDialog />);
    act(() => openSetupMigration());
    fireEvent.click((await screen.findAllByRole('radio'))[0]);
    setupMigration.preview.mockRejectedValueOnce(Object.assign(new Error('read failed'), { code }));
    const next = () => screen.getByRole('button', { name: locale.t('setupMigration.source.next') });
    fireEvent.click(next());
    await screen.findByText(code === 'SETUP_READ_FAILED' ? /Try again/ : /Check this computer/);
    expect((screen.getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true);
    expect((next() as HTMLButtonElement).disabled).toBe(false);
    expect(setupMigration.sources).toHaveBeenCalledTimes(1);
  },
);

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
      skills: [
        { key: 'skill:my-notes', state: 'ready', name: 'my-notes', version: null, catalogScope: null, enabledOnSource: true, localTransfer: true },
        { key: 'skill:conflict-notes', state: 'kept', name: 'conflict-notes', version: '1.0.0', catalogScope: 'market', enabledOnSource: true },
        { key: 'skill:already-same', state: 'present', name: 'already-same', version: '1.0.0', catalogScope: 'market', enabledOnSource: true },
      ],
      mcpServers: [{ key: 'mcp:blender', state: 'unavailable', reason: 'local-only', server: { id: 'blender', name: 'Blender MCP', transport: 'http', url: 'http://127.0.0.1:9877', headers: {}, hasToken: false } }],
      rendererPrefs: { key: 'renderer-prefs', state: 'ready', values: { theme: 'dark' } },
      unavailable: ['rendererPrefs', 'skills'],
    };
    setupMigration.preview.mockResolvedValue(richPlan);
    render(<SetupMigrationDialog />);
    act(() => openSetupMigration());
    await screen.findAllByRole('radio');
    expect(screen.getByText(locale.t('setupMigration.source.receivingOn', { name: locale.t('setupMigration.source.thisComputer') }))).toBeTruthy();

    deviceLink.listDevices.mockResolvedValueOnce({ devices: [{ deviceId: 'self', name: 'New Studio', isSelf: true }] });
    fireEvent.click(screen.getByRole('button', { name: locale.t('setupMigration.source.refresh') }));
    await screen.findByText(locale.t('setupMigration.source.receivingOn', { name: 'New Studio' }));
    expect(setupMigration.sources).toHaveBeenCalledTimes(2);
    expect(deviceLink.listDevices).toHaveBeenCalledTimes(2);

    fireEvent.click((await screen.findAllByRole('radio'))[0]);
    fireEvent.click(screen.getByRole('button', { name: locale.t('setupMigration.source.next') }));
    await screen.findByText('my-notes');
    expect(screen.getByText(locale.t('setupMigration.review.skillLocalTransfer', { name: 'Mac mini' }))).toBeTruthy();
    expect(screen.getByText('conflict-notes')).toBeTruthy();
    expect(screen.getByText(locale.t('setupMigration.failure.SKILL_CONFLICT_USER_OWNED'))).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'conflict-notes' }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'conflict-notes' }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: 'my-notes' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText('already-same')).toBeNull();
    expect(screen.getByText(locale.t('setupMigration.review.present', { count: 1 }))).toBeTruthy();
    expect(screen.getByText('Blender MCP')).toBeTruthy();
    expect(screen.getByText(locale.t('setupMigration.review.reason.local-only'))).toBeTruthy();
    expect(screen.getByText(locale.t('setupMigration.review.kept'))).toBeTruthy();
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

  expect(screen.getByRole('button', { name: 'setupMigration.review.expandDetails' })).toBeTruthy();

  expect(screen.queryByText('setupMigration.checklist.provider-key.title')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'setupMigration.review.secrets.title' }));
  expect(screen.getByText('setupMigration.checklist.provider-key.title')).toBeTruthy();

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

  act(() => {
    progressCb?.({ planId: 'plan-1', key: 'secrets', phase: 'running', completed: 0, total: 2 });
  });
  expect(screen.queryByText('654321')).toBeNull();

  await act(async () => {
    resolveApply({ results: [{ key: 'secrets', outcome: 'done' }], checklist: [], handledKeys: [] });
  });
  await screen.findByText('setupMigration.done.finish');
});

it('resumes a requested guide after applying preferences and quietly delivers a deferred offer on the empty home page', async () => {
  const { setupMigration } = installApi();
  setupMigration.reloadResume.mockResolvedValueOnce({
    action: 'guide',
    manual: false, migration: true, legacyMigrated: false, hasOtherDesktops: true,
  });
  render(<SetupMigrationHost />);
  await waitFor(() => expect(getFirstRunGuideState()).toMatchObject({ open: true, initialStep: 'migration' }));
  expect(setupMigration.reloadResume).toHaveBeenCalledExactlyOnceWith(3);

  cleanup();
  closeFirstRunGuide();
  vi.useFakeTimers();
  setupMigration.state.mockResolvedValue({ lastRun: null, pendingMigrationOffer: true });
  const home = (suspended: boolean) => <><SetupMigrationHost /><HomeMigrationHint ownerId="owner" suspended={suspended} /></>;
  const view = render(home(true));
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(setupMigration.firstRunGuide).toHaveBeenCalledExactlyOnceWith({ pendingOnly: true });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText('firstRunGuide.steps.migration')).toBeNull();
  expect(setupMigration.dismiss).not.toHaveBeenCalled();
  view.rerender(home(false));
  expect(screen.getByText('firstRunGuide.steps.migration')).toBeTruthy();
  expect(setupMigration.dismiss).toHaveBeenCalledExactlyOnceWith({ kind: 'pending-offer' });
  expect(setupMigration.preview).not.toHaveBeenCalled();
  expect(getSetupMigrationState().open).toBe(false);
  expect(getFirstRunGuideState().open).toBe(false);
});

it('degrades sign-in guide to a non-intrusive offer banner when the user is already typing', async () => {
  const { setupMigration } = installApi();
  setupMigration.firstRunGuide.mockResolvedValueOnce({ show: true, migration: false, legacyMigrated: false });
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
    showSetupMigrationOfferBanner({ kind: 'guide', legacyMigrated: false });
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

it('skips listDevices when Device Link getState reports stopped', async () => {
  const { deviceLink } = installApi();
  Object.assign(deviceLink, { getState: vi.fn(async () => ({ linkStatus: 'stopped' })) });
  render(<SetupMigrationDialog />);
  act(() => openSetupMigration());
  await screen.findByText('Mac mini');
  expect(deviceLink.listDevices).not.toHaveBeenCalled();
});

it('requires an explicit opt-in for account memory and accepts it as the only selection', async () => {
  const { setupMigration } = installApi();
  setupMigration.preview.mockResolvedValueOnce({
    ...plan, plugins: [], settings: [], access: [], providers: [], checklist: [],
    userMemory: { key: 'user-memory', state: 'ready' },
  });
  setupMigration.apply.mockResolvedValueOnce({
    results: [{ key: 'user-memory', outcome: 'done' }], checklist: [], handledKeys: [],
  });
  render(<SetupMigrationDialog />);
  await act(async () => { openSetupMigration(); });
  const [source] = screen.getAllByRole('radio');
  if (!(source as HTMLInputElement).checked) fireEvent.click(source);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.source.next' }));
  });
  const box = await screen.findByRole('checkbox', { name: 'setupMigration.review.userMemory' });
  expect((box as HTMLInputElement).checked).toBe(false);
  fireEvent.click(box);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'setupMigration.review.start' }));
  });
  await waitFor(() => expect(setupMigration.apply).toHaveBeenCalledWith({
    planId: 'plan-1', keys: ['user-memory'], approvedPluginKeys: [],
  }));
  await screen.findByText('setupMigration.done.finish');
});

it('shows excluded tasks in preview and after copying the eligible ones', async () => {
  const { deviceLink } = installApi();
  const taskMigration = async (device: string | null, request: Record<string, unknown>) => {
    if (request.action === 'caps') return { projectCopy: true, projects: device ? ['/one'] : [] };
    return {
      projectReport: {
        source: '/one', destination: '/local', sessions: 4, restored: 1, unchanged: 0,
        conflicts: [], skipped: [], omitted: { feishu: 2, companion: 1 }, complete: false,
        token: request.action === 'project-preview' ? 'preview1' : undefined,
      },
    };
  };
  Object.assign(deviceLink, { taskMigration });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '/one' }));
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.preview' }));
  await screen.findByText('setupMigration.projects.reasons.feishu · 2');
  expect(screen.getByText('setupMigration.projects.reasons.companion · 1')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.apply' }));
  await screen.findByText('setupMigration.projects.incomplete');
  expect(screen.getByText('setupMigration.projects.reasons.feishu · 2')).toBeTruthy();
});

it('compares selected projects, isolates failures, and applies only confirmed previews', async () => {
  const { deviceLink, setupMigration } = installApi();
  const transport = vi.fn(async (device: string | null, request: Record<string, unknown>) => {
    if (request.action === 'caps')
      return { projectCopy: true, projects: device ? ['/one', '/two', '/other'] : [] };
    if (request.source === '/two') throw Error('MIGRATION_DIRECT_UNAVAILABLE');
    return {
      projectReport: {
        source: '/one',
        destination: '/local',
        token: request.action === 'project-preview' ? 'preview1' : undefined,
        conflicts: [],
        skipped: [],
        complete: request.action === 'project-apply',
      },
    };
  });
  Object.assign(deviceLink, { taskMigration: transport });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
  for (const name of ['/one', '/two']) fireEvent.click(await screen.findByRole('checkbox', { name }));
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.preview' }));
  await screen.findByText('setupMigration.projects.failed');
  expect(
    transport.mock.calls.filter(([, req]) => req.action === 'project-preview').map(([, req]) => req.source),
  ).toEqual(['/one', '/two']);
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.apply' }));
  await screen.findByText('setupMigration.projects.report');
  expect(transport).toHaveBeenCalledWith(null, {
    action: 'project-apply',
    token: 'preview1',
    resolution: 'keep',
  });
  expect(setupMigration.apply).not.toHaveBeenCalled();
});

it('does not transfer projects when the source has no project capability', async () => {
  const { deviceLink } = installApi();
  const transport = vi.fn(async () => ({ supported: true, projects: ['/private'] }));
  Object.assign(deviceLink, { taskMigration: transport });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
  await screen.findByText('setupMigration.projects.unavailable');
  expect(screen.queryByText('/private')).toBeNull();
  expect(transport).toHaveBeenCalledTimes(2);
});

it.each([
  ['[PRECONDITION_FAILED] MIGRATION_ACCESS_REVOKED', 'accessRequired'],
  ['MIGRATION_TARGET_INVALID', 'failed'],
] as const)('does not offer to resume a preview after %s', async (reason, message) => {
  const { deviceLink } = installApi();
  const ids: string[] = [];
  let rejectPreview!: (error: Error) => void;
  Object.assign(deviceLink, {
    taskMigration: async (device: string | null, request: { action: string; transferIds: string[] }) => {
      if (request.action === 'caps')
        return { projectCopy: true, projectBatch: true, projectResume: true, projects: device ? ['/a'] : [] };
      if (request.action !== 'project-batch') return {};
      ids.push(request.transferIds[0]);
      if (ids.length === 1) return new Promise((_, reject) => { rejectPreview = reject; });
      return { comparisons: [{ source: '/a', error: 'MIGRATION_ACCESS_REVOKED' }] };
    },
  });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '/a' }));
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.preview' }));
  await screen.findByText('setupMigration.projects.waiting');
  expect(screen.queryByRole('button', { name: 'setupMigration.review.start' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'setupMigration.projects.apply' })).toBeNull();
  expect(screen.queryByText('setupMigration.projects.previewReady')).toBeNull();
  expect(screen.queryByText('setupMigration.projects.interrupted')).toBeNull();
  await act(async () => rejectPreview(new Error(reason)));
  await screen.findByText('setupMigration.projects.' + message);
  expect(screen.queryByText('setupMigration.projects.resume')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.retry' }));
  await screen.findByText('setupMigration.projects.accessRequired');
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBeTruthy();
  expect(ids[1]).not.toBe(ids[0]);
  expect(screen.queryByText('setupMigration.projects.resume')).toBeNull();
});

it('requests a single approval for selected projects and retries only failed comparisons', async () => {
  const { deviceLink } = installApi();
  const calls: unknown[] = [];
  const transport = vi.fn(
    async (device: string | null, request: { action: string; choices?: { source: string }[] }) => {
      if (request.action === 'caps')
        return {
          projectCopy: true,
          projectBatch: true,
          projects: device ? ['/old/a', '/old/b', '/old/c'] : [],
          projectPaths: ['a', 'b'].map((name) => ({ source: '/old/' + name, relative: [name] })),
        };
      if (request.action !== 'project-batch') return {};
      calls.push(request.choices);
      return {
        comparisons: request.choices!.map(({ source }) =>
          source === '/old/b' && calls.length === 1
            ? { source, error: 'MIGRATION_DIRECT_UNAVAILABLE' }
            : {
                source,
                report: {
                  source,
                  token: source,
                  destination: source.replace('/old', '/new'),
                  conflicts: [],
                  skipped: [],
                },
              },
        ),
      };
    },
  );
  Object.assign(deviceLink, { taskMigration: transport });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
  for (const name of ['/old/a', '/old/b']) fireEvent.click(await screen.findByRole('checkbox', { name }));
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.preview' }));
  await screen.findByText('setupMigration.projects.failed');
  expect(calls).toEqual([
    [
      { source: '/old/a', target: 'auto' },
      { source: '/old/b', target: 'auto' },
    ],
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.retry' }));
  await screen.findByText('→ /new/b');
  expect(screen.getByText('→ /new/a')).toBeTruthy();
  expect(calls[1]).toEqual([{ source: '/old/b', target: 'auto' }]);
  expect(calls).toHaveLength(2);
});

it.each(['MIGRATION_TRANSFER_INTERRUPTED', '[PRECONDITION_FAILED] MIGRATION_TRANSFER_INTERRUPTED'])(
  'keeps the preview for %s, skips an applied sibling and shows final measurements and context types', async interrupted => {
  const { deviceLink } = installApi();
  const calls: string[] = [];
  translation.t = (key, values) => key + (values?.payload ? ' ' + values.payload + ' ' + values.saved : '');
  const transport = vi.fn(async (device: string | null, request: { action: string; token?: string }) => {
    const sources = ['/copy', '/resume'];
    if (request.action === 'caps') return { projectCopy: true, projectBatch: true, projects: device ? sources : [] };
    if (request.action === 'project-batch') return { comparisons: sources.map(source => ({
      source, report: { source, token: source, destination: '/dest' + source,
        transfer: { manifestOnly: true, paths: ['relay'] }, conflicts: [], skipped: [] },
    })) };
    if (request.action !== 'project-apply') throw Error('unexpected transfer');
    calls.push(request.token!);
    if (calls.length === 2) throw new Error(interrupted);
    return { projectReport: {
      source: request.token, destination: '/dest' + request.token, conflicts: [], skipped: [], complete: true,
      verification: 'verified', sessionContext: { replay: 1, native: 2, remote: 1, models: ['Gemini'] },
      transfer: { paths: ['direct'], payloadBytes: calls.length, avoidedBytes: 512 },
      environment: { sourceCli: true, targetCli: false, configFiles: 2, mcpFiles: 1 },
    } };
  });
  Object.assign(deviceLink, { taskMigration: transport });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
  for (const name of ['/copy', '/resume']) fireEvent.click(await screen.findByRole('checkbox', { name }));
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.preview' }));
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.apply' }));
  await screen.findByText('setupMigration.projects.audit.interrupted');
  expect(screen.getByText('setupMigration.projects.audit.bytes 1 B 512 B')).toBeTruthy();
  expect(screen.queryByText('setupMigration.projects.report')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.audit.resume' }));
  await screen.findByText('setupMigration.projects.audit.bytes 3 B 512 B');
  expect(screen.getAllByText('setupMigration.projects.audit.environment')).toHaveLength(2);
  expect(screen.getAllByText('setupMigration.projects.audit.replay')).toHaveLength(2);
  expect(screen.getByText('setupMigration.projects.report')).toBeTruthy();
  expect(calls).toEqual(['/copy', '/resume', '/resume']);
});

it('tracks the selected device route, resumes with the same ID and preserves transfer evidence in the report', async () => {
  const { deviceLink } = installApi();
  translation.t = (key, values) =>
    key + (values?.path ? ' ' + values.path : values?.size ? ' ' + values.size : '');
  const ids: string[] = [];
  let update: ((snapshot: DeviceLinkPeerLinksSnapshot) => void) | undefined;
  const snapshot = (path: 'direct' | 'relay') => ({
    links: [],
    relayRttMs: null,
    agentNetRoutes: [
      { deviceId: 'other', path: 'relay' as const, rttMs: 10 },
      { deviceId: 'd1', path, rttMs: 4 },
    ],
  });
  const report = { source: '/old/a', destination: '/new/a', conflicts: [], skipped: [] };
  Object.assign(deviceLink, {
    getPeerLinks: async () => snapshot('direct'),
    onPeerLinksChanged: (handler: typeof update) => {
      update = handler;
      return () => {
        update = undefined;
      };
    },
    taskMigration: async (device: string | null, request: { action: string; transferIds?: string[] }) => {
      if (request.action === 'caps')
        return {
          projectCopy: true,
          projectBatch: true,
          projectResume: true,
          projects: device ? ['/old/a'] : [],
        };
      if (request.action === 'project-apply') return { projectReport: { ...report, complete: true } };
      ids.push(request.transferIds![0]);
      if (ids.length === 1) throw new Error('DEVICE_OFFLINE');
      return {
        comparisons: [
          {
            source: report.source,
            report: {
              ...report,
              token: 'resume',
              transfer: { paths: ['direct', 'relay'], resumedBytes: 1048576 },
            },
          },
        ],
      };
    },
  });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
  await screen.findByText('setupMigration.projects.connection setupMigration.projects.direct');
  fireEvent.click(screen.getByRole('checkbox', { name: '/old/a' }));
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.preview' }));
  await screen.findByText('setupMigration.projects.interrupted');
  act(() => update!(snapshot('relay')));
  await screen.findByText('setupMigration.projects.connection setupMigration.projects.relay');
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.resume' }));
  await screen.findByText('setupMigration.projects.resumed 1.0 MB');
  expect(screen.getByText('setupMigration.projects.previewReady')).toBeTruthy();
  expect(ids[0]).toMatch(/^[a-f0-9-]{36}$/);
  expect(ids[1]).toBe(ids[0]);
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.apply' }));
  await screen.findByText('setupMigration.projects.report');
  expect(screen.queryByText('setupMigration.projects.previewReady')).toBeNull();
  expect(
    screen.getByText(
      'setupMigration.projects.used setupMigration.projects.direct → setupMigration.projects.relay',
    ),
  ).toBeTruthy();
  expect(screen.getByText('setupMigration.projects.resumed 1.0 MB')).toBeTruthy();
});

it.each([true,false])('copies by default and asks for source confirmation only on opt-in (%s)', async move => {
  const {deviceLink}=installApi();
  const report={source:'/old/a',destination:'/new/a',conflicts:[],skipped:[]};
  const calls:unknown[]=[];
  Object.assign(deviceLink,{taskMigration:async (device:string|null,request:{action:string})=>{
    if (request.action==='caps') return {projectCopy:true,projectBatch:true,projects:device?['/old/a']:[]};
    if(request.action==='project-batch') return {comparisons:[{source:report.source,report:{...report,canMove:true,token:'approved'}}]};
    calls.push(request);
    return {projectReport:{
      ...report, complete: true, verification: 'verified', checkedEntries: 3, totalEntries: 3,
      checkedSessions: 1, sessions: 1, workers: 0, matchedWorkers: 0, matchedNotes: 1, memory: 1,
      gitHistory: { branches: 2, tags: 1, stash: 1, missing: 0 },
      ...(move && { sourceFiles: 'kept', moveProblem: 'unconfirmed' }),
    }};
  }});
  render(<SetupMigrationDialog/>);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button',{name:'setupMigration.projects.choose'}));
  fireEvent.click(await screen.findByRole('checkbox',{name:'/old/a'}));
  fireEvent.click(screen.getByRole('button',{name:'setupMigration.projects.preview'}));
  const choice=await screen.findByRole('checkbox',{name:'setupMigration.projects.moveFiles'});
  expect((choice as HTMLInputElement).checked).toBe(false);
  if(move) fireEvent.click(choice);
  fireEvent.click(screen.getByRole('button',{name:move?'setupMigration.projects.applyMove':'setupMigration.projects.apply'}));
  await screen.findByText('setupMigration.projects.report');
  expect(calls).toEqual([{action:'project-apply',token:'approved',resolution:'keep',...(move&&{moveFiles:true})}]);
  expect(screen.getByText('setupMigration.projects.sourceFiles.kept')).toBeTruthy();
  for (const key of ['verified', 'counts', 'git']) {
    expect(screen.getByText('setupMigration.projects.integrity.' + key)).toBeTruthy();
  }
  expect(!!screen.queryByText('setupMigration.projects.integrity.unconfirmed')).toBe(move);
});

it.each([
  ['MIGRATION_GIT_REQUIRED', 'gitRequired'],
  ['MIGRATION_SOURCE_GIT_REQUIRED', 'sourceGitRequired'],
])('identifies the computer without Git for %s', async (error, key) => {
  const { deviceLink } = installApi();
  Object.assign(deviceLink, {
    taskMigration: async (device: string | null, request: { action: string }) =>
      request.action === 'caps'
        ? { projectCopy: true, projectBatch: true, projects: device ? ['/old/a'] : [] }
        : { comparisons: [{ source: '/old/a', error }] },
  });
  render(<SetupMigrationDialog />);
  await openAndChooseSource();
  fireEvent.click(await screen.findByRole('button', { name: 'setupMigration.projects.choose' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '/old/a' }));
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.preview' }));
  await screen.findByText('setupMigration.projects.' + key);
  expect(screen.queryByText('setupMigration.projects.failed')).toBeNull();
  expect(screen.queryByRole('button', { name: 'setupMigration.projects.apply' })).toBeNull();
});

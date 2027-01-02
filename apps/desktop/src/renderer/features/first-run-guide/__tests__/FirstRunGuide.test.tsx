// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { FirstRunGuide } from '../FirstRunGuide';
import { closeFirstRunGuide, getFirstRunGuideState, notifyFirstRunGuideCompanionImported, openFirstRunGuide, parkFirstRunGuide, parkFirstRunGuideForConnection, useFirstRunGuideConnectionDialog } from '../firstRunGuideStore';
import {
  closeSetupMigration,
  getSetupMigrationState,
  startSetupMigrationWalkthrough,
  stopSetupMigrationWalkthrough,
} from '@/features/setup-migration/setupMigrationStore';

const mock = vi.hoisted(() => ({
  providers: [{ id: 'xd', name: 'Cindy AI', connected: true }, { id: 'openai', name: 'OpenAI', connected: false }],
  balance: vi.fn(),
  preset: false,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'cloud', user: { membershipKind: 'personal' } }) }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: mock.providers, loading: false }) }));
vi.mock('@/hooks/useProviderOnboarding', () => ({ useProviderOnboarding: () => ({ xdProvider: mock.providers[0], detectedRows: [], primaryRows: [mock.preset ? { kind: 'preset', preset: { id: 'openrouter', name: 'OpenRouter' } } : { kind: 'builtin', provider: mock.providers[1] }] }) }));
vi.mock('@/hooks/useSignInToCindy', () => ({ useSignInToCindy: () => vi.fn() }));
vi.mock('@/components/settings/useProviderSubscriptionCard', () => ({ useProviderSubscriptionCard: () => null }));
vi.mock('@/components/settings/SessionImportSection', () => ({ estimateMinutes: () => 0, useFormatSize: () => String }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/components/branding/ThemeBrandLockup', () => ({ ThemeBrandLockup: () => null }));
vi.mock('@/themes/theme-service', () => ({ themeService: { getCurrentTheme: () => 'light', onDidChangeTheme: () => () => {} } }));
vi.mock('@/features/billing/api', () => ({ billingApi: { getBalance: mock.balance } }));

afterEach(() => {
  cleanup();
  closeFirstRunGuide();
  closeSetupMigration();
  stopSetupMigrationWalkthrough();
  vi.clearAllMocks();
  mock.providers = [{ id: 'xd', name: 'Cindy AI', connected: true }, { id: 'openai', name: 'OpenAI', connected: false }];
  mock.preset = false;
});

const CINDY_3D_INTRO_ACTIONS = [
  'firstRunGuide.cindy3d.next',
  'firstRunGuide.cindy3d.next',
  'firstRunGuide.cindy3d.next',
  'firstRunGuide.cindy3d.start',
] as const;

async function showModels() {
  Object.assign(window, { electronAPI: {
    localDb: { sessionImport: { scan: async () => ({ candidates: [], sources: [] }) } },
    companionImport: { sources: async () => [] },
    setupMigration: { state: async () => ({ lastRun: null }) },
  } });
  openFirstRunGuide({ manual: false, migration: false, legacyMigrated: false });
  const view = render(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  await act(async () => {});
  for (const label of CINDY_3D_INTRO_ACTIONS) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: label })); });
  }
  return view;
}

it('shows sub-cent debt as a negative available balance', async () => {
  mock.balance.mockResolvedValue({ available: '0', promotionalCredits: '0', purchasedCredits: '0', planCredits: '0', debtCredits: '0.000000001' });
  await showModels();
  expect(screen.getByText('billing.balance.title')).toBeTruthy();
  expect(screen.getByText(/^-\(<.+0[.]01\)$/)).toBeTruthy();
  expect(screen.queryByText(/0[.]00$/)).toBeNull();
});

it('keeps billing parked even when a model was already usable', async () => {
  mock.balance.mockResolvedValue(null);
  await showModels();
  fireEvent.click(screen.getByRole('button', { name: 'billing.sidebar' }));
  expect(getFirstRunGuideState().parked).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('resumes only after the requested provider becomes connected', async () => {
  mock.balance.mockResolvedValue(null);
  const view = await showModels();
  fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }));
  expect(getFirstRunGuideState().parked).toBe(true);
  mock.providers = [...mock.providers];
  view.rerender(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  expect(getFirstRunGuideState().parked).toBe(true);
  mock.providers = mock.providers.map((p) => p.id === 'openai' ? { ...p, connected: true } : p);
  view.rerender(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  expect(getFirstRunGuideState().parked).toBe(false);
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it.each([false, true])('retains a delayed balance result across steps (rejected=%s)', async (reject) => {
  let resolve!: (value: unknown) => void;
  let fail!: (error: Error) => void;
  mock.balance.mockReturnValue(new Promise((done, failed) => { resolve = done; fail = failed; }));
  await showModels();
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.next' }));
  await act(async () => {
    if (reject) fail(new Error('offline'));
    else resolve({ available: '3', promotionalCredits: '3', purchasedCredits: '0', planCredits: '0' });
  });
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.back' }));
  expect(mock.balance).toHaveBeenCalledTimes(1);
  if (reject) expect(screen.getByText('firstRunGuide.models.cindy.active')).toBeTruthy();
  if (!reject) expect(screen.getByText(/3\.00/)).toBeTruthy();
});

it.each(['preset', 'generic'])('returns after a renamed connection from the %s entry becomes usable', async (entry) => {
  mock.preset = true;
  mock.balance.mockResolvedValue(null);
  const view = await showModels();
  fireEvent.click(screen.getByRole('button', { name: entry === 'preset' ? /OpenRouter/ : 'firstRunGuide.models.own.more' }));
  expect(getFirstRunGuideState().parked).toBe(true);
  mock.providers = [...mock.providers, { id: 'my-renamed-plan-2', name: 'My renamed plan', connected: false }];
  view.rerender(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  expect(getFirstRunGuideState().parked).toBe(true);
  mock.providers = mock.providers.map((p) => p.id === 'my-renamed-plan-2' ? { ...p, connected: true } : p);
  view.rerender(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  expect(getFirstRunGuideState().parked).toBe(false);
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('forgets the previous connection wait after a manual return', async () => {
  mock.balance.mockResolvedValue(null);
  const view = await showModels();
  fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }));
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.resume.back' }));
  expect(getFirstRunGuideState().parked).toBe(false);
  act(() => parkFirstRunGuide());
  mock.providers = mock.providers.map((p) => p.id === 'openai' ? { ...p, connected: true } : p);
  view.rerender(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  expect(getFirstRunGuideState().parked).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

function ConnectionDialogProbe({ callbacks }: { callbacks: { complete?: () => void; cancel?: () => void } }) {
  const handoff = useFirstRunGuideConnectionDialog();
  callbacks.complete = handoff.complete;
  callbacks.cancel = handoff.cancel;
  return null;
}

it.each(['complete', 'cancel', 'unmount'] as const)('does not cover an unfinished OAuth dialog, then handles %s', async outcome => {
  mock.preset = true;
  mock.balance.mockResolvedValue(null);
  const view = await showModels();
  fireEvent.click(screen.getByRole('button', { name: /OpenRouter/ }));
  const callbacks: { complete?: () => void; cancel?: () => void } = {};
  view.rerender(<MemoryRouter><FirstRunGuide /><ConnectionDialogProbe callbacks={callbacks} /></MemoryRouter>);
  mock.providers = [...mock.providers, { id: 'renamed-oauth-account', name: 'OAuth account', connected: true }];
  view.rerender(<MemoryRouter><FirstRunGuide /><ConnectionDialogProbe callbacks={callbacks} /></MemoryRouter>);
  expect(getFirstRunGuideState().parked).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
  if (outcome === 'unmount') {
    view.rerender(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
    act(() => callbacks.complete?.());
  } else act(() => callbacks[outcome]?.());
  expect(getFirstRunGuideState().parked).toBe(outcome !== 'complete');
});

it('ignores an old dialog completion after the guide is closed and reopened', async () => {
  mock.balance.mockResolvedValue(null);
  const view = await showModels();
  fireEvent.click(screen.getByRole('button', { name: /OpenAI/ }));
  const callbacks: { complete?: () => void; cancel?: () => void } = {};
  view.rerender(<MemoryRouter><FirstRunGuide /><ConnectionDialogProbe callbacks={callbacks} /></MemoryRouter>);
  act(() => {
    closeFirstRunGuide();
    openFirstRunGuide({ manual: false, migration: false, legacyMigrated: false });
    parkFirstRunGuideForConnection(['xd']);
    callbacks.complete?.();
  });
  expect(getFirstRunGuideState().parked).toBe(true);
});

it('does not auto-resume the guide over Settings when Migration Assistant starts the checklist walkthrough (P0-1)', async () => {
  Object.assign(window, {
    electronAPI: {
      localDb: { sessionImport: { scan: async () => ({ candidates: [], sources: [] }) } },
      companionImport: { sources: async () => [] },
      setupMigration: { state: async () => ({ lastRun: null }) },
    },
  });
  openFirstRunGuide({
    manual: false,
    migration: true,
    legacyMigrated: false,
    recommendedSource: {
      deviceId: 'dev-old',
      name: 'Mac mini',
      platform: 'darwin',
      plugins: 2,
      skills: 1,
      providers: 0,
      mcpServers: 0,
      sshHosts: 0,
      settings: 0,
    },
  });
  render(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.migration.startFrom' }));
  expect(getFirstRunGuideState().parked).toBe(true);
  expect(getSetupMigrationState()).toMatchObject({ open: true, initialDeviceId: 'dev-old', autoPreview: true });

  act(() => {
    startSetupMigrationWalkthrough(['provider-sign-in:anthropic']);
    closeSetupMigration();
  });
  await act(async () => {});
  expect(getFirstRunGuideState().parked).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('re-checks offline desktops in place from the migration step and upgrades to direct migration once online', async () => {
  const firstRunGuideApi = vi.fn(async () => ({
    show: true,
    migration: true,
    legacyMigrated: false,
    hasOtherDesktops: true,
    recommendedSource: {
      deviceId: 'dev-old',
      name: 'Mac mini',
      platform: 'darwin',
      plugins: 1,
      skills: 0,
      providers: 0,
      mcpServers: 0,
      sshHosts: 0,
      settings: 0,
    },
    otherDesktops: [{ deviceId: 'dev-old', name: 'Mac mini', platform: 'darwin', online: true, lastSeenAt: null }],
  }));
  Object.assign(window, {
    electronAPI: {
      localDb: { sessionImport: { scan: async () => ({ candidates: [], sources: [] }) } },
      companionImport: { sources: async () => [] },
      setupMigration: { state: async () => ({ lastRun: null }), firstRunGuide: firstRunGuideApi },
    },
  });
  openFirstRunGuide({
    manual: false,
    migration: false,
    legacyMigrated: false,
    hasOtherDesktops: true,
    recommendedSource: null,
    otherDesktops: [
      { deviceId: 'dev-old', name: 'Mac mini', platform: 'darwin', online: false, lastSeenAt: null, unavailable: 'offline' },
    ],
  });
  render(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  await act(async () => {});
  expect(screen.getByText('firstRunGuide.migration.unavailableBody')).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.migration.recheck' }));
  });
  expect(firstRunGuideApi).toHaveBeenCalledWith({ recheck: true });
  expect(screen.getByRole('button', { name: 'firstRunGuide.migration.startFrom' })).toBeTruthy();
});

it('preserves currently displayed desktops when recheck returns show: false on transient Main failure', async () => {
  const firstRunGuideApi = vi.fn(async () => ({
    show: false,
    migration: false,
    legacyMigrated: false,
  }));
  Object.assign(window, {
    electronAPI: {
      localDb: { sessionImport: { scan: async () => ({ candidates: [], sources: [] }) } },
      companionImport: { sources: async () => [] },
      setupMigration: { state: async () => ({ lastRun: null }), firstRunGuide: firstRunGuideApi },
    },
  });
  openFirstRunGuide({
    manual: false,
    migration: false,
    legacyMigrated: false,
    hasOtherDesktops: true,
    recommendedSource: null,
    otherDesktops: [
      { deviceId: 'dev-old', name: 'Mac mini', platform: 'darwin', online: false, lastSeenAt: null, unavailable: 'offline' },
    ],
  });
  render(<MemoryRouter><FirstRunGuide /></MemoryRouter>);
  await act(async () => {});
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.migration.recheck' }));
  });
  expect(screen.getByText('Mac mini')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'firstRunGuide.migration.recheck' })).toBeTruthy();
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-probe">{`${location.pathname}${location.search}`}</div>;
}

async function showImportStep(order: string, status: () => Promise<unknown> = async () => null) {
  mock.balance.mockResolvedValue(null);
  let progressListener: ((view: unknown) => void) | undefined;
  let candidatesExhausted = false;
  const completed = (keys: string[]) => ({
    requestId: 'req-1',
    status: 'done' as const,
    startedAt: Date.now(),
    finishedAt: Date.now(),
    items: keys.map((key, idx) => ({
      key,
      source: 'claude' as const,
      title: `Recent task ${idx + 1}`,
      status: 'ready' as const,
      step: null,
      messagesWritten: 4,
      mode: 'native' as const,
      harness: 'cc' as const,
      issue: null,
      sessionId: `sess-${idx + 1}`,
    })),
  });
  const startMock = vi.fn(async (keys: string[]) => {
    const done = completed(keys);
    if (order === 'reply') return done;
    progressListener?.(done);
    return { ...done, status: 'running', finishedAt: null, items: [] };
  });
  const candidates = Array.from({ length: 12 }, (_, idx) => ({
    key: `claude:task-${idx + 1}`,
    source: 'claude' as const,
    id: `task-${idx + 1}`,
    title: `Recent task ${idx + 1}`,
    cwd: '/workspace/demo',
    groupKey: '/workspace/demo',
    groupName: 'demo',
    groupPath: '/workspace/demo',
    dialogue: false,
    updatedAt: Date.now() - idx * 60_000,
    archived: false,
    sizeBytes: 2048,
    missingDir: false,
    hidden: null,
    unsupportedVersion: null,
  }));
  Object.assign(window, {
    electronAPI: {
      localDb: {
        sessionImport: {
          scan: async () => ({
            candidates: candidatesExhausted ? [] : [
              { ...candidates[0], key: 'claude:offline', title: 'Offline', missingDir: null },
              { ...candidates[0], key: 'claude:gone', title: 'Gone', missingDir: true },
              ...candidates,
            ],
            hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 },
            sources: [{ id: 'claude', label: 'Claude Code', count: 12 }],
            sourceErrors: [],
            scannedAt: Date.now(),
          }),
          start: startMock,
          status,
          onProgress: (cb: (view: unknown) => void) => {
            progressListener = cb;
            return () => { progressListener = undefined; };
          },
        },
      },
      companionImport: { sources: async () => [{ id: 'openclaw:main', kind: 'openclaw', name: 'Atlas' }] },
      setupMigration: { state: async () => ({ lastRun: null }) },
    },
  });

  openFirstRunGuide({ manual: false, migration: false, legacyMigrated: false });
  render(<MemoryRouter><FirstRunGuide /><LocationProbe /></MemoryRouter>);
  await act(async () => {});
  for (const label of CINDY_3D_INTRO_ACTIONS) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: label })); });
  }
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.next' })); });

  const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
  expect(boxes).toHaveLength(12);
  expect(boxes.every((box) => !box.checked)).toBe(true);

  return {
    completed,
    startMock,
    get progress() { return progressListener; },
    exhaust: () => { candidatesExhausted = true; },
  };
}

it.each(['running', 'done'])('opens the latest import after an older %s job arrived while parked', async (status) => {
  const snapshot = Promise.withResolvers<unknown>();
  const { completed, progress } = await showImportStep('reply', () => snapshot.promise);
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.import.pick' }));
  expect(getFirstRunGuideState().parked).toBe(true);

  const old = completed(['claude:task-1']);
  const latest = { ...completed(['claude:task-2']), requestId: 'latest', startedAt: old.startedAt + 1,
    finishedAt: old.startedAt + 2, items: old.items.map(item => ({ ...item, key: 'claude:task-2', sessionId: 'sess-latest' })) };
  const running = (job: typeof old) => ({ ...job, status: 'running', finishedAt: null,
    items: job.items.map(item => ({ ...item, status: 'running', sessionId: null })) });
  act(() => progress?.(running(old)));
  if (status === 'done') act(() => progress?.(old));
  act(() => progress?.(running(latest)));
  act(() => progress?.(latest));
  snapshot.resolve(latest);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.resume.back' })); });
  expect(screen.getByText('firstRunGuide.import.readySummary')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.next' }));
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.finish.openImported' }));
  expect(screen.getByTestId('location-probe').textContent).toBe('/cc-agent/sess-latest');
});

it('restores the latest ready task when an older import reports progress while resuming from settings', async () => {
  const snapshot = Promise.withResolvers<unknown>();
  const { completed, progress } = await showImportStep('reply', () => snapshot.promise);
  fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.import.pick' }));
  expect(getFirstRunGuideState().parked).toBe(true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.resume.back' })); });

  const done = { ...completed(['claude:task-1']), startedAt: Date.now() + 1, finishedAt: Date.now() + 2 };
  const running = { ...done, status: 'running', finishedAt: null,
    items: done.items.map(item => ({ ...item, status: 'running', sessionId: null })) };
  act(() => {
    progress?.({ ...running, requestId: 'background', startedAt: done.startedAt - 1 });
    progress?.(done);
  });
  await act(async () => snapshot.resolve(running));
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.getByText('firstRunGuide.import.readySummary')).toBeTruthy();
});

it.each(['reply', 'progress-first'])('opens the ready imported task and deep-links companion rows (%s)', async (order) => {
  const status = vi.fn(async (): Promise<unknown> => null);
  const guide = await showImportStep(order, status);
  const { completed, startMock } = guide;
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Atlas/ })); });
  expect(screen.getByTestId('location-probe').textContent).toBe('/bots/roster?import=1&source=openclaw%3Amain');
  expect(getFirstRunGuideState().parked).toBe(true);

  await act(async () => {
    notifyFirstRunGuideCompanionImported('Atlas');
    fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.resume.back' }));
  });
  expect(screen.getByText('firstRunGuide.import.buddyImported')).toBeTruthy();

  fireEvent.click(screen.getAllByRole('checkbox')[0]!);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'settings.sessionImport.importCount' }));
  });
  expect(startMock).toHaveBeenCalledWith(['claude:task-1']);
  expect(guide.progress).toBeTypeOf('function');
  expect(screen.getByText('firstRunGuide.import.readySummary')).toBeTruthy();
  act(() => guide.progress?.({ ...completed([]), status: 'running', finishedAt: null }));
  expect(screen.getByText('firstRunGuide.import.readySummary')).toBeTruthy();

  act(() => parkFirstRunGuide());
  guide.exhaust();
  status.mockResolvedValueOnce({ ...completed([]), requestId: 'other', startedAt: Date.now() + 1 });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.resume.back' })); });
  expect(screen.getByText('firstRunGuide.import.readySummary')).toBeTruthy();
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.next' })); });
  expect(screen.getByRole('button', { name: 'firstRunGuide.finish.newBlank' })).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'firstRunGuide.finish.openImported' }));
  });
  expect(screen.getByTestId('location-probe').textContent).toBe('/cc-agent/sess-1');
  expect(getFirstRunGuideState().open).toBe(false);
});

/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createHashRouter, MemoryRouter, RouterProvider, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

import type { PluginMarketDetail } from '../../../../shared/pluginMarket';
import type { ContributionTransferView, MyPluginDetailView, MyPluginReleasePageView } from '../../../../shared/pluginContributions';
import type { InstalledGhost } from '../../../../shared/ghost';
import { __resetInstalledGhostsStoreForTest, readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import { PluginReviewUpdatesProvider } from '@/contexts/PluginReviewUpdatesContext';
import {
  cancelPendingPluginSuggestion,
  getPendingPluginSuggestion,
  readyPendingPluginSuggestion,
  startPendingPluginSuggestion,
  type PluginSuggestionRequest,
} from '@/features/cc-agent/pendingPluginSuggestion';
import { GhostPluginPage } from '../GhostPluginPage';
import { useCatalogDevice } from '../useCatalogDevice';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { consumeContributionIntent } from '../lib/contributionIntent';
import { marketItemSummary } from '../lib/marketDetailCache';
import { __resetPluginInstallProgressForTest } from '../lib/pluginInstallProgress';
import { pluginCatalogMemory, pluginCatalogOwnerKey, readLocalPluginSnapshot, resetPluginCatalogMemoryForTest } from '../lib/pluginCatalogMemory';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { leadingSlashInvocation, loadAllCommands, rewriteAgentSkillInvocationForDispatch } from '@/lib/slashCommands';
import { toast } from '@/lib/toast';
import { getDraft as getWorkspaceDraft, patchDraft, resetDraftWorkspaceTargets } from '@/state/newMakerDraft';

const { auth, translation, pickAndUpdateGhost, catalog, detailRenders, readmeRenders, confirmDialog, runningSnapshot } = vi.hoisted(() => ({
  runningSnapshot: new Map<string, { isRunning: boolean }>(),
  readmeRenders: vi.fn(),
  detailRenders: vi.fn(),
  confirmDialog: vi.fn(),
  catalog: { device: null as { deviceId: string; name: string } | null, useRealScope: false },
  pickAndUpdateGhost: vi.fn(),
  auth: {
    exitLocalMode: vi.fn(),
    user: { membershipKind: 'personal' },
    isAuthenticated: false,
    mode: 'local' as Parameters<typeof pluginCatalogOwnerKey>[0],
    dataOwnerId: 'navigation-owner',
    dataOwnerGeneration: 0,
  },
  translation: {
    t: ((key: string) => key) as (key: string, options?: Record<string, unknown>) => string,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  },
}));

vi.mock('../MarketPluginDetailView', async importOriginal => {
  const original = await importOriginal<typeof import('../MarketPluginDetailView')>();
  return { ...original, MarketPluginDetailView: (props: Parameters<typeof original.MarketPluginDetailView>[0]) => {
    detailRenders();
    return <original.MarketPluginDetailView {...props} />;
  } };
});
vi.mock('../PluginReadmeSection', async importOriginal => {
  const original = await importOriginal<typeof import('../PluginReadmeSection')>();
  return { ...original, PluginReadmeSection: (props: Parameters<typeof original.PluginReadmeSection>[0]) => {
    readmeRenders();
    return <original.PluginReadmeSection {...props} />;
  } };
});

vi.mock('../useCatalogDevice', async importOriginal => {
  const actual = await importOriginal<typeof import('../useCatalogDevice')>();
  return {
    ...actual,
    CatalogDeviceScope: (props: Parameters<typeof actual.CatalogDeviceScope>[0]) => catalog.useRealScope
      ? <actual.CatalogDeviceScope {...props} />
      : props.children(catalog.device, false, 1, {
        selected: catalog.device, onSelect: vi.fn(), directory: { candidates: [], target: undefined, online: false, relayOnline: false },
      }),
  };
});
vi.mock('../PluginDevicePicker', async importOriginal => ({
  ...(await importOriginal<typeof import('../PluginDevicePicker')>()),
  usePluginDeviceDirectory: () => ({ candidates: [], target: undefined, online: false, relayOnline: false }),
}));

vi.mock('../GhostPagePanelHost', () => ({
  GhostPagePanelHost: ({ ghost }: { ghost: { manifest: { id: string } } }) => (
    <aside data-testid="replacement-panel">{ghost.manifest.id}</aside>
  ),
}));

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth, useOptionalAuthUser: () => null, useOptionalDataOwnerGeneration: () => 0 }));
vi.mock('@/cindy-brain/installFlow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/cindy-brain/installFlow')>()),
  pickAndUpdateGhost,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => translation,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: confirmDialog }),
  useOptionalConfirmDialog: () => ({ confirm: confirmDialog }),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => runningSnapshot },
}));

const detail: PluginMarketDetail = {
  pluginId: 'navigation-market-plugin',
  ghostId: 'navigation-plugin',
  name: 'Navigation Plugin',
  description: 'Navigation regression fixture',
  author: 'Cindy',
  publisherKind: 'official',
  scope: 'public',
  organizationId: null,
  defaultInstall: false,
  releaseId: 'navigation-release',
  version: '1.0.0',
  publishedAt: '2026-09-07T00:00:00.000Z',
  icon: null,
  installState: 'not-installed',
  enabled: null,
  sourceType: 'server',
  sourceMarketName: null,
  manifest: {
    schemaVersion: 2,
    id: 'navigation-plugin',
    name: 'Navigation Plugin',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
  },
};

const installedWithHistory: PluginMarketDetail = {
  ...detail,
  namespace: null,
  installState: 'installed',
  updates: [
    { version: detail.version, publishedAt: new Date('2026-09-07T00:00').toISOString(), releaseNotes: 'Newest release notes' },
    { version: '0.9.0', publishedAt: new Date('2026-08-23T23:59').toISOString(), releaseNotes: 'Historical release notes A' },
    { version: '0.8.0', publishedAt: new Date('2026-07-22T00:00').toISOString(), releaseNotes: 'Historical release notes B' },
    { version: '0.7.0', publishedAt: new Date('2026-06-21T23:59').toISOString(), releaseNotes: 'Historical release notes C' },
  ],
};

function setupInstalledHistory() {
  const installed: InstalledGhost = {
    manifest: detail.manifest,
    dir: path.join('plugins', detail.ghostId), namespace: null, namespaceState: 'confirmed', enabled: true,
    publishingSource: { kind: 'public-market', pluginId: detail.pluginId },
    approval: { state: 'approved', revision: 'installed-history' },
  };
  const recommended = { ...detail, name: 'Related Plugin', ghostId: 'related', pluginId: 'related',
    manifest: { ...detail.manifest, id: 'related', name: 'Related Plugin' } };
  const snapshot = (item: PluginMarketDetail) => ({
    items: [marketItemSummary(item), marketItemSummary(recommended)],
    unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
  });
  const snapshots = vi.fn().mockResolvedValue(snapshot(installedWithHistory));
  window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
  window.electronAPI.pluginMarket.snapshot = snapshots;
  loadDetail.mockImplementation(async (id, options) =>
    id === recommended.pluginId ? recommended :
      options?.includeUpdates ? installedWithHistory : { ...installedWithHistory, updates: undefined });
  return { recommended, snapshot, snapshots };
}

const suggestion: PluginSuggestionRequest = {
  ownerId: 'navigation-owner',
  targetKey: 'local',
  workingDir: null,
  suggestion: {
    id: 'plugin:navigation',
    category: 'email',
    label: 'Navigation suggestion',
    prompt: 'Do not continue after returning from plugin details',
    pluginId: detail.ghostId,
  },
};

const loadDetail = vi.fn<(id?: string, options?: { includeReadme?: boolean; includeUpdates?: boolean }) => Promise<PluginMarketDetail>>();
const listAgentSkills = vi.fn();

beforeEach(() => {
  resetPluginCatalogMemoryForTest();
  auth.dataOwnerGeneration += 1;
  detailRenders.mockClear();
  readmeRenders.mockClear();
  confirmDialog.mockReset();
  runningSnapshot.clear();
  catalog.device = null;
  catalog.useRealScope = false;
  auth.isAuthenticated = false;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.tagName === 'MAIN' ? 800 : 150; });
  auth.mode = 'local';
  auth.dataOwnerId = 'navigation-owner';
  auth.user.membershipKind = 'personal';
  translation.i18n.language = 'en';
  translation.i18n.resolvedLanguage = 'en';
  cancelPendingPluginSuggestion();
  __resetInstalledGhostsStoreForTest();
  loadDetail.mockReset().mockImplementation(async (_id, options) => ({
    ...detail,
    ...(options?.includeReadme === false ? {} : { readme: null }),
    ...(options?.includeUpdates ? { updates: [] } : {}),
  }));
  pickAndUpdateGhost.mockReset().mockResolvedValue(undefined);
  listAgentSkills.mockReset().mockResolvedValue({ success: true, skills: [] });
  patchDraft({ vendor: 'cc' });
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    maker: {
      listDesktopCommands: async () => ({ success: true, commands: [] }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills,
    },
    sidebarSettings: {
      loadSnapshot: () => ({ hiddenMainViewGhostIds: [], dataOwnerId: null, ownerGeneration: 0 }),
      onHiddenMainViewGhostIdsChanged: () => () => {},
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      legacyRecoveryStatus: vi.fn().mockResolvedValue({ state: 'none' }),
      recentUsageSync: () => ({ ids: [] }),
      onChanged: () => () => {},
      onRecentUsageChanged: () => () => {},
    },
    pluginMarket: {
      onInstallProgress: () => () => undefined,
      recommendations: async () => [],
      query: async (input: { query?: string; cursor?: string | null }) => {
        const snapshot = await window.electronAPI.pluginMarket.snapshot();
        return { ...snapshot, items: snapshot.items.filter(item => !input.query || item.name.toLowerCase().includes(input.query.toLowerCase())),
          nextCursor: null, counts: { all: snapshot.items.length, public: snapshot.items.length, organization: 0, personal: 0, custom: 0 } };
      },
      snapshot: async () => ({
        items: [detail],
        unavailableReason: null,
        customSourceNames: [],
        unavailableCustomSourceNames: [],
      }),
      detail: loadDetail,
      onUpdateConsentHoldsChanged: () => () => {},
    },
    setApplicationMenuLocale: async () => {},
  });
});

function sourceChoice(name: RegExp) {
  return within(screen.getByRole('radiogroup', { name: 'settings.ghosts.page.filtersAria' })).getByRole('radio', { name });
}
function selectedSource() {
  return within(screen.getByRole('radiogroup', { name: 'settings.ghosts.page.filtersAria' }))
    .getAllByRole('radio').find(radio => radio.getAttribute('aria-checked') === 'true')?.textContent;
}

function openPluginSearch() {
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.search' }));
  return screen.getByRole('textbox', { name: 'settings.ghosts.page.search' });
}

it('opens a shared package before the selected remote plugin catalogue', async () => {
  catalog.device = { deviceId: 'remote-computer', name: 'Remote Computer' };
  render(<MemoryRouter initialEntries={['/plugins?share=' + 's'.repeat(32)]}><GhostPluginPage /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: 'sharing.localSignIn' })).toBeTruthy();
  expect(loadDetail).not.toHaveBeenCalled();
});

afterEach(() => {
  act(() => __resetPluginInstallProgressForTest());
  vi.useRealTimers();
  cleanup();
  clearDraft(NEW_MAKER_DRAFT_KEY);
  resetDraftWorkspaceTargets();
  cancelPendingPluginSuggestion();
  __resetInstalledGhostsStoreForTest();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function RetirementNavigation() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate('/plugins?ghost=ios-simulator')}>Select legacy plugin</button>
      <button onClick={() => navigate('/plugins?retired=ios-simulator')}>Open retirement notice</button>
    </>
  );
}

function page(entry: string, withRetirementNavigation = false) {
  return (
    <MemoryRouter initialEntries={[entry]}>
      {withRetirementNavigation && <RetirementNavigation />}
      <GhostPluginPage />
    </MemoryRouter>
  );
}

it('switches a remembered remote catalog to the exact local plugin settings', async () => {
  catalog.useRealScope = true;
  auth.isAuthenticated = true;
  const previousOwner = getDataOwnerGeneration();
  setDataOwnerGeneration(auth.dataOwnerId);
  const installed: InstalledGhost = {
    manifest: { ...detail.manifest, name: 'Bound Droid', settingsHtml: 'settings.html' },
    dir: 'plugins/_ns/acme/navigation-plugin', namespace: 'acme', namespaceState: 'confirmed',
    enabled: false, approval: { state: 'approved', revision: 'bound-droid' },
  };
  const decoy: InstalledGhost = { ...installed, dir: 'plugins/_ns/other/navigation-plugin', namespace: 'other',
    manifest: { ...installed.manifest, name: 'Other Droid' } };
  window.electronAPI.ghosts.listSync = () => ({ ghosts: [decoy, installed] });
  function EntryWithoutPage() {
    const { device, selectDevice } = useCatalogDevice();
    const navigate = useNavigate();
    const { search } = useLocation();
    return <>
      <button onClick={() => selectDevice({ deviceId: 'remote-computer', name: 'Remote Computer' })}>Remember remote catalog</button>
      <button onClick={() => navigate('/plugins?ghost=_ns__acme__navigation-plugin&section=settings&device=local')}>Open local plugin settings</button>
      <output aria-label="catalog scope">{device?.name ?? 'Local computer'}</output>
      <output aria-label="plugin link query">{search}</output>
    </>;
  }
  function WithPage() {
    const { pathname } = useLocation();
    return pathname === '/plugins' ? <GhostPluginPage /> : null;
  }
  try {
    render(<MemoryRouter initialEntries={['/new']}><EntryWithoutPage /><WithPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Remember remote catalog' }));
    expect(screen.getByLabelText('catalog scope').textContent).toBe('Remote Computer');
    fireEvent.click(screen.getByRole('button', { name: 'Open local plugin settings' }));
    expect(await screen.findByRole('heading', { name: 'Bound Droid' })).toBeTruthy();
    const configuration = screen.getByRole('region', { name: 'settings.ghosts.detail.configurationTitle' });
    const settings = within(configuration).getByText('settings.ghosts.detail.settingsTitle');
    const target = settings.closest('[tabindex="-1"]');
    expect(target).not.toBeNull();
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(target);
    expect(document.activeElement).toBe(target);
    expect(screen.queryByRole('heading', { name: 'Other Droid' })).toBeNull();
    expect(screen.getByLabelText('catalog scope').textContent).toBe('Local computer');
    expect(screen.getByLabelText('plugin link query').textContent).toBe('');
  } finally {
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

describe('installed list ordering', () => {
  function setupInstalledOrder(
    ghosts: InstalledGhost[],
    recentIds: string[] = [],
  ) {
    let currentGhosts = ghosts;
    const listSync = vi.fn(() => ({ ghosts: currentGhosts }));
    const changedListeners = new Set<(payload: { ghosts: InstalledGhost[] }) => void>();
    const recentUsageSync = vi.fn(() => ({ ids: recentIds }));
    const onRecentUsageChanged = vi.fn(() => () => {});
    Object.assign(window.electronAPI.ghosts, {
      listSync,
      onChanged: (listener: (payload: { ghosts: InstalledGhost[] }) => void) => {
        changedListeners.add(listener);
        return () => { changedListeners.delete(listener); };
      },
      recentUsageSync,
      onRecentUsageChanged,
    });
    const readOrder = () => [...screen.getByRole('main').querySelectorAll<HTMLElement>('[data-plugin-id^="installed:"]')]
      .map(row => row.dataset.pluginId);
    return {
      recentUsageSync,
      onRecentUsageChanged,
      readOrder,
      listSync,
      pushGhosts: (nextGhosts: InstalledGhost[]) => {
        currentGhosts = nextGhosts;
        changedListeners.forEach(listener => listener({ ghosts: nextGhosts }));
      },
    };
  }

  it('orders installed plugins purely by max(updatedAt, installedAt) descending and ignores recent usage', () => {
    const installed: InstalledGhost[] = [
      {
        manifest: { ...detail.manifest, id: 'alpha', name: 'Alpha' },
        dir: path.join('plugins', 'alpha'),
        enabled: true,
        approval: { state: 'approved', revision: 'order' },
        installedAt: 100,
      },
      {
        manifest: { ...detail.manifest, id: 'beta', name: 'Beta' },
        dir: path.join('plugins', 'beta'),
        enabled: true,
        approval: { state: 'approved', revision: 'order' },
        installedAt: 150,
        updatedAt: 500,
      },
      {
        manifest: { ...detail.manifest, id: 'gamma', name: 'Gamma' },
        dir: path.join('plugins', 'gamma'),
        enabled: true,
        approval: { state: 'approved', revision: 'order' },
        installedAt: 400,
        updatedAt: 200,
      },
    ];
    const { recentUsageSync, onRecentUsageChanged, readOrder, listSync } = setupInstalledOrder(installed, ['alpha']);
    readInstalledGhostsSnapshot();
    const pendingMarketData = new Promise<never>(() => {});
    window.electronAPI.pluginMarket.snapshot = () => pendingMarketData;
    window.electronAPI.pluginMarket.query = () => pendingMarketData;
    window.electronAPI.pluginMarket.recommendations = () => pendingMarketData;

    render(page('/plugins'));
    expect(screen.getByRole('button', { name: 'Alpha' })).toBeTruthy();
    expect(listSync).toHaveBeenCalledOnce();
    expect(readOrder()).toEqual(['installed:beta', 'installed:gamma', 'installed:alpha']);
    expect(recentUsageSync).not.toHaveBeenCalled();
    expect(onRecentUsageChanged).not.toHaveBeenCalled();
  });

  it('reorders when ghosts:changed delivers a newer update timestamp', () => {
    const base = (id: string, times: { installedAt?: number; updatedAt?: number }): InstalledGhost => ({
      manifest: { ...detail.manifest, id, name: id },
      dir: path.join('plugins', id),
      enabled: true,
      approval: { state: 'approved', revision: 'order' },
      ...times,
    });
    const { readOrder, pushGhosts } = setupInstalledOrder([
      base('alpha', { installedAt: 100 }),
      base('beta', { installedAt: 200 }),
    ]);
    render(page('/plugins'));
    expect(readOrder()).toEqual(['installed:beta', 'installed:alpha']);
    act(() => pushGhosts([
      base('alpha', { installedAt: 100, updatedAt: 300 }),
      base('beta', { installedAt: 200 }),
    ]));
    expect(readOrder()).toEqual(['installed:alpha', 'installed:beta']);
  });

  it('falls back to localized display name when timestamps are absent', () => {
    const installed: InstalledGhost[] = [
      {
        manifest: { ...detail.manifest, id: 'z-id', name: 'Alpha' },
        dir: path.join('plugins', 'z-id'),
        enabled: true,
        approval: { state: 'approved', revision: 'order' },
      },
      {
        manifest: { ...detail.manifest, id: 'a-id', name: 'Beta' },
        dir: path.join('plugins', 'a-id'),
        enabled: true,
        approval: { state: 'approved', revision: 'order' },
      },
    ];
    const { readOrder } = setupInstalledOrder(installed);
    const error = vi.spyOn(toast, 'error');
    render(page('/plugins'));
    expect(readOrder()).toEqual(['installed:z-id', 'installed:a-id']);
    expect(error).not.toHaveBeenCalled();
  });
});

describe('market action feedback', () => {
  async function openCard(compact: boolean) {
    const item = { ...detail, downloadStatistics: { requestCount: '123' } };
    window.electronAPI.pluginMarket.snapshot = async () => ({ items: [item], unavailableReason: null,
      customSourceNames: [], unavailableCustomSourceNames: [] });
    if (compact) window.electronAPI.pluginMarket.recommendations = async () => [item,
      ...[1, 2].map(index => ({ ...item, pluginId: `other-${index}`, ghostId: `other-${index}`, name: `Other ${index}` }))];
    const view = render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const catalog = compact
      ? within((await screen.findByText('settings.ghosts.page.todayRecommendations')).closest('section')!)
      : screen;
    const body = await catalog.findByRole('button', { name: detail.name });
    return { ...view, body, card: within(body.closest('article')!) };
  }

  it.each([
    ['market_list', false, false], ['market_list', false, true],
    ['market_search', false, false], ['market_search', false, true],
    ['market_home_recommendation', true, false], ['market_home_recommendation', true, true],
  ] as const)('keeps %s on install with compact=%s and detail=%s', async (installSource, compact, openDetail) => {
    const install = vi.fn(async () => { throw new Error('[MUTATION_CANCELLED] declined'); });
    Object.assign(window.electronAPI.pluginMarket, { install });
    let { body, card } = await openCard(compact);
    if (installSource === 'market_search') {
      fireEvent.change(openPluginSearch(), { target: { value: detail.name } });
      body = await screen.findByRole('button', { name: detail.name });
      card = within(body.closest('article')!);
    }
    if (openDetail) {
      fireEvent.click(body);
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.market.install' }));
    } else {
      fireEvent.click(card.getByRole('button', { name: 'settings.ghosts.page.installAria' }));
    }
    await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith(
      detail.pluginId, expect.objectContaining({ installSource }),
    ));
  });

  it.each([
    [false, 'body'], [false, 'arrow'], [false, 'downloads'],
    [true, 'body'], [true, 'downloads'],
  ] as const)('opens detail immediately without installation from compact=%s %s', async (compact, entry) => {
    let finish!: (value: PluginMarketDetail) => void;
    loadDetail.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const install = vi.fn();
    Object.assign(window.electronAPI.pluginMarket, { install });
    const { body, card } = await openCard(compact);
    const action = card.getByRole('button', { name: 'settings.ghosts.page.installAria' });
    fireEvent.click(entry === 'body' ? body : entry === 'arrow'
      ? card.getByRole('button', { name: 'settings.ghosts.market.detailsAria' })
      : card.getByRole('group'));
    expect(action.getAttribute('aria-busy')).not.toBe('true');
    expect(action.querySelector('.animate-spinner')).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: detail.name })).toBeTruthy();
    const detailAction = screen.getByRole('button', { name: 'settings.ghosts.market.install' });
    expect((detailAction as HTMLButtonElement).disabled).toBe(true);
    expect(detailAction.querySelector('.animate-spinner')).toBeNull();
    fireEvent.click(detailAction);
    expect(loadDetail).toHaveBeenCalledTimes(1);
    expect(install).not.toHaveBeenCalled();
    await act(async () => { finish(detail); });
    await screen.findByRole('heading', { level: 1, name: detail.name });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
    const catalog = compact
      ? within((await screen.findByText('settings.ghosts.page.todayRecommendations')).closest('section')!)
      : screen;
    expect((await catalog.findByRole('button', { name: detail.name }) as HTMLButtonElement).disabled).toBe(false);
    expect(install).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps install progress across detail and install and offers a retry with compact=%s', async compact => {
    let finishDetail!: (value: PluginMarketDetail) => void;
    let failInstall!: (error: Error) => void;
    loadDetail.mockImplementationOnce(() => new Promise(resolve => { finishDetail = resolve; }));
    const install = vi.fn(() => new Promise((_resolve, reject) => { failInstall = reject; }));
    Object.assign(window.electronAPI.pluginMarket, { install });
    vi.spyOn(toast, 'error').mockReturnValue('install-error');
    const { body, card } = await openCard(compact);
    const action = card.getByRole('button', { name: 'settings.ghosts.page.installAria' });
    fireEvent.click(action);
    const ring = () => card.getByRole('progressbar', { name: 'settings.ghosts.page.installAria' });
    expect(ring().textContent).toBe('downloadProgress.phase.preparing');
    expect(action.getAttribute('aria-hidden')).toBe('true');
    expect(card.queryByRole('status')).toBeNull();
    expect(install).not.toHaveBeenCalled();
    await act(async () => { finishDetail(detail); });
    expect(install).toHaveBeenCalledTimes(1);
    expect(ring().textContent).toBe('downloadProgress.phase.preparing');
    fireEvent.click(body);
    fireEvent.click(action);
    expect(loadDetail).toHaveBeenCalledTimes(1);
    await act(async () => { failInstall(new Error('Installation failed')); });
    expect(ring().textContent).toBe('settings.ghosts.installProgress.installFailed');
    const retry = card.getByRole('button', { name: 'settings.ghosts.page.installAria' });
    expect(retry.textContent).toBe('');
    expect((retry as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows failed detail in the page and allows a fresh explicit install after returning', async () => {
    let fail!: (error: Error) => void;
    loadDetail.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const error = vi.spyOn(toast, 'error').mockReturnValue('detail-error');
    const { body } = await openCard(false);
    fireEvent.click(body);
    expect(screen.getByRole('heading', { level: 1, name: detail.name })).toBeTruthy();
    await act(async () => { fail(new Error('Details unavailable')); });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(error).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
    const action = screen.getByRole('button', { name: 'settings.ghosts.page.installAria' });
    expect((action as HTMLButtonElement).disabled).toBe(false);
    loadDetail.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    fireEvent.click(action);
    expect(action.getAttribute('aria-busy')).toBe('true');
    await act(async () => { fail(new Error('Details unavailable')); });
    const retry = screen.getByRole('button', { name: 'settings.ghosts.page.installAria' });
    expect(retry.getAttribute('aria-busy')).not.toBe('true');
    expect((retry as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(['owner', 'mode'] as const)('retires detail feedback on %s change without clearing a newer install', async change => {
    let finishOld!: (value: PluginMarketDetail) => void;
    let failNew!: (error: Error) => void;
    loadDetail.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
    const install = vi.fn();
    Object.assign(window.electronAPI.pluginMarket, { install });
    vi.spyOn(toast, 'error').mockReturnValue('detail-error');
    const { body, rerender } = await openCard(false);
    fireEvent.click(body);
    expect(screen.getByRole('heading', { level: 1, name: detail.name })).toBeTruthy();
    if (change === 'owner') auth.dataOwnerId = 'another-owner';
    else auth.mode = 'cloud';
    rerender(page('/plugins'));
    expect(screen.queryByRole('heading', { level: 1, name: detail.name })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    loadDetail.mockImplementationOnce(() => new Promise((_resolve, reject) => { failNew = reject; }));
    const action = await screen.findByRole('button', { name: 'settings.ghosts.page.installAria' });
    fireEvent.click(action);
    expect(action.getAttribute('aria-busy')).toBe('true');
    await act(async () => { finishOld(detail); });
    expect(screen.queryByRole('heading', { level: 1, name: detail.name })).toBeNull();
    expect(action.getAttribute('aria-busy')).toBe('true');
    expect(install).not.toHaveBeenCalled();
    await act(async () => { failNew(new Error('Details unavailable')); });
    const retry = screen.getByRole('button', { name: 'settings.ghosts.page.installAria' });
    expect(retry.getAttribute('aria-busy')).not.toBe('true');
    expect((retry as HTMLButtonElement).disabled).toBe(false);
  });
});

it('defers local catalog prewarming and hidden revisions until activation', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  vi.useFakeTimers();
  const query = vi.fn(window.electronAPI.pluginMarket.query);
  window.electronAPI.pluginMarket.query = query;
  const view = (active: boolean) => <MemoryRouter initialEntries={['/plugins']}><GhostPluginPage active={active} /></MemoryRouter>;
  const warm = render(view(true));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(query.mock.calls.some(([input]) => input.counts)).toBe(true);
  expect(query.mock.calls.filter(([input]) => !input.counts).map(([input]) => [input.scope, input.sort])).toEqual([['all', 'trending']]);
  const memory = pluginCatalogMemory(pluginCatalogOwnerKey('local', auth.dataOwnerId, auth.dataOwnerGeneration, 'en'), 'local');
  const pages = memory.browser.current.pages;
  warm.unmount();
  query.mockClear();
  clock.mockReturnValue(131_000);
  const mounted = render(view(false));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(query).not.toHaveBeenCalled();
  memory.catalogRevision += 1;
  mounted.rerender(view(false));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(query).not.toHaveBeenCalled();
  expect(memory.browser.current.pages).toBe(pages);
  mounted.rerender(view(true));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(query.mock.calls.filter(([input]) => !input.counts)).toHaveLength(1);
  expect(query.mock.calls.filter(([input]) => input.counts)).toHaveLength(1);
  const reads = query.mock.calls.length;
  fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  expect(screen.getByRole('button', { name: detail.name })).toBeTruthy();
  expect(selectedSource()).toContain('settings.ghosts.page.filterAll');
  expect(query).toHaveBeenCalledTimes(reads);
  expect(sourceChoice(/publisherKind.official/).textContent).toMatch(/1$/);
  const community = sourceChoice(/publisherKind.community/);
  expect(community.textContent).toMatch(/0$/);
  fireEvent.click(community);
  expect(selectedSource()).toBe('settings.ghosts.market.publisherKind.community0');
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(query.mock.calls.slice(reads).map(([input]) => input.scope)).toEqual(['public']);
  fireEvent.click(sourceChoice(/publisherKind.official/));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(query).toHaveBeenCalledTimes(reads + 1);
});

it('reopens the installed list with a clean view while retaining catalog data after leaving the plugin route', async () => {
  const mounted = render(page('/plugins'));
  fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  await screen.findByRole('button', { name: detail.name });
  const search = openPluginSearch();
  fireEvent.change(search, { target: { value: 'Navigation' } });
  fireEvent.click(sourceChoice(/^settings\.ghosts\.market\.publisherKind\.official\d*$/));
  await screen.findByRole('button', { name: detail.name });
  fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 640 } });
  const memory = pluginCatalogMemory(pluginCatalogOwnerKey('local', auth.dataOwnerId, auth.dataOwnerGeneration, 'en'), 'local');
  const snapshot = memory.snapshot;
  mounted.unmount();
  render(page('/plugins'));
  expect(screen.getByRole('tab', { name: /settings.ghosts.page.installedSection/ }).getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByRole('main').scrollTop).toBe(0);
  expect(memory.snapshot).toBe(snapshot);
});

it.each(['few', 'failed'] as const)('hides today recommendations on %s while keeping the market reachable', async state => {
  let finish!: (items: PluginMarketDetail[]) => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<PluginMarketDetail[]>((resolve, reject) => { finish = resolve; fail = reject; });
  const recommendations = vi.fn(() => pending);
  window.electronAPI.pluginMarket.recommendations = recommendations;
  render(page('/plugins'));
  const tab = await screen.findByRole('tab', { name: /settings.ghosts.page.marketSection/ });
  fireEvent.click(tab);
  const name = 'settings.ghosts.page.todayRecommendations';
  expect(await screen.findByRole('heading', { name })).toBeTruthy();
  await waitFor(() => expect(recommendations).toHaveBeenCalledTimes(1));
  await act(async () => {
    if (state === 'failed') fail(new Error('unavailable'));
    else finish([detail, { ...detail, pluginId: 'second', ghostId: 'second' }]);
  });
  expect(tab.getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('heading', { name })).toBeNull();
  expect(await screen.findByRole('button', { name: detail.name })).toBeTruthy();
});

it.each([false, true])('asks Cindy about the displayed plugin without installing or sending (installed: %s)', async installed => {
  if (installed) setupInstalledHistory();
  else loadDetail.mockResolvedValue({ ...detail, whenToUse: 'Connect first using an app password' });
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('Keep this draft'), attachments: [] });
  function PluginOrDraft() {
    const { pathname, state } = useLocation();
    const navigate = useNavigate();
    return pathname === '/cc-agent/new' ? <button value={state?.pluginQuestionKey} onClick={() => navigate(-1)}>Return to plugin</button> : <GhostPluginPage />;
  }
  render(<MemoryRouter initialEntries={['/plugins']}><PluginOrDraft /></MemoryRouter>);
  if (!installed) fireEvent.click(await screen.findByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  fireEvent.click(await screen.findByRole('button', { name: detail.name }));
  const ask = await screen.findByRole('button', { name: 'settings.ghosts.askCindy.ask' });
  expect(getDraft(NEW_MAKER_DRAFT_KEY)?.text?.content).toHaveLength(1);
  fireEvent.click(ask);
  const key = (await screen.findByText<HTMLButtonElement>('Return to plugin')).value;
  expect(key).toMatch(/^__plugin_question__:/);
  const existing = getDraft(NEW_MAKER_DRAFT_KEY)!;
  expect(existing.text).toEqual(plainTextToTiptapDoc('Keep this draft'));
  const draft = getDraft(key)!;
  expect(draft.text!.content).toHaveLength(1);
  const [question] = draft.text!.content!;
  expect(question.content?.[0]).toMatchObject({ type: 'composerQuote', attrs: { text: expect.stringContaining(detail.name) } });
  expect(question.content?.[0].attrs?.text).toContain(detail.ghostId);
  const quote = question.content?.[0].attrs?.text;
  if (installed) {
    expect(quote).toContain('heroInstalledVersion v1.0.0');
    expect(quote).toContain('enabledLabel');
  } else {
    expect(quote).toContain(detail.description);
    expect(quote).toContain('Connect first using an app password');
    expect(quote).toContain('heroListedVersion v1.0.0');
    expect(quote).not.toContain('heroInstalledVersion');
  }
  expect(question.content?.[1].text).toContain(installed ? 'askCindy.use' : 'askCindy.discover');
  expect(draft.pendingGhostId).toBeUndefined();
  expect(draft.focusAtEnd).toBe(true);
  fireEvent.click(await screen.findByText('Return to plugin'));
  expect(await screen.findByRole('heading', { level: 1, name: detail.name })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.askCindy.ask' }));
  const next = (await screen.findByText<HTMLButtonElement>('Return to plugin')).value;
  expect(next).not.toBe(key);
  expect(getDraft(next)?.text).toEqual(draft.text);
  expect(getDraft(NEW_MAKER_DRAFT_KEY)).toEqual(existing);
  clearDraft(key);
  clearDraft(next);
});

it.each([true, false])('shows a green unread reply dot by the name and keeps details first (installed: %s)', async installed => {
  auth.mode = 'cloud';
  if (installed) setupInstalledHistory();
  Object.assign(window.electronAPI, { pluginContributions: { reviewUpdates: async () => [] } });
  const writeFeedback = vi.fn();
  Object.assign(window.electronAPI.pluginMarket, {
    feedback: async () => [{ kind: 'reply', pluginId: detail.pluginId, id: 'review', revision: 'revision', name: detail.name }],
    writeFeedback,
  });
  render(<PluginReviewUpdatesProvider>{page('/plugins')}</PluginReviewUpdatesProvider>);
  if (!installed) {
    const market = await screen.findByRole('tab', { name: /settings.ghosts.page.marketSection/ });
    fireEvent.click(market);
  }
  const item = await screen.findByRole('button', { name: detail.name });
  await waitFor(() => expect(item.querySelector('[class*="--card-status-done"]')).toBeTruthy());
  expect(item.querySelector('[title*="replyNotice"]')).toBeNull();
  expect(item.querySelector('[class*="--card-status-error"]')).toBeNull();
  expect(screen.queryByRole('button', { name: /reviews\.(replyNotice|reviewPlugin)/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.activity' })).toBeNull();
  expect(screen.getByRole('button', { name: 'settings.ghosts.contribution.myPlugins' })).toBeTruthy();
  expect(writeFeedback).not.toHaveBeenCalled();
  fireEvent.click(item);
  const tab = await screen.findByRole('tab', { name: 'settings.ghosts.reviews.tab' });
  expect(tab.getAttribute('aria-selected')).toBe('false');
  expect(tab.getAttribute('aria-description')).toBeNull();
  expect(tab.querySelector('[class*="--card-status-done"]')).toBeTruthy();
  expect(tab.querySelector('[class*="--card-status-error"]')).toBeNull();
  expect(writeFeedback).not.toHaveBeenCalled();
  writeFeedback.mockResolvedValue(true);
  fireEvent.click(tab);
  expect(tab.getAttribute('aria-selected')).toBe('true');
  await waitFor(() => expect(writeFeedback).toHaveBeenCalledWith(null, {
    action: 'read', pluginId: detail.pluginId, kind: 'reply',
  }));
  expect(tab.querySelector('[class*="--card-status-done"]')).toBeNull();
});

it('keeps new reviews as a green dot on the publish button and replies on their corresponding plugins', async () => {
  auth.mode = 'cloud';
  const { recommended } = setupInstalledHistory();
  Object.assign(window.electronAPI, { pluginContributions: { reviewUpdates: async () => [] } });
  Object.assign(window.electronAPI.pluginMarket, {
    feedback: async () => [detail, detail, detail, recommended].map(({ pluginId, ghostId }, index) =>
      ({ kind: index < 2 ? 'review' : 'reply', pluginId, name: ghostId, id: String(index), revision: String(index) })),
  });
  render(<PluginReviewUpdatesProvider>{page('/plugins')}</PluginReviewUpdatesProvider>);
  const publishBtn = await screen.findByRole('button', { name: 'settings.ghosts.contribution.myPlugins' });
  await waitFor(() => expect(publishBtn.querySelector('[class*="--card-status-done"]')).toBeTruthy());
  expect((await screen.findByRole('button', { name: detail.name })).querySelector('[class*="--card-status-done"]')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  const item = await screen.findByRole('button', { name: recommended.name });
  expect(item.querySelector('[class*="--card-status-done"]')).toBeTruthy();
  const installedTab = screen.getByRole('tab', { name: /settings.ghosts.page.installedSection/ });
  expect(installedTab.querySelector('[class*="--card-status-error"]')).toBeNull();
  expect(screen.queryByRole('button', { name: /reviews\.(replyNotice|reviewPlugin)/ })).toBeNull();
  fireEvent.click(item);
  expect((await screen.findByRole('tab', { name: 'settings.ghosts.reviews.tab' })).getAttribute('aria-selected')).toBe('false');
  expect(await screen.findByRole('heading', { name: recommended.name })).toBeTruthy();
});

it('shows the full catalog publish label while announcing unread review updates', async () => {
  auth.mode = 'cloud';
  const markReviewRead = vi.fn();
  Object.assign(window.electronAPI, { pluginContributions: {
    reviewUpdates: async () => [{
      pluginId: detail.pluginId, key: 'approval', releaseId: detail.releaseId, version: detail.version,
      sha256: null, revision: null, status: 'approved', decidedAt: detail.publishedAt, unread: true,
    }],
    markReviewRead,
  } });
  render(<PluginReviewUpdatesProvider>{page('/plugins')}</PluginReviewUpdatesProvider>);
  const publish = await screen.findByRole('button', {
    name: 'settings.ghosts.contribution.myPlugins · settings.ghosts.contribution.unreadReview',
  });
  expect(publish.textContent).toBe('settings.ghosts.contribution.myPlugins');
  act(() => publish.focus());
  expect(document.activeElement).toBe(publish);
  expect(markReviewRead).not.toHaveBeenCalled();
});

it('deals fresh recommendations on market re-entry, preserving them on detail back', async () => {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      if (target.matches('[data-featured="true"]')) {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
    }
    disconnect() {}
    unobserve() {}
  });
  const pool = Array.from({ length: 9 }, (_, index) => ({ ...detail, pluginId: `pick-${index}`,
    ghostId: `pick-${index}`, name: `Pick ${index}` }));
  const recommendations = vi.fn(async () => pool);
  window.electronAPI.pluginMarket.recommendations = recommendations;
  loadDetail.mockImplementation(async (id?: string) => pool.find(item => item.pluginId === id)!);
  render(page('/plugins'));
  const openMarket = () => fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  const cards = () => Array.from(document.querySelectorAll<HTMLElement>('[data-recommendation-id]'),
    card => card.dataset.recommendationId!);
  openMarket();
  await waitFor(() => expect(cards()).toHaveLength(3));
  const first = cards();
  const firstPick = pool.find(item => item.pluginId === first[0])!;
  fireEvent.click(screen.getByRole('button', { name: firstPick.name }));
  fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.detail.backToList' }));
  expect(cards()).toEqual(first);
  const featured = [first[0]];
  for (let i = 1; i < pool.length; i++) {
    const before = cards();
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.installedSection/ }));
    openMarket();
    expect(cards()).toHaveLength(3);
    if (i < 3) expect(cards().some(id => before.includes(id))).toBe(false);
    featured.push(cards()[0]);
  }
  expect(new Set(featured)).toEqual(new Set(pool.map(item => item.pluginId)));
  expect(recommendations).toHaveBeenCalledOnce();
});

it('installs a community recommendation and fills its slot from the original pool', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.99);
  const pool = Array.from({ length: 5 }, (_, index): PluginMarketDetail => ({ ...detail, pluginId: `pool-${index}`,
    ghostId: `pool-${index}`, name: `Pool ${index}`, publisherKind: index === 0 ? 'personal' : 'official', namespace: null,
    manifest: { ...detail.manifest, id: `pool-${index}`, name: `Pool ${index}` } }));
  let installed: InstalledGhost[] = [];
  const changed = new Set<Parameters<typeof window.electronAPI.ghosts.onChanged>[0]>();
  window.electronAPI.ghosts.listSync = () => ({ ghosts: installed });
  window.electronAPI.ghosts.onChanged = callback => { changed.add(callback); return () => { changed.delete(callback); }; };
  const recommendations = vi.fn(async () => pool);
  window.electronAPI.pluginMarket.recommendations = recommendations;
  window.electronAPI.pluginMarket.snapshot = async () => ({ items: pool.map(item => installed.some(ghost => ghost.manifest.id === item.ghostId)
    ? { ...item, installState: 'installed', enabled: true } : item), unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
  loadDetail.mockImplementation(async (id?: string) => pool.find(item => item.pluginId === id)!);
  Object.assign(window.electronAPI.pluginMarket, { install: vi.fn(async (id: string) => {
    const item = pool.find(item => item.pluginId === id)!;
    const ghost: InstalledGhost = { manifest: item.manifest, namespace: null, dir: `/plugins/${id}`, enabled: true,
      approval: { state: 'approved', revision: `approval-${id}` } };
    installed = [...installed, ghost];
    changed.forEach(callback => callback({ ghosts: installed }));
    return { ghost };
  }) });
  render(page('/plugins'));
  fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  await screen.findByText('settings.ghosts.page.todayRecommendations');
  for (let index = 0; index < 3; index++) {
    const section = screen.getByText('settings.ghosts.page.todayRecommendations').closest('section')!;
    expect(within(section).getAllByRole('button', { name: 'settings.ghosts.page.installAria' })).toHaveLength(3);
    fireEvent.click(within(section).getAllByRole('button', { name: 'settings.ghosts.page.installAria' })[0]!);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.detail.backToList' }));
    if (index < 2) await waitFor(() => expect(within(screen.getByText('settings.ghosts.page.todayRecommendations').closest('section')!)
      .getByRole('button', { name: `Pool ${index + 3}` })).toBeTruthy());
  }
  await waitFor(() => expect(screen.queryByText('settings.ghosts.page.todayRecommendations')).toBeNull());
  expect(recommendations).toHaveBeenCalledTimes(1);
});

it.each(['official', 'community'])('starts search across all plugins after browsing %s and keeps explicit search filters', async source => {
  auth.mode = 'cloud';
  Object.assign(window.electronAPI, { pluginContributions: {
    list: vi.fn().mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: detail.publishedAt }),
  } });
  const community = { ...detail, pluginId: 'community-navigation', ghostId: 'community-navigation',
    name: 'Navigation Community', publisherKind: 'personal' as const };
  window.electronAPI.pluginMarket.snapshot = async () => ({ items: [detail, community],
    unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
  render(page('/plugins'));
  fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  await screen.findByRole('button', { name: detail.name });
  expect(selectedSource()).toContain('settings.ghosts.page.filterAll');
  expect(screen.getByRole('button', { name: community.name })).toBeTruthy();
  fireEvent.click(sourceChoice(new RegExp(`publisherKind\\.${source}`)));
  let input = openPluginSearch();
  fireEvent.change(input, { target: { value: 'Navigation' } });
  expect(selectedSource()).toContain('settings.ghosts.page.filterAll');
  await screen.findByRole('button', { name: detail.name });
  await screen.findByRole('button', { name: community.name });
  fireEvent.click(sourceChoice(/publisherKind\.official/));
  fireEvent.change(input, { target: { value: 'Navigation ' } });
  expect(selectedSource()).toContain('settings.ghosts.market.publisherKind.official');
  expect(screen.queryByRole('button', { name: community.name })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.contribution.myPlugins' }));
  await screen.findByRole('heading', { name: 'settings.ghosts.contribution.myPlugins' });
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.title' }));
  input = screen.getByRole('textbox', { name: 'settings.ghosts.page.search' });
  expect((input as HTMLInputElement).value).toBe('Navigation ');
  expect(selectedSource()).toContain('settings.ghosts.market.publisherKind.official');
  expect(screen.queryByRole('button', { name: community.name })).toBeNull();
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.change(input, { target: { value: 'Navigation' } });
  await screen.findByRole('button', { name: community.name });
});

it('searches globally and reuses the original market tab without catalog reads on Escape', async () => {
  const pool = [0, 1, 2].map(index => ({ ...detail, pluginId: `today-${index}`, ghostId: `today-${index}`, name: `Today ${index}` }));
  const recommendations = vi.fn(async () => pool);
  window.electronAPI.pluginMarket.recommendations = recommendations;
  const query = vi.spyOn(window.electronAPI.pluginMarket, 'query');
  render(page('/plugins'));
  fireEvent.click(await screen.findByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  await screen.findByRole('button', { name: detail.name });
  const input = openPluginSearch();
  fireEvent.change(input, { target: { value: 'Navigation' } });
  expect(screen.queryByRole('tab', { name: /settings.ghosts.page.marketSection/ })).toBeNull();
  expect(screen.queryByText('settings.ghosts.page.todayRecommendations')).toBeNull();
  await waitFor(() => expect(query.mock.calls.filter(([input]) => input.query === 'Navigation')).toHaveLength(2));
  query.mockClear();
  await act(async () => { fireEvent.keyDown(input, { key: 'Escape' }); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(await screen.findByRole('tab', { name: /settings.ghosts.page.marketSection/, selected: true })).toBeTruthy();
  expect(recommendations).toHaveBeenCalledTimes(1);
  expect(query).not.toHaveBeenCalled();
});

it.each([
  ['cc', 'claude-code', 'cindy-plugin-creator', 'cindy:cindy-plugin-creator'],
  ['cc', 'claude-code', 'cindy:cindy-plugin-creator', 'cindy:cindy-plugin-creator'],
  ['pi', 'pi', 'cindy-plugin-creator', 'skill:cindy-plugin-creator'],
] as const)('starts plugin creation through the built-in %s command %s / %s', async (vendor, agentKind, name, runtimeCommandName) => {
  const official = { kind: 'agent-skill', source: 'skill', name, runtimeCommandName, builtIn: true };
  listAgentSkills.mockResolvedValue({ success: true, skills: [
    { kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator' },
    official,
  ] });
  patchDraft({ vendor });
  patchDraft({ workingDir: '/remote/project', deviceLinkDeviceId: 'remote-device', extraDirs: ['/unrelated'] });
  let capturedLocation: { pathname: string; state: unknown } = { pathname: '', state: null };
  function LocationCapture() {
    const loc = useLocation();
    capturedLocation = { pathname: loc.pathname, state: loc.state };
    return null;
  }
  render(
    <MemoryRouter initialEntries={['/plugins']}>
      <LocationCapture />
      <GhostPluginPage />
    </MemoryRouter>,
  );
  fireEvent.keyDown(screen.getByRole('button', { name: 'settings.ghosts.page.addPluginAria' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.ghosts.page.createWithCindy' }));
  await waitFor(() => expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeDefined());
  const draft = getDraft(NEW_MAKER_DRAFT_KEY)!;
  const text = draft.text!.content![0]!.content![0]!.text!;
  const commands = await loadAllCommands(agentKind, null);
  const selected = commands.find((command) => command.name === leadingSlashInvocation(text)?.name);
  expect(selected).toEqual(official);
  expect(draft.builtInSkillIntent).toEqual({ name: 'cindy-plugin-creator', commandName: name });
  expect(rewriteAgentSkillInvocationForDispatch(text, selected)).toBe(`/${runtimeCommandName} settings.ghosts.page.createPrompt`);
  expect(listAgentSkills).toHaveBeenCalledWith(agentKind, expect.not.objectContaining({ workingDir: '/remote/project' }));
  expect(draft.attachments).toEqual([]);
  expect(draft.focusAtEnd).toBe(true);
  expect(capturedLocation.pathname).toBe('/cc-agent/new');
  expect(capturedLocation.state).toMatchObject({
    workspacePrompt: 'dialogue',
    workspaceTargetRequest: {
      deviceId: null,
      deviceName: null,
      workingDir: null,
      explicitNoProject: true,
    },
  });
});

it.each(['missing', 'disabled', 'failed'] as const)('preserves the draft when the built-in creator is %s instead of falling back to a user Skill', async (state) => {
  const error = vi.spyOn(toast, 'error').mockReturnValue('creator-error');
  listAgentSkills.mockResolvedValue({ success: state !== 'failed', skills: [
    { kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator' },
    ...(state === 'disabled' ? [{ kind: 'agent-skill', source: 'skill', name: 'cindy:cindy-plugin-creator', builtIn: true, enabled: false }] : []),
  ] });
  const original = { text: plainTextToTiptapDoc('Existing draft'), attachments: [] };
  saveDraft(NEW_MAKER_DRAFT_KEY, original);
  patchDraft({ workingDir: '/existing/project' });
  render(page('/plugins'));
  fireEvent.keyDown(screen.getByRole('button', { name: 'settings.ghosts.page.addPluginAria' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.ghosts.page.createWithCindy' }));
  await waitFor(() => expect(error).toHaveBeenCalledWith('settings.ghosts.page.creatorUnavailable'));
  expect(getDraft(NEW_MAKER_DRAFT_KEY)).toEqual(original);
  expect(getWorkspaceDraft().workingDir).toBe('/existing/project');
});

it('keeps linked computer and project scope in the page heading without changing recommendation', async () => {
  Object.assign(window.electronAPI, { showOpenDirectoryDialog: vi.fn(async () => ({ canceled: false, path: '/fixture/Cindy' })) });
  Object.assign(window.electronAPI.ghosts, { workdirPrefsSync: vi.fn(() => ({ disabled: [] })) });
  render(page('/plugins'));
  fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  const recommended = await screen.findByText(detail.name);
  const scope = screen.getByRole('button', { name: 'settings.ghosts.remote.device' });
  expect(scope.closest('[data-catalog-region="heading"]')).toBeTruthy();
  expect(document.querySelector('[data-catalog-region="notice"]')).toBeNull();
  fireEvent.keyDown(scope, { key: 'ArrowDown' });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'settings.ghosts.scopePicker.ariaLabel' }), { key: 'ArrowRight' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.ghosts.scopePicker.browse' }));
  await screen.findByText('settings.ghosts.projectBanner.desc');
  expect(screen.getByText(detail.name)).toBe(recommended);
  expect(window.electronAPI.ghosts.workdirPrefsSync).toHaveBeenCalledWith('/fixture/Cindy');
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.projectBanner.backToGlobal' }));
  expect(document.querySelector('[data-catalog-region="notice"]')).toBeNull();
  expect(screen.getByText(detail.name)).toBe(recommended);
});

it('updates the selected project from a scoped push without refreshing unrelated projects', async () => {
  const installed: InstalledGhost = {
    manifest: { ...detail.manifest, name: 'Scoped Plugin' },
    dir: path.join('plugins', detail.ghostId), enabled: true,
    approval: { state: 'approved', revision: 'scoped-revision' },
  };
  let push!: (policy: { workdirKey: string; disabled: string[] }) => void;
  const workdirPrefsSync = vi.fn(() => ({ disabled: [], workdirKey: '/fixture/Cindy' }));
  Object.assign(window.electronAPI, { showOpenDirectoryDialog: async () => ({ canceled: false, path: '/fixture/Cindy/' }) });
  Object.assign(window.electronAPI.ghosts, {
    listSync: () => ({ ghosts: [installed] }), workdirPrefsSync,
    onWorkdirPrefsChanged: (callback: typeof push) => { push = callback; return () => {}; },
  });
  render(page('/plugins'));
  fireEvent.keyDown(screen.getByRole('button', { name: 'settings.ghosts.remote.device' }), { key: 'ArrowDown' });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'settings.ghosts.scopePicker.ariaLabel' }), { key: 'ArrowRight' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.ghosts.scopePicker.browse' }));
  await screen.findByText('settings.ghosts.projectBanner.desc');
  fireEvent.click(await screen.findByText('Scoped Plugin'));
  const control = await screen.findByRole('switch', { name: 'settings.ghosts.enableAria' });
  expect(control.getAttribute('aria-checked')).toBe('true');
  act(() => push({ workdirKey: '/other', disabled: [detail.ghostId] }));
  expect(control.getAttribute('aria-checked')).toBe('true');
  act(() => push({ workdirKey: '/fixture/Cindy', disabled: [detail.ghostId] }));
  expect(control.getAttribute('aria-checked')).toBe('false');
  expect(workdirPrefsSync).toHaveBeenCalledOnce();
});

it('keeps Host library actions available when a plugin is only disabled for the selected project', async () => {
  window.electronAPI.hostClientMode = true;
  const libraryOverview = vi.fn(async () => ({
    supported: true, state: 'ready', reason: null, location: 'default', customCandidate: null,
    usedBytes: 1024, fileCount: 1, diskFreeBytes: null, softLimitBytes: 1024 * 1024,
    softLimitExceeded: false, orphaned: false, legacyLibrary: null, legacyLibraryInUse: false,
  }));
  const installed: InstalledGhost = {
    manifest: { ...detail.manifest, name: 'Library Plugin', library: true },
    dir: path.join('plugins', detail.ghostId), enabled: true,
    approval: { state: 'approved', revision: 'library-revision' },
  };
  const workdirPrefsSync = vi.fn(() => ({ disabled: [detail.ghostId], workdirKey: '/fixture/Cindy' }));
  Object.assign(window.electronAPI, { showOpenDirectoryDialog: async () => ({ canceled: false, path: '/fixture/Cindy/' }) });
  Object.assign(window.electronAPI.ghosts, {
    listSync: () => ({ ghosts: [installed] }), workdirPrefsSync, libraryOverview,
  });
  render(page('/plugins'));
  fireEvent.keyDown(screen.getByRole('button', { name: 'settings.ghosts.remote.device' }), { key: 'ArrowDown' });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'settings.ghosts.scopePicker.ariaLabel' }), { key: 'ArrowRight' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.ghosts.scopePicker.browse' }));
  await screen.findByText('settings.ghosts.projectBanner.desc');
  fireEvent.click(await screen.findByText('Library Plugin'));
  expect((await screen.findByRole('switch', { name: 'settings.ghosts.enableAria' })).getAttribute('aria-checked')).toBe('false');
  const storage = screen.getByText('settings.ghosts.library.title').closest('details')!;
  fireEvent.click(storage.querySelector('summary')!);
  expect(await within(storage).findByRole('button', { name: 'settings.ghosts.library.changeLocation' })).toHaveProperty('disabled', false);
  expect(within(storage).getByRole('button', { name: 'settings.ghosts.library.deleteData' })).toHaveProperty('disabled', false);
  expect(libraryOverview).toHaveBeenCalledWith(detail.ghostId);
});

async function openFromCatalog() {
  fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  const plugin = await screen.findByText(detail.name);
  const catalog = screen.getByRole('main');
  fireEvent.scroll(catalog, { target: { scrollTop: 640 } });
  fireEvent.click(plugin);
  await screen.findByRole('button', { name: 'settings.ghosts.detail.backToList' });
  expect(catalog.isConnected).toBe(false);
}

describe('plugin page return navigation', () => {
  it.each(['catalog', 'recommendations'] as const)('uses a generic guide once for a cancelled direct install from %s', async surface => {
    const install = vi.fn(async () => { throw new Error('[MUTATION_CANCELLED] declined'); });
    Object.assign(window.electronAPI.pluginMarket, { install });
    if (surface === 'recommendations') {
      window.electronAPI.pluginMarket.recommendations = async () => [detail,
        ...[1, 2].map(index => ({ ...detail, pluginId: `other-${index}`, ghostId: `other-${index}`, name: `Other ${index}` }))];
    }
    render(<MemoryRouter initialEntries={[{
      pathname: '/plugins', state: { pluginInstallEntry: {
        pluginId: null, ghostId: detail.ghostId, source: 'retired_feature_replacement',
        dataOwnerId: auth.dataOwnerId, dataOwnerGeneration: auth.dataOwnerGeneration,
      } },
    }]}><GhostPluginPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const region = surface === 'recommendations'
      ? within((await screen.findByText('settings.ghosts.page.todayRecommendations')).closest('section')!)
      : screen;
    const target = await region.findByRole('button', { name: detail.name });
    const installButton = (card: HTMLElement) => within(card.closest('article')!).getByRole('button', { name: 'settings.ghosts.page.installAria' });
    fireEvent.click(installButton(target));
    await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith(detail.pluginId, expect.objectContaining({
      installSource: 'retired_feature_replacement',
    })));

    fireEvent.change(openPluginSearch(), { target: { value: detail.name } });
    const searchCard = await screen.findByRole('button', { name: detail.name });
    await waitFor(() => expect(installButton(searchCard)).toHaveProperty('disabled', false));
    fireEvent.click(installButton(searchCard));
    await waitFor(() => expect(install).toHaveBeenNthCalledWith(2, detail.pluginId, expect.objectContaining({
      installSource: 'market_search',
    })));
  });

  it('uses the generic guide once and attributes a later independent install to search', async () => {
    const install = vi.fn(async () => { throw new Error('[MUTATION_CANCELLED] declined'); });
    Object.assign(window.electronAPI.pluginMarket, { install });
    const related = { ...detail, pluginId: 'related-plugin', ghostId: 'related-plugin', name: 'Related Plugin',
      manifest: { ...detail.manifest, id: 'related-plugin' } };
    const snapshot = window.electronAPI.pluginMarket.snapshot;
    window.electronAPI.pluginMarket.snapshot = async () => ({ ...await snapshot(), items: [detail, related] });
    loadDetail.mockImplementation(async id => id === related.pluginId ? related : detail);
    render(<MemoryRouter initialEntries={[{
      pathname: '/plugins', state: { pluginInstallEntry: {
        pluginId: null, ghostId: detail.ghostId, source: 'retired_feature_replacement',
        dataOwnerId: auth.dataOwnerId, dataOwnerGeneration: auth.dataOwnerGeneration,
      } },
    }]}><GhostPluginPage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    fireEvent.click(await screen.findByRole('button', { name: detail.name }));
    const recommendations = await screen.findByRole('region', { name: 'settings.ghosts.detail.morePlugins' });
    fireEvent.click(within(recommendations).getByRole('button', { name: related.name }));
    expect(await screen.findByRole('heading', { name: related.name, level: 1 })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    expect(await screen.findByRole('heading', { name: detail.name, level: 1 })).toBeTruthy();
    const installButton = () => screen.getByRole('button', { name: 'settings.ghosts.market.install' });
    await waitFor(() => expect(installButton()).toHaveProperty('disabled', false));
    fireEvent.click(installButton());
    await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith(detail.pluginId, expect.objectContaining({
      installSource: 'retired_feature_replacement',
    })));
    await waitFor(() => expect(installButton()).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));

    const query = openPluginSearch();
    fireEvent.change(query, { target: { value: detail.name } });
    const result = await screen.findByRole('button', { name: detail.name });
    fireEvent.click(within(result.closest('article')!).getByRole('button', { name: 'settings.ghosts.page.installAria' }));
    await waitFor(() => expect(install).toHaveBeenNthCalledWith(2, detail.pluginId, expect.objectContaining({
      installSource: 'market_search',
    })));
  });

  it.each(['verified-link', 'query-only', 'old-owner'] as const)('attributes market sharing from the bound deep-link marker: %s', async origin => {
    const install = vi.fn(async () => { throw new Error('[MUTATION_CANCELLED] declined'); });
    Object.assign(window.electronAPI.pluginMarket, { install });
    render(<MemoryRouter initialEntries={[{
      pathname: '/plugins', search: `?market=${detail.pluginId}`,
      ...(origin === 'query-only' ? {} : { state: { pluginInstallEntry: {
        pluginId: detail.pluginId, source: 'market_share', dataOwnerId: auth.dataOwnerId,
        dataOwnerGeneration: auth.dataOwnerGeneration - (origin === 'old-owner' ? 1 : 0),
      } } }),
    }]}><GhostPluginPage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.market.install' }));
    await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith(detail.pluginId, expect.objectContaining({
      installSource: origin === 'verified-link' ? 'market_share' : 'market_detail',
    })));
  });
  it.each(['details', 'reviews'] as const)('opens installed configuration from the market %s tab', async (tab) => {
    const manifest: PluginMarketDetail['manifest'] = {
      ...detail.manifest, command: detail.ghostId, settingsHtml: 'settings.html',
      setup: { requires: [{ anyOf: [{ kind: 'kv', key: 'mode', label: 'Mode' }] }] },
    };
    const market: PluginMarketDetail = { ...detail, manifest, namespace: null, installState: 'installed' };
    const installed: InstalledGhost = {
      manifest, dir: path.join('plugins', detail.ghostId), namespace: null, namespaceState: 'confirmed', enabled: true,
      publishingSource: { kind: 'public-market', pluginId: detail.pluginId },
      approval: { state: 'approved', revision: 'configuration-test' },
    };
    let ghosts: InstalledGhost[] = [];
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items: [marketItemSummary(ghosts.length === 0 ? detail : market)],
      unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    });
    const changed = new Set<Parameters<typeof window.electronAPI.ghosts.onChanged>[0]>();
    window.electronAPI.ghosts.listSync = () => ({ ghosts });
    window.electronAPI.ghosts.onChanged = callback => { changed.add(callback); return () => { changed.delete(callback); }; };
    window.electronAPI.ghosts.setupStatus = vi.fn().mockResolvedValue({
      ready: false, missingGroups: [[{ ref: 'kv:mode', label: 'Mode', kind: 'kv' }]], reauth: [],
    });
    let completeDetail!: (value: PluginMarketDetail) => void;
    loadDetail.mockImplementationOnce(() => new Promise(resolve => { completeDetail = resolve; }));
    confirmDialog.mockResolvedValueOnce(true);
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));

    render(page('/plugins'));
    await openFromCatalog();
    await act(async () => {
      ghosts = [installed];
      changed.forEach(callback => callback({ ghosts }));
      completeDetail(market);
    });
    const action = await screen.findByRole('button', { name: 'settings.ghosts.detail.chatAction' });
    expect(detailRenders).toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'settings.ghosts.detail.configurationTitle' })).toBeNull();
    const marketReviewTab = screen.getByRole('tab', { name: 'settings.ghosts.reviews.tab' });
    if (tab === 'reviews') fireEvent.click(marketReviewTab);
    fireEvent.click(action);
    await waitFor(() => expect(confirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      confirmText: 'settings.ghosts.setupGate.configure',
    })));
    await waitFor(() => {
      expect(marketReviewTab.isConnected).toBe(false);
      expect(screen.getByRole('tab', { name: 'settings.ghosts.market.details', selected: true })).toBeTruthy();
    });
    const configuration = await screen.findByRole('heading', { name: 'settings.ghosts.detail.configurationTitle' });
    await waitFor(() => expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(configuration));
  });

  it('shows the first three official catalog icons on the empty installed tab', async () => {
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const catalogItem = (id: string, publisherKind: 'official' | 'personal' = 'official') => ({
      ...detail,
      pluginId: id,
      ghostId: id,
      publisherKind,
      icon: {
        url: `https://example.test/${id}.png`,
        sha256: 'a'.repeat(64),
        mimeType: 'image/png',
        sizeBytes: 128,
        expiresAt,
      },
    });
    const snapshot = {
      items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    };
    window.electronAPI.pluginMarket.snapshot = async () => snapshot;
    window.electronAPI.pluginMarket.query = async () => ({
      ...snapshot,
      items: [
        catalogItem('community', 'personal'),
        catalogItem('first'),
        catalogItem('second'),
        catalogItem('third'),
        catalogItem('fourth'),
      ],
      nextCursor: null,
      counts: null,
    });

    render(page('/plugins'));

    const heading = await screen.findByRole('heading', { name: 'settings.ghosts.empty' });
    const emptyState = heading.parentElement!;
    expect(within(emptyState).getByText('settings.ghosts.emptyHint')).toBeTruthy();
    expect(within(emptyState).getByRole('button', { name: 'settings.ghosts.page.browseMarket' })).toBeTruthy();
    await waitFor(() => expect(Array.from(emptyState.querySelectorAll('img'), image => image.getAttribute('src')))
      .toEqual(['first', 'second', 'third'].map(id => `https://example.test/${id}.png`)));
  });

  it('clears the empty search when browsing the plugin market', async () => {
    render(page('/plugins'));
    fireEvent.change(openPluginSearch(), { target: { value: 'zz-no-ux-plugin' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.page.browseMarket' }));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }).getAttribute('aria-selected')).toBe('true');
    expect(selectedSource()).toContain('settings.ghosts.page.filterAll');
    expect(await screen.findByRole('button', { name: detail.name })).toBeTruthy();
  });

  it.each([['market', 'back'], ['market', 'escape'], ['installed', 'back'], ['installed', 'escape']] as const)(
    'restores the originating %s card focus after %s', async (kind, method) => {
      const name = kind === 'market' ? detail.name : 'Focus Installed';
      if (kind === 'installed') {
        window.electronAPI.ghosts.listSync = () => ({ ghosts: [{ manifest: { ...detail.manifest, name },
          dir: '/plugins/navigation-plugin', enabled: true, approval: { state: 'approved', revision: 'focus' } }] });
        window.electronAPI.pluginMarket.snapshot = async () => ({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
      }
      render(page('/plugins'));
      if (kind === 'market') fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
      const card = await screen.findByRole('button', { name });
      card.focus(); fireEvent.click(card);
      const back = await screen.findByRole('button', { name: 'settings.ghosts.detail.backToList' });
      if (method === 'back') fireEvent.click(back);
      else fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      const returned = await screen.findByRole('button', { name });
      expect(document.activeElement).toBe(returned);
    },
  );

  it('keeps more plugins on first open, after back, and across installed and market detail routes', async () => {
    const installed: InstalledGhost = {
      manifest: { ...detail.manifest, id: 'local-notes', name: 'Local Notes' },
      dir: '/plugins/local-notes', enabled: true, approval: { state: 'approved', revision: 'related' },
    };
    const available = [detail, ...['Second', 'Third', 'Fourth'].map(name => ({
      ...detail, name: `${name} Plugin`, pluginId: name.toLowerCase(), ghostId: name.toLowerCase(),
      manifest: { ...detail.manifest, id: name.toLowerCase(), name: `${name} Plugin` },
    }))];
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const listingQuery = window.electronAPI.pluginMarket.query;
    const relatedQuery = vi.fn(async () => ({
      items: available, nextCursor: null, counts: null, unavailableReason: null,
      customSourceNames: [], unavailableCustomSourceNames: [],
    }));
    window.electronAPI.pluginMarket.query = input => input.scope === 'all' && input.limit === 100 ? relatedQuery() : listingQuery(input);
    loadDetail.mockImplementation(async id => available.find(item => item.pluginId === id)!);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    let viewport = 800;
    const size = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return this.tagName === 'MAIN' ? viewport : 0;
    });
    try {
      render(page('/plugins'));
      fireEvent.click(await screen.findByRole('button', { name: 'Local Notes' }));
      const record = () => within(screen.getByRole('region', { name: 'settings.ghosts.detail.recordTitle' }));
      const facts = () => record().getByText('settings.ghosts.detail.infoTitle').closest('details')!;
      const permissions = () => record().getByText('settings.ghosts.detail.permissionsTitle').closest('details')!;
      expect(facts().open).toBe(true);
      expect(permissions().open).toBe(true);
      fireEvent.click(permissions().querySelector('summary')!);
      const more = async () => within(await screen.findByRole('region', { name: 'settings.ghosts.detail.morePlugins' }));
      const hint = 'settings.ghosts.detail.morePluginsHint';
      const names = async () => (await more()).getAllByRole('button', { name: name => name !== hint })
        .map(button => button.getAttribute('aria-label'));
      expect((await more()).getByRole('button', { name: hint })).toBeTruthy();
      expect(await names()).toEqual([detail.name, 'Second Plugin', 'Third Plugin']);
      fireEvent.click((await more()).getByRole('button', { name: detail.name }));
      expect(await screen.findByRole('heading', { name: detail.name, level: 1 })).toBeTruthy();
      expect(await names()).toEqual(['Second Plugin', 'Third Plugin', 'Fourth Plugin']);
      expect(facts().open).toBe(true);
      viewport = 0;
      fireEvent.click((await more()).getByRole('button', { name: 'Third Plugin' }));
      expect(await screen.findByRole('heading', { name: 'Third Plugin', level: 1 })).toBeTruthy();
      expect(await names()).toEqual([detail.name, 'Second Plugin', 'Fourth Plugin']);
      expect(facts().open).toBe(false);
      const install = vi.fn(async () => { throw new Error('[MUTATION_CANCELLED] declined'); });
      Object.assign(window.electronAPI.pluginMarket, { install });
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.market.install' }));
      await waitFor(() => expect(install).toHaveBeenCalledExactlyOnceWith(
        'third', expect.objectContaining({ installSource: 'market_detail_related' }),
      ));
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(await screen.findByRole('heading', { name: detail.name, level: 1 })).toBeTruthy();
      expect(await names()).toEqual(['Second Plugin', 'Third Plugin', 'Fourth Plugin']);
      expect(facts().open).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
      expect(await screen.findByRole('heading', { name: 'Local Notes', level: 1 })).toBeTruthy();
      expect(await names()).toEqual([detail.name, 'Second Plugin', 'Third Plugin']);
      expect(facts().open).toBe(true);
      expect(permissions().open).toBe(false);
      fireEvent.click((await more()).getByRole('button', { name: 'Second Plugin' }));
      expect(await screen.findByRole('heading', { name: 'Second Plugin', level: 1 })).toBeTruthy();
      expect(await names()).toEqual([detail.name, 'Third Plugin', 'Fourth Plugin']);
      fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
      expect(await screen.findByRole('heading', { name: 'Local Notes', level: 1 })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Local Notes' }));
      expect(facts().open).toBe(false);
      expect(relatedQuery).toHaveBeenCalledOnce();
    } finally {
      random.mockRestore();
      size.mockRestore();
    }
  });

  it('keeps the verified market header when first installation opens before its snapshot', async () => {
    vi.spyOn(translation, 't').mockImplementation((key, options) =>
      key === 'settings.ghosts.usage.downloadsValue'
        ? `${key} ${Object.values(options ?? {}).join(' ')}` : key);
    const official = { ...detail, namespace: null, publisherKind: 'official' as const, downloadStatistics: { requestCount: '42' } };
    let ghosts: InstalledGhost[] = [];
    let installed = false;
    const changed = new Set<Parameters<typeof window.electronAPI.ghosts.onChanged>[0]>();
    window.electronAPI.ghosts.listSync = () => ({ ghosts });
    window.electronAPI.ghosts.onChanged = callback => { changed.add(callback); return () => { changed.delete(callback); }; };
    window.electronAPI.pluginMarket.snapshot = () => installed ? new Promise(() => {}) : Promise.resolve({
      items: [official], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    loadDetail.mockResolvedValue(official);
    Object.assign(window.electronAPI.pluginMarket, { install: vi.fn(async () => {
      const ghost: InstalledGhost = { manifest: detail.manifest, instanceKey: '_root__navigation-plugin', dir: '/plugins/_ns/_root/navigation-plugin', enabled: true,
        publishingSource: { kind: 'unavailable' }, approval: { state: 'approved', revision: 'installed' } };
      installed = true; ghosts = [{ ...ghost, namespace: null, namespaceState: 'confirmed' }];
      changed.forEach(callback => callback({ ghosts })); return { ghost };
    }) });
    render(page('/plugins'));
    await openFromCatalog();
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.market.install' })); });
    const heading = await screen.findByRole('heading', { level: 1, name: detail.name });
    const identity = heading.closest('[data-v5-detail-header]')!;
    const hero = heading.closest('.plugin-detail-hero-container')!;
    const header = hero.querySelector('header')!;
    expect(identity.textContent).toContain('Cindy');
    expect(hero.querySelector('.plugin-detail-hero-facts')?.textContent).toContain('42');
    expect(identity.textContent).toContain('settings.ghosts.market.publisherKind.official');
    const source = 'settings.ghosts.detail.publicInstall';
    const information = screen.getByText('settings.ghosts.detail.infoTitle');
    fireEvent.click(information);
    const facts = within(information.closest('details')!);
    expect(facts.queryByText(source)).toBeNull();
    expect(within(header).queryByText(source)).toBeNull();
    const lines = header.querySelectorAll('p').length;
    await act(async () => {
      ghosts = ghosts.map(ghost => ({ ...ghost, namespaceState: 'confirmed' as const, publishingSource: { kind: 'public-market' as const, pluginId: detail.pluginId } }));
      changed.forEach(callback => callback({ ghosts }));
    });
    expect(facts.getByText(source)).toBeTruthy();
    expect(within(header).queryByText(source)).toBeNull();
    expect(header.querySelectorAll('p').length).toBe(lines);
  });

  it.each(['publishing', 'publishing-return', 'back', 'unmount-remount'] as const)('cancels an installation waiting for detail after %s', async target => {
    auth.mode = 'cloud';
    Object.assign(window.electronAPI, { pluginContributions: { discard: vi.fn(), prepare: vi.fn(),
      list: vi.fn().mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: detail.publishedAt }) } });
    function Navigation() {
      const navigate = useNavigate();
      return <>
        <button onClick={() => navigate('/plugins?myPlugins=1')}>Open publishing route</button>
        <button onClick={() => navigate('/plugins')}>Return to catalog route</button>
      </>;
    }
    const view = () => <MemoryRouter initialEntries={['/plugins']}><Navigation /><GhostPluginPage /></MemoryRouter>;
    let mounted = render(view());
    await openFromCatalog();
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
    vi.useFakeTimers();
    let finish!: (value: PluginMarketDetail) => void;
    loadDetail.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const install = vi.fn(() => new Promise(() => {}));
    Object.assign(window.electronAPI.pluginMarket, { install });
    await act(async () => { vi.advanceTimersByTime(31_000); fireEvent.focus(window); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.market.install' })); });
    expect(install).not.toHaveBeenCalled();
    vi.useRealTimers();
    if (target.startsWith('publishing')) {
      fireEvent.click(screen.getByRole('button', { name: 'Open publishing route' }));
      expect(screen.getByRole('heading', { name: 'settings.ghosts.contribution.myPlugins' })).toBeTruthy();
      expect(screen.queryByRole('heading', { name: detail.name })).toBeNull();
      if (target === 'publishing-return') fireEvent.click(screen.getByRole('button', { name: 'Return to catalog route' }));
    } else if (target === 'back') {
      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
    } else {
      mounted.unmount();
      mounted = render(view());
    }
    if (target !== 'publishing') await openFromCatalog();
    const fresh = { ...detail, releaseId: 'after-cancellation-v2', manifest: { ...detail.manifest, version: '2.0.0' } };
    loadDetail.mockResolvedValue(fresh);
    await act(async () => { finish(fresh); });
    expect(install).not.toHaveBeenCalled();
    if (target === 'publishing') {
      expect(screen.getByRole('heading', { name: 'settings.ghosts.contribution.myPlugins' })).toBeTruthy();
      expect(screen.queryByRole('heading', { name: detail.name })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Return to catalog route' }));
      await openFromCatalog();
    }
    const button = screen.getByRole('button', { name: 'settings.ghosts.market.install' });
    expect(button).toHaveProperty('disabled', false);
    await act(async () => { fireEvent.click(button); });
    expect(install).toHaveBeenCalledOnce();
    expect(install).toHaveBeenCalledWith(detail.pluginId, expect.objectContaining({ expectedReleaseId: fresh.releaseId, expectedManifest: fresh.manifest }));
  });

  it('publishes partial custom-source refreshes during an official outage', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const snapshots = vi.fn().mockResolvedValue({ items: [detail], unavailableReason: null,
      customSourceNames: [], unavailableCustomSourceNames: [] });
    window.electronAPI.pluginMarket.snapshot = snapshots;
    render(page('/plugins'));
    const memory = pluginCatalogMemory(pluginCatalogOwnerKey('local', auth.dataOwnerId, auth.dataOwnerGeneration, 'en'), 'local');
    await waitFor(() => expect(memory.snapshot?.items).toHaveLength(1));
    const custom = { ...detail, pluginId: 'custom-updated', ghostId: 'custom-updated', sourceType: 'local-market' as const,
      sourceMarketName: 'working', version: '2.0.0' };
    snapshots.mockResolvedValue({ items: [custom], unavailableReason: 'official offline',
      customSourceNames: ['working'], unavailableCustomSourceNames: [] });
    clock.mockReturnValue(32_000);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(memory.snapshot?.customSourceNames).toEqual(['working']));
    expect(memory.snapshot?.items.map(item => item.pluginId)).toEqual([detail.pluginId, custom.pluginId]);
    expect(memory.snapshot?.unavailableReason).toBe('official offline');
  });

  it.each([
    ['install', 'success'], ['uninstall', 'success'],
    ['install', 'failure'], ['uninstall', 'failure'],
  ] as const)('revalidates a local warm remount after an off-page %s: %s', async (change, outcome) => {
    type Snapshot = Awaited<ReturnType<typeof window.electronAPI.pluginMarket.snapshot>>;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const stable: PluginMarketDetail = { ...detail, pluginId: 'stable-market', ghostId: 'stable-tool', name: 'Stable warm card',
      manifest: { ...detail.manifest, id: 'stable-tool', name: 'Stable warm card' } };
    const ghost: InstalledGhost = { manifest: detail.manifest, dir: '/fixture/installed', namespace: null, enabled: true,
      approval: { state: 'approved', revision: 'remount-test' }, publishingSource: { kind: 'public-market', pluginId: detail.pluginId } };
    let installed = change === 'uninstall';
    const listeners = new Set<Parameters<typeof window.electronAPI.ghosts.onChanged>[0]>();
    window.electronAPI.ghosts.listSync = () => ({ ghosts: installed ? [ghost] : [] });
    window.electronAPI.ghosts.onChanged = listener => { listeners.add(listener); return () => { listeners.delete(listener); }; };
    const value = (): Snapshot => ({ items: [{ ...detail, installState: installed ? 'installed' : 'not-installed' }, stable],
      unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    const snapshots = vi.fn(async () => value());
    window.electronAPI.pluginMarket.snapshot = snapshots;
    window.electronAPI.pluginMarket.query = async input => {
      const snapshot = value();
      const items = input.excludeInstalled && installed ? [stable] : snapshot.items;
      return { ...snapshot, items, nextCursor: null,
        counts: { all: items.length, public: items.length, organization: 0, personal: 0, custom: 0 } };
    };
    const first = render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    await screen.findByText(stable.name);
    const memory = pluginCatalogMemory(pluginCatalogOwnerKey('local', auth.dataOwnerId, auth.dataOwnerGeneration, 'en'), 'local');
    await waitFor(() => expect(memory.localeReady && !memory.snapshotFlight).toBe(true));
    const pages = memory.browser.current.pages;
    first.unmount();
    installed = !installed;
    act(() => listeners.forEach(listener => listener({ ghosts: installed ? [ghost] : [] })));
    clock.mockReturnValue(10_001);
    let finish!: (next: Snapshot) => void, fail!: (error: Error) => void;
    const pending = new Promise<Snapshot>((resolve, reject) => { finish = resolve; fail = reject; });
    snapshots.mockReturnValueOnce(pending);
    const reads = snapshots.mock.calls.length;
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    expect(screen.getByText(stable.name)).toBeTruthy();
    expect(memory.browser.current.pages).toBe(pages);
    expect(snapshots).toHaveBeenCalledTimes(reads + 1);
    const getMarketRow = () => within(screen.getByText(stable.name).closest('section')!)
      .getByRole('button', { name: detail.name }).closest('article')!;
    const row = getMarketRow();
    const expectInstallState = () => {
      const actions = within(getMarketRow());
      expect(Boolean(actions.queryByText('settings.ghosts.page.installedSection'))).toBe(installed);
      expect(Boolean(actions.queryByRole('button', { name: 'settings.ghosts.page.installAria' }))).toBe(!installed);
    };
    expectInstallState();
    await act(async () => { if (outcome === 'success') finish(value()); else fail(new Error('temporary snapshot failure')); });
    if (outcome === 'success') {
      await waitFor(() => expect(memory.snapshot?.items.find(item => item.pluginId === detail.pluginId)?.installState)
        .toBe(installed ? 'installed' : 'not-installed'));
    }
    expect([...memory.browser.current.pages.values()].flat().some(item => item.pluginId === detail.pluginId)).toBe(true);
    expect(getMarketRow()).toBe(row);
    expectInstallState();
    expect(screen.getByText(stable.name)).toBeTruthy();
    expect(screen.queryByText('ccAgent.common.loading')).toBeNull();
  });

  it.each(['success', 'failure'] as const)('discards the old language snapshot and recommendations: %s', async outcome => {
    type Snapshot = Awaited<ReturnType<typeof window.electronAPI.pluginMarket.snapshot>>;
    let finish!: (value: Snapshot) => void, fail!: (error: Error) => void;
    let finishRecommendations!: (value: PluginMarketDetail[]) => void, failRecommendations!: (error: Error) => void;
    let finishLocale!: () => void;
    const english = new Promise<Snapshot>((resolve, reject) => { finish = resolve; fail = reject; });
    const oldRecommendations = new Promise<PluginMarketDetail[]>((resolve, reject) => { finishRecommendations = resolve; failRecommendations = reject; });
    const localeGate = new Promise<void>(resolve => { finishLocale = resolve; });
    const chinese: Snapshot = { items: [{ ...detail, name: 'Chinese snapshot' }], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] };
    const snapshots = vi.fn().mockReturnValueOnce(english).mockResolvedValue(chinese);
    const recommendations = vi.fn().mockReturnValueOnce(oldRecommendations).mockResolvedValue([{ ...detail, name: 'Chinese recommendation' }]);
    Object.assign(window.electronAPI.pluginMarket, { snapshot: snapshots, recommendations,
      query: async () => ({ ...chinese, items: [], counts: null, nextCursor: null }) });
    window.electronAPI.setApplicationMenuLocale = async locale => {
      if (locale === 'zh-CN') await localeGate;
      return { ok: true };
    };
    const mounted = render(page('/plugins'));
    await waitFor(() => expect(recommendations).toHaveBeenCalledOnce());
    translation.i18n.language = 'zh-CN'; translation.i18n.resolvedLanguage = 'zh-CN';
    mounted.rerender(page('/plugins'));
    const bucket = pluginCatalogMemory(pluginCatalogOwnerKey('local', auth.dataOwnerId, auth.dataOwnerGeneration, 'zh-CN'), 'local');
    const refresh = vi.fn(async () => {});
    bucket.browser.current.refresh = refresh;
    await act(async () => {
      if (outcome === 'success') { finish({ ...chinese, items: [{ ...detail, name: 'Old English snapshot' }] }); finishRecommendations([{ ...detail, name: 'Old English recommendation' }]); }
      else { fail(new Error('old snapshot failed')); failRecommendations(new Error('old recommendations failed')); }
    });
    expect(bucket.snapshot).toBeNull();
    expect(bucket.todayPool).toEqual([]);
    expect(bucket.todayLoaded).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => { finishLocale(); });
    await waitFor(() => expect(bucket.snapshot?.items[0]?.name).toBe('Chinese snapshot'));
    expect(bucket.todayPool[0]?.name).toBe('Chinese recommendation');
  });

  it.each(['success', 'failure', 'access-denied-before-focus'] as const)('waits for the foreground detail before installing: %s', async outcome => {
    render(page('/plugins'));
    await openFromCatalog();
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
    vi.useFakeTimers();
    let finish!: (value: PluginMarketDetail) => void;
    let fail!: (error: Error) => void;
    loadDetail.mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    const install = vi.fn(() => new Promise(() => {}));
    Object.assign(window.electronAPI.pluginMarket, { install });
    await act(async () => {
      vi.advanceTimersByTime(31_000);
      if (outcome !== 'access-denied-before-focus') fireEvent.focus(window);
    });
    expect(loadDetail).toHaveBeenCalledTimes(outcome === 'access-denied-before-focus' ? 1 : 2);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.market.install' })); });
    expect(install).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: detail.name })).toBeTruthy();
    const fresh = { ...detail, releaseId: 'foreground-v2', version: '2.0.0', manifest: { ...detail.manifest, version: '2.0.0' } };
    await act(async () => {
      if (outcome === 'success') finish(fresh);
      else fail(new Error(outcome === 'failure' ? 'temporary foreground failure' : '[PERMISSION_DENIED] detail revoked'));
    });
    if (outcome === 'success') {
      expect(install).toHaveBeenCalledWith(detail.pluginId, expect.objectContaining({ expectedReleaseId: fresh.releaseId, expectedManifest: fresh.manifest }));
    } else {
      expect(install).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toContain(`settings.ghosts.market.errors.${outcome === 'failure' ? 'generic' : 'accessDenied'}`);
      expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', true);
      if (outcome === 'access-denied-before-focus') expect(screen.queryByText('settings.ghosts.perm.grantsTitle')).toBeNull();
    }
    expect(loadDetail).toHaveBeenCalledTimes(2);
  });

  it.each(['generation', 'language'] as const)('invalidates catalog state and warm details together when %s changes', async boundary => {
    const mounted = render(page('/plugins'));
    await openFromCatalog();
    await screen.findByRole('button', { name: 'settings.ghosts.market.install' });
    expect(loadDetail).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
    fireEvent.change(openPluginSearch(), { target: { value: 'Navigation' } });
    if (boundary === 'generation') auth.dataOwnerGeneration += 1;
    else { translation.i18n.language = 'ja'; translation.i18n.resolvedLanguage = 'ja'; }
    mounted.rerender(page('/plugins'));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('tab', { name: /settings.ghosts.page.installedSection/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    fireEvent.click(await screen.findByRole('button', { name: detail.name }));
    await waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(2));
    await screen.findByRole('button', { name: 'settings.ghosts.market.install' });
  });

  it('refreshes a prefetched market detail when the same release is waiting to take effect', async () => {
    const { snapshot, snapshots } = setupInstalledHistory();
    const update: PluginMarketDetail = { ...installedWithHistory, readme: null, version: '1.1.0', installState: 'update-available' };
    const pending = { ...update, pendingUpdateVersion: update.version };
    snapshots.mockResolvedValue(snapshot(update));
    let changed!: () => void;
    window.electronAPI.pluginMarket.onUpdateConsentHoldsChanged = listener => {
      changed = listener;
      return () => {};
    };
    loadDetail.mockResolvedValueOnce(update).mockResolvedValue(pending);
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const card = await screen.findByRole('button', { name: detail.name });
    vi.useFakeTimers();
    fireEvent.pointerEnter(card.closest('article')!);
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(loadDetail).toHaveBeenCalledOnce();
    snapshots.mockResolvedValue(snapshot(pending));
    await act(async () => { changed(); });
    await act(async () => { fireEvent.click(card); });
    expect(screen.getByText(/settings.ghosts.detail.pendingUpdate/)).toBeTruthy();
  });

  it('prefetches only a sustained hover, opens warm details and skips unchanged background renders', async () => {
    const warm = { ...detail, readme: null, updates: [], icon: { mimeType: 'image/png', sha256: 'a'.repeat(64), sizeBytes: 42,
      url: 'https://example.invalid/icon.png?signature=first', expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() } };
    loadDetail.mockResolvedValue(warm);
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const card = await screen.findByRole('button', { name: detail.name });
    vi.useFakeTimers();
    fireEvent.pointerEnter(card.closest('article')!);
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.pointerLeave(card.closest('article')!);
    act(() => { vi.advanceTimersByTime(100); });
    expect(loadDetail).not.toHaveBeenCalled();
    fireEvent.focus(card);
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(loadDetail).toHaveBeenCalledOnce();
    act(() => { vi.advanceTimersByTime(30_001); });
    let finishRefresh!: (value: PluginMarketDetail) => void;
    loadDetail.mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve; }));
    fireEvent.click(card);
    expect(screen.getByRole('button', { name: 'settings.ghosts.remote.detailLoading' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('main').getAttribute('aria-busy')).toBeNull();
    const renders = readmeRenders.mock.calls.length;
    await act(async () => { finishRefresh({ ...warm, updates: [], icon: { ...warm.icon, url: 'https://example.invalid/icon.png?signature=second' } }); });
    expect(readmeRenders).toHaveBeenCalledTimes(renders);
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: detail.name })); });
    expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false);
    expect(loadDetail).toHaveBeenCalledTimes(2);
    const beforeForeground = detailRenders.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(30_001);
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(loadDetail).toHaveBeenCalledTimes(3);
    expect(detailRenders).toHaveBeenCalledTimes(beforeForeground);
  });

  it.each(['pending', 'completed'] as const)('uses one full detail request after a %s hover prefetch', async phase => {
    let finish = () => {};
    loadDetail.mockImplementation(async (_id, options) => {
      if (phase === 'pending' && loadDetail.mock.calls.length === 1) {
        await new Promise<void>(resolve => { finish = resolve; });
      }
      return { ...detail, ...(options?.includeReadme ? { readme: null } : {}),
        ...(options?.includeUpdates ? { updates: [{
          version: detail.version, publishedAt: detail.publishedAt, releaseNotes: 'Prefetched update',
        }] } : {}) };
    });
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const card = await screen.findByRole('button', { name: detail.name });
    vi.useFakeTimers();
    fireEvent.pointerEnter(card.closest('article')!);
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(loadDetail).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.click(card); finish(); });
    expect(loadDetail).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Prefetched update')).toBeTruthy();
  });

  it('uses the refreshed release and manifest for installation instead of cached confirmation data', async () => {
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const card = await screen.findByRole('button', { name: detail.name });
    vi.useFakeTimers();
    fireEvent.focus(card);
    await act(async () => { vi.advanceTimersByTime(250); });
    act(() => { vi.advanceTimersByTime(30_001); });
    const fresh: PluginMarketDetail = { ...detail, releaseId: 'fresh-release', version: '2.0.0', manifest: { ...detail.manifest, version: '2.0.0', notify: true } };
    let finish!: (value: PluginMarketDetail) => void;
    loadDetail.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const install = vi.fn().mockResolvedValue({ ghost: { manifest: fresh.manifest, dir: '/plugins/navigation-plugin', enabled: true } });
    Object.assign(window.electronAPI.pluginMarket, { install });
    fireEvent.click(card);
    const button = screen.getByRole('button', { name: 'settings.ghosts.remote.detailLoading' });
    expect(button).toHaveProperty('disabled', true);
    fireEvent.click(button);
    expect(install).not.toHaveBeenCalled();
    await act(async () => { finish(fresh); });
    await act(async () => { fireEvent.click(button); });
    expect(install).toHaveBeenCalledWith(detail.pluginId, expect.objectContaining({ expectedReleaseId: fresh.releaseId, expectedManifest: fresh.manifest }));
  });

  it('does not keep a prefetch response after the pointer leaves its card', async () => {
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const card = await screen.findByRole('button', { name: detail.name });
    let finish!: (value: PluginMarketDetail) => void;
    loadDetail.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.useFakeTimers();
    fireEvent.pointerEnter(card.closest('article')!);
    await act(async () => { vi.advanceTimersByTime(250); });
    fireEvent.pointerLeave(card.closest('article')!);
    await act(async () => { finish(detail); });
    fireEvent.click(card);
    expect(loadDetail).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', true);
    await act(async () => { await Promise.resolve(); });
  });

  it('keeps prefetch to one request and suppresses it while the catalog is scrolling', async () => {
    const second = { ...detail, pluginId: 'prefetch-second', name: 'Prefetch Second' };
    window.electronAPI.pluginMarket.snapshot = async () => ({ items: [detail, second],
      unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const firstCard = (await screen.findByRole('button', { name: detail.name })).closest('article')!;
    const secondCard = screen.getByRole('button', { name: second.name }).closest('article')!;
    let finish!: (value: PluginMarketDetail) => void;
    loadDetail.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.useFakeTimers();
    fireEvent.pointerEnter(firstCard);
    await act(async () => { vi.advanceTimersByTime(250); });
    fireEvent.pointerLeave(firstCard);
    fireEvent.pointerEnter(secondCard);
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(loadDetail).toHaveBeenCalledOnce();
    await act(async () => { finish(detail); });
    fireEvent.pointerLeave(secondCard);
    fireEvent.pointerEnter(secondCard);
    act(() => { vi.advanceTimersByTime(200); });
    fireEvent.scroll(screen.getByRole('main'));
    await act(async () => { vi.advanceTimersByTime(50); });
    expect(loadDetail).toHaveBeenCalledOnce();
  });

  it.each([
    ['[PERMISSION_DENIED] denied', 'accessDenied'],
    ['network failure', 'generic'],
  ])('keeps installation disabled after an unsuccessful fresh detail read: %s', async (message, errorKey) => {
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const card = await screen.findByRole('button', { name: detail.name });
    vi.useFakeTimers();
    fireEvent.focus(card);
    await act(async () => { vi.advanceTimersByTime(250); });
    act(() => { vi.advanceTimersByTime(30_001); });
    loadDetail.mockRejectedValueOnce(new Error(message));
    await act(async () => { fireEvent.click(card); });
    expect(screen.getByRole('alert').textContent).toContain(`settings.ghosts.market.errors.${errorKey}`);
    expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('main').getAttribute('aria-busy')).toBeNull();
  });
  it('opens catalog details immediately and discards a previous pending selection', async () => {
    let finishFirst!: (value: PluginMarketDetail) => void;
    const first = new Promise<PluginMarketDetail>(resolve => { finishFirst = resolve; });
    const second = { ...detail, pluginId: 'second-plugin', ghostId: 'second-plugin', name: 'Second Plugin' };
    window.electronAPI.pluginMarket.snapshot = async () => ({ items: [detail, second],
      unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    loadDetail.mockReturnValueOnce(first).mockResolvedValueOnce(second);
    const install = vi.fn();
    Object.assign(window.electronAPI.pluginMarket, { install });
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    fireEvent.click(await screen.findByRole('button', { name: detail.name }));

    const heading = screen.getByRole('heading', { level: 1, name: detail.name });
    expect(screen.getByText(detail.description!)).toBeTruthy();
    expect(screen.getByRole('main').contains(document.activeElement)).toBe(true);
    const pendingAction = screen.getByRole('button', { name: 'settings.ghosts.market.install' });
    expect(pendingAction).toHaveProperty('disabled', true);
    expect(pendingAction.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(pendingAction);
    expect(install).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    const secondCard = await screen.findByRole('button', { name: second.name });
    expect(secondCard).toHaveProperty('disabled', false);
    fireEvent.click(secondCard);
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
    await act(async () => { finishFirst({ ...detail, description: 'Stale response' }); });
    expect(screen.getByRole('heading', { level: 1, name: second.name })).toBeTruthy();
    expect(heading.isConnected).toBe(false);
    expect(screen.queryByText('Stale response')).toBeNull();
  });

  it.each(['[PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE] private detail', 'network failure'])(
    'keeps a readable unavailable detail with retry after %s', async message => {
      let fail!: (error: Error) => void;
      loadDetail.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
      render(page('/plugins'));
      fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
      fireEvent.click(await screen.findByRole('button', { name: detail.name }));
      const heading = screen.getByRole('heading', { level: 1, name: detail.name });
      await act(async () => { fail(new Error(message)); });
      const errorKey = message.startsWith('[') ? 'organizationContextUnavailable' : 'generic';
      expect(screen.getByRole('alert').textContent).toContain(`settings.ghosts.market.errors.${errorKey}`);
      expect(screen.queryByText(message)).toBeNull();
      expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', true);
      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.remote.retry' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.ghosts.market.install' })).toHaveProperty('disabled', false));
      expect(screen.getByRole('heading', { level: 1, name: detail.name })).toBe(heading);
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );
  it.each(['installed', 'update-available'] as const)(
    'opens the local detail for a shared %s plugin without installing it',
    async (installState) => {
      const installed: InstalledGhost = {
        manifest: { ...detail.manifest, name: 'Installed Plugin', version: '0.9.0' },
        dir: path.join('plugins', detail.ghostId),
        enabled: true,
        approval: { state: 'approved', revision: 'market-navigation-revision' },
      };
      window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
      loadDetail.mockResolvedValue({ ...detail, installState });
      const install = vi.fn();
      Object.assign(window.electronAPI.pluginMarket, { install });

      render(page(`/plugins?market=${detail.pluginId}`));

      await screen.findByRole('heading', { level: 1, name: 'Installed Plugin' });
      expect(loadDetail).toHaveBeenCalledWith(detail.pluginId, expect.objectContaining({ includeUpdates: true }));
      expect(install).not.toHaveBeenCalled();
    },
  );

  it.each(['update-available', 'conflict'] as const)(
    'keeps the market detail visible and refreshed after %s succeeds',
    async (installState) => {
      const installed: InstalledGhost = {
        manifest: { ...detail.manifest, name: 'Installed Plugin', version: '0.9.0' },
        dir: path.join('plugins', detail.ghostId),
        enabled: true,
        approval: { state: 'approved', revision: 'market-navigation-revision' },
      };
      const marketDetail = { ...detail, installState };
      const refreshedDetail: PluginMarketDetail = {
        ...detail,
        installState: 'installed',
        enabled: true,
        description: 'Refreshed market details after installation',
      };
      window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
      const changed = new Set<Parameters<typeof window.electronAPI.ghosts.onChanged>[0]>();
      window.electronAPI.ghosts.onChanged = (listener) => {
        changed.add(listener);
        return () => { changed.delete(listener); };
      };
      const snapshot = vi.fn(window.electronAPI.pluginMarket.snapshot);
      window.electronAPI.pluginMarket.snapshot = snapshot;
      let installationComplete = false;
      loadDetail.mockImplementation(async () =>
        installationComplete ? refreshedDetail : marketDetail,
      );
      let finishInstall!: () => void;
      const committed = new Promise<void>((resolve) => { finishInstall = resolve; });
      const install = vi.fn(async () => {
        const ghost = { ...installed, manifest: { ...installed.manifest, version: detail.version } };
        changed.forEach((listener) => listener({ ghosts: [ghost] }));
        await committed;
        installationComplete = true;
        return {
          ghost,
        };
      });
      Object.assign(window.electronAPI.pluginMarket, { install });
      render(page('/plugins'));
      await openFromCatalog();
      await screen.findByRole('heading', { level: 1, name: detail.name });
      const marketPage = screen.getByRole('main');
      const snapshotsBeforeInstall = snapshot.mock.calls.length;

      try {
        await act(async () => {
          fireEvent.click(screen.getByRole('button', {
            name: installState === 'conflict'
              ? 'settings.ghosts.market.replace'
              : 'settings.ghosts.market.update',
          }));
        });
        expect(snapshot).toHaveBeenCalledTimes(snapshotsBeforeInstall);
      } finally {
        await act(async () => { finishInstall(); });
      }

      await screen.findByText(refreshedDetail.description!);
      expect(snapshot).toHaveBeenCalledTimes(snapshotsBeforeInstall + 1);
      expect(install).toHaveBeenCalledWith(detail.pluginId, expect.objectContaining({
        expectedReleaseId: detail.releaseId,
        expectedManifest: detail.manifest,
        expectedInstalledApproval: 'approved:market-navigation-revision',
        allowSourceReplacement: installState === 'conflict',
      }));
      expect(screen.getByRole('main')).toBe(marketPage);
      expect(screen.getByRole('heading', { level: 1, name: detail.name })).toBeTruthy();
      expect(screen.getByRole('progressbar', { name: detail.name }).textContent).toBe(
        'settings.ghosts.updateAll.statusDone',
      );
      act(() => __resetPluginInstallProgressForTest());
      const toggle = screen.getByRole('switch', { name: 'settings.ghosts.enableAria' });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(screen.queryByRole('button', { name: 'settings.ghosts.market.installed' })).toBeNull();
      const setEnabled = vi.fn().mockResolvedValue({ ok: true });
      window.electronAPI.ghosts.setEnabled = setEnabled;
      fireEvent.click(toggle);
      expect(setEnabled.mock.calls[0]?.[1]).toBe(false);
    },
  );

  it('shows only the update action for a market update requiring consent on the installed card', async () => {
    const installed: InstalledGhost = {
      manifest: { ...detail.manifest, version: '0.9.0' },
      dir: path.join('plugins', detail.ghostId), namespace: null, namespaceState: 'confirmed', enabled: true,
      publishingSource: { kind: 'public-market', pluginId: detail.pluginId },
      approval: { state: 'approved', revision: 'installed-revision' },
    };
    const update: PluginMarketDetail = { ...detail, namespace: null, installState: 'update-available', updateRequiresConsent: true };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const snapshot = await window.electronAPI.pluginMarket.snapshot();
    window.electronAPI.pluginMarket.snapshot = async () => ({ ...snapshot, items: [update] });
    loadDetail.mockResolvedValue(update);
    const install = vi.fn().mockResolvedValue({ ghost: { ...installed, manifest: update.manifest } });
    Object.assign(window.electronAPI.pluginMarket, { install });

    render(page('/plugins'));
    const card = within(await screen.findByRole('button', { name: detail.name }));
    const button = await card.findByRole('button', { name: 'settings.ghosts.page.updateAria' });
    expect(button.textContent).toBe('settings.ghosts.installConsent.confirmUpdate');
    expect(card.queryByText('settings.ghosts.installConsent.updateNeedsConsent')).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(install).toHaveBeenCalledWith(update.pluginId, expect.objectContaining({
      expectedReleaseId: update.releaseId, expectedInstalledApproval: 'approved:installed-revision',
    })));
  });

  it.each([{ pendingUpdateVersion: '1.1.0' }, { updateScheduled: true as const }])(
    'removes the update banner as soon as the last download is ready (%o)', async waiting => {
      const { snapshot, snapshots } = setupInstalledHistory();
      const update: PluginMarketDetail = { ...installedWithHistory, version: '1.1.0', installState: 'update-available' };
      snapshots.mockResolvedValue(snapshot(update));
      let changed!: () => void;
      window.electronAPI.pluginMarket.onUpdateConsentHoldsChanged = listener => {
        changed = listener;
        return () => {};
      };
      render(page('/plugins'));
      const banner = await screen.findByText('settings.ghosts.page.updatesAvailable');
      snapshots.mockResolvedValue(snapshot({ ...update, ...waiting }));
      act(() => changed());
      await waitFor(() => expect(banner.isConnected).toBe(false));
      expect(screen.queryByRole('button', { name: /updateScheduledAria|page\.updateAria/ })).toBeNull();
      expect(screen.getByRole('button', { name: detail.name })).toBeTruthy();
    },
  );

  it('shows the prewarmed update notice on first render while revalidation is pending', async () => {
    const { snapshot, snapshots } = setupInstalledHistory();
    const update: PluginMarketDetail = { ...installedWithHistory, version: '1.1.0', installState: 'update-available' };
    snapshots.mockResolvedValueOnce(snapshot(update)).mockReturnValue(new Promise(() => {}));
    const memory = pluginCatalogMemory(pluginCatalogOwnerKey(auth.mode, auth.dataOwnerId, auth.dataOwnerGeneration, 'en'), 'local');
    await readLocalPluginSnapshot(memory);

    render(page('/plugins'));
    expect(screen.getByRole('button', { name: detail.name })).toBeTruthy();
    expect(screen.getByText('settings.ghosts.page.updatesAvailable')).toBeTruthy();
    expect(snapshots).toHaveBeenCalledTimes(2);
  });

  it('shows all four installed releases on first open and after returning from the list or a related plugin', async () => {
    const { recommended } = setupInstalledHistory();
    const rect = HTMLElement.prototype.getBoundingClientRect;
    const computedStyle = window.getComputedStyle;
    const isHistoricalNote = (element: Element) =>
      element.tagName === 'P' && element.textContent?.startsWith('Historical release notes');
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return isHistoricalNote(this) ? DOMRect.fromRect({ width: 400, height: 180 }) : rect.call(this);
    });
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = computedStyle(element, pseudo);
      if (isHistoricalNote(element)) style.lineHeight = '20px';
      return style;
    });
    render(page('/plugins'));
    const openInstalled = async () => fireEvent.click(await screen.findByRole('button', { name: detail.name }));
    const updates = () => within(screen.getByRole('region', { name: 'settings.ghosts.detail.recentUpdates' }));
    const older = () => updates().getByRole('button', { name: 'settings.ghosts.detail.olderUpdates 3' });
    await openInstalled();
    expect(await screen.findByText('Newest release notes')).toBeTruthy();
    expect(updates().getByText('v1.0.0')).toBeTruthy();
    expect(updates().getByText('Sep 7')).toBeTruthy();
    expect(older()).toHaveProperty('ariaExpanded', 'false');
    fireEvent.click(older());
    const rows = updates().getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    const historicalReleases = [['v0.9.0', 'Aug 23'], ['v0.8.0', 'Jul 22'], ['v0.7.0', 'Jun 21']] as const;
    for (const [index, [version, date]] of historicalReleases.entries()) {
      const row = within(rows[index]!);
      expect(row.getByText(version)).toBeTruthy();
      expect(row.getByText(date)).toBeTruthy();
      const note = row.getByText(/^Historical release notes/);
      expect(note.classList.contains('line-clamp-4')).toBe(true);
      fireEvent.click(row.getByRole('button', { name: 'settings.ghosts.detail.descriptionExpand' }));
      expect(note.classList.contains('line-clamp-4')).toBe(false);
      fireEvent.click(row.getByRole('button', { name: 'settings.ghosts.detail.descriptionCollapse' }));
      expect(note.classList.contains('line-clamp-4')).toBe(true);
    }
    fireEvent.click(updates().getByRole('button', { name: 'settings.ghosts.detail.collapseOlderUpdates' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
    await openInstalled();
    expect(older()).toBeTruthy();
    const more = within(await screen.findByRole('region', { name: 'settings.ghosts.detail.morePlugins' }));
    fireEvent.click(more.getByRole('button', { name: recommended.name }));
    await screen.findByRole('heading', { level: 1, name: recommended.name });
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    expect(updates().getByText('Newest release notes')).toBeTruthy();
    fireEvent.click(older());
    expect(updates().getAllByRole('listitem')).toHaveLength(3);
    expect(loadDetail.mock.calls.filter(([id]) => id === detail.pluginId)).toEqual([
      [detail.pluginId, { includeUpdates: true, includeReadme: false }],
    ]);
  });

  it('loads installed history once when an offline detail comes back online', async () => {
    setupInstalledHistory();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    render(page('/plugins'));
    fireEvent.click(await screen.findByRole('button', { name: detail.name }));
    await screen.findByRole('heading', { level: 1, name: detail.name });
    expect(loadDetail).not.toHaveBeenCalled();

    online.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(await screen.findByText('Newest release notes')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'settings.ghosts.detail.olderUpdates 3' })).toBeTruthy();
    await act(async () => {
      online.mockReturnValue(false);
      window.dispatchEvent(new Event('offline'));
    });
    await act(async () => {
      online.mockReturnValue(true);
      window.dispatchEvent(new Event('online'));
    });
    expect(loadDetail.mock.calls).toEqual([[detail.pluginId, { includeUpdates: true, includeReadme: false }]]);
  });

  it('keeps earlier market releases open after a foreground refresh publishes a new version', async () => {
    const original = { ...installedWithHistory, installState: 'not-installed' as const };
    const next: PluginMarketDetail = { ...original, releaseId: 'new-market-release', version: '2.0.0',
      manifest: { ...original.manifest, version: '2.0.0', releaseNotes: 'New market notes' },
      updates: [{ version: '2.0.0', publishedAt: '2026-09-14T12:00:00Z', releaseNotes: 'New market notes' },
        ...original.updates!],
    };
    let current = original;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    window.electronAPI.pluginMarket.snapshot = vi.fn(async () => ({
      items: [marketItemSummary(current)], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    }));
    loadDetail.mockImplementation(async (_id, options) => options?.includeUpdates ? current : { ...current, updates: undefined });
    render(page('/plugins'));
    await openFromCatalog();
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.detail.olderUpdates 3' }));
    const collapse = () => screen.getByRole('button', { name: 'settings.ghosts.detail.collapseOlderUpdates' });
    expect(collapse().getAttribute('aria-expanded')).toBe('true');

    current = { ...next, installState: 'not-installed' };
    clock.mockReturnValue(32_000);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('New market notes')).toBeTruthy();
    expect(collapse().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Historical release notes A')).toBeTruthy();
    expect(loadDetail).toHaveBeenCalledTimes(2);
  });

  it('reuses installed history after a market-card hover', async () => {
    setupInstalledHistory();
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    const card = await screen.findByRole('button', { name: detail.name });
    vi.useFakeTimers();
    fireEvent.pointerEnter(card.closest('article')!);
    await act(async () => { vi.advanceTimersByTime(250); });
    expect(loadDetail).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.installedSection/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: detail.name })); });
    expect(screen.getByText('Newest release notes')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'settings.ghosts.detail.olderUpdates 3' })).toBeTruthy();
    expect(loadDetail.mock.calls).toEqual([
      [detail.pluginId, { includeUpdates: true, includeReadme: true }],
    ]);
  });

  it('refreshes the waiting notice in an open installed detail without disabling other actions', async () => {
    const { snapshots, snapshot } = setupInstalledHistory();
    const next: PluginMarketDetail = {
      ...installedWithHistory, releaseId: 'next', version: '2.0.0', installState: 'update-available',
    };
    let changed!: () => void;
    window.electronAPI.pluginMarket.onUpdateConsentHoldsChanged = listener => {
      changed = listener;
      return () => {};
    };
    render(page('/plugins'));
    fireEvent.click(await screen.findByRole('button', { name: detail.name }));
    expect(await screen.findByText('Newest release notes')).toBeTruthy();
    const notice = /settings.ghosts.detail.pendingUpdate/;
    expect(screen.queryByText(notice)).toBeNull();
    snapshots.mockResolvedValue(snapshot({ ...next, pendingUpdateVersion: next.version }));
    act(() => changed());
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /settings.ghosts.market.updateTo/ })).toBeNull();
    snapshots.mockResolvedValue(snapshot(installedWithHistory));
    act(() => changed());
    await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
  });

  it.each(['same release', 'new release in flight', 'older response in flight', 'newer response before snapshot'] as const)(
    'keeps installed history during a foreground market refresh (%s)', async scenario => {
      const { snapshots, snapshot } = setupInstalledHistory();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      const next: PluginMarketDetail = {
        ...installedWithHistory, releaseId: 'new-release', version: '2.0.0', installState: 'update-available',
        updates: [
          { version: '2.0.0', publishedAt: '2026-09-14T12:00:00Z', releaseNotes: 'New market release notes' },
          ...installedWithHistory.updates!.slice(0, 3),
        ],
      };
      let finish!: (value: PluginMarketDetail) => void;
      loadDetail.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue(next);
      render(page('/plugins'));
      fireEvent.click(await screen.findByRole('button', { name: detail.name }));
      expect(loadDetail).toHaveBeenCalledOnce();
      const refresh = async () => {
        snapshots.mockResolvedValue(snapshot(scenario === 'same release' ? installedWithHistory : next));
        clock.mockReturnValue(32_000);
        const before = snapshots.mock.calls.length;
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        expect(snapshots.mock.calls.length).toBeGreaterThan(before);
      };
      const respond = async () => {
        await act(async () => { finish(
          scenario === 'same release' || scenario === 'older response in flight' ? installedWithHistory : next,
        ); });
      };
      if (scenario === 'newer response before snapshot') {
        await respond();
        expect(screen.queryByText('New market release notes')).toBeNull();
        await refresh();
      } else {
        await refresh();
        await respond();
      }
      expect(await screen.findByText(scenario === 'same release' ? 'Newest release notes' : 'New market release notes')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'settings.ghosts.detail.olderUpdates 3' })).toBeTruthy();
      expect(loadDetail).toHaveBeenCalledTimes(scenario === 'older response in flight' ? 2 : 1);
    },
  );

  it.each(['matching', 'stale', 'failure', 'offline', 'current'] as const)(
    'shows matching release notes or history only when available (%s)', async answer => {
      const installed: InstalledGhost = {
        manifest: { ...detail.manifest, version: '0.9.0' },
        dir: path.join('plugins', detail.ghostId), namespace: null, namespaceState: 'confirmed', enabled: true,
        publishingSource: { kind: 'public-market', pluginId: detail.pluginId },
        approval: { state: 'approved', revision: 'installed-revision' },
      };
      const update: PluginMarketDetail = {
        ...detail, namespace: null, installState: answer === 'current' ? 'installed' : 'update-available',
      };
      const snapshot = await window.electronAPI.pluginMarket.snapshot();
      window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
      window.electronAPI.pluginMarket.snapshot = async () => ({ ...snapshot, items: [update] });
      if (answer === 'offline') vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      if (answer === 'failure') loadDetail.mockRejectedValueOnce(new Error('temporary failure'));
      else loadDetail.mockResolvedValueOnce({
        ...update, releaseId: answer === 'stale' ? 'previous-release' : update.releaseId,
        manifest: { ...update.manifest, releaseNotes: 'Notes for the market release' },
        updates: [{ version: update.version, publishedAt: update.publishedAt, releaseNotes: 'Notes for the market release' }],
      });

      render(page('/plugins'));
      expect(loadDetail).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('button', { name: detail.name }));
      expect(screen.getByRole('heading', { level: 1, name: detail.name })).toBeTruthy();
      if (answer === 'matching' || answer === 'current') {
        const heading = await screen.findByRole('heading', {
          level: 2, name: /recentUpdates/,
        });
        expect(within(heading.closest('section')!).getByText('Notes for the market release')).toBeTruthy();
      } else expect(screen.queryByText('Notes for the market release')).toBeNull();
      expect(loadDetail).toHaveBeenCalledTimes(answer === 'offline' ? 0 : 1);
    },
  );

  it.each([
    { state: 'installed', author: 'Published nickname', installedAuthor: undefined, expected: null },
    { state: 'installed', author: null, installedAuthor: undefined, expected: null },
    { state: 'update-available', author: 'New release nickname', installedAuthor: 'Installed release nickname', expected: null },
    { state: 'update-available', author: 'New release nickname', installedAuthor: null, expected: null },
  ] as const)('preserves installed attribution and anonymity ($state, $expected)', async ({ state, author, installedAuthor, expected }) => {
    const installed: InstalledGhost = {
      manifest: { ...detail.manifest, author: 'Package author must not leak' },
      dir: '/tmp/brain/' + detail.ghostId,
      namespace: null, namespaceState: 'confirmed', enabled: true,
      publishingSource: { kind: 'public-market', pluginId: detail.pluginId },
      approval: { state: 'approved', revision: 'revision' },
    };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items: [{ ...detail, namespace: null, publisherKind: null, installState: state, author, installedAuthor,
        version: state === 'update-available' ? '1.1.0' : detail.version }],
      unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    });
    render(page('/plugins'));
    const card = screen.getByRole('button', { name: detail.name });
    await within(card).findByText('mcpApps.source.market');
    if (expected) expect(within(card).getByText(expected)).toBeTruthy();
    if (author !== expected && author) expect(within(card).queryByText(author)).toBeNull();
    expect(within(card).queryByText('Package author must not leak')).toBeNull();
  });

  it('shows the publisher from the recorded market listing after the package ID changes', async () => {
    const installed: InstalledGhost = {
      manifest: { ...detail.manifest, id: 'cindy-simulator', name: 'Simulator' },
      dir: '/plugins/cindy-simulator',
      namespace: null, namespaceState: 'confirmed', enabled: true,
      publishingSource: { kind: 'public-market', pluginId: detail.pluginId },
      approval: { state: 'approved', revision: 'revision' },
    };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items: [
        { ...detail, ghostId: 'baguette-simulator', namespace: null, installState: 'installed' },
        { ...detail, ghostId: 'cindy-simulator', pluginId: 'other-listing',
          namespace: null, publisherKind: 'personal', installState: 'conflict' },
      ],
      unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    });
    render(page('/plugins'));
    const card = screen.getByRole('button', { name: 'Simulator' });
    await within(card).findByText('settings.ghosts.market.publisherKind.official');
    expect(within(card).queryByText('settings.ghosts.market.publisherKind.community')).toBeNull();
  });

  it('updates a legacy baguette-simulator installation from the cindy-simulator market detail and installed card without stateChanged', async () => {
    const legacyInstalled: InstalledGhost = {
      manifest: { ...detail.manifest, id: 'baguette-simulator', name: 'Device Simulator', version: '0.3.27' },
      dir: '/plugins/_ns/_root/baguette-simulator',
      namespace: null,
      namespaceState: 'confirmed',
      enabled: true,
      publishingSource: { kind: 'public-market', pluginId: 'sim-plugin' },
      approval: { state: 'approved', revision: 'legacy-sim-revision' },
    };
    const migratedMarketDetail: PluginMarketDetail = {
      ...detail,
      pluginId: 'sim-plugin',
      ghostId: 'cindy-simulator',
      namespace: null,
      name: 'Device Simulator',
      scope: 'public',
      sourceType: 'server',
      publisherKind: 'official',
      releaseId: 'release-0-3-77',
      version: '0.3.77',
      installState: 'update-available',
      updateRequiresConsent: true,
      manifest: { ...detail.manifest, id: 'cindy-simulator', name: 'Device Simulator', version: '0.3.77' },
    };
    const migratedInstalled: InstalledGhost = {
      ...legacyInstalled,
      manifest: migratedMarketDetail.manifest,
      dir: '/plugins/_ns/_root/baguette-simulator',
      approval: { state: 'approved', revision: 'migrated-sim-revision' },
    };
    const toastError = vi.spyOn(toast, 'error');
    const install = vi.fn().mockResolvedValue({ ghost: migratedInstalled });
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [legacyInstalled] });
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items: [migratedMarketDetail],
      unavailableReason: null,
      customSourceNames: [],
      unavailableCustomSourceNames: [],
    });
    window.electronAPI.pluginMarket.detail = vi.fn().mockResolvedValue(migratedMarketDetail);
    window.electronAPI.pluginMarket.install = install;

    const { unmount } = render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Device Simulator' }));
    const marketUpdateButton = await screen.findByRole('button', {
      name: 'settings.ghosts.market.update',
    });
    fireEvent.click(marketUpdateButton);

    await waitFor(() => {
      expect(install).toHaveBeenCalledWith(
        'sim-plugin',
        expect.objectContaining({
          expectedReleaseId: 'release-0-3-77',
          expectedInstalledApproval: 'approved:legacy-sim-revision',
          allowSourceReplacement: false,
        }),
      );
    });
    expect(toastError).not.toHaveBeenCalledWith('settings.ghosts.market.errors.stateChanged');

    unmount();
    install.mockClear();
    render(page('/plugins'));
    const card = await screen.findByRole('button', { name: 'Device Simulator' });
    await within(card).findByText('settings.ghosts.market.publisherKind.official');
    const cardUpdateButton = await within(card).findByRole('button', {
      name: 'settings.ghosts.page.updateAria',
    });
    fireEvent.click(cardUpdateButton);

    await waitFor(() => {
      expect(install).toHaveBeenCalledWith(
        'sim-plugin',
        expect.objectContaining({
          expectedReleaseId: 'release-0-3-77',
          expectedInstalledApproval: 'approved:legacy-sim-revision',
          allowSourceReplacement: false,
        }),
      );
    });
    expect(toastError).not.toHaveBeenCalledWith('settings.ghosts.market.errors.stateChanged');
  });

  it('associates a public cindy-simulator update only with cindy-simulator when both root simulator IDs coexist', async () => {
    const legacyInstalled: InstalledGhost = {
      manifest: { ...detail.manifest, id: 'baguette-simulator', name: 'Legacy Simulator', version: '0.3.27' },
      dir: '/plugins/_ns/_root/baguette-simulator',
      namespace: null,
      namespaceState: 'confirmed',
      enabled: true,
      approval: { state: 'approved', revision: 'legacy-sim-revision' },
    };
    const currentInstalled: InstalledGhost = {
      manifest: { ...detail.manifest, id: 'cindy-simulator', name: 'Current Simulator', version: '0.3.76' },
      dir: '/plugins/_ns/_root/cindy-simulator',
      namespace: null,
      namespaceState: 'confirmed',
      enabled: true,
      publishingSource: { kind: 'public-market', pluginId: 'sim-plugin' },
      approval: { state: 'approved', revision: 'current-sim-revision' },
    };
    const marketUpdate: PluginMarketDetail = {
      ...detail,
      pluginId: 'sim-plugin',
      ghostId: 'cindy-simulator',
      namespace: null,
      name: 'Current Simulator',
      scope: 'public',
      sourceType: 'server',
      publisherKind: 'official',
      releaseId: 'release-0-3-77',
      version: '0.3.77',
      installState: 'update-available',
      updateRequiresConsent: true,
      manifest: { ...detail.manifest, id: 'cindy-simulator', name: 'Current Simulator', version: '0.3.77' },
    };
    const install = vi.fn().mockResolvedValue({
      ghost: { ...currentInstalled, manifest: marketUpdate.manifest },
    });
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [legacyInstalled, currentInstalled] });
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items: [marketUpdate],
      unavailableReason: null,
      customSourceNames: [],
      unavailableCustomSourceNames: [],
    });
    window.electronAPI.pluginMarket.detail = vi.fn().mockResolvedValue(marketUpdate);
    window.electronAPI.pluginMarket.install = install;

    render(page('/plugins'));
    const legacyCard = await screen.findByRole('button', { name: 'Legacy Simulator' });
    const currentCard = await screen.findByRole('button', { name: 'Current Simulator' });
    const currentUpdateButton = await within(currentCard).findByRole('button', {
      name: 'settings.ghosts.page.updateAria',
    });
    expect(within(legacyCard).queryByRole('button', { name: 'settings.ghosts.page.updateAria' })).toBeNull();

    fireEvent.click(legacyCard);
    await screen.findByRole('button', { name: 'settings.ghosts.detail.backToList' });
    expect(screen.queryByRole('button', { name: 'settings.ghosts.market.update' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.market.updateTo' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
    const refreshedCurrentCard = await screen.findByRole('button', { name: 'Current Simulator' });
    fireEvent.click(
      await within(refreshedCurrentCard).findByRole('button', {
        name: 'settings.ghosts.page.updateAria',
      }),
    );
    await waitFor(() => {
      expect(install).toHaveBeenCalledWith(
        'sim-plugin',
        expect.objectContaining({
          expectedReleaseId: 'release-0-3-77',
          expectedInstalledApproval: 'approved:current-sim-revision',
        }),
      );
    });
    expect(currentUpdateButton).toBeTruthy();
  });

  it.each(['local', 'public-market'] as const)('keeps the original local author fallback without exposing an unconfirmed public author (%s)', async (kind) => {
    const installed: InstalledGhost = {
      manifest: { ...detail.manifest, author: 'Local package author' },
      dir: '/tmp/brain/' + detail.ghostId,
      namespace: null, namespaceState: 'confirmed', enabled: true,
      publishingSource: kind === 'local'
        ? { kind: 'local', source: 'manual' }
        : { kind: 'public-market', pluginId: detail.pluginId },
      approval: { state: 'approved', revision: 'revision' },
    };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items: [], unavailableReason: 'OFFLINE', customSourceNames: [], unavailableCustomSourceNames: [],
    });
    render(page('/plugins'));
    const card = screen.getByRole('button', { name: detail.name });
    await within(card).findByText(kind === 'local' ? 'settings.ghosts.detail.localDevelopment' : 'mcpApps.source.market');
    expect(Boolean(within(card).queryByText('Local package author'))).toBe(kind === 'local');
  });

  it.each([
    { id: 'cindy-art', namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' }, approval: 'approved', reason: 'reservedId', canPublish: true },
    { id: 'personal-plugin', namespace: 'org', namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' }, approval: 'approved', reason: 'privatePlugin', canPublish: false },
    { id: 'personal-plugin', namespace: null, namespaceState: 'pending', approval: 'approved', reason: 'identityPending', canPublish: false },
    { id: 'personal-plugin', namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' }, approval: 'invalid', reason: 'approvalRequired', canPublish: false },
  ])('uses installation facts for publishing without cluttering use details for $id ($reason)', async ({ id, namespace, namespaceState, approval, reason, canPublish }) => {
    const installed = {
      manifest: { ...detail.manifest, id, name: 'Installed Plugin' },
      dir: '/tmp/brain/' + id, namespace, namespaceState, publishingSource: { kind: 'local', source: 'manual' },
      enabled: true, approval: { state: approval, revision: 'revision' },
    } as InstalledGhost;
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    window.electronAPI.pluginMarket.snapshot = async () => ({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    render(page('/plugins'));
    fireEvent.click(await screen.findByText('Installed Plugin'));
    expect(screen.getByText('settings.ghosts.detail.infoTitle').closest('details')).toHaveProperty('open', false);
    expect(Boolean(screen.queryByRole('button', { name: 'settings.ghosts.contribution.publishPlugin' }))).toBe(canPublish);
    expect(screen.queryByText('settings.ghosts.contribution.unavailable.' + reason)).toBeNull();
  });

  it('offers only locally publishable exact installations and opens a read-only package summary without uploading or publishing', async () => {
    auth.mode = 'cloud';
    const installed = {
      manifest: { ...detail.manifest, id: 'local-author-plugin', name: 'Local Author Plugin' },
      dir: '/tmp/brain/local-author-plugin', namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' },
      enabled: true, approval: { state: 'approved', revision: 'revision' },
    } as InstalledGhost;
    const unavailable = [
      { ...installed, manifest: { ...installed.manifest, id: 'organization-plugin', name: 'Organization Plugin' }, namespace: 'org' },
      { ...installed, manifest: { ...installed.manifest, id: 'unapproved-plugin', name: 'Unapproved Plugin' }, approval: { state: 'legacy-unapproved' } },
      { ...installed, manifest: { ...installed.manifest, id: 'pending-plugin', name: 'Pending Identity Plugin' }, namespaceState: 'pending' },
    ] as InstalledGhost[];
    const sameNameLocal = { ...installed, manifest: { ...installed.manifest, id: 'cindy-art', name: 'Same-name Local Plugin' },
      dir: '/tmp/brain/cindy-art', namespace: 'local' } as InstalledGhost;
    const ghosts = [...unavailable.map((ghost) => ({ ...ghost, dir: path.join(path.dirname(installed.dir), ghost.manifest.id) })), installed, sameNameLocal];
    window.electronAPI.ghosts.listSync = () => ({ ghosts });
    const api = { list: vi.fn().mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: '2026-10-15T00:00:00Z' }), transfers: vi.fn().mockResolvedValue([]), prepare: vi.fn().mockResolvedValue({ preparedId: 'preview', instanceId: 'local-author-plugin', version: '1.0.0', sizeBytes: 512, releaseNotes: 'Initial release', preflight: { blockers: [], actions: { canSubmit: true } } }), discard: vi.fn().mockResolvedValue(undefined), submit: vi.fn() };
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page('/plugins?myPlugins=1'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.contribution.publishPlugin' }));
    const picker = screen.getByRole('dialog');
    expect(within(picker).getAllByRole('button')).toHaveLength(3);
    expect(within(picker).getByRole('button', { name: 'Same-name Local Plugin · 1.0.0 · cindy-art' })).toBeTruthy();
    for (const ghost of unavailable) expect(within(picker).queryByText(ghost.manifest.name)).toBeNull();
    const option = within(picker).getByRole('button', { name: 'Local Author Plugin · 1.0.0 · local-author-plugin' });
    await waitFor(() => expect(option).toHaveProperty('disabled', false));
    fireEvent.click(option);
    expect(await within(picker).findByRole('button', { name: 'settings.ghosts.contribution.submitVersion' })).toHaveProperty('disabled', false);
    expect(screen.getByText('settings.ghosts.contribution.myPlugins', { selector: 'h1' })).toBeTruthy();
    expect(api.prepare).toHaveBeenCalledWith('local-author-plugin', expect.objectContaining({ directory: installed.dir }));
    expect(api.submit).not.toHaveBeenCalled();
    fireEvent.click(within(picker).getByRole('button', { name: 'settings.ghosts.detail.closeDialog' }));
    expect(screen.getByRole('heading', { level: 1, name: 'settings.ghosts.contribution.myPlugins' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.title' }));
    expect(await screen.findByRole('button', { name: 'settings.ghosts.contribution.myPlugins' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Local Author Plugin' })).toBeNull();
  });

  it.each(['VERSION_ALREADY_SUBMITTED', 'PLUGIN_PENDING_RELEASE_EXISTS', 'RELEASE_NOTES_REQUIRED', 'PLUGIN_GHOST_ID_CONFLICT'])(
    'hides the unavailable submit action after reading the real preflight projection (%s)', async code => {
      auth.mode = 'cloud';
      const installed: InstalledGhost = {
        manifest: { ...detail.manifest, id: 'local-author-plugin', name: 'Local Author Plugin' },
        dir: path.resolve('brain', 'local-author-plugin'), namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' },
        enabled: true, approval: { state: 'approved', revision: 'revision' },
      };
      window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
      const api = {
        list: vi.fn().mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: '2026-10-15T00:00:00Z' }),
        prepare: vi.fn().mockResolvedValue({ preparedId: 'preview', instanceId: 'local-author-plugin', version: '1.0.0', sizeBytes: 512, releaseNotes: 'Initial release', preflight: { blockers: [{ code, message: 'Publication blocked' }], actions: { canSubmit: false } } }),
        discard: vi.fn().mockResolvedValue(undefined), submit: vi.fn(),
      };
      Object.assign(window.electronAPI, { pluginContributions: api });
      render(page('/plugins'));
      fireEvent.click(await screen.findByText('Local Author Plugin'));
      expect(api.prepare).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.contribution.publishPlugin' }));
      const picker = screen.getByRole('dialog');
      await within(picker).findAllByText(`settings.ghosts.contribution.errors.${code}`);
      expect(within(picker).queryByText('Publication blocked')).toBeNull();
      expect(within(picker).queryByRole('button', { name: 'settings.ghosts.contribution.submitVersion' })).toBeNull();
      expect(within(picker).getByRole('button', { name: 'settings.ghosts.detail.closeDialog' })).toHaveProperty('disabled', false);
      expect(api.submit).not.toHaveBeenCalled();
    },
  );

  it('shows no publishable installations instead of no installations when only a builtin plugin is installed', async () => {
    auth.mode = 'cloud';
    const installed: InstalledGhost = {
      manifest: { ...detail.manifest, id: 'cindy-art', name: 'Art' },
      builtin: true,
      dir: path.resolve('brain', 'cindy-art'),
      namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' }, enabled: true,
      approval: { state: 'approved', revision: 'revision' },
    };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const api = { list: vi.fn().mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: '2026-10-15T00:00:00Z' }), transfers: vi.fn().mockResolvedValue([]), prepare: vi.fn().mockResolvedValue({ preparedId: 'preview', instanceId: 'local-author-plugin', version: '1.0.0', releaseNotes: 'Initial release', preflight: { blockers: [], actions: { canSubmit: true } } }), discard: vi.fn().mockResolvedValue(undefined), submit: vi.fn() };
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page('/plugins?myPlugins=1'));
    await screen.findByText('settings.ghosts.contribution.empty');
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.contribution.goPublish' }));
    const picker = screen.getByRole('dialog');
    expect(within(picker).getByText('settings.ghosts.contribution.noPublishablePlugins')).toBeTruthy();
    expect(within(picker).queryByText('settings.ghosts.contribution.noLocalPlugins')).toBeNull();
    expect(within(picker).queryByText('Art')).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('opens the existing file picker for installation recovery directly from the installed row', async () => {
    const installed: InstalledGhost = {
      manifest: detail.manifest,
      dir: '/tmp/brain/' + detail.ghostId,
      namespace: null,
      enabled: false,
      publishingSource: { kind: 'local', source: 'manual' },
      approval: { state: 'invalid' },
    };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    });
    render(page('/plugins'));

    const row = await screen.findByRole('button', { name: detail.name });
    expect(within(row).getByText('settings.ghosts.reapproval.badge')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'settings.ghosts.reapproval.actionAria' }));
    expect(pickAndUpdateGhost).toHaveBeenCalledWith(detail.ghostId, { t: translation.t });
    expect(screen.queryByRole('button', { name: 'settings.ghosts.detail.backToList' })).toBeNull();
  });

  it.each(['xd-ordinary', 'filo-ordinary'])(
    'updates an ordinary root %s from a local file and offers export in packaged builds',
    async (ghostId) => {
      vi.stubEnv('DEV', false);
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
      const installed: InstalledGhost = {
        manifest: { ...detail.manifest, id: ghostId, name: ghostId },
        dir: '/tmp/brain/' + ghostId,
        namespace: null,
        enabled: true,
        approval: { state: 'approved', revision: 'ordinary-root-revision' },
        trust: {
          level: 'unverified',
          publisherSigned: false,
          publisherVerified: false,
          reviewed: false,
        },
      };
      window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
      window.electronAPI.pluginMarket.snapshot = async () => ({
        items: [],
        unavailableReason: null,
        customSourceNames: [],
        unavailableCustomSourceNames: [],
      });
      render(page('/plugins?ghost=' + ghostId));
      await screen.findByRole('button', { name: 'settings.ghosts.detail.backToList' });
      fireEvent.pointerDown(
        screen.getByRole('button', { name: 'settings.ghosts.detail.moreActions' }),
        { button: 0, ctrlKey: false },
      );
      expect(
        screen.getByRole('menuitem', { name: 'settings.ghosts.detail.exportPackage' }),
      ).toBeTruthy();
      fireEvent.click(
        screen.getByRole('menuitem', { name: 'settings.ghosts.detail.updateFromFile' }),
      );
      expect(pickAndUpdateGhost).toHaveBeenCalledWith(ghostId, { t: translation.t });
    },
  );

  it.each(['button', 'Escape'] as const)(
    '%s cancels the recommendation and restores the catalog scroll position',
    async (method) => {
      const nonce = startPendingPluginSuggestion(suggestion);
      render(page(`/plugins?recommendation=${nonce}`));
      await openFromCatalog();
      expect(screen.getByRole('status')).toBeTruthy();
      expect(getPendingPluginSuggestion()?.nonce).toBe(nonce);

      if (method === 'button') {
        fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
      } else {
        fireEvent.keyDown(document.body, { key: 'Escape' });
      }

      expect(screen.getByRole('main').scrollTop).toBe(640);
      expect(
        screen.queryByRole('button', { name: 'settings.ghosts.detail.backToList' }),
      ).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
      expect(getPendingPluginSuggestion()).toBeNull();
      expect(readyPendingPluginSuggestion(nonce, suggestion.ownerId, detail.ghostId)).toBeNull();
    },
  );

  it('restores ordinary catalog navigation without a pending recommendation', async () => {
    render(page('/plugins'));
    await openFromCatalog();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.getByRole('main').scrollTop).toBe(640);
    expect(getPendingPluginSuggestion()).toBeNull();
  });

  it('does not reopen details when a locale refresh completes after returning', async () => {
    const nonce = startPendingPluginSuggestion(suggestion);
    const mounted = render(page(`/plugins?recommendation=${nonce}`));
    await openFromCatalog();
    let finishRefresh!: (value: PluginMarketDetail) => void;
    loadDetail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRefresh = resolve;
        }),
    );
    translation.i18n.language = 'ja';
    translation.i18n.resolvedLanguage = 'ja';
    mounted.rerender(page(`/plugins?recommendation=${nonce}`));
    await waitFor(() => expect(loadDetail).toHaveBeenCalledTimes(2));

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await act(async () => {
      finishRefresh({ ...detail, name: 'Refreshed Plugin' });
    });

    expect(screen.getByRole('main').scrollTop).toBe(640);
    expect(screen.queryByRole('button', { name: 'settings.ghosts.detail.backToList' })).toBeNull();
    expect(getPendingPluginSuggestion()).toBeNull();
  });
});

describe('retirement migration from the original plugin', () => {
  const old = {
    manifest: { ...detail.manifest, id: 'ios-simulator', name: 'Legacy Simulator' },
    dir: '/tmp/legacy-simulator',
    enabled: false,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    retirement: { id: 'embedded-ios-simulator', eligible: true, unread: true },
  };
  const replacement = {
    ...old,
    manifest: {
      ...detail.manifest,
      id: 'cindy-simulator',
      name: 'Baguette',
      command: 'baguette',
    },
    retirement: undefined,
    enabled: false,
  };

  function installFixture(ghosts: unknown[]) {
    const bridge = window.electronAPI;
    Object.assign(bridge.ghosts, {
      listSync: () => ({ ghosts }),
      acknowledgeRetirement: vi.fn(async () => ({ ok: true })),
      setEnabled: vi.fn(async () => ({ ok: true })),
    });
    return bridge;
  }

  it.each(['settings.ghosts.detail.backToList', 'settings.ghosts.retirement.later'])(
    'restores the catalog when leaving a retirement notice via %s', async (action) => {
      installFixture([old]);
      render(page('/settings?tab=ghosts'));
      const card = await screen.findByRole('button', { name: 'Legacy Simulator' });
      fireEvent.scroll(screen.getByRole('main'), { target: { scrollTop: 640 } });
      fireEvent.click(card);
      fireEvent.click(await screen.findByRole('button', { name: action }));
      const list = await screen.findByRole('main');
      expect(list.scrollTop).toBe(640);
    },
  );

  it('exits market details and acknowledges the notice only after it is rendered', async () => {
    const bridge = installFixture([old]);
    const visibleAtAcknowledgement: boolean[] = [];
    vi.mocked(bridge.ghosts.acknowledgeRetirement).mockImplementation(async () => {
      visibleAtAcknowledgement.push(
        screen.queryByText('settings.ghosts.retirement.embeddedSimulator.title') !== null,
      );
      return { ok: true };
    });
    render(page('/plugins', true));
    await openFromCatalog();

    fireEvent.click(screen.getByRole('button', { name: 'Select legacy plugin' }));
    expect(screen.queryByText('settings.ghosts.retirement.embeddedSimulator.title')).toBeNull();
    expect(bridge.ghosts.acknowledgeRetirement).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Open retirement notice' }));
    expect(await screen.findByText('settings.ghosts.retirement.embeddedSimulator.title')).toBeTruthy();
    expect(screen.queryByText(detail.name)).toBeNull();
    expect(bridge.ghosts.acknowledgeRetirement).toHaveBeenCalledWith('ios-simulator');
    expect(visibleAtAcknowledgement).toEqual([true]);
  });

  it('does not let a pending market detail request cover the retirement notice', async () => {
    installFixture([old]);
    let finishDetail!: (value: PluginMarketDetail) => void;
    loadDetail.mockImplementationOnce(() => new Promise((resolve) => { finishDetail = resolve; }));
    render(page('/plugins', true));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    fireEvent.click(await screen.findByText(detail.name));
    await waitFor(() => expect(loadDetail).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: 'Open retirement notice' }));
    expect(await screen.findByText('settings.ghosts.retirement.embeddedSimulator.title')).toBeTruthy();
    await act(async () => { finishDetail(detail); });
    expect(screen.getByText('settings.ghosts.retirement.embeddedSimulator.title')).toBeTruthy();
    expect(screen.queryByText(detail.name)).toBeNull();
  });

  it('marks the notice read and uses the existing market installer with the live release', async () => {
    const bridge = installFixture([old]);
    const baguette = {
      ...detail,
      pluginId: 'cb93909aaa6ac600bbc2f6b8a',
      ghostId: 'cindy-simulator',
      manifest: replacement.manifest,
    };
    loadDetail.mockResolvedValue(baguette);
    const install = vi.fn(async () => ({ ghost: replacement }));
    Object.assign(bridge.pluginMarket, { install });
    render(page('/plugins?retired=ios-simulator'));
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.ghosts.retirement.install' }),
    );
    await waitFor(() =>
      expect(install).toHaveBeenCalledWith(
        baguette.pluginId,
        expect.objectContaining({
          expectedReleaseId: baguette.releaseId,
          expectedManifest: baguette.manifest,
          installSource: 'retired_feature_replacement',
        }),
      ),
    );
    expect(bridge.ghosts.acknowledgeRetirement).toHaveBeenCalledWith('ios-simulator');
    expect(document.querySelector('webview')).toBeNull();
  });

  it.each(['legacy', 'root'] as const)('enables the %s replacement without reinstalling it', async (layout) => {
    const instanceId = layout === 'root' ? '_root__cindy-simulator' : 'cindy-simulator';
    const installed = { ...replacement, namespace: null,
      dir: path.join('plugins', ...(layout === 'root' ? ['_ns', '_root'] : []), 'cindy-simulator') };
    const bridge = installFixture([old, installed]);
    vi.mocked(bridge.ghosts.setEnabled).mockImplementation(async (id) => {
      if (id !== instanceId) throw new Error('[NOT_FOUND] Wrong plugin instance');
      return { ok: true };
    });
    render(page('/plugins?retired=ios-simulator'));
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.ghosts.retirement.enable' }),
    );
    await waitFor(() =>
      expect(bridge.ghosts.setEnabled).toHaveBeenCalledWith(instanceId, true,
        'approved:' + installed.approval.revision),
    );
    expect(loadDetail).not.toHaveBeenCalled();
  });

  it('enables the market-matched organization replacement instead of its root sibling', async () => {
    const root = { ...replacement, namespace: null, enabled: true, dir: 'plugins/cindy-simulator' };
    const organization = {
      ...replacement,
      namespace: 'acme',
      enabled: false,
      dir: 'plugins/_ns/acme/cindy-simulator',
    };
    const bridge = installFixture([old, root, organization]);
    const marketReplacement = {
      ...detail,
      pluginId: 'cb93909aaa6ac600bbc2f6b8a',
      ghostId: 'cindy-simulator',
      name: 'Baguette',
      namespace: 'acme',
      scope: 'organization' as const,
      organizationId: 'org-acme',
      installState: 'installed' as const,
      enabled: false,
      manifest: replacement.manifest,
    };
    bridge.pluginMarket.snapshot = async () => ({
      items: [marketReplacement],
      unavailableReason: null,
      customSourceNames: [],
      unavailableCustomSourceNames: [],
    });
    vi.mocked(bridge.ghosts.setEnabled).mockImplementation(async (id) => {
      if (id !== '_ns__acme__cindy-simulator') throw new Error('[NOT_FOUND] Wrong plugin instance');
      return { ok: true };
    });
    render(page('/plugins?retired=ios-simulator'));
    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.ghosts.retirement.enable' }),
    );
    await waitFor(() =>
      expect(bridge.ghosts.setEnabled).toHaveBeenCalledWith(
        '_ns__acme__cindy-simulator',
        true,
        'approved:' + organization.approval.revision,
      ),
    );
  });

  it.each([
    ['offline-legacy', false], ['offline-legacy', true],
    ['offline', false], ['offline', true],
    ['public', false], ['public', true],
    ['organization', false], ['organization', true],
  ] as const)('reuses the %s legacy replacement (enabled=%s)', async (source, enabled) => {
    const namespace = source === 'organization' ? 'acme' : null;
    const legacyManifest = {
      ...replacement.manifest, id: 'baguette-simulator',
      panel: { html: 'panel.html', position: 'tab' as const },
    };
    const installed = {
      ...replacement, manifest: legacyManifest, namespace, enabled,
      dir: source === 'offline-legacy' ? path.join('plugins', 'baguette-simulator')
        : path.join('plugins', '_ns', namespace ?? '_root', 'baguette-simulator'),
    };
    const wrongNamespace = { ...installed, namespace: 'other', enabled: true,
      dir: path.join('plugins', '_ns', 'other', 'baguette-simulator') };
    const bridge = installFixture([old, wrongNamespace, installed]);
    const install = vi.fn();
    Object.assign(bridge.pluginMarket, { install });
    bridge.pluginMarket.snapshot = async () => ({
      items: source.startsWith('offline') ? [] : [{
        ...detail, pluginId: 'cb93909aaa6ac600bbc2f6b8a',
        ghostId: 'cindy-simulator', namespace,
        scope: source === 'organization' ? 'organization' : 'public',
        organizationId: namespace, manifest: replacement.manifest,
      }],
      unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    });
    render(page('/plugins?retired=ios-simulator'));
    fireEvent.click(await screen.findByRole('button', {
      name: `settings.ghosts.retirement.${enabled ? 'open' : 'enable'}`,
    }));
    if (enabled) {
      expect((await screen.findByTestId('replacement-panel')).textContent).toBe('baguette-simulator');
    } else {
      await waitFor(() => expect(bridge.ghosts.setEnabled).toHaveBeenCalledWith(
        namespace ? '_ns__acme__baguette-simulator' : source === 'offline-legacy'
          ? 'baguette-simulator' : '_root__baguette-simulator',
        true, 'approved:' + installed.approval.revision,
      ));
    }
    expect(install).not.toHaveBeenCalled();
    expect(loadDetail).not.toHaveBeenCalled();
  });

  it('opens an enabled replacement panel from the retirement notice', async () => {
    installFixture([old, {
      ...replacement, namespace: null, enabled: true,
      dir: path.join('plugins', 'baguette-simulator'),
      manifest: { ...replacement.manifest, id: 'baguette-simulator', panel: { html: 'panel.html', position: 'tab' } },
    }, {
      ...replacement, enabled: true,
      manifest: { ...replacement.manifest, panel: { html: 'panel.html', position: 'tab' } },
    }]);
    render(page('/plugins?retired=ios-simulator'));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.retirement.open' }));
    expect((await screen.findByTestId('replacement-panel')).textContent).toBe('cindy-simulator');
    expect(screen.queryByText('settings.ghosts.retirement.embeddedSimulator.title')).toBeNull();
    expect(loadDetail).not.toHaveBeenCalled();
  });

  it('prefers cindy-simulator over an earlier baguette-simulator in retirement replacement when a public market listing is loaded', async () => {
    const bridge = installFixture([old, {
      ...replacement, namespace: null, enabled: false,
      dir: path.join('plugins', '_ns', '_root', 'baguette-simulator'),
      manifest: { ...replacement.manifest, id: 'baguette-simulator', panel: { html: 'panel.html', position: 'tab' } },
    }, {
      ...replacement, namespace: null, enabled: true,
      dir: path.join('plugins', '_ns', '_root', 'cindy-simulator'),
      manifest: { ...replacement.manifest, id: 'cindy-simulator', panel: { html: 'panel.html', position: 'tab' } },
    }]);
    bridge.pluginMarket.snapshot = async () => ({
      items: [{
        ...detail,
        pluginId: 'cb93909aaa6ac600bbc2f6b8a',
        ghostId: 'cindy-simulator',
        namespace: null,
        scope: 'public',
        sourceType: 'server',
        organizationId: null,
        manifest: replacement.manifest,
      }],
      unavailableReason: null,
      customSourceNames: [],
      unavailableCustomSourceNames: [],
    });
    render(page('/plugins?retired=ios-simulator'));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.retirement.open' }));
    expect((await screen.findByTestId('replacement-panel')).textContent).toBe('cindy-simulator');
    expect(bridge.ghosts.setEnabled).not.toHaveBeenCalled();
  });

  it.each(['replacement detail', 'plugin list'] as const)(
    'scopes the retirement configuration prompt to the %s after selection',
    async destination => {
      const installed = {
        ...replacement, dir: path.join('plugins', 'cindy-simulator'), namespace: null, enabled: true,
        manifest: {
          ...replacement.manifest, settingsHtml: 'settings.html',
          setup: { requires: [{ anyOf: [{ kind: 'kv', key: 'mode', label: 'Mode' }] }] },
        },
      };
      const bridge = installFixture([old, installed]);
      type SetupStatus = Awaited<ReturnType<typeof bridge.ghosts.setupStatus>>;
      let completeSetup!: (status: SetupStatus) => void;
      bridge.ghosts.setupStatus = vi.fn(() => new Promise<SetupStatus>(resolve => {
        completeSetup = resolve;
      }));
      confirmDialog.mockResolvedValueOnce(false);

      render(page('/plugins?retired=ios-simulator'));
      fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.retirement.open' }));
      await screen.findByRole('heading', { name: 'Baguette' });
      expect(bridge.ghosts.setupStatus).toHaveBeenCalledOnce();
      if (destination === 'plugin list') {
        fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
        await screen.findByRole('button', { name: 'Legacy Simulator' });
      }

      await act(async () => {
        completeSetup({ ready: false, missingGroups: [[{ ref: 'kv:mode', label: 'Mode', kind: 'kv' }]], reauth: [] });
      });
      if (destination === 'plugin list') {
        expect(confirmDialog).not.toHaveBeenCalled();
      } else {
        expect(confirmDialog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          confirmText: 'settings.ghosts.setupGate.configure',
        }));
      }
    },
  );

  it('does not manufacture a retirement entry for a user without the former installation', () => {
    installFixture([]);
    render(page('/plugins?retired=ios-simulator'));
    expect(screen.queryByText('settings.ghosts.retirement.embeddedSimulator.title')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.retirement.install' })).toBeNull();
  });
});

describe('organization catalog access notice', () => {
  function marketSnapshot(organizationAccessError?: string, items = [detail]) {
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items,
      unavailableReason: null,
      customSourceNames: [],
      unavailableCustomSourceNames: [],
      ...(organizationAccessError ? { organizationAccessError } : {}),
    });
  }

  it('shows the upgrade hint beside a public plugin', async () => {
    marketSnapshot('PLUGIN_NAMESPACE_CLIENT_REQUIRED');
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    expect(await screen.findByText('Navigation Plugin')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.market.errors.namespaceClientRequired')).toBeTruthy();
  });

  it('keeps the catalog notice when nothing is installable', async () => {
    marketSnapshot('PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE', []);
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    expect(
      await screen.findByText('settings.ghosts.market.errors.organizationContextUnavailable'),
    ).toBeTruthy();
    expect(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ })).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.page.emptyFiltered')).toBeNull();
  });

  it('uses the generic hint for an unknown organization access code', async () => {
    marketSnapshot('PLUGIN_FUTURE_REASON');
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    expect(await screen.findByText('settings.ghosts.market.errors.organizationUnavailable')).toBeTruthy();
    expect(screen.getByText('Navigation Plugin')).toBeTruthy();
  });

  it('does not show an organization access hint when the catalog is complete', async () => {
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    expect(await screen.findByText('Navigation Plugin')).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.market.errors.namespaceClientRequired')).toBeNull();
    expect(screen.queryByText('settings.ghosts.market.errors.organizationUnavailable')).toBeNull();
  });
});


describe('plugin use details and independent author management', () => {
  const prefix = 'settings.ghosts.contribution';
  beforeEach(() => { Object.assign(window.electronAPI.pluginMarket, { authorUsage: vi.fn().mockResolvedValue(null) }); });
  async function openLocalPublishing() {
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishPlugin` }));
    return screen.getByRole('dialog');
  }
  function authorApi(localInstanceId: string | null = '_root__navigation-plugin') {
    const own: MyPluginDetailView = {
      plugin: { pluginId: detail.pluginId, name: 'Published snapshot name', iconUrl: null,
        updatedAt: '2026-10-19T00:00:00Z', market: { state: 'available', version: '1.0.0', releaseId: detail.releaseId, reason: null },
        localInstanceId, localVersion: localInstanceId ? '1.2.0' : null,
        localInstallation: localInstanceId ? { state: 'installed', instanceId: localInstanceId, version: '1.2.0', origin: 'local', enabled: true } : { state: 'missing' },
        actions: { submitUpdate: true, viewMarket: true }, authorSettings: { anonymous: true, canEdit: false },
        latestSubmission: { releaseId: 'pending-release', version: '1.2.0', sha256: 'a'.repeat(64), revision: 'revision',
          revisionState: 'current', submissionId: 'pending-submission', reviewStatus: 'pending',
          submittedAt: '2026-10-19T00:00:00Z', reviewedAt: null, reason: null, source: 'manual', canCancelReview: true,
          content: { name: 'Submitted snapshot name', description: 'Submitted snapshot description', iconUrl: null,
            permissions: [], manifestView: { releaseNotes: 'Changes since the published 1.0.0' } } } },
      history: [], nextCursor: null, queriedAt: '2026-10-19T00:00:00Z',
    };
    return { list: vi.fn().mockResolvedValue({ plugins: [own.plugin], nextCursor: null, queriedAt: own.queriedAt }),
      detail: vi.fn().mockResolvedValue(own), releases: vi.fn<() => Promise<MyPluginReleasePageView>>().mockResolvedValue({ releases: [], nextCursor: null, queriedAt: own.queriedAt }),
      prepare: vi.fn(), submit: vi.fn(), setAnonymity: vi.fn() };
  }

  function localAuthorInstallation(version: string): InstalledGhost {
    return {
      manifest: { ...detail.manifest, name: 'Local Author Plugin', version, releaseNotes: 'Complete changes' },
      dir: path.resolve('brain', '_ns', '_root', detail.ghostId), instanceKey: '_root__navigation-plugin',
      namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' },
      enabled: true, approval: { state: 'approved', revision: 'revision' },
    };
  }

  async function renderLocalPublication() {
    auth.mode = 'local';
    const installed = {
      manifest: { ...detail.manifest, id: 'local-author-plugin', name: 'Local Author Plugin' },
      dir: path.resolve('brain', 'local-author-plugin'),
      namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' },
      enabled: true, approval: { state: 'approved', revision: 'revision' },
    } as InstalledGhost;
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    window.electronAPI.pluginMarket.snapshot = async () => ({
      items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    });
    Object.assign(window.electronAPI, {
      pluginContributions: {
        list: vi.fn().mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: '2026-10-15T00:00:00Z' }),
        transfers: vi.fn().mockResolvedValue([]),
        prepare: vi.fn(), discard: vi.fn().mockResolvedValue(undefined), submit: vi.fn(), status: vi.fn(),
      },
    });
    runningSnapshot.set('session-1', { isRunning: true });
    function LocationProbe() {
      const location = useLocation();
      return <output data-testid="location" data-return-to={location.state?.returnTo}>{location.pathname + location.search}</output>;
    }
    render(
      <MemoryRouter initialEntries={['/plugins?ghost=' + installed.manifest.id]}>
        <GhostPluginPage />
        <LocationProbe />
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { name: 'Local Author Plugin' });
    return screen.findByRole('button', { name: 'settings.ghosts.contribution.publishPlugin' });
  }

  it('preserves the login contribution intent on repeated local publish clicks', async () => {
    const publish = await renderLocalPublication();
    confirmDialog.mockResolvedValueOnce(true);
    fireEvent.click(publish);
    fireEvent.click(publish);
    const location = screen.getByTestId('location');
    await waitFor(() => expect(location.textContent).toBe('/login'));
    expect(confirmDialog).toHaveBeenCalledOnce();
    const target = new URL(location.dataset.returnTo!, window.location.origin);
    expect(target.pathname).toBe('/plugins');
    expect(target.searchParams.get('myPlugins')).toBe('1');
    expect(consumeContributionIntent(target.searchParams.get('contributionIntent')!)?.ghostId).toBe('local-author-plugin');
  });

  it('keeps the current local plugin detail when leaving local mode is cancelled', async () => {
    const publish = await renderLocalPublication();
    confirmDialog.mockResolvedValueOnce(false);
    const locationBeforeClick = screen.getByTestId('location').textContent;
    fireEvent.click(publish);
    await waitFor(() => expect(confirmDialog).toHaveBeenCalledOnce());
    expect(screen.getByTestId('location').textContent).toBe(locationBeforeClick);
    expect(screen.getByTestId('location').textContent).not.toContain('myPlugins');
    expect(screen.getByTestId('location').textContent).not.toContain('contributionIntent');
    expect(screen.getByRole('heading', { name: 'Local Author Plugin' })).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1, name: 'settings.ghosts.contribution.myPlugins' })).toBeNull();
  });

  it.each([
    ['failed', 'Missing entry file: main.js\nPackage validation stopped.'],
    ['failed', 'Expected SHA256 aabb, received ccdd.'],
    ['failed', 'Package is 120 MB; maximum size is 100 MB.'],
    ['failed', 'Release storage could not retain the validated package.'],
    ['unconfirmed', null],
    ['processing', null],
    ['succeeded', null],
  ] as const)('keeps a %s submission in the original detail without an upload-management page', async (stage, message) => {
    auth.mode = 'cloud';
    const installed = localAuthorInstallation('1.3.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const api = authorApi();
    const own = await api.detail();
    own.plugin.latestSubmission = null;
    const prepared: ContributionTransferView['prepared'] = { preparedId: 'submit-package', instanceId: installed.instanceKey!, pluginId: detail.pluginId,
      ghostId: detail.ghostId, name: 'Local Author Plugin', description: '', version: '1.3.0', releaseNotes: 'Complete changes',
      sha256: 'a'.repeat(64), sizeBytes: 100, expiresAt: '2099-01-01T00:00:00Z',
      preflight: { subject: { authority: 'https://issuer.test', membershipId: 'member-A' }, queriedAt: '2026-10-21T00:00:00Z', policyVersion: 2,
        target: { pluginId: detail.pluginId, ghostId: detail.ghostId, version: '1.3.0', expectedRelease: null }, pendingRelease: null, blockers: [], actions: { canSubmit: true } } };
    api.prepare.mockResolvedValue(prepared);
    const transfer: ContributionTransferView = {
      localId: prepared.preparedId, prepared, stage: stage === 'processing' ? 'processing' : 'complete',
      errorCode: stage === 'unconfirmed' ? 'INTERNAL' : null,
      operation: { subject: { authority: 'https://issuer.test', membershipId: 'member-A' }, operationId: 'operation',
        status: stage === 'failed' ? 'failed' : stage === 'succeeded' ? 'succeeded' : 'validating', createdAt: '2026-10-21T00:00:00Z', updatedAt: '2026-10-21T00:00:00Z',
        expiresAt: '2099-01-01T00:00:00Z', receipt: stage === 'succeeded' ? { operationId: 'operation', submissionId: 'new-submission', pluginId: detail.pluginId, releaseId: 'new-release', ghostId: detail.ghostId, version: '1.3.0', source: 'manual', submittedAt: '2026-10-21T00:00:00Z', uploadedPackage: { sha256: prepared.sha256, sizeBytes: prepared.sizeBytes }, releaseRevision: { releaseId: 'new-release', sha256: prepared.sha256, displayUpdatedAt: '2026-10-21T00:00:00Z' }, outcome: 'submitted_for_review' } : null, submission: null,
        failure: message ? { code: 'PLUGIN_PACKAGE_INVALID', message } : null },
    };
    api.submit.mockResolvedValue(transfer);
    let finish!: (value: ContributionTransferView) => void;
    const status = vi.fn(() => new Promise<ContributionTransferView>(resolve => { finish = resolve; }));
    const error = vi.spyOn(toast, 'error').mockReturnValue('submit-error');
    Object.assign(window.electronAPI, { pluginContributions: { ...api, status, discard: vi.fn().mockResolvedValue(undefined) } });
    render(page(`/plugins?ghost=${installed.instanceKey}`));
    await screen.findByRole('heading', { name: 'Local Author Plugin' });
    expect(api.prepare).not.toHaveBeenCalled();
    const picker = await openLocalPublishing();
    const submit = await within(picker).findByRole('button', { name: `${prefix}.submitVersion` });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(api.submit).toHaveBeenCalledExactlyOnceWith(prepared.preparedId));
    if (stage === 'processing') {
      expect(submit).toHaveProperty('disabled', true);
      await waitFor(() => expect(status).toHaveBeenCalledWith(transfer.localId), { timeout: 2500 });
      await act(async () => { finish({ ...transfer, stage: 'complete', errorCode: 'INTERNAL' }); });
    }
    if (stage === 'succeeded') {
      await screen.findByRole('heading', { name: 'Published snapshot name' });
      expect(error).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));
      await screen.findByRole('heading', { level: 1, name: `${prefix}.myPlugins` });
      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.title' }));
      await screen.findByRole('heading', { level: 1, name: /settings.ghosts.page.(installedSection|marketSection)/ });
    } else {
      await waitFor(() => expect(error).toHaveBeenCalledWith(`${prefix}.errors.${message ? 'PLUGIN_PACKAGE_INVALID' : 'INTERNAL'}`));
      if (message) expect(error).not.toHaveBeenCalledWith(message);
      expect(screen.getByText('Local Author Plugin', { selector: 'h1' })).toBeTruthy();
    }
    expect(screen.queryByText(`${prefix}.resume`)).toBeNull();
    expect(screen.queryByText(`${prefix}.retryPublish`)).toBeNull();
    expect(screen.queryByRole('region', { name: `${prefix}.publicationProgress` })).toBeNull();
  });

  it.each([
    'CONTRIBUTION_UPLOAD_UNCONFIRMED',
    'CONTRIBUTION_RESULT_UNCONFIRMED',
    'CONTRIBUTION_PENDING_OTHER_PACKAGE',
  ] as const)(
    'keeps an inline alert in the publish dialog after %s even when online refresh succeeds',
    async (code) => {
      auth.mode = 'cloud';
      const installed = localAuthorInstallation('1.3.0');
      window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
      const api = authorApi();
      const own = await api.detail();
      own.plugin.latestSubmission = null;
      const prepared: ContributionTransferView['prepared'] = {
        preparedId: 'submit-package',
        instanceId: installed.instanceKey!,
        pluginId: detail.pluginId,
        ghostId: detail.ghostId,
        name: 'Local Author Plugin',
        description: '',
        version: '1.3.0',
        releaseNotes: 'Complete changes',
        sha256: 'a'.repeat(64),
        sizeBytes: 100,
        expiresAt: '2099-01-01T00:00:00Z',
        preflight: {
          subject: { authority: 'https://issuer.test', membershipId: 'member-A' },
          queriedAt: '2026-10-21T00:00:00Z',
          policyVersion: 2,
          target: { pluginId: detail.pluginId, ghostId: detail.ghostId, version: '1.3.0', expectedRelease: null },
          pendingRelease: null,
          blockers: [],
          actions: { canSubmit: true },
        },
      };
      api.prepare.mockResolvedValue(prepared);
      api.submit.mockResolvedValue({
        localId: prepared.preparedId,
        prepared,
        stage: 'complete',
        errorCode: code,
        operation: null,
      });
      const error = vi.spyOn(toast, 'error').mockReturnValue('submit-error');
      Object.assign(window.electronAPI, {
        pluginContributions: { ...api, status: vi.fn(), discard: vi.fn().mockResolvedValue(undefined) },
      });
      render(page(`/plugins?ghost=${installed.instanceKey}`));
      await screen.findByRole('heading', { name: 'Local Author Plugin' });
      const picker = await openLocalPublishing();
      const submit = await within(picker).findByRole('button', { name: `${prefix}.submitVersion` });
      fireEvent.click(submit);

      await waitFor(() => expect(error).toHaveBeenCalledWith(`${prefix}.errors.${code}`));
      await waitFor(() => expect(api.prepare).toHaveBeenCalledTimes(2));
      const alert = await within(picker).findByRole('alert');
      expect(alert.textContent).toBe(`${prefix}.errors.${code}`);
    },
  );

  it.each(['cancelled', 'rejected', 'approved', 'pending'] as const)(
    'hides the installed-version submit action after a %s submission', async reviewStatus => {
      auth.mode = 'cloud';
      const installed = localAuthorInstallation('1.2.0');
      window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
      const api = authorApi();
      const own = await api.detail();
      own.plugin.latestSubmission!.reviewStatus = reviewStatus;
      Object.assign(window.electronAPI, { pluginContributions: api });
      render(page(`/plugins?ghost=${installed.instanceKey}`));
      await screen.findByRole('heading', { name: 'Local Author Plugin' });
      const picker = await openLocalPublishing();
      await within(picker).findAllByText(`${prefix}.errors.${reviewStatus === 'pending' ? 'PLUGIN_PENDING_RELEASE_EXISTS' : 'VERSION_ALREADY_SUBMITTED'}`);
      expect(within(picker).queryByRole('button', { name: `${prefix}.submitVersion` })).toBeNull();
      expect(api.prepare).not.toHaveBeenCalled();
      expect(api.submit).not.toHaveBeenCalled();
    },
  );

  it('checks older release pages before enabling submission of an installed version', async () => {
    auth.mode = 'cloud';
    const installed = localAuthorInstallation('0.9.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const api = authorApi();
    const own = await api.detail();
    const latest = own.plugin.latestSubmission!;
    latest.reviewStatus = 'approved';
    api.releases.mockResolvedValueOnce({ releases: [latest], nextCursor: 'older', queriedAt: own.queriedAt })
      .mockResolvedValueOnce({ releases: [{ ...latest, version: '0.9.0', reviewStatus: 'cancelled' }], nextCursor: null, queriedAt: own.queriedAt });
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(`/plugins?ghost=${installed.instanceKey}`));
    await screen.findByRole('heading', { name: 'Local Author Plugin' });
    const picker = await openLocalPublishing();
    await within(picker).findAllByText(`${prefix}.errors.VERSION_ALREADY_SUBMITTED`);
    expect(api.releases).toHaveBeenCalledWith(detail.pluginId, 'older');
    expect(within(picker).queryByRole('button', { name: `${prefix}.submitVersion` })).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it('keeps the entry usable and offers no submission while dialog eligibility is loading or failed', async () => {
    auth.mode = 'cloud';
    const installed = localAuthorInstallation('2.0.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const api = authorApi();
    (await api.detail()).plugin.latestSubmission!.reviewStatus = 'approved';
    let fail!: (error: Error) => void;
    api.releases.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(`/plugins?ghost=${installed.instanceKey}`));
    const action = await screen.findByRole('button', { name: `${prefix}.publishPlugin` });
    expect(action).toHaveProperty('disabled', false);
    expect(api.releases).not.toHaveBeenCalled();
    const picker = await openLocalPublishing();
    await waitFor(() => expect(api.releases).toHaveBeenCalled());
    expect(within(picker).queryByRole('button', { name: `${prefix}.submitVersion` })).toBeNull();
    await act(async () => { fail(new Error('Offline')); });
    expect(await within(picker).findByRole('alert')).toHaveProperty('textContent', `${prefix}.loadFailed`);
    expect(within(picker).queryByRole('button', { name: `${prefix}.submitVersion` })).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it.each([{ allowed: true, membershipKind: 'personal' }, { allowed: false, membershipKind: 'personal' }, { allowed: true, membershipKind: 'org' }])('preflights an unused installed update for $membershipKind before submission (allowed=$allowed)', async ({ allowed, membershipKind }) => {
    auth.mode = 'cloud';
    auth.user.membershipKind = membershipKind;
    const installed = localAuthorInstallation('2.0.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const api = authorApi();
    const own = await api.detail();
    own.plugin.latestSubmission!.reviewStatus = 'approved';
    api.releases.mockResolvedValueOnce({ releases: [own.plugin.latestSubmission!], nextCursor: 'older', queriedAt: own.queriedAt })
      .mockResolvedValueOnce({ releases: [], nextCursor: null, queriedAt: own.queriedAt });
    const prepared: ContributionTransferView['prepared'] = { preparedId: 'checked-update', instanceId: installed.instanceKey!, pluginId: detail.pluginId,
      ghostId: detail.ghostId, name: 'Local Author Plugin', description: '', version: '2.0.0', releaseNotes: 'Checked update notes',
      sha256: 'a'.repeat(64), sizeBytes: 100, expiresAt: '2099-01-01T00:00:00Z',
      preflight: { subject: { authority: 'https://issuer.test', membershipId: 'member-A' }, queriedAt: own.queriedAt, policyVersion: 2,
        target: { pluginId: detail.pluginId, ghostId: detail.ghostId, version: '2.0.0', expectedRelease: null }, pendingRelease: null,
        blockers: allowed ? [] : [{ code: 'RELEASE_NOTES_REQUIRED', message: 'Missing release notes' }], actions: { canSubmit: allowed } } };
    let finishPreview!: (value: ContributionTransferView['prepared']) => void;
    api.prepare.mockImplementation(() => new Promise<ContributionTransferView['prepared']>(resolve => { finishPreview = resolve; }));
    Object.assign(window.electronAPI, { pluginContributions: { ...api, discard: vi.fn().mockResolvedValue(undefined) } });
    if (membershipKind === 'org') Object.assign(window.electronAPI, { pluginAuthor: { listPlugins: vi.fn().mockResolvedValue({ plugins: [], nextCursor: null }) } });
    render(page(`/plugins?ghost=${installed.instanceKey}`));
    expect(api.prepare).not.toHaveBeenCalled();
    const picker = await openLocalPublishing();
    if (membershipKind === 'org') fireEvent.click(within(picker).getByRole('radio', { name: new RegExp(`${prefix}.target.public`) }));
    await waitFor(() => expect(api.prepare).toHaveBeenCalledTimes(1));
    expect(within(picker).queryByRole('button', { name: `${prefix}.submitVersion` })).toBeNull();
    expect(api.submit).not.toHaveBeenCalled();
    await act(async () => { finishPreview(prepared); });
    if (allowed) {
      expect(await screen.findByRole('button', { name: `${prefix}.submitVersion` })).toHaveProperty('disabled', false);
      expect(within(picker).getByText('Checked update notes')).toBeTruthy();
    } else {
      expect(await within(picker).findByText(`${prefix}.errors.RELEASE_NOTES_REQUIRED`)).toBeTruthy();
      expect(within(picker).queryByText('Missing release notes')).toBeNull();
      expect(screen.queryByRole('button', { name: `${prefix}.submitUpdate` })).toBeNull();
      expect(screen.queryByRole('button', { name: `${prefix}.submitVersion` })).toBeNull();
    }
    expect(api.releases).toHaveBeenCalledWith(detail.pluginId, 'older');
    expect(api.submit).not.toHaveBeenCalled();
  });
  it.each([
    { name: 'an unused version', latestRelease: null, usable: true },
    { name: 'a version already returned', latestRelease: { id: 'r1', version: '2.0.0', reviewStatus: 'rejected' as const }, usable: false },
  ])('opens the detail publish dialog on team sharing with the plugin selected for $name', async ({ latestRelease, usable }) => {
    auth.mode = 'cloud';
    auth.user.membershipKind = 'org';
    const installed = localAuthorInstallation('2.0.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const api = authorApi();
    const listPlugins = vi.fn().mockResolvedValue({ nextCursor: null, plugins: [
      { id: 'team-1', ghostId: detail.ghostId, name: 'Local Author Plugin', myRole: 'creator', status: 'disabled',
        currentRelease: null, latestRelease, pendingRelease: null },
    ] });
    Object.assign(window.electronAPI, { pluginContributions: api, pluginAuthor: { listPlugins } });
    render(page(`/plugins?ghost=${installed.instanceKey}`));
    expect(listPlugins).not.toHaveBeenCalled();
    const picker = await openLocalPublishing();
    expect(within(picker).getByRole('radio', { name: new RegExp(`${prefix}.target.team`) }).getAttribute('aria-checked')).toBe('true');
    const row = within(picker).getByRole('button', { name: `Local Author Plugin · 2.0.0 · ${installed.instanceKey}` });
    await waitFor(() => expect(listPlugins).toHaveBeenCalledTimes(1));
    const publish = within(picker).getByRole('button', { name: 'settings.ghosts.publish.confirm' });
    if (usable) {
      await waitFor(() => expect(row.getAttribute('aria-pressed')).toBe('true'));
      expect(publish).toHaveProperty('disabled', false);
    } else {
      expect(await within(row).findByText(`${prefix}.errors.VERSION_ALREADY_SUBMITTED`)).toBeTruthy();
      expect(row).toHaveProperty('disabled', true);
      expect(publish).toHaveProperty('disabled', true);
    }
    expect(api.list).not.toHaveBeenCalled();
    expect(api.prepare).not.toHaveBeenCalled();
    expect(listPlugins).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, { kind: 'unavailable' }, { kind: 'public-market', pluginId: detail.pluginId }] satisfies InstalledGhost['publishingSource'][])(
    'does not expose publishing or prepare ordinary/unknown downloads (%j)', async publishingSource => {
      auth.mode = 'cloud';
      const installed: InstalledGhost = { manifest: { ...detail.manifest, name: 'Downloaded Plugin' },
        dir: path.resolve('brain', '_ns', '_root', detail.ghostId), instanceKey: '_root__navigation-plugin',
        namespace: null, namespaceState: 'confirmed', publishingSource, enabled: true,
        approval: { state: 'approved', revision: 'revision' } };
      window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
      const api = authorApi();
      const readonly = { ...(await api.detail()).plugin, actions: { submitUpdate: false, viewMarket: true } };
      api.list.mockResolvedValue({ plugins: [readonly], nextCursor: null, queriedAt: detail.publishedAt });
      api.detail.mockResolvedValue({ ...(await api.detail()), plugin: readonly });
      Object.assign(window.electronAPI, { pluginContributions: api });
      render(page(`/plugins?ghost=${installed.instanceKey}`));
      await screen.findByRole('heading', { name: 'Downloaded Plugin' });
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByRole('heading', { name: `${prefix}.publishing` })).toBeNull();
      expect(screen.queryByRole('button', { name: `${prefix}.publishPlugin` })).toBeNull();
      expect(api.prepare).not.toHaveBeenCalled();
      expect(api.submit).not.toHaveBeenCalled();
      expect(api.list).not.toHaveBeenCalled();
    });
  it.each(['author-list', 'installed', 'installed-market', 'market'] as const)('keeps use and version management separate when entering from %s', async entry => {
    auth.mode = 'cloud';
    const installed: InstalledGhost = { manifest: { ...detail.manifest, name: 'Actual installed name', version: '1.2.0' },
      dir: path.resolve('brain', '_ns', '_root', detail.ghostId), instanceKey: '_root__navigation-plugin', namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' }, enabled: true,
      approval: { state: 'approved', revision: 'revision' } };
    if (entry === 'installed-market') installed.publishingSource = { kind: 'public-market', pluginId: detail.pluginId };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const api = authorApi(); Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(entry === 'author-list' ? '/plugins?myPlugins=1' : entry === 'market' ? `/plugins?market=${detail.pluginId}` : '/plugins'));
    if (entry === 'author-list') fireEvent.click(await screen.findByText('Published snapshot name'));
    if (entry === 'installed' || entry === 'installed-market') fireEvent.click(await screen.findByText('Actual installed name'));
    if (entry === 'author-list') {
      await screen.findByRole('heading', { level: 1, name: 'Published snapshot name' });
      const versions = screen.getByRole('region', { name: `${prefix}.versionManagement` });
      const rail = within(versions).getByRole('navigation', { name: `${prefix}.history` });
      expect(rail.closest('details')).toBeNull();
      const local = within(rail).getByRole('button', { name: /^1\.2\.0/ });
      expect(within(local).getByText('settings.devices.thisDevice')).toBeTruthy();
      expect(within(rail).getByText('1.0.0', { exact: true })).toBeTruthy();
      if (local.getAttribute('aria-expanded') === 'false') fireEvent.click(local);
      expect(within(versions).getByRole('article', { name: '1.2.0' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /settings\.ghosts\.contribution\.submitVersion/ })).toBeNull();
      expect(screen.queryByRole('button', { name: `${prefix}.openPlugin` })).toBeNull();
      expect(screen.getByRole('button', { name: `${prefix}.cancelReview` })).toBeTruthy();
      expect(screen.queryByRole('switch', { name: 'settings.ghosts.enableAria' })).toBeNull();
      expect(screen.queryByRole('switch', { name: `${prefix}.anonymous` })).toBeNull();
    } else {
      await screen.findByRole('heading', { level: 1, name: entry === 'market' ? detail.name : 'Actual installed name' });
      expect(screen.queryByRole('region', { name: `${prefix}.versionManagement` })).toBeNull();
      expect(screen.queryByRole('button', { name: `${prefix}.cancelReview` })).toBeNull();
      expect(screen.queryByRole('switch', { name: `${prefix}.anonymous` })).toBeNull();
      if (entry !== 'market') expect(screen.getByRole('switch', { name: 'settings.ghosts.enableAria' }).getAttribute('aria-checked')).toBe('true');
      if (entry === 'installed-market' || entry === 'market') expect(screen.queryByRole('button', { name: `${prefix}.submitUpdate` })).toBeNull();
    }
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(api.prepare).not.toHaveBeenCalled(); expect(api.submit).not.toHaveBeenCalled();
    expect(api.setAnonymity).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: entry === 'author-list' ? `${prefix}.backToPublish` : 'settings.ghosts.detail.backToList' }));
    if (entry === 'author-list') await screen.findByRole('heading', { name: `${prefix}.myPlugins` });
    else await screen.findByRole('heading', { level: 1, name: /settings.ghosts.page.(installedSection|marketSection)/ });
  });
  it.each([true, false])('opens the correct full page and returns to publishing (installed=%s)', async installed => {
    auth.mode = 'cloud';
    const local = { ...localAuthorInstallation('1.2.0'), enabled: false };
    local.manifest = { ...local.manifest, command: detail.ghostId };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: installed ? [local] : [] });
    const api = authorApi(installed ? local.instanceKey : null);
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(`/plugins?myPlugins=1&contribution=${detail.pluginId}`));
    const button = await screen.findByRole('button', { name: `${prefix}.${installed ? 'viewPlugin' : 'previewMarket'}` });
    fireEvent.click(button);
    await screen.findByRole('heading', { name: installed ? 'Local Author Plugin' : detail.name });
    expect(await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    const manage = await screen.findByRole('button', { name: `${prefix}.publishing` });
    if (installed) {
      expect(screen.queryByRole('button', { name: `${prefix}.publishPlugin` })).toBeNull();
      const chat = screen.getByRole('button', { name: 'settings.ghosts.detail.chatAction' });
      expect(chat).toHaveProperty('disabled', true);
      expect(chat.nextElementSibling).toBe(manage);
      expect(screen.getByRole('switch', { name: 'settings.ghosts.enableAria' }).getAttribute('aria-checked')).toBe('false');
    }
    fireEvent.click(manage);
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    expect(api.prepare).not.toHaveBeenCalled();
  });
  function setupAuthorReviews(installed: boolean) {
    auth.mode = 'cloud';
    auth.isAuthenticated = true;
    const local = localAuthorInstallation('1.2.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: installed ? [local] : [] });
    Object.assign(window.electronAPI, { pluginContributions: authorApi(installed ? local.instanceKey : null) });
    const feedback = { id: 'feedback', stars: 5, version: '1.0.0', text: 'Works offline', updatedAt: detail.publishedAt,
      author: { label: 'Reader', avatarUrl: null }, anonymous: false, isMine: false };
    const summary = { count: 1, average: 5, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 } };
    Object.assign(window.electronAPI.pluginMarket, {
      reviewTarget: vi.fn().mockResolvedValue({ ownerKey: 'author', pluginId: detail.pluginId,
        serverRoot: 'https://plugins.invalid', installedVersion: null, canReadOwnReview: false }),
      reviews: vi.fn().mockResolvedValue({ summary, items: [feedback], nextCursor: null }),
    });
    return feedback;
  }

  it.each([true, false])('opens all author reviews in the plugin reviews tab (installed=%s)', async installed => {
    const feedback = setupAuthorReviews(installed);
    render(page(`/plugins?myPlugins=1&contribution=${detail.pluginId}`));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.reviews.viewMore' }));
    const panel = await screen.findByRole('tabpanel', { name: 'settings.ghosts.reviews.tab' });
    expect(await within(panel).findByText(feedback.text)).toBeTruthy();
    expect(screen.getByRole('heading', { name: installed ? 'Local Author Plugin' : detail.name })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.contribution.allRatings' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'settings.ghosts.market.details' }));
    await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    await screen.findByRole('heading', { name: 'Published snapshot name' });
  });
  async function returnFromPublishing() {
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    await screen.findByRole('heading', { name: detail.name, level: 1 });
  }

  it('keeps the related plugin back path after returning from publishing', async () => {
    setupAuthorReviews(false);
    const origin = { ...detail, pluginId: 'origin', ghostId: 'origin', name: 'Origin Plugin',
      manifest: { ...detail.manifest, id: 'origin' } };
    const snapshot = window.electronAPI.pluginMarket.snapshot;
    window.electronAPI.pluginMarket.snapshot = async () => ({ ...await snapshot(), items: [origin, detail] });
    loadDetail.mockImplementation(async id => id === origin.pluginId ? origin : detail);
    render(page('/plugins'));
    fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
    fireEvent.click(await screen.findByRole('button', { name: origin.name }));
    const more = await screen.findByRole('region', { name: 'settings.ghosts.detail.morePlugins' });
    fireEvent.click(within(more).getByRole('button', { name: detail.name }));
    await returnFromPublishing();
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    expect(await screen.findByRole('heading', { name: origin.name, level: 1 })).toBeTruthy();
  });

  it('returns from publishing while a market install is pending', async () => {
    setupAuthorReviews(false);
    const install = vi.fn(() => new Promise<never>(() => {}));
    Object.assign(window.electronAPI.pluginMarket, { install });
    render(page('/plugins'));
    await openFromCatalog();
    const button = await screen.findByRole('button', { name: 'settings.ghosts.market.install' });
    await waitFor(() => expect(button).toHaveProperty('disabled', false));
    fireEvent.click(button);
    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    await returnFromPublishing();
    expect(install).toHaveBeenCalledTimes(1);
  });

  it('returns to the market reviews when the same plugin is installed', async () => {
    setupAuthorReviews(false);
    const installed: InstalledGhost = {
      manifest: { ...detail.manifest, name: 'Installed Plugin' }, dir: path.join('plugins', detail.ghostId),
      enabled: true, approval: { state: 'approved', revision: 'installed' },
    };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    loadDetail.mockResolvedValue({ ...detail, installState: 'installed' });
    render(page('/plugins'));
    await openFromCatalog();
    const tab = { name: 'settings.ghosts.reviews.tab' };
    fireEvent.click(await screen.findByRole('tab', tab));
    (await screen.findByRole('tabpanel', tab)).closest('main')!.scrollTop = 152;
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: detail.name })).toBeTruthy());
    expect((await screen.findByRole('tabpanel', tab)).closest('main')!.scrollTop).toBe(152);
  });

  it.each([true, false])('resumes loaded review pages and the next cursor after publishing (installed=%s)', async installed => {
    const feedback = setupAuthorReviews(installed);
    const summary = { count: 3, average: 5, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 3 } };
    const reviews = vi.fn(async (_, cursor: string | null) => ({
      items: [cursor ? { ...feedback, id: cursor, text: cursor } : feedback], summary,
      nextCursor: !cursor ? 'page-two' : cursor === 'page-two' ? 'page-three' : null,
    }));
    Object.assign(window.electronAPI.pluginMarket, { reviews });
    let intersect: () => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        if (options?.root instanceof HTMLElement && options.root.classList.contains('plugin-detail-reviews-scroll')) {
          intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
      }
      observe() {}
      disconnect() {}
    });
    render(page(installed ? '/plugins?ghost=_root__navigation-plugin' : `/plugins?market=${detail.pluginId}`));
    const tab = { name: 'settings.ghosts.reviews.tab' };
    fireEvent.click(await screen.findByRole('tab', tab));
    const panel = await screen.findByRole('tabpanel', tab);
    await within(panel).findByText(feedback.text);
    act(() => intersect());
    await within(panel).findByText('page-two');
    const list = { name: 'settings.ghosts.reviews.all' };
    within(panel).getByRole('region', list).scrollTop = 430;
    const pending = Promise.withResolvers<void>();
    reviews.mockImplementationOnce(async () => {
      await pending.promise;
      return { items: [feedback], summary, nextCursor: 'page-two' };
    });
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    await waitFor(() => expect(reviews).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    const restored = await screen.findByRole('tabpanel', tab);
    await within(restored).findByText('page-two');
    await act(async () => pending.resolve());
    expect(within(restored).getByText('page-two')).toBeTruthy();
    expect(within(restored).getByRole('region', list).scrollTop).toBe(430);
    expect(reviews).toHaveBeenCalledTimes(3);
    act(() => intersect());
    await within(restored).findByText('page-three');
    expect(reviews.mock.calls.map(([, cursor]) => cursor)).toEqual([null, 'page-two', null, 'page-three']);
  });

  it('keeps the selected ratings filter and text count when returning from publishing', async () => {
    const feedback = setupAuthorReviews(false);
    const rating = { ...feedback, id: 'only-rating', text: '' };
    const summary = { count: 2, average: 5, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 2 } };
    const reviews = vi.fn(async (_target, _cursor, textOnly: boolean) => ({
      items: textOnly ? [feedback] : [feedback, rating], textCount: 1, summary, nextCursor: null,
    }));
    Object.assign(window.electronAPI.pluginMarket, { reviews });
    render(page(`/plugins?market=${detail.pluginId}`));
    const tab = { name: 'settings.ghosts.reviews.tab' };
    fireEvent.click(await screen.findByRole('tab', tab));
    const panel = await screen.findByRole('tabpanel', tab);
    fireEvent.click(await within(panel).findByRole('checkbox'));
    await waitFor(() => expect(within(panel).getAllByRole('article')).toHaveLength(2));
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    const restored = await screen.findByRole('tabpanel', tab);
    expect(await within(restored).findByRole('checkbox')).toHaveProperty('checked', false);
    expect(within(restored).getAllByRole('article')).toHaveLength(2);
    expect(reviews.mock.calls.map(([, , textOnly]) => textOnly)).toEqual([true, false, true]);
  });

  it('discards the saved public reviews if the review owner changes while publishing', async () => {
    const feedback = setupAuthorReviews(false);
    const market = window.electronAPI.pluginMarket;
    render(page(`/plugins?market=${detail.pluginId}`));
    const tab = { name: 'settings.ghosts.reviews.tab' };
    fireEvent.click(await screen.findByRole('tab', tab));
    await screen.findByText(feedback.text);
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    await screen.findByText(feedback.text);
    vi.mocked(market.reviewTarget).mockResolvedValue({ ownerKey: 'another-owner', pluginId: detail.pluginId,
      serverRoot: 'https://plugins.invalid', installedVersion: null, canReadOwnReview: false });
    vi.mocked(market.reviews).mockResolvedValue({
      items: [], nextCursor: null, summary: { count: 0, average: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    const restored = await screen.findByRole('tabpanel', tab);
    await waitFor(() => expect(market.reviews).toHaveBeenCalledWith(expect.objectContaining({ ownerKey: 'another-owner' }), null, true));
    expect(within(restored).queryByText(feedback.text)).toBeNull();
  });

  it.each([true, false])('restores the reviews tab and both scroll positions after publishing (installed=%s)', async installed => {
    const feedback = setupAuthorReviews(installed);
    render(page(installed ? '/plugins?ghost=_root__navigation-plugin' : `/plugins?market=${detail.pluginId}`));
    const tab = { name: 'settings.ghosts.reviews.tab' };
    fireEvent.click(await screen.findByRole('tab', tab));
    const panel = await screen.findByRole('tabpanel', tab);
    await within(panel).findByText(feedback.text);
    panel.closest('main')!.scrollTop = 180;
    within(panel).getByRole('region', { name: 'settings.ghosts.reviews.all' }).scrollTop = 360;
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    const author = await screen.findByRole('heading', { name: 'Published snapshot name' });
    expect(author.closest('main')!.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    const restored = await screen.findByRole('tabpanel', tab);
    await within(restored).findByText(feedback.text);
    expect(restored.closest('main')!.scrollTop).toBe(180);
    expect(within(restored).getByRole('region', { name: 'settings.ghosts.reviews.all' }).scrollTop).toBe(360);
    fireEvent.click(screen.getByRole('tab', { name: 'settings.ghosts.market.details' }));
    const details = await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
    const info = within(details).getByText('settings.ghosts.detail.infoTitle').closest('details')!;
    fireEvent.click(info.querySelector('summary')!);
    expect(info.open).toBe(true);
    details.closest('main')!.scrollTop = 225;
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishing` }));
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.${installed ? 'viewPlugin' : 'previewMarket'}` }));
    const about = await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
    expect(about.closest('main')!.scrollTop).toBe(225);
    expect(within(about).getByText('settings.ghosts.detail.infoTitle').closest('details')!.open).toBe(true);
    if (installed) {
      fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Local Author Plugin' }));
      const fresh = await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
      expect(fresh.closest('main')!.scrollTop).toBe(0);
    }
  });

  it.each([true, false])('restores the publication scroll and metric through both return controls (installed=%s)', async installed => {
    setupAuthorReviews(installed);
    const days = Array.from({ length: 7 }, (_, i) => ({
      date: `2026-10-1${i}`, counts: { installs: 2, updates: 1, uninstalls: 0 },
    }));
    Object.assign(window.electronAPI.pluginMarket, {
      authorUsage: vi.fn().mockResolvedValue({ schemaVersion: 2, timeZone: 'UTC', asOf: detail.publishedAt, days }),
    });
    render(page(`/plugins?myPlugins=1&contribution=${detail.pluginId}`));
    const metric = { name: new RegExp(`${prefix}\\.updates`) };
    fireEvent.click(await screen.findByRole('button', metric));
    for (const back of ['settings.back', `${prefix}.publishing`]) {
      const action = await screen.findByRole('button', { name: `${prefix}.${installed ? 'viewPlugin' : 'previewMarket'}` });
      action.closest('main')!.scrollTop = 285;
      fireEvent.click(action);
      await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
      fireEvent.click(await screen.findByRole('button', { name: back }));
      const restored = await screen.findByRole('button', metric);
      expect(restored.getAttribute('aria-pressed')).toBe('true');
      expect(restored.closest('main')!.scrollTop).toBe(285);
    }
  });

  it.each(['/origin', '/plugins'])('returns to the author after history back from %s without reopening reviews on the next visit', async origin => {
    setupAuthorReviews(true);
    window.history.replaceState({ idx: 0, key: 'origin' }, '', `/#${origin}`);
    window.history.pushState({ idx: 1, key: 'author' }, '', `/#/plugins?myPlugins=1&contribution=${detail.pluginId}`);
    const router = createHashRouter([
      { path: '/origin', element: <div>Origin page</div> },
      { path: '/plugins', element: <GhostPluginPage /> },
    ]);
    render(<RouterProvider router={router} />);
    const all = await screen.findByRole('button', { name: 'settings.ghosts.reviews.viewMore' });
    all.closest('main')!.scrollTop = 210;
    fireEvent.click(all);
    await screen.findByRole('tabpanel', { name: 'settings.ghosts.reviews.tab' });
    expect(screen.getByRole('button', { name: 'settings.back' })).toBeTruthy();
    await act(async () => { await router.navigate(-1); });
    await waitFor(() => expect(router.state.location.search).toContain('myPlugins=1'));
    const returned = await screen.findByRole('heading', { name: 'Published snapshot name' });
    expect(returned.closest('main')!.scrollTop).toBe(210);
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.backToPublish` }));
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.title' }));
    const card = await screen.findByRole('button', { name: 'Local Author Plugin' });
    fireEvent.click(card);
    await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
    router.dispose();
  });

  it('returns from publishing to the original reviewed plugin on history back', async () => {
    setupAuthorReviews(true);
    window.history.replaceState({ idx: 0, key: 'catalog' }, '', '/#/plugins');
    window.history.pushState({ idx: 1, key: 'installed' }, '', '/#/plugins?ghost=_root__navigation-plugin');
    const router = createHashRouter([{ path: '/plugins', element: <GhostPluginPage /> }]);
    render(<RouterProvider router={router} />);
    const tab = { name: 'settings.ghosts.reviews.tab' };
    fireEvent.click(await screen.findByRole('tab', tab));
    const panel = await screen.findByRole('tabpanel', tab);
    panel.closest('main')!.scrollTop = 208;
    fireEvent.click(screen.getByRole('button', { name: `${prefix}.publishing` }));
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    await act(async () => { await router.navigate(-1); });
    const restored = await screen.findByRole('tabpanel', tab);
    expect(restored.closest('main')!.scrollTop).toBe(208);
    router.dispose();
  });

  it('uses the bound public plugin when the installed page has no market catalog', async () => {
    auth.mode = 'cloud';
    auth.isAuthenticated = true;
    const installed = localAuthorInstallation('1.2.0');
    installed.publishingSource = { kind: 'public-market', pluginId: detail.pluginId };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    window.electronAPI.pluginMarket.snapshot = vi.fn().mockRejectedValue(new Error('Catalog unavailable'));
    const api = authorApi(installed.instanceKey);
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(`/plugins?ghost=${installed.instanceKey}`));
    await screen.findByRole('heading', { name: 'Local Author Plugin' });
    const manage = await screen.findByRole('button', { name: `${prefix}.publishing` });
    expect(screen.getByRole('tab', { name: 'settings.ghosts.reviews.tab' })).toBeTruthy();
    fireEvent.click(manage);
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    expect(api.prepare).not.toHaveBeenCalled();
  });

  it.each([true, false])('resolves a local author copy from the installed list without visiting publishing first (listed=%s)', async listed => {
    auth.mode = 'cloud';
    auth.isAuthenticated = true;
    const local = localAuthorInstallation('1.2.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [local] });
    const api = authorApi(local.instanceKey);
    const { plugin } = await api.detail();
    if (!listed) plugin.market = { state: 'not_listed', version: null, releaseId: null, reason: null };
    const other = { ...plugin, pluginId: 'other', localInstanceId: null, localInstallation: { state: 'missing' } };
    api.list.mockResolvedValueOnce({ plugins: [other], nextCursor: 'next', queriedAt: detail.publishedAt });
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page('/plugins'));
    fireEvent.click(await screen.findByText('Local Author Plugin'));
    const manage = await screen.findByRole('button', { name: `${prefix}.publishing` });
    expect(api.list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'next' }));
    expect(screen.queryByRole('button', { name: `${prefix}.publishPlugin` })).toBeNull();
    expect(Boolean(screen.queryByRole('tab', { name: 'settings.ghosts.reviews.tab' }))).toBe(listed);
    expect(api.prepare).not.toHaveBeenCalled();
    fireEvent.click(manage);
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    expect(api.detail).toHaveBeenLastCalledWith(detail.pluginId, undefined);
  });

  it('does not reuse a local publication across accounts or match a different installed copy', async () => {
    auth.mode = 'cloud';
    auth.isAuthenticated = true;
    const local = localAuthorInstallation('1.2.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [local] });
    const api = authorApi(local.instanceKey);
    const { plugin } = await api.detail();
    const other = { ...plugin.localInstallation, instanceId: 'other', origin: 'public' };
    api.list.mockResolvedValueOnce({ plugins: [{ ...plugin, localInstanceId: null,
      localInstallation: { state: 'unavailable', candidates: [other, plugin.localInstallation] } }], nextCursor: null });
    Object.assign(window.electronAPI, { pluginContributions: api });
    const view = render(page(`/plugins?ghost=${local.instanceKey}`));
    await screen.findByRole('button', { name: `${prefix}.publishing` });
    auth.dataOwnerGeneration++;
    api.list.mockResolvedValue({ plugins: [{ ...plugin, localInstanceId: 'other', localInstallation: other }], nextCursor: null });
    view.rerender(page(`/plugins?ghost=${local.instanceKey}`));
    await screen.findByRole('button', { name: `${prefix}.publishPlugin` });
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: `${prefix}.publishing` })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'settings.ghosts.reviews.tab' })).toBeNull();
  });

  it.each([true, false])('shows reviews on the linked local author copy only for a public listing (listed=%s)', async listed => {
    auth.mode = 'cloud';
    const local = localAuthorInstallation('1.2.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [local] });
    const api = authorApi(local.instanceKey);
    const own = await api.detail();
    if (!listed) own.plugin.market = { state: 'not_listed', version: null, releaseId: null, reason: null };
    Object.assign(window.electronAPI, { pluginContributions: api });
    const reviewTarget = vi.fn().mockResolvedValue({ ownerKey: 'local-author', pluginId: detail.pluginId,
      serverRoot: 'https://plugins.invalid', installedVersion: null, canReadOwnReview: false });
    const reviews = vi.fn().mockResolvedValue({ summary: { count: 0, average: null }, items: [], nextCursor: null });
    Object.assign(window.electronAPI.pluginMarket, { reviewTarget, reviews });
    render(page(`/plugins?myPlugins=1&contribution=${detail.pluginId}`));
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.viewPlugin` }));
    await screen.findByRole('heading', { name: 'Local Author Plugin' });
    const tab = { name: 'settings.ghosts.reviews.tab' };
    if (!listed) {
      expect(screen.queryByRole('tab', tab)).toBeNull();
      return;
    }
    reviewTarget.mockClear();
    fireEvent.click(await screen.findByRole('tab', tab));
    const panel = await screen.findByRole('tabpanel', tab);
    await within(panel).findByText('settings.ghosts.reviews.noReviews');
    expect(reviewTarget).toHaveBeenCalledWith({ pluginId: detail.pluginId });
    expect(within(panel).queryByRole('radiogroup')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'settings.ghosts.market.details' }));
    expect(await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' })).toBeTruthy();
  });

  it('keeps the linked review tab when another plugin changes but invalidates a replaced local copy', async () => {
    auth.mode = 'cloud';
    const local = localAuthorInstallation('1.2.0');
    const other = { ...local, manifest: { ...local.manifest, id: 'other', name: 'Other' },
      dir: path.resolve('brain', '_ns', '_root', 'other'), instanceKey: '_root__other' };
    let ghosts: InstalledGhost[] = [local, other];
    const changed = new Set<Parameters<typeof window.electronAPI.ghosts.onChanged>[0]>();
    window.electronAPI.ghosts.listSync = () => ({ ghosts });
    window.electronAPI.ghosts.onChanged = callback => { changed.add(callback); return () => { changed.delete(callback); }; };
    Object.assign(window.electronAPI, { pluginContributions: authorApi(local.instanceKey) });
    render(page(`/plugins?myPlugins=1&contribution=${detail.pluginId}`));
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.viewPlugin` }));
    const tab = { name: 'settings.ghosts.reviews.tab' };
    await screen.findByRole('tab', tab);
    await act(async () => {
      ghosts = [local, { ...other, manifest: { ...other.manifest, version: '2.0.0' } }];
      changed.forEach(callback => callback({ ghosts }));
    });
    expect(screen.getByRole('tab', tab)).toBeTruthy();
    expect(screen.getByRole('button', { name: `${prefix}.publishing` })).toBeTruthy();
    await act(async () => {
      ghosts = [{ ...local, approval: { state: 'approved', revision: 'replaced' } }];
      changed.forEach(callback => callback({ ghosts }));
    });
    expect(screen.queryByRole('tab', tab)).toBeNull();
    expect(screen.queryByRole('button', { name: `${prefix}.publishing` })).toBeNull();
  });

  it('ignores a late market response when opening the linked local detail from publishing', async () => {
    auth.mode = 'cloud';
    const local = localAuthorInstallation('1.2.0');
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [local] });
    Object.assign(window.electronAPI, { pluginContributions: authorApi(local.instanceKey) });
    let finish!: (value: PluginMarketDetail) => void;
    loadDetail.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(page('/plugins'));
    await openFromCatalog();
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    const view = await screen.findByRole('button', { name: `${prefix}.viewPlugin` });
    await act(async () => { finish(detail); });
    fireEvent.click(view);
    await screen.findByRole('heading', { name: 'Local Author Plugin' });
    expect(screen.getByRole('tab', { name: 'settings.ghosts.reviews.tab' })).toBeTruthy();
  });

  it('honors an explicit installed deep link while leaving the author detail', async () => {
    auth.mode = 'cloud';
    const installed: InstalledGhost = { manifest: { ...detail.manifest, name: 'Actual installed name', version: '1.2.0' },
      dir: path.resolve('brain', '_ns', '_root', detail.ghostId), instanceKey: '_root__navigation-plugin', namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' }, enabled: true,
      approval: { state: 'approved', revision: 'revision' } };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    const api = authorApi(); Object.assign(window.electronAPI, { pluginContributions: api });
    function NavigateInstalled() {
      const navigate = useNavigate();
      return <button onClick={() => navigate(`/plugins?ghost=${installed.instanceKey}`)}>Installed deep link</button>;
    }
    render(<MemoryRouter initialEntries={[`/plugins?myPlugins=1&contribution=${detail.pluginId}`]}>
      <NavigateInstalled /><GhostPluginPage />
    </MemoryRouter>);
    await screen.findByRole('region', { name: `${prefix}.versionManagement` });
    fireEvent.click(screen.getByRole('button', { name: 'Installed deep link' }));
    await screen.findByRole('heading', { level: 1, name: 'Actual installed name' });
    expect(screen.queryByRole('region', { name: `${prefix}.versionManagement` })).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
  });
  it('does not guess first publication or prepare a package when author association cannot be read', async () => {
    auth.mode = 'cloud';
    const installed: InstalledGhost = { manifest: { ...detail.manifest, name: 'Unknown author association' },
      dir: path.resolve('brain', '_ns', '_root', detail.ghostId), instanceKey: '_root__navigation-plugin',
      namespace: null, namespaceState: 'confirmed', publishingSource: { kind: 'local', source: 'manual' }, enabled: true, approval: { state: 'approved', revision: 'revision' } };
    window.electronAPI.ghosts.listSync = () => ({ ghosts: [installed] });
    window.electronAPI.pluginMarket.snapshot = async () => ({ items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [] });
    const api = authorApi(null); api.list.mockRejectedValue(new Error('Offline'));
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(`/plugins?ghost=${installed.instanceKey}`));
    expect(api.list).not.toHaveBeenCalled();
    const picker = await openLocalPublishing();
    await within(picker).findAllByText(`${prefix}.loadFailed`);
    expect(api.prepare).not.toHaveBeenCalled();
    expect(api.submit).not.toHaveBeenCalled();
  });
  it('keeps a remote author detail usable without selecting a same-name local plugin', async () => {
    auth.mode = 'cloud';
    const api = authorApi(null); Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(`/plugins?myPlugins=1&contribution=${detail.pluginId}`));
    const versions = await screen.findByRole('region', { name: `${prefix}.versionManagement` });
    expect(within(versions).getByText(`${prefix}.localState.missing`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${prefix}.installPublished` })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'settings.ghosts.enableAria' })).toBeNull();
    expect(screen.queryByRole('button', { name: `${prefix}.submitUpdate` })).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
  });
  it('offers publishing on a direct public detail only for an exact entry in this account', async () => {
    auth.mode = 'cloud';
    const api = authorApi(null);
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(`/plugins?market=${detail.pluginId}`));
    fireEvent.click(await screen.findByRole('button', { name: `${prefix}.publishing` }));
    await screen.findByRole('heading', { name: 'Published snapshot name' });
    expect(api.detail).toHaveBeenCalledWith(detail.pluginId, undefined);
    expect(api.prepare).not.toHaveBeenCalled();
  });
  it('keeps an ordinary market viewer outside author management', async () => {
    auth.mode = 'cloud';
    const api = authorApi(null); api.detail.mockRejectedValue(new Error('PERMISSION_DENIED'));
    api.list.mockResolvedValue({ plugins: [], nextCursor: null, queriedAt: detail.publishedAt });
    Object.assign(window.electronAPI, { pluginContributions: api });
    render(page(`/plugins?market=${detail.pluginId}`));
    await screen.findByRole('heading', { name: detail.name });
    expect(api.detail).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: `${prefix}.publishing` })).toBeNull();
    expect(screen.queryByLabelText(`${prefix}.versionFacts`)).toBeNull();
    expect(screen.queryByRole('heading', { name: `${prefix}.publishing` })).toBeNull();
    expect(screen.queryByText(`${prefix}.anonymous`)).toBeNull();
    expect(api.prepare).not.toHaveBeenCalled();
  });
});

it.each([[120, 50], [-50, 0]])('keeps the source switch viewport appropriate at marker top %s', async (top, expected) => {
  render(page('/plugins'));
  fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  await screen.findByRole('button', { name: detail.name });
  const marker = document.querySelector('[data-catalog-region="heading"]')!.previousElementSibling!;
  const root = screen.getByRole('main');
  expect(sourceChoice(/page\.filterAll/).getAttribute('aria-checked')).toBe('true');
  const option = sourceChoice(/publisherKind\.community/);
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 800));
  vi.spyOn(marker, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, 800, 0));
  root.scrollTop = 50;
  fireEvent.click(option);
  expect(root.scrollTop).toBe(expected);
});

it('opens installed reviews only from details without fetching reviews for the list', async () => {
  auth.mode = 'cloud';
  auth.isAuthenticated = true;
  const { snapshots, snapshot } = setupInstalledHistory();
  const summary = { average: 4, count: 1, distribution: { '1': 0, '2': 0, '3': 0, '4': 1, '5': 0 } };
  snapshots.mockResolvedValue(snapshot({ ...installedWithHistory, ratingStatistics: summary }));
  const reviewTarget = vi.fn().mockResolvedValue({ ownerKey: 'navigation-owner', pluginId: detail.pluginId,
    installedVersion: detail.version, serverRoot: 'https://plugins.invalid', canReadOwnReview: true });
  const myReview = vi.fn().mockResolvedValue({ review: null });
  const reviews = vi.fn().mockResolvedValue({ summary, items: [], textCount: 0, nextCursor: null });
  Object.assign(window.electronAPI.pluginMarket, { reviewTarget, myReview, reviews });
  render(page('/plugins'));
  const row = await screen.findByRole('button', { name: detail.name });
  expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.reviewPlugin' })).toBeNull();
  expect(reviewTarget).not.toHaveBeenCalled();
  expect(reviews).not.toHaveBeenCalled();
  expect(myReview).not.toHaveBeenCalled();
  fireEvent.click(row);
  await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
  fireEvent.click(await screen.findByRole('tab', { name: 'settings.ghosts.reviews.tabWithCount' }));
  const reviewPanel = await screen.findByRole('tabpanel', { name: 'settings.ghosts.reviews.tabWithCount' });
  await within(reviewPanel).findByRole('radiogroup');
  expect(reviewTarget).toHaveBeenCalledExactlyOnceWith({ pluginId: detail.pluginId });
  expect(myReview).toHaveBeenCalledOnce();
  expect(reviews).toHaveBeenCalledOnce();
  const details = screen.getByRole('tab', { name: 'settings.ghosts.market.details' });
  fireEvent.keyDown(screen.getByRole('tab', { name: 'settings.ghosts.reviews.tabWithCount' }), { key: 'ArrowLeft' });
  await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
  expect(document.activeElement).toBe(details);
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.reviews.score' }));
  await screen.findByRole('tabpanel', { name: 'settings.ghosts.reviews.tabWithCount' });
  fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.backToList' }));
  fireEvent.click(await screen.findByRole('button', { name: detail.name }));
  await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
});

it('returns from installed reviews through details to the installed list on Back', async () => {
  auth.mode = 'cloud';
  auth.isAuthenticated = true;
  setupInstalledHistory();
  window.history.replaceState({ idx: 0, key: 'origin' }, '', '/#/origin');
  window.history.pushState({ idx: 1, key: 'plugins' }, '', '/#/plugins');
  const router = createHashRouter([
    { path: '/origin', element: <div>Origin page</div> },
    { path: '/plugins', element: <GhostPluginPage /> },
  ]);
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByRole('button', { name: detail.name }));
  fireEvent.click(await screen.findByRole('tab', { name: 'settings.ghosts.reviews.tab' }));
  await screen.findByRole('tabpanel', { name: 'settings.ghosts.reviews.tab' });
  await act(async () => { await router.navigate(-1); });
  await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
  await act(async () => { await router.navigate(-1); });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: detail.name })));
  expect(router.state.location.state?.pluginReview).toBeUndefined();
  await act(async () => { await router.navigate(-1); });
  expect(await screen.findByText('Origin page')).toBeTruthy();
  router.dispose();
});

it('keeps account-free installed rows free of the write shortcut', async () => {
  setupInstalledHistory();
  render(page('/plugins'));
  await screen.findByRole('button', { name: detail.name });
  expect(screen.queryByRole('button', { name: 'settings.ghosts.reviews.reviewPlugin' })).toBeNull();
});

it.each(['market', 'installed'] as const)('returns from %s detail before leaving on history back', async kind => {
  const name = detail.name;
  const installed = kind === 'installed' ? setupInstalledHistory() : null;
  window.history.replaceState({ idx: 0, key: 'origin' }, '', '/#/origin');
  window.history.pushState({ idx: 1, key: 'plugins' }, '', '/#/plugins');
  const router = createHashRouter([
    { path: '/origin', element: <div>Origin page</div> },
    { path: '/plugins', element: <GhostPluginPage /> },
  ]);
  render(<RouterProvider router={router} />);
  if (kind === 'market') fireEvent.click(screen.getByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  const card = await screen.findByRole('button', { name });
  card.focus(); fireEvent.click(card);
  await screen.findByRole('button', { name: 'settings.ghosts.detail.backToList' });
  const reviews = await screen.findByRole('tab', { name: 'settings.ghosts.reviews.tab' });
  fireEvent.click(reviews);
  await screen.findByRole('tabpanel', { name: 'settings.ghosts.reviews.tab' });
  await act(async () => { await router.navigate(-1); });
  await screen.findByRole('tabpanel', { name: 'settings.ghosts.market.details' });
  expect(screen.getByRole('heading', { name, level: 1 })).toBeTruthy();
  if (installed) {
    const related = within(await screen.findByRole('region', { name: 'settings.ghosts.detail.morePlugins' }));
    fireEvent.click(await related.findByRole('button', { name: installed.recommended.name }));
    await screen.findByRole('heading', { name: installed.recommended.name, level: 1 });
    await act(async () => { await router.navigate(-1); });
    await screen.findByRole('heading', { name, level: 1 });
    expect(router.state.location.pathname).toBe('/plugins');
  }
  await act(async () => { await router.navigate(-1); });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name })));
  expect(router.state.location.pathname).toBe('/plugins');
  await act(async () => { await router.navigate(-1); });
  expect(await screen.findByText('Origin page')).toBeTruthy();
  router.dispose();
});

it.each(['market', 'installed'] as const)('allows history forward out of %s detail', async kind => {
  if (kind === 'installed') setupInstalledHistory();
  window.history.replaceState({ idx: 0, key: 'plugins-forward' }, '', '/#/plugins');
  const router = createHashRouter([
    { path: '/origin', element: <div>Forward destination</div> },
    { path: '/plugins', element: <GhostPluginPage /> },
  ]);
  render(<RouterProvider router={router} />);
  await act(async () => { await router.navigate('/origin'); });
  await screen.findByText('Forward destination');
  await act(async () => { await router.navigate(-1); });
  await waitFor(() => expect(router.state.location.pathname).toBe('/plugins'));
  if (kind === 'market') fireEvent.click(await screen.findByRole('tab', { name: /settings.ghosts.page.marketSection/ }));
  fireEvent.click(await screen.findByRole('button', { name: detail.name }));
  await screen.findByRole('button', { name: 'settings.ghosts.detail.backToList' });
  await act(async () => { await router.navigate(1); });
  expect(await screen.findByText('Forward destination')).toBeTruthy();
  expect(router.state.location.pathname).toBe('/origin');
  router.dispose();
});

it('shows both chat and panel toggle in detail for a plugin with command and tab panel', async () => {
  const hybrid: InstalledGhost = {
    manifest: {
      schemaVersion: 3,
      id: 'xd-oa',
      name: 'XD OA Assistant',
      version: '1.4.1',
      kind: 'chip',
      entry: 'main.js',
      command: 'xdoa',
      panel: { title: 'OA', html: 'ui/oa.html', position: 'tab' },
      mainView: { title: 'OA', html: 'ui/oa.html' },
    },
    dir: '/plugins/xd-oa',
    enabled: true,
    approval: { state: 'approved', revision: 'hybrid-1' },
  };
  window.electronAPI.ghosts.listSync = () => ({ ghosts: [hybrid] });
  window.electronAPI.ghosts.setupStatus = vi.fn().mockResolvedValue({
    ready: true, missingGroups: [], reauth: [],
  });
  window.electronAPI.pluginMarket.snapshot = async () => ({
    items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
  });
  clearDraft(NEW_MAKER_DRAFT_KEY);

  render(
    <MemoryRouter initialEntries={['/plugins']}>
      <GhostPluginPage />
    </MemoryRouter>,
  );

  fireEvent.click(await screen.findByRole('button', { name: 'XD OA Assistant' }));
  const chat = await screen.findByRole('button', { name: 'settings.ghosts.detail.chatAction' });
  const openPanel = screen.getByRole('button', { name: 'settings.ghosts.detail.openPanelAction' });
  expect(screen.queryByTestId('replacement-panel')).toBeNull();

  fireEvent.click(openPanel);
  expect(await screen.findByTestId('replacement-panel')).toBeTruthy();
  const closePanel = screen.getByRole('button', { name: 'settings.ghosts.detail.closePanelAction' });

  fireEvent.click(closePanel);
  expect(screen.queryByTestId('replacement-panel')).toBeNull();
  expect(screen.getByRole('button', { name: 'settings.ghosts.detail.openPanelAction' })).toBeTruthy();

  fireEvent.click(chat);
  await waitFor(() => expect(getDraft(NEW_MAKER_DRAFT_KEY)?.pendingGhostId).toBe('xd-oa'));
});

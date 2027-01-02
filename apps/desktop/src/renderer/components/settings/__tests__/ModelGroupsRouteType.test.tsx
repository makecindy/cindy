// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MODEL_GROUP_LIMITS, normalizeModelGroupsConfig, type ModelGroupsConfig } from '../../../../shared/modelGroups';

const h = vi.hoisted(() => ({
  config: { routes: [] } as ModelGroupsConfig,
  listeners: new Set<() => void>(),
  confirm: vi.fn<() => Promise<boolean>>(),
  toastError: vi.fn(),
  saveCalls: 0,
  afterConfigPublished: undefined as (() => Promise<void>) | undefined,
  useRealSaveQueue: false,
  nextMergedPick: null as string | null,
  nextUnifiedPick: null as { engine: 'cc' | 'codex' | 'pi'; providerId: string; modelId: string } | null,
}));

const i18nValue = { t: (key: string) => key, i18n: { language: 'zh-CN' } };
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => i18nValue,
}));
vi.mock('react-router-dom', () => ({ useInRouterContext: () => false }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: (...args: unknown[]) => h.toastError(...args), success: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => h.confirm(...(args as [])) }),
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ProviderMark: () => null,
  ModelSelector: (props: {
    ariaContext?: string;
    modelId?: string;
    pluginEngines?: { active?: { providerId: string; modelId: string } | null };
    modelGroups?: {
      active?: { id: string } | null;
      listMembers?: boolean;
      onPickMerged?: (selection: { type: 'route'; id: string }, context: Record<string, never>) => unknown;
    };
    onUnifiedSelect?: (selection: {
      engine: 'cc' | 'codex' | 'pi';
      providerId: string;
      modelId: string;
      fast: false;
      favoriteUid: null;
    }) => unknown;
  }) => {
    if (!props.ariaContext) return null;
    const identity = props.modelGroups?.active?.id
      ?? props.pluginEngines?.active?.modelId
      ?? props.modelId
      ?? 'add';
    return (
      <button
        type="button"
        data-source-editor={identity}
        data-has-merged-picker={props.modelGroups?.onPickMerged && props.modelGroups?.listMembers ? 'true' : 'false'}
        onClick={() => {
          if (h.nextMergedPick) {
            void props.modelGroups?.onPickMerged?.({ type: 'route', id: h.nextMergedPick }, {});
          } else if (h.nextUnifiedPick) {
            void props.onUnifiedSelect?.({ ...h.nextUnifiedPick, fast: false, favoriteUid: null });
          }
        }}
      >
        {identity}
      </button>
    );
  },
}));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: [] }) }));
vi.mock('@/hooks/useDevicesProviders', () => ({ useDevicesProviders: () => new Map() }));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: [
      { id: 'openai', name: 'OpenAI', connected: true, agents: [], routing: {}, models: {} },
      { id: 'anthropic', name: 'Anthropic', connected: true, agents: [], routing: {}, models: {} },
    ],
  }),
}));
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({ useLocalProviderGroups: () => ({}), useLocalProviderGroupsState: () => ({ groups: {} }) }));
vi.mock('@/features/provider-group/useProviderGroup', () => ({ useProviderGroup: () => ({ view: null, save: vi.fn() }) }));

const namesOf = (candidate: { model: string; providerId: string }) => ({
  provider: undefined,
  modelName: candidate.model,
  sourceName: candidate.providerId,
  sourceLabel: candidate.providerId,
  known: true,
  connected: true,
});

vi.mock('@/features/model-groups/modelGroupsClient', async () => {
  const react = await import('react');
  const real = await vi.importActual<typeof import('@/features/model-groups/modelGroupsClient')>('@/features/model-groups/modelGroupsClient');
  return {
    refreshModelGroups: real.refreshModelGroups,
    modelGroupWhyText: () => '',
    useModelGroupCandidateNames: () => namesOf,
    saveModelGroups: async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => {
      if (h.useRealSaveQueue) return real.saveModelGroups(change);
      const next = change(h.config);
      if (next === h.config) return h.config;
      h.saveCalls += 1;
      h.config = next;
      for (const listener of h.listeners) listener();
      await h.afterConfigPublished?.();
      return h.config;
    },
    useModelGroups: () => {
      const config = react.useSyncExternalStore(
        (listener) => {
          h.listeners.add(listener);
          return () => { h.listeners.delete(listener); };
        },
        () => h.config,
      );
      return { config, loaded: true };
    },
  };
});

import { refreshModelGroups, saveModelGroups } from '@/features/model-groups/modelGroupsClient';
import { ReservePercentRow, RouteNoteRow } from '../ModelGroupRowControls';
import { ModelGroupsSection } from '../ModelGroupsSection';

beforeEach(() => {
  h.config = { routes: [] };
  h.listeners.clear();
  h.confirm.mockReset().mockResolvedValue(true);
  h.toastError.mockReset();
  h.saveCalls = 0;
  h.afterConfigPublished = undefined;
  h.useRealSaveQueue = false;
  h.nextMergedPick = null;
  h.nextUnifiedPick = null;
  Object.assign(window, {
    electronAPI: {
      modelGroups: {
        get: async () => h.config,
        set: vi.fn(async (next: ModelGroupsConfig) => {
          h.config = normalizeModelGroupsConfig(next);
          for (const listener of h.listeners) listener();
          return h.config;
        }),
        decisions: vi.fn().mockResolvedValue([]),
        resolve: vi.fn().mockResolvedValue({ outcome: 'unavailable', groupName: '', trace: [] }),
      },
      subscriptionAccounts: {
        command: vi.fn().mockResolvedValue(null),
        onChanged: () => () => undefined,
      },
    },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => cleanup());

function openUserRoute(id: string) {
  const row = document.querySelector<HTMLElement>(`[data-model-group-route="${id}"]`);
  expect(row).toBeTruthy();
  fireEvent.click(row!);
}

function openSourceRoute(id: string) {
  const row = document.querySelector<HTMLElement>(`[data-source-route="${id}"]`);
  expect(row).toBeTruthy();
  fireEvent.click(row!);
}

describe('Model route source switches', () => {
  const local = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5' } as const;

  it.each(['weighted', 'rotate'] as const)('explains %s alignment on focus and saves a toggle once', async (strategy) => {
    h.config = { routes: [{ id: 'r-1', name: 'Route', strategy, candidates: [local] }] };
    render(<ModelGroupsSection />);
    openUserRoute('r-1');
    const detail = within(await screen.findByTestId('model-group-route-detail'));
    const source = detail.getByRole('switch', { name: 'modelGroups.settings.useSource' });
    fireEvent.keyDown(document, { key: 'Tab' });
    await act(async () => source.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('modelGroups.settings.sourceOffAlignmentHint');
    expect(h.saveCalls).toBe(0);
    await act(async () => { fireEvent.click(source); });
    expect(h.saveCalls).toBe(1);
    expect(h.config.routes[0].candidates).toEqual([{ ...local, off: true }]);
    expect(source.getAttribute('aria-checked')).toBe('false');
    expect(document.activeElement).toBe(source);

    const autoSwitch = detail.getByRole('switch', { name: 'modelGroups.settings.autoSwitch.title' });
    await act(async () => { autoSwitch.focus(); fireEvent.click(autoSwitch); });
    await act(async () => source.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('modelGroups.settings.sourceOffAlignmentManualHint');
  });

  it('omits alignment guidance for the order strategy', async () => {
    h.config = { routes: [{ id: 'r-1', name: 'Route', strategy: 'order', candidates: [local] }] };
    render(<ModelGroupsSection />);
    openUserRoute('r-1');
    const detail = within(await screen.findByTestId('model-group-route-detail'));
    const source = detail.getByRole('switch', { name: 'modelGroups.settings.useSource' });
    fireEvent.keyDown(document, { key: 'Tab' });
    await act(async () => source.focus());
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it.each([
    ['weighted', 'other-computer'],
    ['rotate', 'share:team'],
  ] as const)('explains that disabling a source on %s route at %s waits for alignment', async (strategy, agentDeviceId) => {
    const candidate = { ...local, agentDeviceId };
    h.config = { routes: [{ id: 'r-1', name: 'Route', strategy, candidates: [candidate] }] };
    render(<ModelGroupsSection />);
    openUserRoute('r-1');
    const detail = within(await screen.findByTestId('model-group-route-detail'));
    const source = detail.getByRole('switch', { name: 'modelGroups.settings.useSource' });
    fireEvent.keyDown(document, { key: 'Tab' });
    await act(async () => source.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('modelGroups.settings.sourceOffAlignmentHint');
    expect(h.saveCalls).toBe(0);
    await act(async () => { fireEvent.click(source); });
    expect(h.saveCalls).toBe(1);
    expect(h.config.routes[0].candidates).toEqual([{ ...candidate, off: true }]);
    expect(source.getAttribute('aria-checked')).toBe('false');
    await act(async () => { source.blur(); source.focus(); });
    expect(screen.getByRole('tooltip').textContent).toBe('modelGroups.settings.sourceOffAlignmentHint');
  });

  it.each([undefined, 'other-computer', 'share:team'])('shows alignment guidance when disabling a merged row with member location %s', async (agentDeviceId) => {
    const parent = { id: 'combined', name: 'Combined', model: local.model };
    const peer = { ...local, providerId: 'other', ...(agentDeviceId ? { agentDeviceId } : {}) };
    const merged = { ...local, merged: { id: parent.id, model: local.model } };
    h.config = {
      routes: [
        { id: 'r-1', name: 'Route', strategy: 'rotate', candidates: [merged] },
        { id: 'child', name: local.model, parent, strategy: 'order', candidates: [local, peer] },
      ],
      sourceRoutes: [{ id: parent.id, name: parent.name, strategy: 'order', sources: [local, peer] }],
    };
    render(<ModelGroupsSection />);
    openUserRoute('r-1');
    const detail = within(await screen.findByTestId('model-group-route-detail'));
    const source = detail.getByRole('switch', { name: 'modelGroups.settings.useSource' });
    fireEvent.keyDown(document, { key: 'Tab' });
    await act(async () => source.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('modelGroups.settings.sourceOffAlignmentHint');
    await act(async () => { fireEvent.click(source); });
    expect(h.saveCalls).toBe(1);
    expect(h.config.routes[0].candidates).toEqual([{ ...merged, off: true }]);
    expect(h.config.routes[1].candidates).toEqual([local, peer]);
  });
});

describe('ModelGroupsSection route type selector', () => {
  it.each([
    ['name', 'Unsaved edit'],
    ['note', 'Unsaved edit'],
    ['reservePercent', '17'],
    ['reservePercent', '0'],
    ['reservePercent', ''],
    ['weight', '17'],
  ] as const)('retains a local route %s draft %j after a version conflict and saves on retry', async (field, draft) => {
    h.config = { routes: [{ id: 'r-1', name: 'Original', strategy: 'weighted', reservePercent: 25, candidates: [
      { providerId: 'openai', model: 'gpt-5', agentKind: 'codex' },
    ] }] };
    h.useRealSaveQueue = true;
    await refreshModelGroups();
    const set = vi.mocked(window.electronAPI.modelGroups.set);
    set.mockImplementationOnce(async () => {
      const route = h.config.routes[0]!;
      h.config = { routes: [{ ...route, name: 'Other name', note: 'Other note', reservePercent: 12,
        candidates: [{ ...route.candidates[0]!, weight: 3 }] }] };
      for (const listener of h.listeners) listener();
      throw new Error("Error invoking remote method 'model-groups:set': Error: [REVISION_CONFLICT] changed");
    });
    render(<ModelGroupsSection />);
    openUserRoute('r-1');
    const detail = within(screen.getByTestId('model-group-route-detail'));
    if (field === 'name') fireEvent.click(detail.getByRole('button', { name: 'modelGroups.settings.name' }));
    const label = field === 'weight' ? 'weightAria' : field === 'reservePercent' ? 'reservePercent.title' : field;
    const input = detail.getByRole('textbox', { name: 'modelGroups.settings.' + label });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: draft } });
    await act(async () => { fireEvent.blur(input); });
    expect(h.toastError).toHaveBeenCalledWith('modelGroups.settings.saveConflict');
    expect((input as HTMLInputElement).value).toBe(draft || '0');
    expect(set).toHaveBeenCalledOnce();
    await act(async () => { fireEvent.focus(input); fireEvent.blur(input); });
    expect(set).toHaveBeenCalledTimes(2);
    const route = h.config.routes[0]!;
    if (field === 'reservePercent') {
      expect(route.reservePercent ?? 0).toBe(Number(draft));
      expect(route.name).toBe('Other name');
    } else if (field === 'weight') {
      expect(route.candidates[0]?.weight).toBe(Number(draft));
    } else {
      expect(route[field]).toBe(draft);
    }
  });

  it.each(['model', 'provider'] as const)('keeps the editor visible when a %s conversion publishes before save returns', async (from) => {
    const route = { id: 'r-1', name: 'New route', strategy: 'order' as const };
    h.config = from === 'model'
      ? { routes: [{ ...route, candidates: [] }] }
      : { routes: [], sourceRoutes: [{ ...route, sources: [] }] };
    const to = from === 'model' ? 'Provider' : 'Model';
    const targetRadio = new RegExp(`modelGroups\\.settings\\.routeType${to}`);
    const { promise, resolve } = Promise.withResolvers<void>();
    h.afterConfigPublished = () => promise;

    render(<ModelGroupsSection />);
    if (from === 'model') openUserRoute(route.id);
    else openSourceRoute(route.id);

    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('radio', { name: targetRadio }));
      });
      expect(h.saveCalls).toBe(1);
      expect(screen.queryByRole('heading', { name: 'modelGroups.title' })).toBeNull();
      expect(screen.getByRole('radiogroup', { name: 'modelGroups.settings.routeType' })).toBeTruthy();
    } finally {
      await act(async () => resolve());
    }
    expect(screen.getByRole('radio', { name: targetRadio }).getAttribute('aria-checked')).toBe('true');
  });

  it('places the route type radio cards at the top of an empty model route, puts inline rename in header, and removes redundant copy', async () => {
    h.config = {
      routes: [{ id: 'r-empty', name: 'New route', strategy: 'expiring', candidates: [] }],
    };
    render(<ModelGroupsSection />);
    openUserRoute('r-empty');

    const detail = await screen.findByTestId('model-group-route-detail');
    const radioGroup = within(detail).getByRole('radiogroup', { name: 'modelGroups.settings.routeType' });
    const noteInput = within(detail).getByRole('textbox', { name: 'modelGroups.settings.note' });
    expect(Boolean(radioGroup.compareDocumentPosition(noteInput) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(within(detail).getByRole('button', { name: 'modelGroups.settings.name' })).toBeTruthy();
    expect(within(detail).queryByRole('combobox', { name: 'modelGroups.settings.routeType' })).toBeNull();

    const modelRadio = within(radioGroup).getByRole('radio', { name: /modelGroups\.settings\.routeTypeModel/ });
    const providerRadio = within(radioGroup).getByRole('radio', { name: /modelGroups\.settings\.routeTypeProvider/ });
    expect(modelRadio.getAttribute('aria-checked')).toBe('true');
    expect(providerRadio.getAttribute('aria-checked')).toBe('false');

    expect(within(detail).queryByText('modelGroups.settings.routeShownAs')).toBeNull();
    expect(within(detail).queryByText('modelGroups.settings.sourcesHint')).toBeNull();
    expect(within(detail).queryByText('modelGroups.sources.addWhole')).toBeNull();
    expect(within(detail).getByText('modelGroups.settings.sourcesEmpty')).toBeTruthy();
    expect(within(detail).getByText('modelGroups.settings.addSource')).toBeTruthy();
    expect(within(detail).getAllByText('modelGroups.sources.addModelHint')).toHaveLength(1);
  });

  it('switches an empty model route to a provider route immediately without confirmation and strips effort', async () => {
    h.config = {
      routes: [{
        id: 'r-1',
        name: 'My Route',
        strategy: 'order',
        effort: 'high',
        autoSwitch: false,
        exceptions: [{ when: { type: 'image' }, use: 'vision' }],
        candidates: [],
      }],
    };
    render(<ModelGroupsSection />);
    openUserRoute('r-1');

    const detail = await screen.findByTestId('model-group-route-detail');
    const providerRadio = within(detail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeProvider/ });
    fireEvent.click(providerRadio);

    const sourceDetail = await screen.findByTestId('model-groups-source-route');
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.config.routes).toEqual([]);
    expect(h.config.sourceRoutes).toEqual([{
      id: 'r-1',
      name: 'My Route',
      strategy: 'order',
      autoSwitch: false,
      exceptions: [{ when: { type: 'image' }, use: 'vision' }],
      sources: [],
    }]);
    expect(within(sourceDetail).queryByText('modelGroups.sources.detailHint')).toBeNull();
    expect(within(sourceDetail).queryByText('modelGroups.settings.effort')).toBeNull();
    expect(within(sourceDetail).getByText('modelGroups.sources.addWhole')).toBeTruthy();
    expect(within(sourceDetail).getAllByText('modelGroups.sources.addWholeHint')).toHaveLength(1);
    const checkedProviderRadio = within(sourceDetail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeProvider/ });
    expect(checkedProviderRadio.getAttribute('aria-checked')).toBe('true');
  });

  it('collapses route type cards into header select when sources exist and asks for confirmation before switching', async () => {
    Element.prototype.scrollIntoView ??= () => undefined;
    h.config = {
      routes: [{
        id: 'r-filled',
        name: 'Filled',
        strategy: 'weighted',
        effort: 'medium',
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5' }],
      }],
    };
    render(<ModelGroupsSection />);
    openUserRoute('r-filled');

    const detail = await screen.findByTestId('model-group-route-detail');
    expect(within(detail).queryByRole('radiogroup', { name: 'modelGroups.settings.routeType' })).toBeNull();
    expect(within(detail).getByText('modelGroups.settings.weightHint')).toBeTruthy();

    const pickProviderType = async () => {
      fireEvent.click(within(detail).getByRole('combobox', { name: 'modelGroups.settings.routeType' }));
      fireEvent.click((await screen.findAllByRole('option')).find((option) => option.textContent?.includes('modelGroups.settings.routeTypeProvider'))!);
    };

    h.confirm.mockResolvedValueOnce(false);
    await pickProviderType();
    await waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
    expect(h.saveCalls).toBe(0);
    expect(h.config.routes[0]!.candidates).toHaveLength(1);

    h.confirm.mockResolvedValueOnce(true);
    await pickProviderType();
    const sourceDetail = await screen.findByTestId('model-groups-source-route');
    expect(within(sourceDetail).getByRole('radiogroup', { name: 'modelGroups.settings.routeType' })).toBeTruthy();
    expect(h.confirm).toHaveBeenCalledTimes(2);
    expect(h.config.routes).toEqual([]);
    expect(h.config.sourceRoutes).toEqual([{
      id: 'r-filled',
      name: 'Filled',
      strategy: 'weighted',
      sources: [],
    }]);
  });

  it('supports concrete route default, per-source effort overrides, and in-place merged provider switching on every source row', async () => {
    Element.prototype.scrollIntoView ??= () => undefined;
    h.config = {
      routes: [
        {
          id: 'r-src',
          name: 'Sources',
          strategy: 'order',
          effort: 'high',
          candidates: [
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-5', weight: 3 },
            { agentKind: 'acp', providerId: 'plugin-engine:antigravity', model: 'gemini-4-neon', effort: 'low' },
          ],
        },
        {
          id: 'src:auto:anthropic|opus',
          name: 'Opus 5.5',
          strategy: 'expiring',
          parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'opus' },
          candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5' }],
        },
        {
          id: 'src:auto:antigravity|gemini-4-neon',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity', model: 'gemini-4-neon' },
          candidates: [{ agentKind: 'acp', providerId: 'plugin-engine:antigravity', model: 'gemini-4-neon' }],
        },
      ],
      sourceRoutes: [
        { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true, sources: [{ providerId: 'anthropic' }] },
        { id: 'auto:antigravity', name: 'Antigravity', strategy: 'expiring', auto: true, sources: [{ providerId: 'plugin-engine:antigravity' }] },
      ],
    };
    render(<ModelGroupsSection focusRoute={{ routeId: 'r-src', at: 1 }} />);
    const detail = await screen.findByTestId('model-group-route-detail');

    const effortSelect = within(detail).getByRole('combobox', { name: 'modelGroups.settings.effort' });
    fireEvent.click(effortSelect);
    const routeOptions = await screen.findAllByRole('option');
    expect(routeOptions.map((option) => option.textContent)).toEqual([
      'effortLevels.low',
      'effortLevels.medium',
      'effortLevels.high',
      'effortLevels.xhigh',
      'effortLevels.max',
    ]);
    fireEvent.click(routeOptions.find((option) => option.textContent === 'effortLevels.medium')!);
    await waitFor(() => expect(h.config.routes[0]!.effort).toBe('medium'));

    const sourceEffortSelects = within(detail).getAllByRole('combobox', { name: /^modelGroups\.settings\.sourceEffort/ });
    expect(sourceEffortSelects).toHaveLength(2);
    expect(sourceEffortSelects[0]!.textContent).toContain('modelGroups.settings.sourceEffortFollow');
    expect(sourceEffortSelects[1]!.textContent).toContain('effortLevels.low');

    fireEvent.click(sourceEffortSelects[0]!);
    const sourceOptions = await screen.findAllByRole('option');
    expect(sourceOptions.map((option) => option.textContent)).toEqual([
      'modelGroups.settings.sourceEffortFollow',
      'effortLevels.low',
      'effortLevels.medium',
      'effortLevels.high',
      'effortLevels.xhigh',
      'effortLevels.max',
    ]);
    fireEvent.click(sourceOptions.find((option) => option.textContent === 'effortLevels.xhigh')!);
    await waitFor(() => expect(h.config.routes[0]!.candidates[0]!.effort).toBe('xhigh'));

    const builtInRow = detail.querySelector('[data-model-group-candidate="0"]') as HTMLElement;
    const acpRow = detail.querySelector('[data-model-group-candidate="1"]') as HTMLElement;
    const builtInEditor = builtInRow.querySelector('[data-source-editor="gpt-5"]') as HTMLElement;
    const acpEditor = acpRow.querySelector('[data-source-editor="gemini-4-neon"]') as HTMLElement;
    expect(builtInEditor.getAttribute('data-has-merged-picker')).toBe('true');
    expect(acpEditor.getAttribute('data-has-merged-picker')).toBe('true');

    h.nextMergedPick = 'src:auto:anthropic|opus';
    fireEvent.click(builtInEditor);
    await waitFor(() => expect(h.config.routes[0]!.candidates[0]).toMatchObject({
      agentKind: 'cc',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
      merged: { id: 'auto:anthropic', model: 'opus' },
      effort: 'xhigh',
      weight: 3,
    }));

    h.nextMergedPick = 'src:auto:antigravity|gemini-4-neon';
    fireEvent.click(acpEditor);
    await waitFor(() => expect(h.config.routes[0]!.candidates[1]).toMatchObject({
      agentKind: 'acp',
      providerId: 'plugin-engine:antigravity',
      model: 'gemini-4-neon',
      merged: { id: 'auto:antigravity', model: 'gemini-4-neon' },
      effort: 'low',
    }));

    h.nextMergedPick = null;
    h.nextUnifiedPick = { engine: 'codex', providerId: 'openai', modelId: 'gpt-5' };
    const mergedEditor = detail.querySelector('[data-source-editor="src:auto:anthropic|opus"]') as HTMLElement;
    expect(mergedEditor.getAttribute('data-has-merged-picker')).toBe('true');
    fireEvent.click(mergedEditor);
    await waitFor(() => expect(h.config.routes[0]!.candidates[0]).toEqual({
      agentKind: 'codex',
      providerId: 'openai',
      model: 'gpt-5',
      effort: 'xhigh',
      weight: 3,
    }));

    const updatedSelect = within(detail).getAllByRole('combobox', { name: /^modelGroups\.settings\.sourceEffort/ })[0]!;
    fireEvent.click(updatedSelect);
    fireEvent.click(await screen.findByRole('option', { name: 'modelGroups.settings.sourceEffortFollow' }));
    await waitFor(() => expect(h.config.routes[0]!.candidates[0]!.effort).toBeUndefined());
  });

  it('switches an empty user provider route back to a model route via keyboard arrow, and a filled one via header select with confirmation', async () => {
    Element.prototype.scrollIntoView ??= () => undefined;
    h.config = {
      routes: [],
      sourceRoutes: [
        { id: 'sr-empty', name: 'Empty Providers', strategy: 'rotate', sources: [] },
        { id: 'sr-1', name: 'Providers', strategy: 'rotate', sources: [{ providerId: 'openai' }] },
      ],
    };
    render(<ModelGroupsSection />);
    openSourceRoute('sr-empty');

    const emptySourceDetail = await screen.findByTestId('model-groups-source-route');
    const providerRadio = within(emptySourceDetail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeProvider/ });
    providerRadio.focus();
    fireEvent.keyDown(providerRadio, { key: 'ArrowLeft' });

    const modelDetail = await screen.findByTestId('model-group-route-detail');
    const modelRadio = within(modelDetail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeModel/ });
    expect(document.activeElement).toBe(modelRadio);
    expect(h.confirm).not.toHaveBeenCalled();

    fireEvent.click(within(modelDetail).getByRole('button', { name: 'modelGroups.settings.back' }));
    openSourceRoute('sr-1');
    const filledDetail = await screen.findByTestId('model-groups-source-route');
    expect(within(filledDetail).queryByRole('radiogroup', { name: 'modelGroups.settings.routeType' })).toBeNull();
    fireEvent.click(within(filledDetail).getByRole('combobox', { name: 'modelGroups.settings.routeType' }));
    fireEvent.click((await screen.findAllByRole('option')).find((option) => option.textContent?.includes('modelGroups.settings.routeTypeModel'))!);

    await screen.findByTestId('model-group-route-detail');
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(h.config.sourceRoutes).toEqual([]);
    expect(h.config.routes.find((r) => r.id === 'sr-1')).toEqual({
      id: 'sr-1',
      name: 'Providers',
      strategy: 'rotate',
      effort: 'medium',
      candidates: [],
    });
  });

  it.each([
    ['model', '复杂架构设计\n疑难排障'],
    ['provider', '复杂架构设计\n疑难排障'],
    ['model', undefined],
    ['provider', undefined],
  ] as const)('keeps the note of a %s route through a saved type switch and back (note: %s)', async (from, note) => {
    h.useRealSaveQueue = true;
    const route = { id: 'r-note', name: 'Noted', strategy: 'order' as const, ...(note ? { note } : {}) };
    h.config = from === 'model'
      ? { routes: [{ ...route, candidates: [] }] }
      : { routes: [], sourceRoutes: [{ ...route, sources: [] }] };
    await refreshModelGroups();
    render(<ModelGroupsSection />);
    if (from === 'model') openUserRoute(route.id);
    else openSourceRoute(route.id);

    const switchTo = async (kind: 'model' | 'provider') => {
      const name = kind === 'model' ? /modelGroups\.settings\.routeTypeModel/ : /modelGroups\.settings\.routeTypeProvider/;
      fireEvent.click(screen.getByRole('radio', { name }));
      await waitFor(() => {
        const radio = screen.getByRole('radio', { name }) as HTMLButtonElement;
        expect(radio.getAttribute('aria-checked')).toBe('true');
        expect(radio.disabled).toBe(false);
      });
      const [saved, other] = kind === 'model'
        ? [h.config.routes, h.config.sourceRoutes]
        : [h.config.sourceRoutes, h.config.routes];
      expect(saved).toHaveLength(1);
      expect(other ?? []).toEqual([]);
      if (note) expect(saved![0]).toHaveProperty('note', note);
      else expect(saved![0]).not.toHaveProperty('note');
    };
    await switchTo(from === 'model' ? 'provider' : 'model');
    await switchTo(from);
  });

  it('asks before removing a source whose save completes after clicking switch', async () => {
    h.useRealSaveQueue = true;
    h.config = {
      routes: [],
      sourceRoutes: [{ id: 'sr-pending', name: 'Pending', strategy: 'order', sources: [] }],
    };
    await refreshModelGroups();
    const set = vi.mocked(window.electronAPI.modelGroups.set);
    let finishSave!: () => void;
    set.mockImplementationOnce((next) => new Promise((resolve) => {
      finishSave = () => {
        h.config = normalizeModelGroupsConfig(next);
        for (const listener of h.listeners) listener();
        resolve(h.config);
      };
    }));
    render(<ModelGroupsSection />);
    openSourceRoute('sr-pending');
    const firstSave = saveModelGroups((latest) => ({
      ...latest,
      sourceRoutes: latest.sourceRoutes!.map((route) => ({ ...route, sources: [{ providerId: 'openai' }] })),
    }));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));

    h.confirm.mockResolvedValueOnce(false);
    const detail = screen.getByTestId('model-groups-source-route');
    fireEvent.click(within(detail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeModel/ }));
    await act(async () => {
      finishSave();
      await firstSave;
    });

    await waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(1));
    expect(set).toHaveBeenCalledTimes(1);
    expect(h.config.sourceRoutes?.[0]?.sources).toEqual([{ providerId: 'openai' }]);
    expect(screen.getByTestId('model-groups-source-route')).toBeTruthy();
  });

  it('warns before switching an empty model route that another route uses as a timed exception', async () => {
    h.useRealSaveQueue = true;
    const redirect = { when: { type: 'hours' as const, from: 8, to: 9 }, use: { type: 'route' as const, routeId: 'target' } };
    h.config = normalizeModelGroupsConfig({
      routes: [
        { id: 'target', name: 'Target', strategy: 'order', candidates: [] },
        { id: 'caller', name: 'Caller', strategy: 'order', candidates: [], exceptions: [redirect] },
      ],
    });
    expect(h.config.routes[1]?.exceptions).toEqual([redirect]);
    await refreshModelGroups();
    render(<ModelGroupsSection />);
    openUserRoute('target');
    h.confirm.mockResolvedValueOnce(false);
    const detail = screen.getByTestId('model-group-route-detail');
    const providerRadio = within(detail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeProvider/ });
    fireEvent.click(providerRadio);

    await waitFor(() => expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('modelGroups.settings.switchTypeConfirmTargetWarning'),
    })));
    expect(window.electronAPI.modelGroups.set).not.toHaveBeenCalled();
    expect(h.config.routes[1]?.exceptions).toEqual([redirect]);
    await waitFor(() => expect((providerRadio as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(providerRadio);
    await screen.findByTestId('model-groups-source-route');
    expect(h.config.routes[0]).toMatchObject({ id: 'caller' });
    expect(h.config.routes[0]?.exceptions).toBeUndefined();
  });

  it('hides route type cards and preserves the auto-route note on auto-merged provider routes', async () => {
    h.config = {
      routes: [],
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        sources: [{ providerId: 'openai' }],
        auto: true,
      }],
    };
    render(<ModelGroupsSection />);
    openSourceRoute('auto:openai');

    const sourceDetail = await screen.findByTestId('model-groups-source-route');
    expect(within(sourceDetail).queryByRole('radiogroup')).toBeNull();
    expect(within(sourceDetail).getByText('modelGroups.sources.note')).toBeTruthy();
  });

  it('defaults a merged row to primary and saves each of its three priority choices independently of its members', async () => {
    h.useRealSaveQueue = true;
    h.config = {
      routes: [{
        id: 'custom', name: 'Custom', strategy: 'expiring',
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5', merged: { id: 'auto:openai', model: 'gpt-5' } }],
      }],
      sourceRoutes: [{
        id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
        sources: [{ providerId: 'openai', tier: 'fallback' }, { providerId: 'byok-openai', tier: 'secondary' }],
      }],
    };
    await refreshModelGroups();
    render(<ModelGroupsSection />);
    openUserRoute('custom');

    const detail = await screen.findByTestId('model-group-route-detail');
    const select = within(detail).getByRole('combobox', { name: 'modelGroups.settings.tierAria' });
    const pick = async (label: string) => {
      fireEvent.click(select);
      const options = await screen.findAllByRole('option');
      expect(options.map((option) => option.textContent)).toEqual(['primary', 'secondary', 'fallback'].map((tier) => 'modelGroups.settings.tierOptions.' + tier));
      await act(async () => { fireEvent.click(screen.getByRole('option', { name: label })); });
    };

    expect(select.textContent).toContain('modelGroups.settings.tierOptions.primary');
    for (const tier of ['fallback', 'primary', 'secondary'] as const) {
      const label = 'modelGroups.settings.tierOptions.' + tier;
      await pick(label);
      await waitFor(() => expect(h.config.routes[0]!.candidates[0]!.tier).toBe(tier));
      expect(select.textContent).toContain(label);
    }
    expect(h.config.sourceRoutes![0].sources.map((source) => source.tier)).toEqual(['fallback', 'secondary']);
  });

  it('keeps the converted route when automatic routes fill the visible provider list', async () => {
    h.useRealSaveQueue = true;
    h.config = {
      routes: [{ id: 'convert-me', name: 'Keep me', strategy: 'expiring', candidates: [] }],
      sourceRoutes: [
        ...Array.from({ length: MODEL_GROUP_LIMITS.routes * 2 - 1 }, (_, index) => ({
          id: `sr-${index}`, name: `Provider route ${index}`, strategy: 'expiring' as const, sources: [],
        })),
        { id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: [{ providerId: 'openai' }] },
      ],
    };
    await refreshModelGroups();
    render(<ModelGroupsSection />);
    openUserRoute('convert-me');
    const detail = screen.getByTestId('model-group-route-detail');
    fireEvent.click(within(detail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeProvider/ }));

    await waitFor(() => {
      expect(h.config.sourceRoutes?.map((route) => route.id)).toContain('convert-me');
    });
    expect(h.config.sourceRoutes).toHaveLength(MODEL_GROUP_LIMITS.routes * 2);
    expect(h.config.routes).toEqual([]);
    expect(await screen.findByTestId('model-groups-source-route')).toBeTruthy();
  });

  it('refuses to convert a provider route when model routes are already at the limit', async () => {
    h.config = {
      routes: Array.from({ length: MODEL_GROUP_LIMITS.routes }, (_, index) => ({
        id: `r-${index}`,
        name: `Route ${index}`,
        strategy: 'expiring' as const,
        candidates: [],
      })),
      sourceRoutes: [{
        id: 'sr-keep',
        name: 'Keep Me',
        strategy: 'expiring',
        sources: [],
      }],
    };
    render(<ModelGroupsSection />);
    openSourceRoute('sr-keep');

    const sourceDetail = await screen.findByTestId('model-groups-source-route');
    fireEvent.click(within(sourceDetail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeModel/ }));

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('modelGroups.settings.saveFailed'));
    expect(h.config.sourceRoutes).toHaveLength(1);
    expect(h.config.sourceRoutes![0]!.id).toBe('sr-keep');
    expect(screen.getByTestId('model-groups-source-route')).toBeTruthy();
  });

  it('keeps the inline route title button and input free of negative horizontal margin so short names are not clipped', async () => {
    h.config = {
      routes: [{ id: 'r-expert', name: '专家', strategy: 'order', candidates: [] }],
    };
    render(<ModelGroupsSection />);
    openUserRoute('r-expert');

    const detail = await screen.findByTestId('model-group-route-detail');
    const titleButton = within(detail).getByRole('button', { name: 'modelGroups.settings.name' });
    expect(titleButton.className).not.toMatch(/(^|\s)-mx-/);
    expect(titleButton.textContent).toBe('专家');

    fireEvent.click(titleButton);
    const input = within(detail).getByRole('textbox', { name: 'modelGroups.settings.name' });
    expect(input.className).not.toMatch(/(^|\s)-mx-/);

    fireEvent.change(input, { target: { value: '资深专家' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(h.config.routes[0]?.name).toBe('专家');

    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(h.config.routes[0]?.name).toBe('资深专家'));
  });

  it('no longer offers a quota reserve on new routes, because each account has its own', async () => {
    h.config = { routes: [] };
    render(<ModelGroupsSection />);

    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.settings.newRoute' }));
    const detail = await screen.findByTestId('model-group-route-detail');
    expect(within(detail).queryByRole('group', { name: 'modelGroups.settings.reservePercent.presetsAria' })).toBeNull();
    expect(within(detail).queryByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' })).toBeNull();
  });

  it('keeps a quota reserve saved earlier editable until it is cleared and preserves it across type conversion', async () => {
    h.config = { routes: [{ id: 'route-old', name: 'Route', strategy: 'order', candidates: [], reservePercent: 20 }] };
    render(<ModelGroupsSection focusRoute={{ routeId: 'route-old', at: 1 }} />);

    const detail = await screen.findByTestId('model-group-route-detail');
    expect(detail.textContent).toContain('modelGroups.settings.reservePercent.moved');
    const presetsGroup = within(detail).getByRole('group', { name: 'modelGroups.settings.reservePercent.presetsAria' });
    const presetButtons = within(presetsGroup).getAllByRole('button');
    expect(presetButtons.map((button) => button.getAttribute('data-reserve-preset'))).toEqual(['0', '10', '20', '30', '50']);
    expect(presetButtons[2]?.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(presetButtons[1]!);
    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBe(10));

    const reserveInput = within(detail).getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;
    expect(reserveInput.value).toBe('10');

    fireEvent.focus(reserveInput);
    fireEvent.change(reserveInput, { target: { value: '37' } });
    fireEvent.keyDown(reserveInput, { key: 'Enter' });
    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBe(37));
    expect(detail.querySelector('[data-reserve-custom-badge]')).toBeTruthy();
    expect(presetButtons.every((button) => button.getAttribute('aria-pressed') === 'false')).toBe(true);

    fireEvent.click(within(detail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeProvider/ }));
    const sourceDetail = await screen.findByTestId('model-groups-source-route');
    await waitFor(() => {
      expect(h.config.sourceRoutes?.[0]?.reservePercent).toBe(37);
    });
    expect((within(sourceDetail).getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement).value).toBe('37');

    fireEvent.click(within(sourceDetail).getByRole('button', { name: 'modelGroups.settings.back' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'modelGroups.title' })).toBeTruthy());
    expect(document.querySelector('[data-source-route]')?.textContent).toContain('modelGroups.settings.reservePercent.summary');
  });

  it('validates out-of-range reserve input, clamps on blur, supports steppers, and cancels on Escape', async () => {
    h.config = { routes: [{ id: 'route-old', name: 'Route', strategy: 'order', candidates: [], reservePercent: 2 }] };
    render(<ModelGroupsSection focusRoute={{ routeId: 'route-old', at: 1 }} />);

    const detail = await screen.findByTestId('model-group-route-detail');
    const reserveInput = within(detail).getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;
    const decButton = within(detail).getByRole('button', { name: 'modelGroups.settings.reservePercent.decrease' }) as HTMLButtonElement;
    const incButton = within(detail).getByRole('button', { name: 'modelGroups.settings.reservePercent.increase' }) as HTMLButtonElement;

    fireEvent.click(incButton);
    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBe(3));
    fireEvent.click(decButton);
    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBe(2));
    expect(decButton.disabled).toBe(false);

    fireEvent.focus(reserveInput);
    fireEvent.change(reserveInput, { target: { value: '100' } });
    expect(reserveInput.getAttribute('aria-invalid')).toBe('true');
    expect(within(detail).getByRole('alert').textContent).toBe('modelGroups.settings.reservePercent.rangeError');
    expect(incButton.disabled).toBe(true);
    expect(decButton.disabled).toBe(false);
    expect(h.config.routes[0]?.reservePercent).toBe(2);

    fireEvent.blur(reserveInput);
    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBe(99));
    expect(reserveInput.value).toBe('99');
    expect(incButton.disabled).toBe(true);

    fireEvent.focus(reserveInput);
    fireEvent.change(reserveInput, { target: { value: '42' } });
    fireEvent.keyDown(reserveInput, { key: 'Escape' });
    expect(reserveInput.value).toBe('99');
    expect(h.config.routes[0]?.reservePercent).toBe(99);

    fireEvent.focus(reserveInput);
    fireEvent.change(reserveInput, { target: { value: '' } });
    fireEvent.blur(reserveInput);
    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBeUndefined());
    await waitFor(() => expect(within(detail).queryByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' })).toBeNull());
  });

  it('handles async saves, rapid steppers, blur-before-click, save failure rollback, and slider cancel', async () => {
    const resolvers: Array<(saved: boolean) => void> = [];
    const onChange = vi.fn((_next: number | undefined) => new Promise<boolean>((resolve) => {
      resolvers.push(resolve);
    }));
    const view = render(<ReservePercentRow value={10} onChange={onChange} />);
    const input = screen.getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;
    const decButton = screen.getByRole('button', { name: 'modelGroups.settings.reservePercent.decrease' }) as HTMLButtonElement;
    const incButton = screen.getByRole('button', { name: 'modelGroups.settings.reservePercent.increase' }) as HTMLButtonElement;
    const slider = screen.getByRole('slider', { name: 'modelGroups.settings.reservePercent.sliderAria' });
    const preset20 = document.querySelector('[data-reserve-preset="20"]') as HTMLButtonElement;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '40' } });
    const incMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    expect(incButton.dispatchEvent(incMouseDown)).toBe(false);
    fireEvent.click(incButton);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(41);
    expect(input.value).toBe('41');
    expect(slider.getAttribute('aria-valuenow')).toBe('41');

    fireEvent.click(incButton);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(42);
    expect(input.value).toBe('42');
    expect(slider.getAttribute('aria-valuenow')).toBe('42');

    await act(async () => {
      resolvers[0]?.(true);
      await Promise.resolve();
    });
    expect(slider.getAttribute('aria-valuenow')).toBe('42');

    await act(async () => {
      resolvers[1]?.(false);
      await Promise.resolve();
    });
    expect(input.value).toBe('10');
    expect(slider.getAttribute('aria-valuenow')).toBe('10');

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '37' } });
    const presetMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    expect(preset20.dispatchEvent(presetMouseDown)).toBe(false);
    fireEvent.click(preset20);
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith(20);
    await act(async () => {
      resolvers[2]?.(true);
      await Promise.resolve();
    });
    view.rerender(<ReservePercentRow value={20} onChange={onChange} />);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '100' } });
    expect(incButton.disabled).toBe(true);
    expect(decButton.disabled).toBe(false);
    fireEvent.click(decButton);
    expect(onChange).toHaveBeenLastCalledWith(98);
    await act(async () => {
      resolvers[3]?.(false);
      await Promise.resolve();
    });
    expect(input.value).toBe('20');

    const sliderRoot = slider.closest('.cindy-slider') as HTMLElement;
    sliderRoot.getBoundingClientRect = () => ({
      left: 0, top: 0, width: 100, height: 36, right: 100, bottom: 36, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    sliderRoot.hasPointerCapture = () => true;
    sliderRoot.releasePointerCapture = () => undefined;
    sliderRoot.setPointerCapture = () => undefined;
    slider.hasPointerCapture = () => true;
    slider.releasePointerCapture = () => undefined;
    slider.setPointerCapture = () => undefined;
    fireEvent.pointerDown(slider, { button: 0, isPrimary: true, pointerId: 1, clientX: 20 });
    fireEvent.pointerMove(slider, { pointerId: 1, clientX: 60 });
    expect(Number(slider.getAttribute('aria-valuenow'))).toBeGreaterThan(40);
    view.rerender(<ReservePercentRow value={25} onChange={onChange} />);
    fireEvent.pointerCancel(slider, { pointerId: 1 });
    expect(input.value).toBe('25');
    expect(slider.getAttribute('aria-valuenow')).toBe('25');
  });

  it('preserves a newer edited draft when an earlier slow save resolves or fails', async () => {
    const resolvers: Array<(saved: boolean) => void> = [];
    const onChange = vi.fn((_next: number | undefined) => new Promise<boolean>((resolve) => {
      resolvers.push(resolve);
    }));
    const view = render(<ReservePercentRow value={10} onChange={onChange} />);
    const input = screen.getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(20);

    fireEvent.change(input, { target: { value: '37' } });
    view.rerender(<ReservePercentRow value={20} onChange={onChange} />);
    await act(async () => {
      resolvers[0]?.(true);
      await Promise.resolve();
    });
    expect(input.value).toBe('37');

    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(37);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '55' } });
    await act(async () => {
      resolvers[1]?.(false);
      await Promise.resolve();
    });
    expect(input.value).toBe('55');
  });

  it('preserves active slider drag and sequence-gates rapid ABA saves until the latest write completes', async () => {
    const resolvers: Array<(saved: boolean) => void> = [];
    const onChange = vi.fn((_next: number | undefined) => new Promise<boolean>((resolve) => {
      resolvers.push(resolve);
    }));
    const view = render(<ReservePercentRow value={10} onChange={onChange} />);
    const input = screen.getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;
    const incButton = screen.getByRole('button', { name: 'modelGroups.settings.reservePercent.increase' }) as HTMLButtonElement;
    const slider = screen.getByRole('slider', { name: 'modelGroups.settings.reservePercent.sliderAria' });
    const preset20 = document.querySelector('[data-reserve-preset="20"]') as HTMLButtonElement;
    const preset30 = document.querySelector('[data-reserve-preset="30"]') as HTMLButtonElement;

    fireEvent.click(preset20);
    fireEvent.click(preset30);
    fireEvent.click(preset20);
    expect(onChange.mock.calls.map((call) => call[0])).toEqual([20, 30, 20]);

    view.rerender(<ReservePercentRow value={20} onChange={onChange} />);
    await act(async () => {
      resolvers[0]?.(true);
      await Promise.resolve();
    });
    view.rerender(<ReservePercentRow value={30} onChange={onChange} />);
    await act(async () => {
      resolvers[1]?.(true);
      await Promise.resolve();
    });
    expect(input.value).toBe('20');
    expect(slider.getAttribute('aria-valuenow')).toBe('20');

    fireEvent.click(incButton);
    expect(onChange).toHaveBeenLastCalledWith(21);
    view.rerender(<ReservePercentRow value={20} onChange={onChange} />);
    await act(async () => {
      resolvers[2]?.(true);
      await Promise.resolve();
    });
    expect(input.value).toBe('21');

    const sliderRoot = slider.closest('.cindy-slider') as HTMLElement;
    sliderRoot.getBoundingClientRect = () => ({
      left: 0, top: 0, width: 100, height: 36, right: 100, bottom: 36, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    sliderRoot.hasPointerCapture = () => true;
    sliderRoot.releasePointerCapture = () => undefined;
    sliderRoot.setPointerCapture = () => undefined;
    slider.hasPointerCapture = () => true;
    slider.releasePointerCapture = () => undefined;
    slider.setPointerCapture = () => undefined;

    fireEvent.pointerDown(slider, { button: 0, isPrimary: true, pointerId: 2, clientX: 21 });
    fireEvent.pointerMove(slider, { pointerId: 2, clientX: 37 });
    const dragged = slider.getAttribute('aria-valuenow');
    expect(Number(dragged)).toBeGreaterThan(30);

    view.rerender(<ReservePercentRow value={21} onChange={onChange} />);
    await act(async () => {
      resolvers[3]?.(true);
      await Promise.resolve();
    });
    expect(slider.getAttribute('aria-valuenow')).toBe(dragged);
    expect(input.value).toBe(dragged);

    fireEvent.pointerUp(slider, { pointerId: 2, clientX: 37 });
    expect(onChange).toHaveBeenLastCalledWith(Number(dragged));
  });

  it('rolls back cleanly and stays synced after keyboard slider edits when save fails', async () => {
    const resolvers: Array<(saved: boolean) => void> = [];
    const onChange = vi.fn((_next: number | undefined) => new Promise<boolean>((resolve) => {
      resolvers.push(resolve);
    }));
    const view = render(<ReservePercentRow value={10} onChange={onChange} />);
    const input = screen.getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;
    const slider = screen.getByRole('slider', { name: 'modelGroups.settings.reservePercent.sliderAria' });

    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(11);
    expect(input.value).toBe('11');
    expect(slider.getAttribute('aria-valuenow')).toBe('11');

    await act(async () => {
      resolvers[0]?.(false);
      await Promise.resolve();
    });
    expect(input.value).toBe('10');
    expect(slider.getAttribute('aria-valuenow')).toBe('10');

    view.rerender(<ReservePercentRow value={25} onChange={onChange} />);
    expect(input.value).toBe('25');
    expect(slider.getAttribute('aria-valuenow')).toBe('25');
  });

  it('preserves slider thumb drag when starting from a DOM-focused numeric input', () => {
    const onChange = vi.fn();
    render(<ReservePercentRow value={10} onChange={onChange} />);
    const input = screen.getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;
    const slider = screen.getByRole('slider', { name: 'modelGroups.settings.reservePercent.sliderAria' });
    const sliderRoot = slider.closest('.cindy-slider') as HTMLElement;
    sliderRoot.getBoundingClientRect = () => ({
      left: 0, top: 0, width: 100, height: 36, right: 100, bottom: 36, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect);
    sliderRoot.hasPointerCapture = () => true;
    sliderRoot.releasePointerCapture = () => undefined;
    sliderRoot.setPointerCapture = () => undefined;
    slider.hasPointerCapture = () => true;
    slider.releasePointerCapture = () => undefined;
    slider.setPointerCapture = () => undefined;

    act(() => {
      input.focus();
    });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(20);
    expect(document.activeElement).toBe(input);

    fireEvent.pointerDown(slider, { button: 0, isPrimary: true, pointerId: 3, clientX: 20 });
    expect(document.activeElement).toBe(slider);
    fireEvent.pointerMove(slider, { pointerId: 3, clientX: 50 });
    const firstDragged = Number(slider.getAttribute('aria-valuenow'));
    expect(firstDragged).toBeGreaterThan(40);
    expect(input.value).toBe(String(firstDragged));
    fireEvent.pointerUp(slider, { pointerId: 3, clientX: 50 });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(firstDragged);

    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: '37' } });
    fireEvent.pointerDown(slider, { button: 0, isPrimary: true, pointerId: 4, clientX: 37 });
    expect(document.activeElement).toBe(slider);
    expect(onChange).toHaveBeenCalledTimes(2);
    fireEvent.pointerMove(slider, { pointerId: 4, clientX: 65 });
    const secondDragged = Number(slider.getAttribute('aria-valuenow'));
    expect(secondDragged).toBeGreaterThan(55);
    expect(input.value).toBe(String(secondDragged));
    fireEvent.pointerUp(slider, { pointerId: 4, clientX: 65 });
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenLastCalledWith(secondDragged);

    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: '42' } });
    fireEvent.pointerDown(slider, { button: 0, isPrimary: true, pointerId: 5, clientX: 42 });
    expect(document.activeElement).toBe(slider);
    expect(slider.getAttribute('aria-valuenow')).toBe('42');
    fireEvent.pointerUp(slider, { pointerId: 5, clientX: 42 });
    expect(onChange).toHaveBeenCalledTimes(4);
    expect(onChange).toHaveBeenLastCalledWith(42);

    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: '37' } });
    fireEvent.pointerDown(slider, { button: 0, isPrimary: true, pointerId: 6, clientX: 37 });
    expect(document.activeElement).toBe(slider);
    fireEvent.pointerMove(slider, { pointerId: 6, clientX: 50 });
    expect(Number(slider.getAttribute('aria-valuenow'))).toBeGreaterThan(40);
    fireEvent.pointerMove(slider, { pointerId: 6, clientX: 37 });
    const returned = Number(slider.getAttribute('aria-valuenow'));
    expect(returned).toBe(37);
    fireEvent.pointerUp(slider, { pointerId: 6, clientX: 37 });
    expect(onChange).toHaveBeenCalledTimes(5);
    expect(onChange).toHaveBeenLastCalledWith(37);
    expect(input.value).toBe('37');
  });

  it('resets unsaved reserve input state when switching directly between routes with the same reservePercent', async () => {
    h.config = {
      routes: [
        { id: 'route-a', name: 'Route A', strategy: 'order', candidates: [], reservePercent: 20 },
        { id: 'route-b', name: 'Route B', strategy: 'order', candidates: [], reservePercent: 20 },
      ],
    };
    const view = render(<ModelGroupsSection focusRoute={{ routeId: 'route-a', at: 1 }} />);
    const detailA = await screen.findByTestId('model-group-route-detail');
    const inputA = within(detailA).getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;
    fireEvent.focus(inputA);
    fireEvent.change(inputA, { target: { value: '100' } });
    expect(within(detailA).getByRole('alert')).toBeTruthy();

    view.rerender(<ModelGroupsSection focusRoute={{ routeId: 'route-b', at: 2 }} />);
    const detailB = await screen.findByTestId('model-group-route-detail');
    const inputB = within(detailB).getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' }) as HTMLInputElement;
    expect(inputB.value).toBe('20');
    expect(within(detailB).queryByRole('alert')).toBeNull();
  });

  it('saves autoReservePercent when setting custom or preset reserve on an auto provider route', async () => {
    h.config = {
      routes: [],
      sourceRoutes: [
        { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true, sources: [{ providerId: 'anthropic' }] },
      ],
    };
    render(<ModelGroupsSection />);

    openSourceRoute('auto:anthropic');
    const autoDetail = await screen.findByTestId('model-groups-source-route');
    const preset20 = autoDetail.querySelector('[data-reserve-preset="20"]') as HTMLButtonElement;
    fireEvent.click(preset20);
    await waitFor(() => expect(h.config.autoReservePercent).toEqual({ 'auto:anthropic': 20 }));

    const reserveInput = within(autoDetail).getByRole('textbox', { name: 'modelGroups.settings.reservePercent.title' });
    fireEvent.focus(reserveInput);
    fireEvent.keyDown(reserveInput, { key: 'ArrowUp' });
    await waitFor(() => expect(h.config.autoReservePercent).toEqual({ 'auto:anthropic': 21 }));

    const slider = within(autoDetail).getByRole('slider', { name: 'modelGroups.settings.reservePercent.sliderAria' });
    expect(slider.getAttribute('aria-valuenow')).toBe('21');
  });
});

describe('Model route note save failures', () => {
  function renderNote(value: string) {
    const resolvers: Array<(saved: boolean) => void> = [];
    const onCommit = vi.fn((_next: string | undefined) => new Promise<boolean>((resolve) => {
      resolvers.push(resolve);
    }));
    const row = (current: string) => (
      <RouteNoteRow value={current} label="note" hint="hint" placeholder="placeholder" onCommit={onCommit} />
    );
    const view = render(row(value));
    return {
      onCommit,
      input: screen.getByRole('textbox', { name: 'note' }) as HTMLTextAreaElement,
      settle: (index: number, saved: boolean) => act(async () => { resolvers[index]!(saved); }),
      setValue: (next: string) => view.rerender(row(next)),
    };
  }

  it('keeps the typed note after a rejected save and stores it when the unchanged text is submitted again', async () => {
    h.useRealSaveQueue = true;
    h.config = { routes: [{ id: 'r-1', name: 'Route', strategy: 'order', note: 'old note', candidates: [] }] };
    await refreshModelGroups();
    const set = vi.mocked(window.electronAPI.modelGroups.set);
    set.mockRejectedValueOnce(new Error('write failed'));
    render(<ModelGroupsSection />);
    openUserRoute('r-1');
    const detail = within(await screen.findByTestId('model-group-route-detail'));
    const input = detail.getByRole('textbox', { name: 'modelGroups.settings.note' }) as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: 'new note' } });
    await act(async () => { fireEvent.blur(input); });
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('modelGroups.settings.saveFailed'));
    expect(input.value).toBe('new note');
    expect(h.config.routes[0]?.note).toBe('old note');

    await act(async () => { fireEvent.blur(input); });
    await waitFor(() => expect(h.config.routes[0]?.note).toBe('new note'));
    expect(set).toHaveBeenCalledTimes(2);
    expect(input.value).toBe('new note');
    expect(h.toastError).toHaveBeenCalledTimes(1);
  });

  it('keeps edits made while a save is pending when that save fails', async () => {
    const { input, onCommit, settle } = renderNote('old note');
    fireEvent.change(input, { target: { value: 'first draft' } });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: 'second draft' } });
    await settle(0, false);
    expect(input.value).toBe('second draft');

    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith('second draft');
  });

  it('keeps a failed draft until the stored note changes and then follows the stored note', async () => {
    const { input, onCommit, settle, setValue } = renderNote('old note');
    fireEvent.change(input, { target: { value: 'failed draft' } });
    fireEvent.blur(input);
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(1);
    await settle(0, false);
    setValue('old note');
    expect(input.value).toBe('failed draft');

    setValue('external note');
    expect(input.value).toBe('external note');
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});

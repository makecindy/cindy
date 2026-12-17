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
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({ useLocalProviderGroups: () => ({}), useLocalProviderGroupsState: () => ({}) }));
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

  it('lets users configure minimum quota reserve on new routes and preserves it across type conversion', async () => {
    Element.prototype.scrollIntoView ??= () => undefined;
    h.config = { routes: [] };
    render(<ModelGroupsSection />);

    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.settings.newRoute' }));
    const detail = await screen.findByTestId('model-group-route-detail');
    const reserveSelect = within(detail).getByRole('combobox', { name: 'modelGroups.settings.reservePercent.title' });
    fireEvent.click(reserveSelect);
    const options = await screen.findAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      'modelGroups.settings.reservePercent.off',
      'modelGroups.settings.reservePercent.optionRecommended',
      'modelGroups.settings.reservePercent.option',
      'modelGroups.settings.reservePercent.option',
      'modelGroups.settings.reservePercent.option',
      'modelGroups.settings.reservePercent.option',
      'modelGroups.settings.reservePercent.option',
    ]);
    fireEvent.click(options[1]!);

    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBe(10));

    fireEvent.click(within(detail).getByRole('combobox', { name: 'modelGroups.settings.reservePercent.title' }));
    const optionsWith50 = await screen.findAllByRole('option');
    fireEvent.click(optionsWith50[6]!);
    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBe(50));

    fireEvent.click(within(detail).getByRole('combobox', { name: 'modelGroups.settings.reservePercent.title' }));
    const optionsRestored = await screen.findAllByRole('option');
    fireEvent.click(optionsRestored[1]!);
    await waitFor(() => expect(h.config.routes[0]?.reservePercent).toBe(10));

    fireEvent.click(within(detail).getByRole('radio', { name: /modelGroups\.settings\.routeTypeProvider/ }));
    const sourceDetail = await screen.findByTestId('model-groups-source-route');
    await waitFor(() => {
      expect(h.config.sourceRoutes?.[0]?.reservePercent).toBe(10);
    });
    expect(within(sourceDetail).getByRole('combobox', { name: 'modelGroups.settings.reservePercent.title' })).toBeTruthy();

    fireEvent.click(within(sourceDetail).getByRole('button', { name: 'modelGroups.settings.back' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'modelGroups.title' })).toBeTruthy());
    expect(document.querySelector('[data-source-route]')?.textContent).toContain('modelGroups.settings.reservePercent.summary');
  });

  it('saves autoReservePercent when setting minimum quota reserve on an auto provider route', async () => {
    Element.prototype.scrollIntoView ??= () => undefined;
    h.config = {
      routes: [],
      sourceRoutes: [
        { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true, sources: [{ providerId: 'anthropic' }] },
      ],
    };
    render(<ModelGroupsSection />);

    openSourceRoute('auto:anthropic');
    const autoDetail = await screen.findByTestId('model-groups-source-route');
    fireEvent.click(within(autoDetail).getByRole('combobox', { name: 'modelGroups.settings.reservePercent.title' }));
    const autoOptions = await screen.findAllByRole('option');
    fireEvent.click(autoOptions[3]!);

    await waitFor(() => expect(h.config.autoReservePercent).toEqual({ 'auto:anthropic': 20 }));
  });
});

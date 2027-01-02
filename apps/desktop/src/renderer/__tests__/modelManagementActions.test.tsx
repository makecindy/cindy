// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  __resetForTest as resetMemory,
  clearProviderModelEffort,
  setProviderModelEffort,
  setProviderModelMemoryOwner,
} from '../state/providerModelMemory';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import { PROVIDER_LOGO_PATHS } from '@cindy/model-providers/branding';
import { buildUnionRows, UnifiedModelList } from '../components/settings/UnifiedModelList';
import {
  __resetForTest,
  isModelEnabled,
  setModelVisibility,
  setModelVisibilityOwner,
} from '../state/modelVisibilityPrefs';

const writeFailure = vi.hoisted(() => vi.fn());
const confirmUpstreamGuide = vi.hoisted(() => vi.fn(async (_options: unknown) => false));
const openExternal = vi.fn(async () => ({ success: true }));
const resolveModelPricePresentation = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: writeFailure } }));
vi.mock('@/lib/modelPricePresentation', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/modelPricePresentation')>();
  return {
    resolveModelPricePresentation: (input: Parameters<typeof actual.resolveModelPricePresentation>[0]) =>
      input.providerId === 'byok-factory' ? actual.resolveModelPricePresentation(input) : resolveModelPricePresentation(input),
  };
});

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { price?: string }) => values?.price ? `${key} ${values.price}` : key, i18n: { resolvedLanguage: 'en' } }) }));
vi.mock('../components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
  useOptionalConfirmDialog: () => ({ confirm: confirmUpstreamGuide }),
}));
vi.mock('../hooks/useModelPricing', () => ({
  useGatewayModelPricing: () => null,
  useReferenceModelPricing: () => null,
}));
vi.mock('../components/settings/ModelAdvancedDrawer', () => ({ ModelAdvancedDrawer: () => null }));

const models = Array.from({ length: 9 }, (_, i) => ({
  id: `google/gemini-${i}`,
  name: `Gemini ${i}`,
  contextWindow: 100000,
  efforts: [],
  defaultEffort: null,
  defaultEnabled: false,
}));
const provider: ProviderView = {
  id: 'xd',
  name: 'Cindy AI',
  source: 'builtin',
  connected: true,
  auth: { method: 'apiKey' },
  agents: ['claude-code', 'codex', 'pi'],
  routing: {},
  models: {
    'claude-code': models,
    codex: models,
    pi: models.map((m) => ({ ...m, piApi: 'google-generative-ai' })),
  },
};
const enabled = (agent: 'claude-code' | 'codex' | 'pi', i = 0) =>
  isModelEnabled(agent, provider.id, provider.models[agent]![i]);
function menu() {
  fireEvent.keyDown(screen.getByRole('button', { name: 'settings.providers.models.manage.menu' }), {
    key: 'Enter',
  });
}
async function command(key: string) {
  menu();
  await act(async () => {
    fireEvent.click(
      screen.getByRole('menuitem', { name: `settings.providers.models.manage.${key}` }),
    );
  });
}

beforeEach(async () => {
  writeFailure.mockClear();
  openExternal.mockClear();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openExternal,
      maker: {
        claimLegacyModelVisibilityOwner: () => ({
          dataOwnerId: 'management',
          ownerGeneration: 1,
          canWriteOwnerScoped: true,
          canInitialize: true,
        }),
        syncModelVisibility: vi.fn(async () => undefined),
        setModelDisable: vi.fn(async () => ({ ok: true })),
      },
    },
  });
  __resetForTest();
  await setModelVisibilityOwner('management', 1, 'cloud');
});
afterEach(() => {
  cleanup();
  resetMemory();
  __resetForTest();
  resolveModelPricePresentation.mockReset();
  vi.restoreAllMocks();
});

it('all selection enables one recommended harness, clear always closes it, and repeat works', async () => {
  render(<UnifiedModelList provider={provider} />);
  await command('showAll');
  for (let i = 0; i < models.length; i++) {
    expect(enabled('pi', i)).toBe(true);
    expect(enabled('codex', i)).toBe(false);
    expect(enabled('claude-code', i)).toBe(false);
  }
  await command('hideAll');
  expect(enabled('pi')).toBe(false);
  await command('showAll');
  expect(enabled('pi')).toBe(true);
  await command('reset');
  expect(enabled('pi')).toBe(false);
});

it('search and arrangement never write preferences; bulk selection preserves advanced choices', async () => {
  await act(async () => {
    await setModelVisibility('codex', 'xd', models[0].id, true);
  });
  render(<UnifiedModelList provider={provider} />);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Gemini 0' } });
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'settings.providers.models.manage.arrange' }), { key: 'ArrowDown' });
  fireEvent.click(
    await screen.findByRole('option', { name: 'settings.providers.models.manage.byName' }),
  );
  expect(enabled('codex')).toBe(true);
  expect(enabled('pi')).toBe(false);
  await command('showAll');
  expect(enabled('codex')).toBe(true);
  expect(enabled('pi')).toBe(false);
  expect(enabled('pi', 1)).toBe(true);
  await command('hideAll');
  expect(enabled('codex')).toBe(false);
  expect(enabled('pi', 1)).toBe(false);
});

it('waits for the shared lock and reports asynchronous write failures', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const request = vi.fn((_key: string, run: () => boolean) => held.then(run));
  vi.stubGlobal('navigator', { locks: { request } });
  try {
    render(<UnifiedModelList provider={provider} />);
    await command('showAll');
    expect(enabled('pi')).toBe(false);
    await act(async () => release());
    await waitFor(() => expect(enabled('pi')).toBe(true));
    request.mockRejectedValueOnce(new Error('lock unavailable'));
    await command('hideAll');
    await waitFor(() => expect(writeFailure).toHaveBeenCalledWith('settings.providers.models.visibilityWriteFailed'));
    expect(enabled('pi')).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});

it('reflects saved effort, mixed engines and reset without reopening the list', () => {
  setProviderModelMemoryOwner('management');
  const model: CatalogModel = { ...models[0], efforts: ['low', 'medium', 'high'], defaultEffort: 'high' };
  const list = render(<UnifiedModelList provider={{
    ...provider, agents: ['codex', 'pi'], models: {
      codex: [model], pi: [{ ...model, piApi: 'openai-responses' }],
    },
  }} />);
  const effort = () => list.container.querySelector('[data-model-fact="effort"]')?.textContent;
  expect(effort()).toBe('effortLevels.high');
  act(() => setProviderModelEffort('codex', provider.id, model.id, 'medium'));
  expect(effort()).toBe('effortLevels.high');
  expect(list.container.querySelector('[data-model-fact="effort"]')?.getAttribute('title'))
    .toBe('Codex · effortLevels.medium\nPi · effortLevels.high');
  act(() => setProviderModelEffort('pi', provider.id, model.id, 'medium'));
  expect(effort()).toBe('effortLevels.medium');
  act(() => {
    clearProviderModelEffort('codex', provider.id, model.id);
    clearProviderModelEffort('pi', provider.id, model.id);
  });
  expect(effort()).toBe('effortLevels.high');
});

it('shows the primary engine effort when different saved levels map from the same choice', () => {
  setProviderModelMemoryOwner('management');
  const model: CatalogModel = { ...models[0], efforts: ['low', 'medium', 'high'], defaultEffort: 'high' };
  setProviderModelEffort('codex', provider.id, model.id, 'medium');
  setProviderModelEffort('pi', provider.id, model.id, 'high');
  const { container } = render(<UnifiedModelList provider={{
    ...provider, agents: ['codex', 'pi'], models: {
      codex: [model], pi: [{ ...model, efforts: ['high', 'max'], piApi: 'openai-responses' }],
    },
  }} />);
  const effort = container.querySelector('[data-model-fact="effort"]');
  expect(effort?.textContent).toBe('effortLevels.high');
  expect(effort?.getAttribute('title')).toBe('Codex · effortLevels.medium\nPi · effortLevels.high');
});

it('inherits an effort saved on one alias without reporting a difference within Pi', () => {
  setProviderModelMemoryOwner('management');
  const model: CatalogModel = {
    ...models[0], id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', selectionAliasKey: 'deepseek-flash',
    efforts: ['low', 'high'], defaultEffort: 'high', piApi: 'openai-completions',
  };
  const alias = { ...model, id: 'deepseek-v4-flash' };
  const customProvider: ProviderView = {
    ...provider, id: 'direct-ds', name: 'DeepSeek', source: 'user', agents: ['pi'], models: { pi: [model, alias] },
  };
  setProviderModelEffort('pi', customProvider.id, alias.id, 'low');
  const { container } = render(<UnifiedModelList provider={customProvider} />);
  const efforts = container.querySelectorAll('[data-model-fact="effort"]');
  expect(efforts).toHaveLength(1);
  expect(efforts[0].textContent).toBe('effortLevels.low');
  expect(efforts[0].getAttribute('title')).toBeNull();
});

it('shows the effective window for the current connection and every chat engine in a merged row', () => {
  const model = { ...models[0], contextWindow: 272_000 };
  const view = (id: string, codex?: number, pi?: number): ProviderView => ({
    ...provider, id, source: 'user', agents: ['codex', 'pi'],
    models: {
      codex: [{ ...model, contextWindowOverride: codex }],
      pi: [{ ...model, piApi: 'openai-responses', contextWindowOverride: pi }],
    },
  });
  const list = render(<UnifiedModelList provider={view('relay')} />);
  const cell = () => list.container.querySelector('[data-model-fact="context"]')!;
  expect(cell().textContent).toBe('272,000');
  list.rerender(<UnifiedModelList provider={view('relay', 525_000, 525_000)} />);
  expect(cell().textContent).toBe('525,000');
  list.rerender(<UnifiedModelList provider={view('other')} />);
  expect(cell().textContent).toBe('272,000');
  list.rerender(<UnifiedModelList provider={view('relay', 525_000)} />);
  expect(cell().textContent).toBe('—');
  expect(cell().getAttribute('title')).toBe('525,000 / 272,000');
  list.rerender(<UnifiedModelList provider={view('relay')} />);
  expect(cell().textContent).toBe('272,000');
});

it('keeps chat pricing marks and hides them for display-priced media rows', () => {
  const displayPricing = { items: [{ label: 'Output', price: 1, unit: 'token', quantity: 1_000_000 }] };
  const chatModel = {
    ...models[0],
    id: 'deepseek-chat',
    name: 'DeepSeek Chat',
    displayPricing,
    currency: 'USD' as const,
  };
  const imageModel = {
    id: 'deepseek-image',
    name: 'DeepSeek Image',
    mode: 'image_generation' as const,
    displayPricing,
    currency: 'USD' as const,
  };
  const pricedProvider: ProviderView = {
    ...provider,
    agents: ['claude-code'],
    models: { 'claude-code': [chatModel], codex: [], pi: [] },
    imageModels: [imageModel],
  };
  resolveModelPricePresentation.mockImplementation(({ modelId }: { modelId: string }) => {
    if (modelId !== chatModel.id && modelId !== imageModel.id) return null;
    return {
      kind: 'priced',
      current: { inputPerMtok: 0.5, outputPerMtok: 1, currency: 'USD' },
      original: { inputPerMtok: 1, outputPerMtok: 2, currency: 'USD' },
      discount: 0.5,
    };
  });
  window.localStorage.setItem('xdt:modelListCollapsedGroups:v3', JSON.stringify({ image: false }));
  try {
    render(<UnifiedModelList provider={pricedProvider} />);
    const chatRow = screen.getByText(chatModel.name).parentElement!;
    const imageRow = screen.getByText(imageModel.name).parentElement!;
    expect(chatRow.querySelector('[data-price-tier]')).toBeTruthy();
    expect(chatRow.querySelector('[data-discount-badge]')).toBeTruthy();
    expect(imageRow.querySelector('[data-price-tier]')).toBeNull();
    expect(imageRow.querySelector('[data-discount-badge]')).toBeNull();
  } finally {
    window.localStorage.removeItem('xdt:modelListCollapsedGroups:v3');
  }
});

it('shows subscription-reference estimates with reminder tooltip on coding plan rows while hiding built-in subscription price columns', () => {
  const codingPlanProvider: ProviderView = {
    ...provider,
    id: 'kimi-code-plan',
    source: 'user',
    access: { kind: 'api' },
    agents: ['claude-code'],
    models: { 'claude-code': [models[0]], codex: [], pi: [] },
  };
  const builtinSubProvider: ProviderView = {
    ...codingPlanProvider,
    id: 'anthropic',
    access: { kind: 'subscription', product: 'Claude.ai' },
  };
  resolveModelPricePresentation.mockReturnValue({
    kind: 'priced',
    current: {
      inputPerMtok: 3,
      outputPerMtok: 15,
      currency: 'USD',
      source: 'subscription-reference',
    },
  });
  const rendered = render(<UnifiedModelList provider={codingPlanProvider} />);
  const inputCell = rendered.container.querySelector('[data-model-fact="input-price"]')!;
  const outputCell = rendered.container.querySelector('[data-model-fact="output-price"]')!;
  expect(inputCell.textContent).toBe('$3');
  expect(outputCell.textContent).toBe('$15');
  expect(inputCell.getAttribute('title')).toBe('newChat.modelSelector.pricing.subscriptionEstimate');
  expect(outputCell.getAttribute('title')).toBe('newChat.modelSelector.pricing.subscriptionEstimate');

  rendered.rerender(<UnifiedModelList provider={builtinSubProvider} />);
  expect(rendered.container.querySelector('[data-model-fact="input-price"]')).toBeNull();
  expect(rendered.container.querySelector('[data-model-fact="output-price"]')).toBeNull();
});

it('renders the free badge without paid tier marks or ¥0 cells for zero-cost BYOK models', () => {
  const freeProvider: ProviderView = {
    ...provider,
    id: 'iflytek-maas',
    source: 'user',
    access: { kind: 'api' },
    agents: ['codex'],
    models: { codex: [{ ...models[0], id: 'spark-x2.6-4b', name: 'Spark-X2.6-4B', contextWindow: 1_000_000 }], pi: [] },
  };
  resolveModelPricePresentation.mockReturnValue({ kind: 'free' });
  const rendered = render(<UnifiedModelList provider={freeProvider} />);
  expect(screen.getByText('newChat.modelSelector.pricing.free')).toBeTruthy();
  expect(rendered.container.querySelector('[data-price-tier]')).toBeNull();
  expect(rendered.container.querySelector('[data-model-fact="context"]')?.textContent).toBe('1,000,000');
  expect(rendered.container.querySelector('[data-model-fact="input-price"]')?.textContent).toBe('');
  expect(rendered.container.querySelector('[data-model-fact="output-price"]')?.textContent).toBe('');
});

it.each(['evaluation', 'rerank'] as const)('standalone %s models have one enable switch that writes access', async mode => {
  const entry = { id: `example-${mode}`, name: 'Standalone model', mode,
    availability: 'available' as const, modalities: { input: [], output: [] } };
  const view = { ...provider, models: {}, evaluationModels: [entry], availableMediaModelIds: [entry.id] };
  await setModelVisibility('claude-code', 'xd', entry.id, true);
  render(<UnifiedModelList provider={view} focusModelId={entry.id} />);
  const toggle = await screen.findByRole('switch', { name: entry.name });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  expect((toggle as HTMLButtonElement).disabled).toBe(false);
  await act(async () => { fireEvent.click(toggle); });
  const row = buildUnionRows(view)[0];
  expect(window.electronAPI.maker.setModelDisable).toHaveBeenLastCalledWith(
    { kind: 'model', providerId: 'xd', modelIds: [entry.id], disabled: true });
  expect(screen.getByRole('switch', { name: entry.name }).getAttribute('aria-checked')).toBe('false');
  expect(isModelEnabled('claude-code', 'xd', row.byAgent['claude-code']!)).toBe(true);
  await act(async () => { fireEvent.click(screen.getByRole('switch', { name: entry.name })); });
  expect(window.electronAPI.maker.setModelDisable).toHaveBeenLastCalledWith(
    { kind: 'model', providerId: 'xd', modelIds: [entry.id], disabled: false });
  expect(screen.getByRole('switch', { name: entry.name }).getAttribute('aria-checked')).toBe('true');
});

it('a function-type model can be switched back on when only its media channel is connected', async () => {
  const entry = { id: 'gpt-image-2', name: 'Standalone model', mode: 'image_generation' as const,
    modalities: { input: [], output: ['image'] } };
  const view = { ...provider, connected: false, models: {}, imageModels: [entry], availableMediaModelIds: [entry.id] };
  await setModelVisibility('claude-code', 'xd', entry.id, true);
  render(<UnifiedModelList provider={view as ProviderView} focusModelId={entry.id} />);
  const toggle = await screen.findByRole('switch', { name: entry.name });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  await act(async () => { fireEvent.click(toggle); });
  const off = screen.getByRole('switch', { name: entry.name });
  expect(off.getAttribute('aria-checked')).toBe('false');
  expect((off as HTMLButtonElement).disabled).toBe(false);
  await act(async () => { fireEvent.click(off); });
  expect(window.electronAPI.maker.setModelDisable).toHaveBeenLastCalledWith(
    { kind: 'model', providerId: 'xd', modelIds: [entry.id], disabled: false });
  expect(screen.getByRole('switch', { name: entry.name }).getAttribute('aria-checked')).toBe('true');
});

it('a function-type model turned off by the old visibility record stays off until switched on', async () => {
  const entry = { id: 'example-legacy', name: 'Standalone model', mode: 'rerank' as const,
    availability: 'available' as const, modalities: { input: [], output: [] } };
  const view = { ...provider, models: {}, evaluationModels: [entry], availableMediaModelIds: [entry.id] };
  await setModelVisibility('claude-code', 'xd', entry.id, false);
  render(<UnifiedModelList provider={view} focusModelId={entry.id} />);
  const toggle = await screen.findByRole('switch', { name: entry.name });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await act(async () => { fireEvent.click(toggle); });
  const row = buildUnionRows(view)[0];
  await waitFor(() => expect(isModelEnabled('claude-code', 'xd', row.byAgent['claude-code']!)).toBe(true));
  expect(window.electronAPI.maker.setModelDisable).not.toHaveBeenCalled();
  expect(screen.getByRole('switch', { name: entry.name }).getAttribute('aria-checked')).toBe('true');
});


it('shows the directory facts for a plugin-only model and toggles only its model access', async () => {
  const model: CatalogModel = {
    id: 'byok-factory/sonnet', name: 'Factory Sonnet', mode: 'chat', icon: 'claude',
    contextWindow: 200_000, currency: 'CNY', cost: { input: 5.6, output: 28 }, costDiscount: 0.6,
    efforts: ['low', 'high', 'max'], defaultEffort: 'high',
    byokPluginEngine: { wireProtocol: 'anthropic-messages' },
  };
  const view: ProviderView = {
    ...provider, id: 'byok-factory', source: 'organization', agents: ['claude-code'],
    models: { 'claude-code': [{ ...models[0], defaultEnabled: true }] },
    byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
    byokPluginModels: [model],
  };
  render(<UnifiedModelList provider={view} />);
  const row = screen.getByText(model.name).parentElement!;
  expect(row.querySelector('[aria-hidden="true"] svg')).not.toBeNull();
  expect(row.querySelector('[data-price-tier]')).not.toBeNull();
  expect(row.querySelector('[data-discount-badge]')?.textContent).toContain('60%');
  for (const [fact, text] of [
    ['context', '200,000'], ['input-price', '¥5.6'], ['output-price', '¥28'], ['effort', 'effortLevels.high'],
  ]) {
    expect(row.querySelector(`[data-model-fact="${fact}"]`)?.textContent).toBe(text);
  }

  const toggle = () => screen.getByRole('switch', { name: model.name });
  expect(within(row).getByRole('switch', { name: model.name }).getAttribute('aria-checked')).toBe('true');
  await command('hideAll');
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(window.electronAPI.maker.setModelDisable).not.toHaveBeenCalled();

  await act(async () => { fireEvent.click(toggle()); });
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  await act(async () => { fireEvent.click(toggle()); });
  expect(toggle().getAttribute('aria-checked')).toBe('true');
  expect(vi.mocked(window.electronAPI.maker.setModelDisable).mock.calls).toEqual([
    [{ kind: 'model', providerId: view.id, modelIds: [model.id], disabled: true }],
    [{ kind: 'model', providerId: view.id, modelIds: [model.id], disabled: false }],
  ]);
});


it.each([false, true])('groups a locked plugin model and keeps its switch disabled (disabled: %s)', disabled => {
  const applyUrl = disabled ? undefined : 'https://apply.example.test/request';
  const model: CatalogModel = {
    ...models[0], id: 'factory/sonnet', name: 'Factory Sonnet', mode: 'chat', disabled,
    availability: 'requires_payment', upstreamAccess: { state: 'requires_application', reason: 'not_listed', applyUrl },
    ...(disabled ? { upstreamGuide: { hint: 'Complete training', description: 'Training instructions' } } : {}),
    byokPluginEngine: { wireProtocol: 'anthropic-messages' },
  };
  const view: ProviderView = {
    ...provider, id: 'byok-factory', source: 'organization', agents: [], models: {},
    byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
    byokPluginModels: [model],
  };
  render(<UnifiedModelList provider={view} />);
  const row = within(screen.getByText(model.name).closest<HTMLElement>('[data-upstream-application-row]')!);
  const copy = disabled ? 'Complete training' : 'newChat.modelSelector.upstreamApplication.group';
  expect(screen.getByText(copy)).toBeTruthy();
  if (disabled) {
    fireEvent.click(screen.getByText(model.name));
    expect(confirmUpstreamGuide).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'newChat.modelSelector.upstreamApplication.customTitle', description: 'Training instructions',
    }));
  }
  const action = screen.queryByRole('button', { name: 'newChat.modelSelector.upstreamApplication.action' });
  if (applyUrl) {
    fireEvent.click(action!);
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(applyUrl);
  } else {
    expect(action).toBeNull();
  }
  expect(row.queryByText('newChat.modelSelector.upstreamApplication.rowNoLink')).toBeNull();
  expect(row.queryByText('settings.providers.models.paymentRequired')).toBeNull();
  expect(row.queryByText('settings.providers.models.paymentUnlock')).toBeNull();
  expect((row.getByRole('switch') as HTMLButtonElement).disabled).toBe(true);
});

const managedMediaProvider = (extra: Partial<ProviderView> = {}): ProviderView => ({
  ...provider, id: 'byok-factory', name: 'Factory', source: 'organization', connected: true, agents: [], models: {},
  imageModels: undefined, videoModels: undefined, audioModels: undefined, embeddingModels: undefined, evaluationModels: undefined,
  byokMediaModels: [
    { id: 'byok-factory/draw', name: 'Draw', mode: 'image_generation', nativeApi: 'tokenhub-gn-image',
      modalities: { input: ['text'], output: ['image'] }, currency: 'CNY', inputCostPerToken: 0.00001, costDiscount: 0.2 },
    { id: 'byok-factory/clip', name: 'Clip', mode: 'image_generation', nativeApi: 'tokenhub-minimax-image',
      modalities: { input: ['text'], output: ['image'] }, currency: 'CNY', inputCostPerToken: 0.00001 },
  ],
  availableMediaModelIds: ['byok-factory/draw', 'byok-factory/clip'],
  ...extra,
});

it('marks enterprise TokenHub media rows with the brand of their protocol instead of the alias namespace initial', () => {
  const { container } = render(<UnifiedModelList provider={managedMediaProvider()} />);
  const paths = [...container.querySelectorAll('svg path')].map(path => path.getAttribute('d'));
  expect(paths).toContain(PROVIDER_LOGO_PATHS.minimax);
  expect(paths).toContain(PROVIDER_LOGO_PATHS.tencentcloud);
  expect(screen.queryByText('b')).toBeNull();
});

it('lists enterprise media like function models of any other provider, without list prices, with settings and a switch per model', async () => {
  const { container } = render(<UnifiedModelList provider={managedMediaProvider()} />);
  expect(screen.getByTestId('model-facts-header')).toBeTruthy();
  expect(container.querySelectorAll('[data-model-fact]')).toHaveLength(0);
  expect(container.textContent).not.toContain('¥');
  expect(screen.getAllByRole('button', { name: 'settings.providers.models.advanced.openAria' })).toHaveLength(2);
  expect(screen.getAllByText('settings.providers.models.capabilityGroupHint')).toHaveLength(1);
  expect(screen.getByText('settings.providers.models.manage.hint')).toBeTruthy();
  expect(screen.getByText('settings.providers.models.manage.menu')).toBeTruthy();
  const toggle = screen.getByRole('switch', { name: 'Draw' });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(toggle);
  await waitFor(() => expect(window.electronAPI.maker.setModelDisable).toHaveBeenCalledWith({
    kind: 'model', providerId: 'byok-factory', modelIds: ['byok-factory/draw'], disabled: true,
  }));
});

it('keeps a switched-off enterprise media model in place so it can be turned back on', () => {
  const view = managedMediaProvider({ availableMediaModelIds: ['byok-factory/clip'] });
  view.byokMediaModels![0].disabled = true;
  render(<UnifiedModelList provider={view} />);
  const toggle = screen.getByRole('switch', { name: 'Draw' }) as HTMLButtonElement;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(toggle.disabled).toBe(false);
});

it('switches every enterprise media model off from the management menu in one write', async () => {
  render(<UnifiedModelList provider={managedMediaProvider()} />);
  const menu = screen.getByRole('button', { name: 'settings.providers.models.manage.menu' });
  menu.focus();
  fireEvent.keyDown(menu, { key: 'Enter' });
  fireEvent.click(await screen.findByText('settings.providers.models.manage.hideAll'));
  await waitFor(() => expect(vi.mocked(window.electronAPI.maker.setModelDisable).mock.calls).toEqual([[{
    kind: 'model', providerId: 'byok-factory', modelIds: ['byok-factory/draw', 'byok-factory/clip'], disabled: true,
  }]]));
  expect(screen.getAllByRole('switch').map(item => item.getAttribute('aria-checked'))).toEqual(['false', 'false']);
});

it('leaves enterprise media read-only when the source cannot report which models are available', () => {
  render(<UnifiedModelList provider={managedMediaProvider({ availableMediaModelIds: undefined })} />);
  expect(screen.getByText('Draw')).toBeTruthy();
  expect(screen.queryByRole('switch')).toBeNull();
});

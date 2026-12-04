// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, resolveModelMetadata } from '@cindy/model-providers';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';

import { ModelSettingsSourceContext } from '../modelSettingsSource';
import type { ModelSettingsSource } from '../modelSettingsSource';

const mocks = vi.hoisted(() => ({
  priceProps: vi.fn(),
  realPricing: false,
  setLimit: vi.fn(async () => {}),
  reset: vi.fn(async () => {}),
  target: vi.fn(),
  imageTarget: vi.fn(),
  imageSet: vi.fn(async () => {}),
  imageValue: null as boolean | null,
  imageMixed: false,
  imageError: false,
  limit: null as number | null,
  compaction: { pct: 90, isCustomized: false } as { pct: number; isCustomized: boolean },
  compactionEnabled: false,
  setCompaction: vi.fn(async () => {}),
  ownerGeneration: 1,
  sliderValue: null as number | null,
  pressValue: null as number | null,
  mixed: false,
}));
vi.mock('react-i18next', () => {
  const t = (key: string, values?: Record<string, unknown>) =>
    values?.tokens ? `${key} ${values.tokens}` : values?.value ? `${key} ${values.value}` : key;
  return { useTranslation: () => ({ t, i18n: { resolvedLanguage: 'en' } }) };
});
vi.mock('@/hooks/useModelContextLimit', () => ({
  useModelContextLimit: (target: unknown) => {
    mocks.target(target);
    return {
      limit: mocks.limit,
      isCustomized: mocks.limit !== null,
      mixed: mocks.mixed,
      loading: false,
      error: false,
      setLimit: mocks.setLimit,
      reset: mocks.reset,
      ...(mocks.compactionEnabled
        ? { compaction: mocks.compaction, setCompaction: mocks.setCompaction }
        : {}),
    };
  },
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: mocks.ownerGeneration }),
  isDataOwnerGenerationCurrent: (owner: { generation: number }) =>
    owner.generation === mocks.ownerGeneration,
}));
vi.mock('@/hooks/useModelImageInputOverride', () => ({
  useModelImageInputOverride: (target: unknown) => {
    mocks.imageTarget(target);
    return { value: mocks.imageValue, mixed: mocks.imageMixed, loading: false, error: mocks.imageError, setValue: mocks.imageSet };
  },
}));
vi.mock('@/state/modelVisibilityPrefs', () => ({
  useModelVisibilityVersion: () => 0,
  isModelEnabled: (_agent: unknown, _provider: unknown, model: { defaultEnabled?: boolean }) => model.defaultEnabled !== false,
  isModelVisibilityCustomized: () => false,
  setModelVisibility: vi.fn(),
  resetModelVisibilities: vi.fn(),
}));
vi.mock('@/state/providerModelMemory', () => ({
  useProviderModelMemoryVersion: () => 0,
  getProviderModelEffort: vi.fn(() => undefined),
  setProviderModelEffort: vi.fn(),
  clearProviderModelEffort: vi.fn(),
}));
vi.mock('../ModelPriceOverrideDialog', async (importOriginal) => {
  const { ModelPriceOverrideDialog: RealPricing } = await importOriginal<typeof import('../ModelPriceOverrideDialog')>();
  return {
    ModelPriceOverrideDialog: (props: Parameters<typeof import('../ModelPriceOverrideDialog').ModelPriceOverrideDialog>[0]) => {
      mocks.priceProps(props);
      if (mocks.realPricing) return <RealPricing {...props} />;
      const details = typeof props.referenceDetails === 'function' ? props.referenceDetails(props.row.avail[0]) : props.referenceDetails;
      return <div data-testid="inline-pricing">{details}</div>;
    },
  };
});
import type { ModelImageInputCatalogModel } from '../../../../shared/modelImageInputOverride';
// Radix 滑杆在 jsdom 里量不到轨道，手势语义另有 ui/slider 自己的用例；这里换成
// 一个可控的 range 输入，直接驱动“预览 / 提交”两条通道。
vi.mock('@/components/ui/slider', () => ({
  Slider: ({ value, min, max, step, onValueChange, onValueCommit, onValueCancel, onPointerCancel, ...rest }: {
    value?: number[];
    min?: number;
    max?: number;
    step?: number;
    onValueChange?: (next: number[]) => void;
    onValueCommit?: (next: number[]) => void;
    onValueCancel?: (restored: number[]) => void;
    onPointerCancel?: (event: unknown) => void;
    'aria-label'?: string;
  }) => {
    // 受控 input 在 jsdom 里不回写未变化的 DOM value，断言直接读收到的 value prop。
    mocks.sliderValue = value?.[0] ?? min ?? null;
    return (
    <input
      type="range"
      aria-label={rest['aria-label']}
      value={value?.[0] ?? min}
      min={min}
      max={max}
      step={step}
      onPointerDown={(event) => {
        // 共享 Slider 记下按下时的值，取消时回放它。
        mocks.pressValue = value?.[0] ?? min ?? null;
      }}
      onPointerCancel={(event) => {
        onPointerCancel?.(event);
        // 共享 Slider 的取消语义：先报告取消，再回放按下前的值。
        // 回放值不等于落盘值（真实场景：按下 90、别的窗口存了 70）。
        const restored = [mocks.pressValue ?? value?.[0] ?? min ?? 0];
        onValueCancel?.(restored);
        onValueChange?.(restored);
      }}
      onChange={(event) => onValueChange?.([Number(event.target.value)])}
      onBlur={(event) => onValueCommit?.([Number(event.target.value)])}
    />
    );
  },
}));
import { ModelAdvancedDrawer } from '../ModelAdvancedDrawer';
import { setModelVisibility } from '@/state/modelVisibilityPrefs';
import { setProviderModelEffort, getProviderModelEffort, clearProviderModelEffort } from '@/state/providerModelMemory';
import { modelPricePresentation } from '@/lib/modelPriceFormat';

const model: CatalogModel = {
  id: 'gpt-6',
  name: 'GPT-6',
  contextWindow: 272_000,
  contextWindowMax: 1_050_000,
  maxOutput: 128_000,
  efforts: ['low', 'high'],
  defaultEffort: 'high',
  modalities: { input: ['text', 'image'], output: ['text'] },
};
const provider = {
  id: 'openai',
  name: 'OpenAI',
  source: 'builtin',
  connected: true,
  agents: ['codex', 'claude-code'],
  models: {},
} as ProviderView;
function drawer(primary: ModelImageInputCatalogModel = model, bridgeDefault = primary.defaultEffort, bridgeEfforts = primary.efforts, source = provider) {
  const row = {
    id: primary.id,
    name: primary.name,
    avail: ['codex', 'claude-code'] as ('codex' | 'claude-code')[],
    byAgent: {
      codex: primary,
      'claude-code': { ...primary, id: `chatgpt/${primary.id}`, defaultEffort: bridgeDefault, efforts: bridgeEfforts },
    },
  };
  return (
    <ModelAdvancedDrawer
      provider={source}
      row={row}
      open
      onOpenChange={vi.fn()}
      pricePresentationOf={() => null}
      onDisable={vi.fn()}
      disabled={false}
      paymentRequired={false}
    />
  );
}
function draw(primary: ModelImageInputCatalogModel = model, bridgeDefault = primary.defaultEffort) {
  return render(drawer(primary, bridgeDefault));
}
const AGENT_NAMES = { 'claude-code': 'Claude Code', codex: 'Codex', pi: 'Pi' } as const;
// Single-value fields are shared Selects; a disabled first row may describe the current state.
const enabledOptions = () => screen.getAllByRole('option').filter(option => option.getAttribute('aria-disabled') !== 'true');
afterEach(cleanup);
beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  vi.clearAllMocks();
  mocks.realPricing = false;
  mocks.limit = null;
  mocks.compactionEnabled = false;
  mocks.compaction = { pct: 90, isCustomized: false };
  mocks.ownerGeneration = 1;
  mocks.sliderValue = null;
  mocks.pressValue = null;
  mocks.mixed = false;
  mocks.imageValue = null;
  mocks.imageMixed = false;
  mocks.imageError = false;
  vi.mocked(getProviderModelEffort).mockReset();
  // Radix 的滑杆用 ResizeObserver 量轨道，jsdom 没有。
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // jsdom 没有指针捕获，手势取消路径（共享 Slider 的 cancel）要用到。
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
});

describe('model advanced editor', () => {
  // Regression: the details editor must save the Codex-only Ultra intent,
  // adapting other engines instead of reducing the whole row to their maximum.
  it.each(['gpt-6-sol', 'gpt-6.1-sol', 'gpt-6-astra'])('saves Ultra from the %s details panel', (id) => {
    const metadata = resolveModelMetadata(BUNDLED_CATALOG.modelRegistry, 'openai', id, undefined, undefined, 'codex');
    const primary = { ...model, id, efforts: metadata.efforts!, defaultEffort: 'medium' as const };
    render(drawer(primary, 'medium', ['low', 'medium', 'high', 'xhigh', 'max']));
    fireEvent.click(screen.getByRole('radio', { name: 'effortLevels.ultra' }));
    expect(setProviderModelEffort).toHaveBeenCalledWith('codex', 'openai', id, 'ultra');
    expect(setProviderModelEffort).toHaveBeenCalledWith('claude-code', 'openai', `chatgpt/${id}`, 'max');
  });

  // The compaction row only writes on release: a preview must not write, a release
  // must collapse a keyboard burst into one write, and the shown ratio must always
  // follow the saved policy.
  it('commits the compaction ratio once per release and follows the saved policy', async () => {
    mocks.compactionEnabled = true;
    vi.useFakeTimers();
    try {
      const view = render(drawer());
      const ratio = () => screen.getByRole('slider', {
        name: 'settings.providers.models.advanced.compaction.sliderAria',
      }) as HTMLInputElement;

      fireEvent.change(ratio(), { target: { value: '89' } });
      expect(ratio().value).toBe('89');
      expect(mocks.setCompaction).not.toHaveBeenCalled();

      // Saved policy moves on (write landed, model switched, external edit): the
      // preview must not survive it.
      mocks.compaction = { pct: 70, isCustomized: true };
      view.rerender(drawer());
      expect(ratio().value).toBe('70');

      // A release writes right away (drag latency); a burst inside the window
      // collapses into one trailing write of the last value.
      fireEvent.change(ratio(), { target: { value: '80' } });
      fireEvent.blur(ratio());
      expect(mocks.setCompaction).toHaveBeenCalledTimes(1);
      expect(mocks.setCompaction).toHaveBeenLastCalledWith(80);

      fireEvent.change(ratio(), { target: { value: '81' } });
      fireEvent.blur(ratio());
      fireEvent.change(ratio(), { target: { value: '82' } });
      fireEvent.blur(ratio());
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      expect(mocks.setCompaction).toHaveBeenCalledTimes(2);
      expect(mocks.setCompaction).toHaveBeenLastCalledWith(82);

      fireEvent.click(screen.getByRole('button', {
        name: 'settings.providers.models.advanced.compaction.restoreAria',
      }));
      expect(mocks.setCompaction).toHaveBeenLastCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  });

  // The trailing burst write must survive the first write's confirmation: the
  // policy moving to 89 is our own write landing, not a reason to drop 87.
  it('keeps the trailing burst write alive across the first write confirmation', async () => {
    mocks.compactionEnabled = true;
    vi.useFakeTimers();
    try {
      const view = render(drawer());
      const ratio = () => screen.getByRole('slider', {
        name: 'settings.providers.models.advanced.compaction.sliderAria',
      }) as HTMLInputElement;

      let releaseFirst!: () => void;
      mocks.setCompaction.mockImplementationOnce(
        async () => new Promise<void>((resolve) => { releaseFirst = resolve; }),
      );
      fireEvent.change(ratio(), { target: { value: '89' } });
      fireEvent.blur(ratio());
      expect(mocks.setCompaction).toHaveBeenCalledTimes(1);

      fireEvent.change(ratio(), { target: { value: '88' } });
      fireEvent.blur(ratio());
      fireEvent.change(ratio(), { target: { value: '87' } });
      fireEvent.blur(ratio());

      // The first write confirms (policy moves to 89) before the trailing timer.
      await act(async () => {
        releaseFirst();
        await vi.advanceTimersByTimeAsync(0);
      });
      mocks.compaction = { pct: 89, isCustomized: true };
      view.rerender(drawer());
      expect(ratio().value).toBe('87');

      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      expect(mocks.setCompaction).toHaveBeenCalledTimes(2);
      expect(mocks.setCompaction).toHaveBeenLastCalledWith(87);
      mocks.compaction = { pct: 87, isCustomized: true };
      view.rerender(drawer());
      expect(ratio().value).toBe('87');
    } finally {
      vi.useRealTimers();
    }
  });

  // A trailing write binds to the account generation at commit time; an account
  // switch while it waits must retire it instead of writing the old value into
  // the new account.
  it('retires the trailing burst write when the account generation moved on', async () => {
    mocks.compactionEnabled = true;
    vi.useFakeTimers();
    try {
      render(drawer());
      const ratio = () => screen.getByRole('slider', {
        name: 'settings.providers.models.advanced.compaction.sliderAria',
      }) as HTMLInputElement;

      fireEvent.change(ratio(), { target: { value: '89' } });
      fireEvent.blur(ratio());
      fireEvent.change(ratio(), { target: { value: '88' } });
      fireEvent.blur(ratio());
      mocks.ownerGeneration += 1;
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      expect(mocks.setCompaction).toHaveBeenCalledTimes(1);
      expect(mocks.setCompaction).toHaveBeenCalledWith(89);
    } finally {
      vi.useRealTimers();
    }
  });

  // The shared Slider reports a canceled gesture explicitly (a consumer cannot
  // tell a cancel replay from a normal move to the same value). The preview
  // must follow the saved policy, even when the drag passed the start value.
  it('drops the drag preview on cancel even when the drag passed the start value', () => {
    mocks.compactionEnabled = true;
    const view = render(drawer());
    const ratio = () => screen.getByRole('slider', {
      name: 'settings.providers.models.advanced.compaction.sliderAria',
    }) as HTMLInputElement;

    fireEvent.pointerDown(ratio(), { pointerId: 1, button: 0, isPrimary: true });
    fireEvent.change(ratio(), { target: { value: '80' } });
    expect(mocks.sliderValue).toBe(80);
    expect(mocks.setCompaction).not.toHaveBeenCalled();

    // Another window saves 70 while the drag is in the air.
    mocks.compaction = { pct: 70, isCustomized: true };
    view.rerender(drawer());

    // Cancel: the shared Slider reports it and replays the press-time value.
    fireEvent.pointerCancel(ratio(), { pointerId: 1 });
    expect(mocks.sliderValue).toBe(70);
    expect(mocks.setCompaction).not.toHaveBeenCalled();

    // Keyboard after the cancel must not be mistaken for another replay:
    // End-to-95 and back to 90 must both show immediately.
    fireEvent.change(ratio(), { target: { value: '95' } });
    expect(mocks.sliderValue).toBe(95);
    fireEvent.change(ratio(), { target: { value: '90' } });
    expect(mocks.sliderValue).toBe(90);
    expect(mocks.setCompaction).not.toHaveBeenCalled();
  });

  it.each([
    [true, 'supported'], [false, 'unsupported'], [undefined, 'undeclared'],
  ] as const)('shows account Ultrafast capability %s independently of Fast', (supported, label) => {
    draw({ ...model, supportsFastMode: true, supportsUltrafastMode: supported });
    expect(screen.getByText('newChat.modelSelector.speed.ultrafast').parentElement?.textContent)
      .toContain(`settings.providers.models.advanced.${label}`);
  });

  it('does not infer Ultrafast support from a non-Codex engine', () => {
    render(<ModelAdvancedDrawer
      provider={{ ...provider, agents: ['pi'] }}
      row={{ id: model.id, name: model.name, avail: ['pi'],
        byAgent: { pi: { ...model, supportsFastMode: true, supportsUltrafastMode: true } } }}
      open onOpenChange={vi.fn()} pricePresentationOf={() => null}
      onDisable={vi.fn()} disabled={false} paymentRequired={false}
    />);
    expect(screen.getByText('newChat.modelSelector.speed.ultrafast').parentElement?.textContent)
      .toContain('settings.providers.models.advanced.unsupported');
  });

  it.each(['generate', 'edit', 'default'] as const)('saves image capability %s only on the explicit Images connection', async (value) => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{ id: 'private-image', name: 'Image' }] },
      codex: { baseUrl: 'https://images.example.invalid/v1', imageApi: 'openai-images', models: [{
        id: 'private-image', name: 'Image', discoveredMetadata: value === 'default'
          ? { mode: 'image_generation', modalities: { input: ['text'], output: ['image'] } }
          : { contextWindow: 32768 },
        ...(value === 'default' ? { mode: 'image_generation' as const, modalities: { input: ['text', 'image'] as ('text' | 'image')[], output: ['image'] as 'image'[] } } : {}),
      }] },
    } }), connected: true } as ProviderView;
    try {
      if (value !== 'default') expect(source.imageModels).toBeUndefined();
      render(<ModelAdvancedDrawer provider={source} row={{ id: 'private-image', name: 'Image', avail: ['pi', 'codex'], byAgent: { pi: source.models.pi![0], codex: source.models.codex![0] } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageCapability.label' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: `settings.providers.models.advanced.imageCapability.${value}` }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      const saved = config.runtimes.codex!.models[0]!;
      expect(config.runtimes.pi!.models).toEqual([{ id: 'private-image', name: 'Image' }]);
      expect(saved.discoveredMetadata).toEqual(source.models.codex![0]!.discoveredMetadata);
      if (value === 'default') {
        expect(saved.mode).toBeUndefined();
        expect(saved.modalities).toBeUndefined();
      } else {
        expect(saved.mode).toBe('image_generation');
        expect(saved.modalities).toEqual({ input: value === 'edit' ? ['text', 'image'] : ['text'], output: ['image'] });
      }
      const active = buildUserProvider(config);
      expect(active.imageModels?.[0]?.sourceAgent).toBe('codex');
      expect(active.imageModels?.[0]?.modalities?.input).toEqual(value === 'edit' ? ['text', 'image'] : ['text']);
      expect(update.mock.calls[0]![1]).toEqual({});
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });
  it.each(['generate', 'edit', 'default'] as const)('saves video capability %s only on the explicit video connection', async (value) => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{ id: 'private-video', name: 'Image' }] },
      codex: { baseUrl: 'https://images.example.invalid/v1', videoApi: 'xai-videos', models: [{
        id: 'private-video', name: 'Image', discoveredMetadata: value === 'default'
          ? { mode: 'video_generation', modalities: { input: ['text'], output: ['video'] } }
          : { contextWindow: 32768 },
        ...(value === 'default' ? { mode: 'video_generation' as const, modalities: { input: ['text', 'image'] as ('text' | 'image')[], output: ['video'] as 'video'[] } } : {}),
      }] },
    } }), connected: true } as ProviderView;
    try {
      if (value !== 'default') expect(source.videoModels).toBeUndefined();
      render(<ModelAdvancedDrawer provider={source} row={{ id: 'private-video', name: 'Image', avail: ['pi', 'codex'], byAgent: { pi: source.models.pi![0], codex: source.models.codex![0] } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'settings.providers.models.advanced.videoCapability.label' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: `settings.providers.models.advanced.videoCapability.${value}` }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      const saved = config.runtimes.codex!.models[0]!;
      expect(config.runtimes.pi!.models).toEqual([{ id: 'private-video', name: 'Image' }]);
      expect(saved.discoveredMetadata).toEqual(source.models.codex![0]!.discoveredMetadata);
      if (value === 'default') {
        expect(saved.mode).toBeUndefined();
        expect(saved.modalities).toBeUndefined();
      } else {
        expect(saved.mode).toBe('video_generation');
        expect(saved.modalities).toEqual({ input: value === 'edit' ? ['text', 'image'] : ['text'], output: ['video'] });
      }
      const active = buildUserProvider(config);
      expect(active.videoModels?.[0]?.sourceAgent).toBe('codex');
      expect(active.videoModels?.[0]?.modalities?.input).toEqual(value === 'edit' ? ['text', 'image'] : ['text']);
      expect(update.mock.calls[0]![1]).toEqual({});
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  it('lets a custom model without catalog tiers declare its reasoning efforts', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{ id: 'private-chat', name: 'Private' }] },
    } }), connected: true } as ProviderView;
    try {
      const primary = source.models.pi![0]!;
      expect(primary.efforts).toEqual([]);
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.high' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.max' }));
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'settings.providers.custom.fields.modelReasoningDefault' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'effortLevels.max' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0]).toMatchObject({
        reasoning: true,
        reasoningEfforts: ['high', 'max'],
        reasoningDefaultEffort: 'max',
      });
      const active = buildUserProvider(config).models.pi![0]!;
      expect(active.efforts).toEqual(['high', 'max']);
      expect(active.defaultEffort).toBe('max');
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('lets a custom model with no projected tiers save an explicit empty declaration', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{ id: 'private-chat', name: 'Private' }] },
    } }), connected: true } as ProviderView;
    try {
      const primary = source.models.pi![0]!;
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      const save = screen.getByRole('button', { name: 'settings.providers.custom.save' });
      // 未操作时不把"尚不清楚"误当成"明确不启用"。
      expect(save.hasAttribute('disabled')).toBe(true);
      // 勾选再取消 = 用户明确声明该模型不使用推理档位，即使列表仍为空也必须可保存。
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.high' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.high' }));
      expect(save.hasAttribute('disabled')).toBe(false);
      fireEvent.click(save);
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0]).toMatchObject({ reasoning: false });
      expect(config.runtimes.pi!.models[0]).not.toHaveProperty('reasoningEfforts');
      // 写成功后不再算作未保存改动，避免重复写同一份声明。
      await waitFor(() => expect(save.hasAttribute('disabled')).toBe(true));
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('hides the reasoning declaration on a remote instance that predates the edit', () => {
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{ id: 'private-chat', name: 'Private' }] },
    } }), connected: true } as ProviderView;
    const primary = source.models.pi![0]!;
    // 旧版远端只广告 model-edit，schema 不认识 reasoning-efforts，也没有批量通道。
    const remote = {
      visibilityVersion: 0,
      isModelEnabled: () => true,
      isModelVisibilityCustomized: () => false,
      setModelVisibilities: vi.fn(),
      resetModelVisibilities: vi.fn(),
      setModelDisable: vi.fn(async () => ({ ok: true })),
      getEffort: () => undefined,
      setEffort: vi.fn(),
      editModel: vi.fn(async () => true),
      maker: {},
    } as unknown as ModelSettingsSource;
    render(
      <ModelSettingsSourceContext.Provider value={remote}>
        <ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
          onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />
      </ModelSettingsSourceContext.Provider>,
    );
    expect(screen.queryByRole('checkbox', { name: 'effortLevels.high' })).toBeNull();
  });

  it('seeds the declaration from projected tiers when reasoning is on without a stored list', () => {
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        discoveredMetadata: { efforts: ['low', 'high'], defaultEffort: 'low' },
      }] },
    } }), connected: true } as ProviderView;
    const primary = source.models.pi![0]!;
    expect(primary.efforts).toEqual(['low', 'high']);
    render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
      onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    // 继承来的档位要显示为已勾选；否则勾一个再保存会只写入这一个。
    expect((screen.getByRole('checkbox', { name: 'effortLevels.low' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'effortLevels.high' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'effortLevels.max' }) as HTMLInputElement).checked).toBe(false);
  });

  it('keeps stored Pi tiers when saving a changed declaration', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['minimal', 'low', 'high'], reasoningDefaultEffort: 'minimal',
      }] },
    } }), connected: true } as ProviderView;
    try {
      const primary = source.models.pi![0]!;
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      // Pi 行的 minimal 是可见档位，勾选状态与已存声明一致。
      expect((screen.getByRole('checkbox', { name: 'effortLevels.minimal' }) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.max' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0]).toMatchObject({
        reasoning: true,
        reasoningEfforts: expect.arrayContaining(['minimal', 'low', 'high', 'max']),
        // 用户没动默认选择器，已存默认不能被悄悄改成第一个可见档位。
        reasoningDefaultEffort: 'minimal',
      });
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('keeps an inherited Pi tier when saving a changed declaration', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        discoveredMetadata: { efforts: ['minimal', 'low', 'high'], defaultEffort: 'minimal' },
      }] },
    } }), connected: true } as ProviderView;
    try {
      const primary = source.models.pi![0]!;
      expect(primary.efforts).toEqual(['minimal', 'low', 'high']);
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      // 投影里继承来的 minimal 现在也是可见档位。
      expect((screen.getByRole('checkbox', { name: 'effortLevels.minimal' }) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.max' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      // 未存列表时 minimal 来自投影档位，改动可见档位后同样要保留。
      expect(config.runtimes.pi!.models[0]).toMatchObject({
        reasoning: true,
        reasoningEfforts: expect.arrayContaining(['minimal', 'low', 'high', 'max']),
        reasoningDefaultEffort: 'minimal',
      });
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('keeps Pi-only tiers out of the edits sent to other engines', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['minimal', 'low', 'high'], reasoningDefaultEffort: 'minimal',
      }] },
      codex: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['low', 'high'], reasoningDefaultEffort: 'high',
      }] },
    } }), connected: true } as ProviderView;
    try {
      const piModel = source.models.pi![0]!;
      const codexModel = source.models.codex![0]!;
      render(<ModelAdvancedDrawer provider={source}
        row={{ id: piModel.id, name: piModel.name, avail: ['pi', 'codex'], byAgent: { pi: piModel, codex: codexModel } }}
        open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.max' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0].reasoningEfforts).toEqual(expect.arrayContaining(['minimal', 'low', 'high', 'max']));
      // 非 Pi 引擎不接受 minimal；混进同一条编辑会让主进程校验整单拒绝。
      expect(config.runtimes.codex!.models[0].reasoningEfforts).toEqual(expect.arrayContaining(['low', 'high', 'max']));
      expect(config.runtimes.codex!.models[0].reasoningEfforts).not.toContain('minimal');
      // 用户没动共享默认选择器，各引擎保留自己的已存默认。
      expect(config.runtimes.pi!.models[0].reasoningDefaultEffort).toBe('minimal');
      expect(config.runtimes.codex!.models[0].reasoningDefaultEffort).toBe('high');
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('lets the only visible tier become the default when a hidden default is stored', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['minimal', 'low'], reasoningDefaultEffort: 'minimal',
      }] },
    } }), connected: true } as ProviderView;
    try {
      const primary = source.models.pi![0]!;
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      // 选择器必须显示真实默认（minimal），否则用户看到的与保存结果不一致。
      const select = screen.getByRole('combobox', { name: 'settings.providers.custom.fields.modelReasoningDefault' });
      expect(select.textContent).toContain('effortLevels.minimal');
      fireEvent.keyDown(select, { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'effortLevels.low' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0]).toMatchObject({
        reasoning: true,
        reasoningDefaultEffort: 'low',
      });
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('lets a Pi-only tier be cleared explicitly', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['minimal'], reasoningDefaultEffort: 'minimal',
      }] },
    } }), connected: true } as ProviderView;
    try {
      const primary = source.models.pi![0]!;
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      const save = screen.getByRole('button', { name: 'settings.providers.custom.save' });
      // minimal 在 Pi 行是可见档位，直接取消即可明确清空声明。
      expect(save.hasAttribute('disabled')).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.minimal' }));
      expect(save.hasAttribute('disabled')).toBe(false);
      fireEvent.click(save);
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0]).toMatchObject({ reasoning: false });
      expect(config.runtimes.pi!.models[0]).not.toHaveProperty('reasoningEfforts');
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('does not let a checkbox default fallback rewrite another engine default', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['low', 'medium', 'high'], reasoningDefaultEffort: 'low',
      }] },
      codex: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['low', 'medium', 'high'], reasoningDefaultEffort: 'high',
      }] },
    } }), connected: true } as ProviderView;
    try {
      const piModel = source.models.pi![0]!;
      const codexModel = source.models.codex![0]!;
      render(<ModelAdvancedDrawer provider={source}
        row={{ id: piModel.id, name: piModel.name, avail: ['pi', 'codex'], byAgent: { pi: piModel, codex: codexModel } }}
        open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      // 取消 Pi 的默认档位会让选择器自动回退，但这不算用户改默认，Codex 应保留 high。
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.low' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0].reasoningDefaultEffort).toBe('medium');
      expect(config.runtimes.codex!.models[0].reasoningDefaultEffort).toBe('high');
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('keeps Save disabled when the tiers are only projected', () => {
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      codex: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private',
        discoveredMetadata: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      }] },
    } }), connected: true } as ProviderView;
    const primary = source.models.codex![0]!;
    expect(primary.efforts).toEqual(['low', 'medium', 'high']);
    render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['codex'], byAgent: { codex: primary } }} open
      onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    // 投影档位只是草稿起点，用户没做任何操作时不应可保存。
    expect(screen.getByRole('button', { name: 'settings.providers.custom.save' }).hasAttribute('disabled')).toBe(true);
  });

  it('does not offer Pi-only minimal on a row without a Pi engine', () => {
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      codex: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private',
        discoveredMetadata: { efforts: ['minimal', 'low', 'high'], defaultEffort: 'minimal' },
      }] },
    } }), connected: true } as ProviderView;
    const primary = source.models.codex![0]!;
    render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['codex'], byAgent: { codex: primary } }} open
      onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    expect(screen.queryByRole('checkbox', { name: 'effortLevels.minimal' })).toBeNull();
    // 默认选择器也不能显示一个永远写不进去的档位。
    expect(screen.getByRole('combobox', { name: 'settings.providers.custom.fields.modelReasoningDefault' })
      .textContent).not.toContain('effortLevels.minimal');
  });

  it('preserves each engine own tiers when the declaration changes', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['low', 'high'], reasoningDefaultEffort: 'high',
      }] },
      codex: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], reasoningDefaultEffort: 'high',
      }] },
    } }), connected: true } as ProviderView;
    try {
      const piModel = source.models.pi![0]!;
      const codexModel = source.models.codex![0]!;
      render(<ModelAdvancedDrawer provider={source}
        row={{ id: piModel.id, name: piModel.name, avail: ['pi', 'codex'], byAgent: { pi: piModel, codex: codexModel } }}
        open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      // 次引擎独有的档位也出现在勾选状态里（行级联合视图），避免“未勾选却仍生效”。
      expect((screen.getByRole('checkbox', { name: 'effortLevels.medium' }) as HTMLInputElement).checked).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.max' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0].reasoningEfforts).toEqual(expect.arrayContaining(['low', 'high', 'max']));
      // Codex 自己独有的 medium/xhigh 不能被主引擎的列表覆盖掉。
      expect(config.runtimes.codex!.models[0].reasoningEfforts).toEqual(
        expect.arrayContaining(['low', 'medium', 'high', 'xhigh', 'max']),
      );
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('sends one batch edit set to a remote instance that supports it', async () => {
    const editModels = vi.fn(async (
      _provider: ProviderView,
      _edits: ReadonlyArray<{ agent: string; modelId: string; edit: { efforts: string[] } }>,
    ) => true);
    const remote = {
      visibilityVersion: 0,
      isModelEnabled: () => true,
      isModelVisibilityCustomized: () => false,
      setModelVisibilities: vi.fn(),
      resetModelVisibilities: vi.fn(),
      setModelDisable: vi.fn(async () => ({ ok: true })),
      getEffort: () => undefined,
      setEffort: vi.fn(),
      editModel: vi.fn(async () => true),
      editModels,
      maker: {},
    } as unknown as ModelSettingsSource;
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['minimal', 'low'], reasoningDefaultEffort: 'minimal',
      }] },
      codex: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true,
        reasoningEfforts: ['low', 'high'], reasoningDefaultEffort: 'high',
      }] },
    } }), connected: true } as ProviderView;
    const piModel = source.models.pi![0]!;
    const codexModel = source.models.codex![0]!;
    render(
      <ModelSettingsSourceContext.Provider value={remote}>
        <ModelAdvancedDrawer provider={source}
          row={{ id: piModel.id, name: piModel.name, avail: ['pi', 'codex'], byAgent: { pi: piModel, codex: codexModel } }}
          open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />
      </ModelSettingsSourceContext.Provider>,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.max' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(editModels).toHaveBeenCalledOnce());
    expect(remote.editModel).not.toHaveBeenCalled();
    const edits = editModels.mock.calls[0]![1];
    const byAgent = Object.fromEntries(edits.map((entry) => [entry.agent, entry.edit.efforts]));
    expect(byAgent.pi).toEqual(expect.arrayContaining(['minimal', 'low', 'max']));
    expect(byAgent.codex).toEqual(expect.arrayContaining(['low', 'high', 'max']));
    expect(byAgent.codex).not.toContain('minimal');
  });

  it('keeps the effective model default when no explicit default is stored', () => {
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
        id: 'private-chat', name: 'Private', reasoning: true, reasoningEfforts: ['low', 'medium', 'high'],
      }] },
    } }), connected: true } as ProviderView;
    const primary = source.models.pi![0]!;
    expect(primary.defaultEffort).toBe('medium');
    expect(primary.userModelConfig?.reasoningDefaultEffort).toBeUndefined();
    render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
      onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    expect(screen.getByRole('combobox', { name: 'settings.providers.custom.fields.modelReasoningDefault' }).textContent)
      .toContain('effortLevels.medium');
  });

  it('serializes whole-config saves while a reasoning declaration is saving', async () => {
    let finishSave!: (value: { ok: boolean }) => void;
    const update = vi.fn(() => new Promise<{ ok: boolean }>((resolve) => { finishSave = resolve; }));
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
      pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{ id: 'private-chat', name: 'Private' }] },
    } }), connected: true } as ProviderView;
    try {
      const primary = source.models.pi![0]!;
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open
        onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      const protocol = screen.getByRole('combobox', { name: 'Pi · settings.providers.custom.fields.wireProtocol' });
      expect(protocol.hasAttribute('disabled')).toBe(false);
      fireEvent.click(screen.getByRole('checkbox', { name: 'effortLevels.high' }));
      fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
      await waitFor(() => expect(protocol.hasAttribute('disabled')).toBe(true));
      finishSave({ ok: true });
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      await waitFor(() => expect(protocol.hasAttribute('disabled')).toBe(false));
    } finally {
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });

  it('rejects ordinary managed GGUF edits above the backend maximum', async () => {
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {
      llamaCppStatus: vi.fn(async () => ({ canConfigure: true, models: [{ id: 'small', repo: 'owner/small' }] })),
    } } });
    try {
      const source = { ...buildUserProvider({ id: 'cindy-local-llamacpp', name: 'llama.cpp', runtimes: {
        pi: { baseUrl: 'http://127.0.0.1:11435/v1', wireProtocol: 'openai-chat', models: [{ id: 'small', name: 'Small', contextWindow: 32768 }] },
      } }), connected: true } as ProviderView;
      const primary = source.models.pi![0]!;
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      const input = screen.getByRole('textbox', { name: 'settings.providers.models.advanced.contextLimitAria' });
      await waitFor(() => expect(window.electronAPI.maker.llamaCppStatus).toHaveBeenCalled());
      fireEvent.change(input, { target: { value: '64K' } });
      expect(input.getAttribute('aria-invalid')).toBe('true');
      fireEvent.blur(input);
      expect(mocks.setLimit).not.toHaveBeenCalled();
      fireEvent.change(input, { target: { value: '32K' } });
      fireEvent.blur(input);
      expect(mocks.setLimit).toHaveBeenLastCalledWith(32000);
    } finally { cleanup(); Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });
  it.each([true, false])('gates local context configuration with capability %s', async (canConfigure) => {
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {
      llamaCppStatus: vi.fn(async () => ({ canConfigure, models: [{ id: 'flash', repo: 'bartowski/Qwen3.8-Flash-Next-GGUF' }] })),
    } } });
    try {
      const source = { ...buildUserProvider({ id: 'cindy-local-llamacpp', name: 'llama.cpp', runtimes: {
        pi: { baseUrl: 'http://127.0.0.1:11435/v1', wireProtocol: 'openai-chat', models: [{ id: 'flash', name: 'Flash', contextWindow: 262144 }] },
      } }), connected: true } as ProviderView;
      const primary = source.models.pi![0]!;
      render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      const million = await screen.findByRole('button', { name: '1M' });
      if (!canConfigure) {
        expect((million as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByText('settings.providers.llamacpp.ownedElsewhere')).toBeTruthy();
        fireEvent.click(million);
        expect(mocks.setLimit).not.toHaveBeenCalled();
        return;
      }
      fireEvent.click(million);
      expect(mocks.setLimit).toHaveBeenLastCalledWith(1_000_000);
      fireEvent.click(screen.getByRole('button', { name: '256K' }));
      expect(mocks.setLimit).toHaveBeenLastCalledWith(262144);
      expect(screen.queryByRole('combobox', { name: 'Pi · settings.providers.custom.fields.wireProtocol' })).toBeNull();
    } finally {
      cleanup();
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
    }
  });
  it('shows the imported API as a label rather than offering unrelated supplier transports', () => {
    const source = { ...buildUserProvider({ id: 'nous-test', name: 'Hermes', runtimes: {
      pi: { catalogPresetId: 'nous', baseUrl: 'https://inference-api.nousresearch.com/v1', wireProtocol: 'openai-chat', models: [{ id: 'gpt-6', name: 'GPT-6' }] },
    } }), connected: true } as ProviderView;
    const primary = source.models.pi![0];
    render(<ModelAdvancedDrawer provider={source} row={{ id: primary.id, name: primary.name, avail: ['pi'], byAgent: { pi: primary } }} open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    expect(screen.queryByRole('combobox', { name: 'Pi · settings.providers.custom.fields.wireProtocol' })).toBeNull();
    expect(document.getElementById(screen.getByRole('switch', { name: 'GPT-6 · Pi' }).getAttribute('aria-describedby')!)?.textContent)
      .toBe('Chat Completions');
  });

  it('saves protocol selection to the selected engine and model without writing derived model limits', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
      codex: { baseUrl: 'https://supplier.example/v1', wireProtocol: 'openai-responses', requestPath: '/custom/chat',
        models: [{ id: 'gpt-6', name: 'GPT-6', route: { baseUrl: 'https://supplier.example/v1', wireProtocol: 'openai-responses', requestPath: '/custom/chat' } }, { id: 'other', name: 'Other' }] },
    } }), connected: true } as ProviderView;
    try {
      render(drawer(source.models.codex![0], 'high', ['high'], source));
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Codex · settings.providers.custom.fields.wireProtocol' }), { key: 'ArrowDown' });
      await screen.findByRole('option', { name: 'Chat Completions' });
      expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual(['Messages', 'Responses', 'Chat Completions', 'Google Gemini']);
      fireEvent.click(await screen.findByRole('option', { name: 'Chat Completions' }));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      const config = update.mock.calls[0]![0] as unknown as { runtimes: { codex: { models: Array<Record<string, unknown>> } } };
      expect(config.runtimes.codex.models[0]).toEqual({ id: 'gpt-6', name: 'GPT-6', api: 'openai-completions',
        route: { baseUrl: 'https://supplier.example/v1', wireProtocol: 'openai-chat' } });
      expect(config.runtimes.codex.models[1]).toEqual({ id: 'other', name: 'Other' });
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  it('saves a new Pi Messages selection without an ambiguous same-endpoint route', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'mixed-gateway', name: 'Mixed Gateway', runtimes: {
      pi: { baseUrl: 'https://gateway.example/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'messages-model', name: 'Messages Model' }] },
    } }), connected: true } as ProviderView;
    try {
      render(<ModelAdvancedDrawer provider={source} row={{ id: 'messages-model', name: 'Messages Model',
        avail: ['pi'], byAgent: { pi: source.models.pi![0] } }} open onOpenChange={vi.fn()}
        pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Pi · settings.providers.custom.fields.wireProtocol' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'Messages' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0]).toEqual({ id: 'messages-model', name: 'Messages Model',
        api: 'anthropic-messages', piApi: 'anthropic-messages' });
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  // #7258: selecting another API first must not leave a generated route that
  // survives refresh and blocks Pi's Messages /v1 endpoint correction.
  it.each([
    ['openai-chat', 'Responses', 'openai-responses'],
    ['anthropic-messages', 'Responses', 'openai-responses'],
    ['google-generative-ai', 'Responses', 'openai-responses'],
    ['google-generative-ai', 'Google Gemini', 'google-generative-ai'],
  ] as const)('avoids generated Pi routes after %s runtime selects %s', async (wireProtocol, firstLabel, firstApi) => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'mixed-gateway', name: 'Mixed Gateway', runtimes: {
      pi: { baseUrl: 'https://gateway.example/v1', wireProtocol,
        models: [{ id: 'messages-model', name: 'Messages Model' }] },
    } }), connected: true } as ProviderView;
    try {
      render(<ModelAdvancedDrawer provider={source} row={{ id: 'messages-model', name: 'Messages Model',
        avail: ['pi'], byAgent: { pi: source.models.pi![0] } }} open onOpenChange={vi.fn()}
        pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Pi · settings.providers.custom.fields.wireProtocol' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: firstLabel }));
      // The Select reports changes only: choosing the inherited runtime protocol is a no-op,
      // so start that case from the explicit copy an earlier selection saved.
      const inherited = firstApi === wireProtocol;
      if (inherited) expect(update).not.toHaveBeenCalled();
      else await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      const firstConfig = (inherited ? { id: 'mixed-gateway', name: 'Mixed Gateway', runtimes: {
        pi: { baseUrl: 'https://gateway.example/v1', wireProtocol, models: [{ id: 'messages-model', name: 'Messages Model', api: firstApi, piApi: firstApi }] },
      } } : update.mock.calls[0]![0]) as Parameters<typeof buildUserProvider>[0];
      expect(firstConfig.runtimes.pi!.models[0]).toEqual({ id: 'messages-model', name: 'Messages Model',
        api: firstApi, piApi: firstApi });

      cleanup();
      const refreshed = { ...buildUserProvider(firstConfig), connected: true } as ProviderView;
      render(<ModelAdvancedDrawer provider={refreshed} row={{ id: 'messages-model', name: 'Messages Model',
        avail: ['pi'], byAgent: { pi: refreshed.models.pi![0] } }} open onOpenChange={vi.fn()}
        pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Pi · settings.providers.custom.fields.wireProtocol' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'Messages' }));
      await waitFor(() => expect(update).toHaveBeenCalledTimes(inherited ? 1 : 2));
      const saved = update.mock.calls.at(-1)![0] as Parameters<typeof buildUserProvider>[0];
      expect(saved.runtimes.pi!.models[0]).toEqual({ id: 'messages-model', name: 'Messages Model',
        api: 'anthropic-messages', piApi: 'anthropic-messages' });
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  // V6 selection is a user intent, not a copy of today's resolved route/limits. Presets hide the
  // menu, but a choice saved before keeps its way back to automatic.
  it.each(['auto', 'moonshot-kimi-code-openai-responses'])('lets a saved Kimi interface choice change to %s without locking catalog defaults', async (interfaceId) => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'kimi-user', name: 'Kimi', runtimes: {
      codex: { catalogPresetId: 'moonshot-kimi-code', baseUrl: 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'k3.1-pro', name: 'K3.1', interfaceId: 'moonshot-kimi-code-openai-completions' }] },
    } }), connected: true } as ProviderView;
    try {
      render(drawer(source.models.codex![0], 'high', ['high'], source));
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Codex · settings.providers.custom.fields.wireProtocol' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: interfaceId === 'auto' ? 'settings.providers.models.advanced.protocol.automatic' : 'Responses' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.codex!.models).toEqual([{ id: 'k3.1-pro', name: 'K3.1', interfaceId }]);
      expect(buildUserProvider(config).models.codex![0].selectedInterface?.api).toBe('openai-responses');
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  // Regression: catalog fallback is not a Kimi Code entitlement, even for the same upstream model ID.
  it('does not display metered model specs or prices for a Kimi Code connection', () => {
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'moonshot-kimi-code')!;
    const endpoint = preset.runtimes.codex!;
    const source = { ...buildUserProvider({ id: 'kimi-plan', name: 'Kimi', runtimes: {
      codex: { ...endpoint, catalogPresetId: preset.id, models: [{ id: 'k3.1-pro', name: 'K3.1 Pro' }] },
    } }), connected: true } as ProviderView;
    const published = { ...source.models.codex![0], maxOutput: 987_654, contextWindowMax: 1_987_654,
      supportsFastMode: true, status: 'alpha' as const };
    render(drawer(published, published.defaultEffort, published.efforts, source));
    expect(screen.getByText('settings.providers.models.subscription')).toBeTruthy();
    expect(screen.queryByText('987,654')).toBeNull();
    expect(screen.queryByText('1,987,654')).toBeNull();
    expect(screen.getByText('1,048,576')).toBeTruthy();
    expect(screen.getByText(/modalities\.video/)).toBeTruthy();
    expect(screen.queryByText('settings.providers.models.advanced.lifecycle.alpha')).toBeNull();
    expect(mocks.priceProps.mock.lastCall?.[0].manualPriceOnly('codex')).toBe(true);
  });

  // Same name/ID on two actual routes: only the plan must reject catalog fallback.
  it.each([
    'aliyun-bailian-coding', 'aliyun-bailian-token-plan-cn', 'aliyun-bailian-token-plan-team-cn',
    'zhipu-coding-plan-cn', 'zai-coding-plan-global', 'xiaomi-mimo-token-plan-cn',
    'volcengine-coding-plan', 'volcengine-agent-plan', 'tencentcloud-coding-plan', 'opencode-go',
  ])('keeps public API specs out of the %s plan drawer', (id) => {
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === id)!;
    const runtime = preset.runtimes.codex!;
    const configuredModel = runtime.models.find(item => item.route &&
      item.route.baseUrl !== runtime.baseUrl) ?? { id: 'test-model', name: 'Model' };
    const source = { ...buildUserProvider({ id: 'plan', name: 'Plan', runtimes: {
      codex: { ...runtime, catalogPresetId: id, models: [configuredModel] },
    } }), connected: true } as ProviderView;
    const published = { ...source.models.codex![0], maxOutput: 987_654 };
    const rendered = render(drawer(published, published.defaultEffort, published.efforts, source));
    expect(screen.queryByText('987,654'), JSON.stringify({
      route: published.route, upstream: source.routing.codex?.upstream, preset: preset.runtimes.codex?.baseUrl,
    })).toBeNull();
    const apiRoute = { ...source, routing: {
      codex: { ...source.routing.codex!, upstream: 'https://example.test/v1' },
    } };
    const replacement = { baseUrl: 'https://example.test/v1', wireProtocol: 'openai-chat' as const };
    const apiModel = { ...published, route: replacement,
      userModelConfig: { ...published.userModelConfig!, route: replacement } };
    rendered.rerender(drawer(apiModel, apiModel.defaultEffort, apiModel.efforts, apiRoute));
    expect(screen.getByText('987,654')).toBeTruthy();
  });

  // The same Messages URL accepts both products. Require the selected plan preset.
  it.each([
    ['zhipu-glm-cn', true],
    ['zhipu-coding-plan-cn', false],
  ] as const)('keeps metered specs visible only on the API preset at the shared GLM Messages URL (%s)', (id, metered) => {
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === id)!;
    const agent = 'claude-code';
    const provider = { ...buildUserProvider({ id: 'glm', name: 'GLM', runtimes: {
      [agent]: { ...preset.runtimes[agent]!, catalogPresetId: id, models: [{ id: 'glm-test', name: 'GLM' }] },
    } }), connected: true } as ProviderView;
    const model = { ...provider.models[agent]![0], maxOutput: 987_654 };
    render(<ModelAdvancedDrawer
      provider={provider} row={{ id: model.id, name: model.name, avail: [agent], byAgent: { [agent]: model } }}
      open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()}
      disabled={false} paymentRequired={false}
    />);
    expect(Boolean(screen.queryByText('987,654'))).toBe(metered);
  });

  it('keeps public prices and specs out of a GLM plan saved at its Responses URL', () => {
    const id = 'zhipu-coding-plan-cn';
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === id)!;
    const route = { baseUrl: 'https://open.bigmodel.cn/api/v1', wireProtocol: 'openai-responses' as const };
    const source = { ...buildUserProvider({ id: 'glm-plan', name: 'GLM', runtimes: {
      codex: { ...preset.runtimes.codex!, ...route, catalogPresetId: id,
        models: [{ id: 'glm-5.4', name: 'GLM', route }] },
    } }), connected: true } as ProviderView;
    const published = { ...source.models.codex![0], maxOutput: 987_654 };
    const view = render(drawer(published, published.defaultEffort, published.efforts, source));
    expect(screen.queryByText('987,654')).toBeNull();
    expect(screen.getByText('settings.providers.models.subscription')).toBeTruthy();

    const customRoute = { ...route, requestPath: '/custom' };
    const custom = { ...published, route: customRoute, userModelConfig: { ...published.userModelConfig!, route: customRoute } };
    view.rerender(drawer(custom, custom.defaultEffort, custom.efforts, source));
    expect(screen.getByText('987,654')).toBeTruthy();
    expect(screen.queryByText('settings.providers.models.subscription')).toBeNull();
  });

  it('leaves Kimi Code quote fields empty unless an estimate was explicitly saved', async () => {
    mocks.realPricing = true;
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'moonshot-kimi-code')!;
    const source = { ...buildUserProvider({ id: 'kimi-plan', name: 'Kimi', runtimes: {
      codex: { ...preset.runtimes.codex!, catalogPresetId: preset.id, models: [{ id: 'k3.1-pro', name: 'K3.1 Pro' }] },
    } }), connected: true } as ProviderView;
    const previous = window.electronAPI;
    const quote = { currency: 'USD', inputPerMtok: 1, outputPerMtok: 4 };
    const read = vi.fn(async () => ({ editable: true, reference: quote, effective: quote, override: null,
      conflict: false, allowedCurrencies: ['USD'], registryUpdatedAt: null }));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { getModelPriceOverride: read } } });
    try {
      render(drawer(source.models.codex![0], 'high', ['high'], source));
      const input = screen.getByLabelText('settings.providers.models.priceOverride.input') as HTMLInputElement;
      await waitFor(() => expect(input.disabled).toBe(false));
      expect(read).toHaveBeenCalled();
      expect(input.value).toBe('');
      expect(screen.getByText('settings.providers.models.subscription')).toBeTruthy();
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  it.each(['USD', 'CNY'] as const)('updates a saved sparse %s Kimi Code estimate without revealing the inherited API value', async (currency) => {
    mocks.realPricing = true;
    const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'moonshot-kimi-code')!;
    const source = { ...buildUserProvider({ id: 'kimi-plan', name: 'Kimi', runtimes: {
      codex: { ...preset.runtimes.codex!, catalogPresetId: preset.id, models: [{ id: 'k3.1-pro', name: 'K3.1 Pro' }] },
    } }), connected: true } as ProviderView;
    const previous = window.electronAPI;
    const reference = { currency, inputPerMtok: 1, outputPerMtok: 4 };
    const estimate = (output: number) => ({ editable: true, reference, effective: { ...reference, outputPerMtok: output },
      override: { outputPerMtok: output }, conflict: false, allowedCurrencies: ['USD', 'CNY'], registryUpdatedAt: null });
    const write = vi.fn(async () => estimate(6));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {
      getModelPriceOverride: async () => estimate(5), setModelPriceOverride: write,
    } } });
    try {
      render(drawer(source.models.codex![0], 'high', ['high'], source));
      const input = screen.getByLabelText('settings.providers.models.priceOverride.input') as HTMLInputElement;
      const output = screen.getByLabelText('settings.providers.models.priceOverride.output') as HTMLInputElement;
      await waitFor(() => expect(output.value).toBe('5'));
      expect(input.value).toBe('');
      fireEvent.change(output, { target: { value: '6' } });
      fireEvent.blur(output);
      await waitFor(() => expect(write).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        currency, inputPerMtok: 1, outputPerMtok: 6,
      })));
      expect(input.value).toBe('');
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  // Older explicit choices stored only api/route; presets must still offer the way back to automatic.
  it('lets a legacy api/route-only preset choice return to automatic', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'kimi-user', name: 'Kimi', runtimes: {
      codex: { catalogPresetId: 'moonshot-kimi-code', baseUrl: 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'k3.1-pro', name: 'K3.1', api: 'openai-completions',
          route: { baseUrl: 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat' } }] },
    } }), connected: true } as ProviderView;
    try {
      render(drawer(source.models.codex![0], 'high', ['high'], source));
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Codex · settings.providers.custom.fields.wireProtocol' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'settings.providers.models.advanced.protocol.automatic' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.codex!.models).toEqual([{ id: 'k3.1-pro', name: 'K3.1', interfaceId: 'auto' }]);
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  it('saves Google selection with its matching wire and official endpoint', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'fixture', name: 'Fixture', runtimes: {
      codex: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireProtocol: 'openai-chat',
        models: [{ id: 'new-gemini', name: 'New Gemini' }, { id: 'other', name: 'Other' }] },
    } }), connected: true } as ProviderView;
    try {
      render(drawer(source.models.codex![0], 'high', ['high'], source));
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Codex · settings.providers.custom.fields.wireProtocol' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'Google Gemini' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as { runtimes: { codex: { models: unknown[] } } };
      expect(config.runtimes.codex.models).toEqual([
        { id: 'new-gemini', name: 'New Gemini', api: 'google-generative-ai', route: {
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai',
        } }, { id: 'other', name: 'Other' },
      ]);
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  it('keeps the official Google endpoint rewrite for a Pi Gemini selection', async () => {
    const update = vi.fn(async (...args: unknown[]) => {
      void args;
      return { ok: true };
    });
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { updateCustomProvider: update } } });
    const source = { ...buildUserProvider({ id: 'google-fixture', name: 'Google Fixture', runtimes: {
      pi: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireProtocol: 'openai-chat',
        models: [{ id: 'new-gemini', name: 'New Gemini' }] },
    } }), connected: true } as ProviderView;
    try {
      render(<ModelAdvancedDrawer provider={source} row={{ id: 'new-gemini', name: 'New Gemini',
        avail: ['pi'], byAgent: { pi: source.models.pi![0] } }} open onOpenChange={vi.fn()}
        pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'Pi · settings.providers.custom.fields.wireProtocol' }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: 'Google Gemini' }));
      await waitFor(() => expect(update).toHaveBeenCalledOnce());
      const config = update.mock.calls[0]![0] as Parameters<typeof buildUserProvider>[0];
      expect(config.runtimes.pi!.models[0]).toEqual({ id: 'new-gemini', name: 'New Gemini',
        api: 'google-generative-ai', piApi: 'google-generative-ai', route: {
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta', wireProtocol: 'google-generative-ai',
        } });
    } finally { Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous }); }
  });

  it('rejects new small settings but accepts 100K without rewriting existing small overrides', () => {
    mocks.limit = 1_000;
    draw();
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('1000');
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    fireEvent.blur(input);
    expect(mocks.setLimit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '2K' } });
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(mocks.setLimit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '99K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '100K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenLastCalledWith(100_000);
    fireEvent.change(input, { target: { value: '1K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenCalledTimes(1);
  });

  it.each(['cindy-local-ollama', 'ollama', 'cindy-local-lmstudio'])('keeps %s editable at 1K even when the catalog advertises a large window', (id) => {
    render(drawer(model, model.defaultEffort, model.efforts, { ...provider, id, source: 'user' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '4K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenLastCalledWith(4_000);
    fireEvent.change(input, { target: { value: '1K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenLastCalledWith(1_000);
  });

  it.each([2_048, 4_096, 8_192, 32_768])('keeps a small model with %s native tokens editable below 100K', (window) => {
    draw({ ...model, contextWindow: window, contextWindowMax: window });
    const input = screen.getByRole('textbox');
    const floor = Math.floor(window / 1000);
    fireEvent.change(input, { target: { value: `${floor - 1}K` } });
    fireEvent.blur(input);
    expect(mocks.setLimit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: `${floor}K` } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenCalledWith(floor * 1000);
  });


  it('keeps useful identity fields without exposing internal defaults, normal lifecycle or raw descriptions', () => {
    draw({ ...model, status: 'active', defaultEnabled: false, description: 'GPT for coding tasks' });
    expect(screen.queryByText('active')).toBeNull();
    expect(screen.queryByText('GPT for coding tasks')).toBeNull();
    expect(screen.queryByText('settings.providers.models.advanced.defaultEnabled')).toBeNull();
    expect(screen.getByText('settings.providers.models.advanced.modelId')).toBeTruthy();
  });

  it.each(['alpha', 'deprecated', 'retired'] as const)('localizes the actionable model status %s', (status) => {
    draw({ ...model, status });
    expect(screen.queryByText(status)).toBeNull();
    expect(screen.getByText(`settings.providers.models.advanced.lifecycle.${status}`)).toBeTruthy();
  });

  it('preserves selected harnesses while disconnected, and restores controls after reconnect', () => {
    const view = render(
      <ModelAdvancedDrawer
        provider={{ ...provider, connected: false }}
        row={{ id: model.id, name: model.name, avail: ['codex'], byAgent: { codex: model } }}
        open
        onOpenChange={vi.fn()}
        pricePresentationOf={() => null}
        onDisable={vi.fn()}
        disabled={false}
        paymentRequired={false}
      />,
    );
    const toggle = screen.getByRole('switch', { name: 'GPT-6 · Codex' }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(setModelVisibility).not.toHaveBeenCalled();
    expect(screen.getByText('settings.providers.models.manage.connectionRequired')).toBeTruthy();
    view.rerender(drawer());
    expect(
      (screen.getByRole('switch', { name: 'GPT-6 · Codex' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(screen.queryByText('settings.providers.models.manage.connectionRequired')).toBeNull();
    expect(screen.getByRole('switch', { name: 'GPT-6 · Codex' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(setModelVisibility).not.toHaveBeenCalled();
  });

  it('shows the exact maximum and includes Codex in shared context edits', () => {
    draw();
    expect(screen.getByText('1,050,000')).toBeTruthy();
    const input = screen.getByRole('textbox', {
      name: 'settings.providers.models.advanced.contextLimitAria',
    });
    expect((input as HTMLInputElement).value).toBe('272000');
    fireEvent.change(input, { target: { value: '500K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenCalledWith(500_000);
    fireEvent.change(input, { target: { value: '1.5' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenCalledTimes(1);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(mocks.target).toHaveBeenLastCalledWith({
      providerId: 'openai',
      agent: 'codex',
      modelId: 'gpt-6',
      relatedTargets: [{ providerId: 'openai', agent: 'claude-code', modelId: 'chatgpt/gpt-6' }],
    });
  });

  it('edits a Codex-only route without removing the model specification', () => {
    render(
      <ModelAdvancedDrawer
        provider={provider}
        row={{ id: model.id, name: model.name, avail: ['codex'], byAgent: { codex: model } }}
        open
        onOpenChange={vi.fn()}
        pricePresentationOf={() => null}
        onDisable={vi.fn()}
        disabled={false}
        paymentRequired={false}
      />,
    );
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '1000K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenCalledWith(1_000_000);
    expect(screen.getByText('1,050,000')).toBeTruthy();
    expect(screen.queryByText('settings.providers.models.advanced.codexContextHint')).toBeNull();
  });

  it('uses the same context editor for custom Codex providers', () => {
    render(
      <ModelAdvancedDrawer
        provider={{ ...provider, id: 'custom', source: 'user' }}
        row={{ id: model.id, name: model.name, avail: ['codex'], byAgent: { codex: model } }}
        open
        onOpenChange={vi.fn()}
        pricePresentationOf={() => null}
        onDisable={vi.fn()}
        disabled={false}
        paymentRequired={false}
      />,
    );
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '1000K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenCalledWith(1_000_000);
    expect(screen.getAllByText('272K').length).toBeGreaterThan(0);
    expect(screen.queryByText('settings.providers.models.advanced.codexContextHint')).toBeNull();
  });

  it('omits an undeclared manufacturer reference instead of presenting it as broken setup', () => {
    render(drawer({ ...model, nativeApi: undefined }, undefined, undefined, { ...provider, id: 'unknown-provider', source: 'user' }));
    expect(screen.queryByText('settings.providers.models.advanced.protocol.reference')).toBeNull();
  });

  it('renders imported OpenRouter Gemini with every served engine enabled and no interface menu', () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'openrouter')!;
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const id = 'google/gemini-3.8-flash';
    const source = { ...buildUserProvider({ id: 'openrouter-test', name: 'OpenRouter', runtimes: Object.fromEntries(
      agents.map(agent => [agent, { ...preset.runtimes[agent]!, catalogPresetId: preset.id, models: [{ id, name: 'Gemini' }] }]),
    ) }, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry }), connected: true } as ProviderView;
    const byAgent = Object.fromEntries(agents.map(agent => [agent, source.models[agent]![0]]));
    render(<ModelAdvancedDrawer provider={source} row={{ id, name: 'Gemini', avail: [...agents], byAgent }} open
      onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    for (const [agent, api] of [['Claude Code', 'Messages'], ['Codex', 'Responses'], ['Pi', 'Chat Completions']]) {
      const toggle = screen.getByRole('switch', { name: `Gemini · ${agent}` });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(toggle.hasAttribute('data-compatibility')).toBe(false);
      expect(document.getElementById(toggle.getAttribute('aria-describedby')!)?.textContent).toBe(api);
    }
    expect(screen.getByText('Messages · Responses · Chat Completions')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /settings\.providers\.custom\.fields\.wireProtocol/ })).toBeNull();
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('1048576');
  });

  it('shows exact tokens without rewriting the catalog value on untouched blur', () => {
    draw({ ...model, contextWindow: 1_048_576, contextWindowMax: 1_048_576 });
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('1048576');
    expect(
      screen.getByText('settings.providers.models.advanced.contextLimitRoute 1,048,576'),
    ).toBeTruthy();
    fireEvent.focus(input);
    fireEvent.blur(input);
    expect(mocks.setLimit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '1000K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenCalledWith(1_000_000);
  });

  it('lists Cindy AI Gemini interfaces without compatibility labels and gives Pi the recommendation', () => {
    const primary = {
      ...model,
      id: 'google/gemini-future',
      name: 'Gemini',
      nativeApi: 'google-generative-ai' as const,
    };
    const byAgent = {
      'claude-code': primary,
      codex: primary,
      pi: { ...primary, piApi: 'google-generative-ai' as const },
    };
    const agents = ['claude-code', 'codex', 'pi'] as const;
    render(
      <ModelAdvancedDrawer
        provider={{
          ...provider,
          id: 'xd',
          agents: [...agents],
          models: Object.fromEntries(agents.map((agent) => [agent, [byAgent[agent]]])),
          routing: {
            'claude-code': { wireProtocol: 'anthropic-messages' },
            codex: { wireProtocol: 'openai-responses' },
          } as ProviderView['routing'],
        }}
        row={{ id: primary.id, name: primary.name, avail: [...agents], byAgent }}
        open
        onOpenChange={vi.fn()}
        pricePresentationOf={() => null}
        onDisable={vi.fn()}
        disabled={false}
        paymentRequired={false}
      />,
    );
    expect(
      screen.getByText('newChat.modelSelector.unified.recommended').parentElement?.textContent,
    ).toContain('Pi');
    // The gateway serves each engine's own interface; that is not Cindy's local conversion.
    for (const agent of agents) {
      expect(screen.getByRole('switch', { name: `Gemini · ${AGENT_NAMES[agent]}` }).hasAttribute('data-compatibility')).toBe(false);
    }
    expect(screen.getByText('Messages · Responses · Google Gemini')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.providers.models.advanced.protocol.compatibility' })).toBeNull();
    expect(setModelVisibility).not.toHaveBeenCalled();
  });

  it('labels only the engine Cindy converts locally and explains it on demand', async () => {
    const source = { ...buildUserProvider({ id: 'chat-only', name: 'Chat Only', runtimes: {
      'claude-code': { baseUrl: 'https://supplier.example/v1', wireProtocol: 'openai-chat', models: [{ id: 'chat-model', name: 'Chat Model' }] },
      pi: { baseUrl: 'https://supplier.example/v1', wireProtocol: 'openai-chat', models: [{ id: 'chat-model', name: 'Chat Model' }] },
    } }), connected: true } as ProviderView;
    const byAgent = { 'claude-code': source.models['claude-code']![0], pi: source.models.pi![0] };
    render(<ModelAdvancedDrawer provider={source} row={{ id: 'chat-model', name: 'Chat Model', avail: ['claude-code', 'pi'], byAgent }} open
      onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    const claude = screen.getByRole('switch', { name: 'Chat Model · Claude Code' });
    expect(claude.getAttribute('data-compatibility')).toBe('true');
    expect(document.getElementById(claude.getAttribute('aria-describedby')!)?.textContent).toContain('protocol.compatibility');
    expect(screen.getByRole('switch', { name: 'Chat Model · Pi' }).hasAttribute('data-compatibility')).toBe(false);
    const notices = screen.getAllByRole('button', { name: 'settings.providers.models.advanced.protocol.compatibility' });
    expect(notices).toHaveLength(1);
    fireEvent.click(notices[0]!);
    expect((await screen.findByRole('tooltip')).textContent).toContain('protocol.compatibilityHint');
  });

  it('preserves an existing precise override, warns above the exact maximum, and resets without rounding writes', () => {
    mocks.limit = 1_048_900;
    draw({ ...model, contextWindow: 1_048_576, contextWindowMax: 1_048_576 });
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('1048900');
    expect(
      screen.getByText('settings.providers.models.advanced.contextLimitOverWindow'),
    ).toBeTruthy();
    fireEvent.blur(input);
    expect(mocks.setLimit).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.providers.models.advanced.restoreDefault' }),
    );
    expect(mocks.reset).toHaveBeenCalledOnce();
    expect(mocks.setLimit).not.toHaveBeenCalled();
  });

  it('shows facts beside controls without disclosure and keeps related window values together', () => {
    draw();
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('details')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'GPT-6' }));
    const input = screen.getByRole('textbox');
    const controlsColumn = input.closest('section')!.parentElement!;
    expect(controlsColumn.textContent).toContain(
      'settings.providers.models.advanced.contextWindow',
    );
    expect(screen.getByText('settings.providers.models.advanced.imageInput')).toBeTruthy();
    expect(screen.getByText('settings.providers.models.advanced.modelId')).toBeTruthy();
    const scrollArea = input.closest('.overflow-y-auto')!;
    expect(
      scrollArea.contains(
        screen.getByRole('button', { name: 'settings.providers.models.disableModel' }),
      ),
    ).toBe(false);
    const close = screen.getByRole('button', { name: 'settings.providers.models.advanced.close' });
    fireEvent.focus(close);
    expect(close.getAttribute('aria-describedby')).toBeNull();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it.each([
    ['anthropic-claude/claude-opus-4-8', ['claude-code', 'codex', 'pi'], 'Claude Code'],
    ['new-vendor/gpt-9', ['claude-code', 'codex', 'pi'], 'Codex'],
    ['new-labs/next-model', ['pi'], 'Pi'],
  ] as const)('uses the shared recommendation for %s', (id, agents, expected) => {
    const primary = { ...model, id, name: id };
    const models = Object.fromEntries(agents.map((agent) => [agent, [primary]]));
    render(
      <ModelAdvancedDrawer
        provider={{ ...provider, id: 'xd', agents: [...agents], models }}
        row={{
          id,
          name: id,
          avail: [...agents],
          byAgent: Object.fromEntries(agents.map((agent) => [agent, primary])),
        }}
        open
        onOpenChange={vi.fn()}
        pricePresentationOf={() => null}
        onDisable={vi.fn()}
        disabled={false}
        paymentRequired={false}
      />,
    );
    const marker = screen.getByText('newChat.modelSelector.unified.recommended');
    expect(marker.parentElement?.textContent).toContain(expected);
  });

  it('refreshes defaults and controls in an open drawer when the catalog changes', () => {
    const { rerender } = draw();
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('272000');
    rerender(
      drawer({ ...model, contextWindow: 700_000, efforts: ['high', 'max'], defaultEffort: 'max' }),
    );
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('700000');
    expect(screen.queryByRole('radio', { name: 'effortLevels.low' })).toBeNull();
    expect(
      screen.getByRole('radio', { name: 'effortLevels.max' }).getAttribute('aria-checked'),
    ).toBe('true');
  });

  it('removes stale engine windows after saving a shared budget and restores them on reset', () => {
    const unverified = { ...model, contextWindow: 200_000, contextWindowVerified: false };
    const { rerender } = draw(unverified);
    expect(screen.getAllByTitle('200K')).toHaveLength(2);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '700K' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenLastCalledWith(700_000);

    // Reflect the committed hook result, including reopening with an existing override.
    mocks.limit = 700_000;
    rerender(drawer(unverified));
    expect((input as HTMLInputElement).value).toBe('700000');
    expect(screen.queryByTitle('200K')).toBeNull();
    cleanup();
    const reopened = draw(unverified);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('700000');
    expect(screen.queryByTitle('200K')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.advanced.restoreDefault' }));
    expect(mocks.reset).toHaveBeenCalledOnce();
    mocks.limit = null;
    reopened.rerender(drawer(unverified));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('200000');
    expect(screen.getAllByTitle('200K')).toHaveLength(2);
  });

  it.each([null, 700_000])('does not label an unknown route capacity as an engine difference (budget %s)', (limit) => {
    mocks.limit = limit;
    draw({ ...model, contextWindow: 200_000, contextWindowMax: 0, contextWindowVerified: false });
    expect(screen.queryByTitle('200K')).toBeNull();
  });

  it.each([undefined, 0])('preserves a verified secondary window when primary capacity is %s', (contextWindowMax) => {
    const primary = { ...model, contextWindow: 200_000, contextWindowMax, contextWindowVerified: false };
    const secondary = { ...model, contextWindow: 1_000_000, contextWindowMax: 1_000_000, contextWindowVerified: true };
    const source = { ...provider, id: 'custom-unknown-primary', source: 'user' } as ProviderView;
    const row = { id: model.id, name: model.name, avail: provider.agents,
      byAgent: { codex: primary, 'claude-code': secondary } };
    const view = () => <ModelAdvancedDrawer provider={source} row={row} open onOpenChange={vi.fn()}
      pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />;
    const { rerender } = render(view());
    expect(screen.queryByTitle('200K')).toBeNull();
    expect(screen.getByTitle('1M')).toBeTruthy();
    expect(screen.getByText('settings.providers.models.advanced.catalogMissing')).toBeTruthy();

    mocks.limit = 700_000;
    rerender(view());
    expect(screen.queryByTitle('1M')).toBeNull();
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('700000');
    mocks.limit = null;
    rerender(view());
    expect(screen.getByTitle('1M')).toBeTruthy();
  });

  it('preserves native per-engine window differences without a shared override', () => {
    const row = {
      id: model.id, name: model.name, avail: provider.agents,
      byAgent: { codex: { ...model, contextWindowMax: 1_000_000 },
        'claude-code': { ...model, contextWindow: 1_000_000 } },
    };
    render(<ModelAdvancedDrawer provider={provider} row={row} open onOpenChange={vi.fn()}
      pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    expect(screen.getByTitle('272K')).toBeTruthy();
    expect(screen.queryByTitle('1M')).toBeNull();
  });

  it('does not treat differing legacy overrides as a shared budget', () => {
    mocks.limit = 700_000;
    mocks.mixed = true;
    draw();
    expect(screen.getAllByTitle('272K')).toHaveLength(2);
    expect(screen.getByText('settings.providers.models.advanced.contextMixed')).toBeTruthy();
  });

  it('allows an intentional override above the maximum and rejects invalid input', () => {
    draw();
    const input = screen.getByRole('textbox', {
      name: 'settings.providers.models.advanced.contextLimitAria',
    });
    fireEvent.change(input, { target: { value: '1200K' } });
    expect(
      screen.getByText('settings.providers.models.advanced.contextLimitOverWindow'),
    ).toBeTruthy();
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenLastCalledWith(1_200_000);
    fireEvent.change(input, { target: { value: '-1' } });
    fireEvent.blur(input);
    expect(mocks.setLimit).toHaveBeenCalledTimes(1);
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });

  it('keeps the saved primary effort when another harness has a different default', () => {
    vi.mocked(getProviderModelEffort).mockImplementation((agent) => agent === 'codex' ? 'max' : undefined);
    draw({ ...model, efforts: ['low', 'high', 'max'], defaultEffort: 'low' }, 'low');

    expect(screen.getByRole('radio', { name: 'effortLevels.max' }).getAttribute('aria-checked'))
      .toBe('true');
  });

  it('retains a mixed saved selection without showing per-engine default labels', () => {
    draw(model, 'low');
    expect(screen.getByText('settings.providers.models.advanced.effortMixed')).toBeTruthy();
    expect(
      screen.queryByText(/settings.providers.models.advanced.engineDefaultEffort/),
    ).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'effortLevels.high' }));
    expect(setProviderModelEffort).toHaveBeenCalledWith('codex', 'openai', 'gpt-6', 'high');
    expect(setProviderModelEffort).toHaveBeenCalledWith('claude-code', 'openai', 'chatgpt/gpt-6', 'high');
  });

  it('shows one selected depth when another harness needs a supported-level mapping', () => {
    render(drawer(model, 'low', ['low']));
    expect(screen.queryByText('settings.providers.models.advanced.effortMixed')).toBeNull();
    expect(screen.getByRole('radio', { name: 'effortLevels.high' }).getAttribute('aria-checked'))
      .toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'effortLevels.high' }));
    expect(setProviderModelEffort).toHaveBeenCalledWith('codex', 'openai', 'gpt-6', 'high');
    expect(setProviderModelEffort).toHaveBeenCalledWith('claude-code', 'openai', 'chatgpt/gpt-6', 'low');
  });

  // The default option removes the override; it must remain selectable even when
  // an older explicit override already equals the current catalog value.
  it.each([true, false])('offers only two image-input choices with catalog default %s', async (catalogDefault) => {
    mocks.imageValue = !catalogDefault;
    draw({ ...model, supportsImageInput: !catalogDefault, imageInputDefault: { supportsImageInput: catalogDefault } });
    const trigger = screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' });
    expect(trigger.textContent).toBe(`settings.providers.models.advanced.${catalogDefault ? 'unsupported' : 'supported'}`);
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const items = await screen.findAllByRole('option');
    expect(items).toHaveLength(2);
    const defaultLabel = `settings.providers.models.advanced.imageInputDefault settings.providers.models.advanced.${catalogDefault ? 'supported' : 'unsupported'}`;
    const defaultItem = screen.getByRole('option', { name: defaultLabel });
    expect(defaultItem.getAttribute('aria-selected')).toBe('false');
    fireEvent.click(defaultItem);
    expect(mocks.imageSet).toHaveBeenLastCalledWith(null);
  });

  it.each([true, false])('saves the non-default image-input choice when the catalog says %s', async (catalogDefault) => {
    draw({ ...model, supportsImageInput: catalogDefault });
    const trigger = screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' });
    expect(trigger.textContent).toBe(`settings.providers.models.advanced.imageInputDefault settings.providers.models.advanced.${catalogDefault ? 'supported' : 'unsupported'}`);
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const name = `settings.providers.models.advanced.${catalogDefault ? 'unsupported' : 'supported'}`;
    fireEvent.click(await screen.findByRole('option', { name }));
    expect(mocks.imageSet).toHaveBeenLastCalledWith(!catalogDefault);
  });

  it.each([null, true, false])('leaves both image-input options without a default for an undeclared model with override %s', async (override) => {
    mocks.imageValue = override;
    draw({ ...model, id: 'private-undeclared-model', modalities: undefined,
      supportsImageInput: override ?? undefined,
      imageInputDefault: override === null ? undefined : {} });
    const trigger = screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' });
    expect(trigger.textContent).toBe(`settings.providers.models.advanced.${override === null ? 'undeclared' : override ? 'supported' : 'unsupported'}`);
    for (const supported of [true, false]) {
      fireEvent.keyDown(trigger, { key: 'ArrowDown' });
      await screen.findByRole('listbox');
      const items = enabledOptions();
      expect(items.map(item => item.textContent)).toEqual([
        'settings.providers.models.advanced.supported',
        'settings.providers.models.advanced.unsupported',
      ]);
      fireEvent.click(items[supported ? 0 : 1]);
      // Re-choosing the saved explicit value is a no-op for a Select.
      if (override !== supported) expect(mocks.imageSet).toHaveBeenLastCalledWith(supported);
    }
    expect(mocks.imageSet).not.toHaveBeenCalledWith(null);
  });

  it('clears an older explicit override that already matches the catalog default', async () => {
    mocks.imageValue = true;
    draw({ ...model, supportsImageInput: true, imageInputDefault: { supportsImageInput: true } });
    // The older explicit value shows as the current row, so the default stays selectable.
    expect(screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' }).textContent).toBe('settings.providers.models.advanced.supported');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' }), { key: 'ArrowDown' });
    const item = await screen.findByRole('option', { name: 'settings.providers.models.advanced.imageInputDefault settings.providers.models.advanced.supported' });
    expect(item.getAttribute('aria-selected')).toBe('false');
    fireEvent.click(item);
    expect(mocks.imageSet).toHaveBeenCalledWith(null);
  });

  it('uses provider-declared image capability ahead of family-name heuristics', () => {
    draw({ ...model, id: 'deepseek-v4', name: 'DeepSeek', supportsImageInput: true });
    expect(screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' }).textContent).toBe('settings.providers.models.advanced.imageInputDefault settings.providers.models.advanced.supported');
    expect(screen.getByText('settings.providers.models.advanced.inputModalities')).toBeTruthy();
  });

  it.each([true, false])('keeps the loaded image capability %s when the override read fails', (supported) => {
    mocks.imageError = true;
    draw({ ...model, supportsImageInput: supported, imageInputDefault: { supportsImageInput: !supported } });
    expect(screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' }).textContent)
      .toBe(`settings.providers.models.advanced.${supported ? 'supported' : 'unsupported'}`);
    expect(screen.getByRole('alert').textContent).toBe('settings.providers.custom.toast.saveFailed');
  });
});


it('shows closed Gateway tiers disabled and re-enables them on catalog refresh', () => {
  const restricted: CatalogModel = {
    ...model, efforts: ['high'], defaultEffort: 'high', displayEfforts: ['low', 'high', 'max'],
  };
  const view = render(drawer(restricted));
  const low = screen.getByRole('radio', { name: 'effortLevels.low' }) as HTMLButtonElement;
  expect(low.disabled).toBe(true);
  fireEvent.click(low);
  expect(setProviderModelEffort).not.toHaveBeenCalled();
  view.rerender(drawer({ ...restricted, efforts: ['low', 'high'] }));
  const enabledLow = screen.getByRole('radio', { name: 'effortLevels.low' }) as HTMLButtonElement;
  expect(enabledLow.disabled).toBe(false);
  fireEvent.click(enabledLow);
  expect(setProviderModelEffort).toHaveBeenCalledWith('codex', 'openai', model.id, 'low');
  expect((screen.getByRole('radio', { name: 'effortLevels.max' }) as HTMLButtonElement).disabled).toBe(true);
});

it('keeps the tier row visible when Gateway closes every tier', () => {
  draw({ ...model, efforts: [], defaultEffort: null, displayEfforts: ['low', 'high'] });
  for (const effort of ['low', 'high']) {
    const button = screen.getByRole('radio', { name: `effortLevels.${effort}` }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-checked')).toBe('false');
  }
});


it('describes an absent Harness route as unconfigured rather than unsupported', () => {
  render(<ModelAdvancedDrawer provider={{ ...provider, agents: ['codex', 'claude-code', 'pi'] }}
    row={{ id: model.id, name: model.name, avail: ['codex'], byAgent: { codex: model } }}
    open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()}
    disabled={false} paymentRequired={false} />);
  expect(screen.getByRole('button', { name: 'Pi · settings.providers.models.advanced.engineNotConfigured' })).toBeTruthy();
  expect(screen.queryByLabelText(/engineUnsupported/)).toBeNull();
});

it('limits context and effort reads, writes and resets to the chat runtime', () => {
  vi.mocked(getProviderModelEffort).mockImplementation((agent) => agent === 'codex' ? 'high' : 'low');
  const mixedProvider = { ...provider, id: 'private', source: 'user' as const };
  const row = {
    id: 'shared', name: 'Shared', avail: ['claude-code', 'codex'] as const,
    byAgent: {
      'claude-code': { ...model, id: 'shared', mode: 'image_generation', efforts: ['low'] as typeof model.efforts },
      codex: { ...model, id: 'shared', mode: 'chat' },
    },
  };
  render(<ModelAdvancedDrawer provider={mixedProvider} row={{ ...row, avail: [...row.avail] }} open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
  expect(mocks.target).toHaveBeenLastCalledWith(expect.objectContaining({ agent: 'codex', relatedTargets: [] }));
  expect(screen.queryByText('settings.providers.models.advanced.effortMixed')).toBeNull();
  expect(vi.mocked(getProviderModelEffort).mock.calls.every(([agent]) => agent === 'codex')).toBe(true);
  fireEvent.click(screen.getByRole('radio', { name: 'effortLevels.low' }));
  expect(setProviderModelEffort).toHaveBeenCalledExactlyOnceWith('codex', 'private', 'shared', 'low');
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.models.advanced.restoreDefault' }));
  expect(clearProviderModelEffort).toHaveBeenCalledExactlyOnceWith('codex', 'private', 'shared');
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '128K' } });
  fireEvent.blur(input);
  expect(mocks.setLimit).toHaveBeenCalledWith(128_000);
  expect(mocks.target).toHaveBeenLastCalledWith(expect.objectContaining({ agent: 'codex', relatedTargets: [] }));
});
it('keeps enterprise reference prices read-only in the model drawer', () => {
  render(
    drawer(model, model.defaultEffort, model.efforts, {
      ...provider,
      id: 'byok-example',
      source: 'organization',
    }),
  );
  expect(screen.queryByTestId('inline-pricing')).toBeNull();
  expect(screen.queryByRole('button', { name: 'settings.providers.models.priceOverride.menu' })).toBeNull();
});

// Component contract (unit): the real drawer names the charge, independently of its token unit.
// Existing cases only name directions; one image quote and mixed/uncategorized variants cover fallback.
it.each([
  { components: ['image'], label: 'newChat.modelSelector.displayPricing.roles.image.output', prefixes: [] },
  { components: ['image', 'image'], label: 'newChat.modelSelector.displayPricing.roles.image.output', prefixes: [] },
  { components: [undefined], label: 'settings.providers.models.advanced.price.output', prefixes: [] },
  { components: ['future_kind'], label: 'settings.providers.models.advanced.price.output', prefixes: [] },
  { components: ['text', 'image'], label: 'settings.providers.models.advanced.price.output', prefixes: ['text', 'image'] },
  { components: ['image', undefined], label: 'settings.providers.models.advanced.price.output', prefixes: ['image'] },
])('labels primary quotes without inferring a category: $components', ({ components, label, prefixes }) => {
  draw({ ...model, currency: 'CNY', displayPricing: {
    items: [{ label: 'Custom fee', price: 1, unit: 'request', quantity: 1 }],
    summary: { output: components.map((component, index) => ({
      price: 840 + index, unit: 'token', quantity: 1000000, tier: index === 0 ? 'HD' : '4K', component,
    })) },
  } });
  const row = screen.getByText(label).parentElement!;
  expect(row.textContent).toContain('¥840');
  expect(row.textContent).toContain('HD');
  expect(row.textContent).not.toContain('future_kind');
  for (const component of ['text', 'image', 'audio', 'video']) {
    const prefix = `newChat.modelSelector.displayPricing.components.${component}`;
    expect(row.textContent?.includes(prefix)).toBe(prefixes.includes(component));
  }
});

// Unit contract: drawer summary must show translated roles while retaining supplier conditions below.
// Previous drawer tests had no displayPricing; one input quote previously showed only the English table.
it.each([{ hasSummary: true, withNotes: true }, { hasSummary: true, withNotes: false }, { hasSummary: false, withNotes: false }])('keeps supplementary items when they do not match the summary: %j', ({ hasSummary, withNotes }) => {
  const quote = { price: 0.02, unit: 'image', quantity: 1 };
  const summary = { input: [quote, { price: 140, unit: 'character', quantity: 1000000 }],
    output: [{ ...quote, price: 6, maxPrice: 10, tier: '480P/720P' }],
    cacheRead: [quote], cacheWrite: [quote] };
  draw({ ...model, currency: 'CNY', costDiscount: 0.2, displayPricing: {
    items: [{ ...quote, label: 'Supplier-specific charge' }], ...(withNotes ? { notes: ['Provider billing condition'] } : {}),
    ...(hasSummary ? { summary } : {}),
  } });
  expect(screen.getByText('Supplier-specific charge')).toBeTruthy();
  if (withNotes) expect(screen.getByText('Provider billing condition')).toBeTruthy();
  if (!hasSummary) {
    expect(screen.queryByText('settings.providers.models.advanced.price.input')).toBeNull();
    return;
  }
  const input = screen.getByText('settings.providers.models.advanced.price.input').parentElement!;
  expect(input.textContent).toContain('¥0.016');
  expect(input.textContent).not.toContain(' · ');
  expect(input.textContent).toContain('¥112');
  expect(input.querySelector('s')?.textContent).toBe('¥0.02');
  const output = screen.getByText('settings.providers.models.advanced.price.output').parentElement!;
  expect(screen.getByText('480P/720P')).toBeTruthy();
  expect(output.textContent).toContain('¥4.8–¥8');
  expect(output.querySelector('s')?.textContent).toBe('¥6–¥10');
  expect(screen.getByText('settings.providers.models.advanced.price.cacheRead')).toBeTruthy();
  expect(screen.getByText('settings.providers.models.advanced.price.cacheCreate')).toBeTruthy();
  expect(output.compareDocumentPosition(screen.getByText('Supplier-specific charge')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

// Unit: a plain speech table used to repeat the primary quote; notes must still keep the table visible.
it.each([false, true])('omits only a fully redundant supplementary table (notes=%s)', withNotes => {
  const quote = { price: 140, unit: 'character', quantity: 1000000 };
  draw({ ...model, currency: 'CNY', displayPricing: {
    items: [{ ...quote, label: 'Text input' }], summary: { input: [quote] },
    ...(withNotes ? { notes: ['Provider billing condition'] } : {}),
  } });
  expect(screen.getByText('settings.providers.models.advanced.price.input').parentElement!.textContent).toContain('¥140');
  expect(screen.queryByText('Text input') !== null).toBe(withNotes);
  expect(screen.queryByText('Provider billing condition') !== null).toBe(withNotes);
});

// Unit regression: the real drawer hid the discount row for displayPricing models.
// Existing summary tests checked discounted amounts but not the separate discount row.
// Minimal failure: one video quote with costDiscount=0.4 and no token price presentation.
// Discount-order regression: the row must follow summary quotes and precede supplementary items.
it.each([
  { costDiscount: 0.4, pricing: 'summary', expected: '↓40%' },
  { costDiscount: 0.4, pricing: 'table', expected: '↓40%' },
  { costDiscount: 0.4, pricing: 'chat', expected: '↓40%' },
  { costDiscount: 1, pricing: 'summary', expected: '↓100%' },
  ...[undefined, 0, -0.1, 1.1, NaN].map(costDiscount => ({ costDiscount, pricing: 'summary', expected: null })),
])('shows a discount row only for valid model discounts: %j', ({ costDiscount, pricing, expected }) => {
  const quote = { price: 0.05, maxPrice: 0.2, unit: 'second', quantity: 1 };
  draw({ ...model, currency: 'CNY', costDiscount,
    ...(pricing === 'chat' ? {} : { displayPricing: {
      items: [{ label: 'Generated video', price: 0.05, unit: 'second', quantity: 1 }],
      ...(pricing === 'summary' ? { summary: { output: [quote] } } : {}),
    } }),
  });
  const label = screen.queryByText('settings.providers.models.advanced.discount');
  if (expected) {
    expect(label?.parentElement?.textContent).toContain(expected);
    if (pricing !== 'chat') {
      expect(label!.compareDocumentPosition(screen.getByText('Generated video')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    if (pricing === 'summary') {
      const outputRow = screen.getByText('settings.providers.models.advanced.price.output').parentElement!;
      expect(outputRow.nextElementSibling).toBe(label!.parentElement);
    }
  } else expect(label).toBeNull();
});

// Unit regression found during review: ordinary Gateway chat projections carry effective cost,
// not costDiscount. Direct-field cases above cannot cover the existing inferred-discount path.
it('retains the chat discount inferred from standard and effective prices', () => {
  const primary = { ...model, cost: { input: 1.2, output: 6 } };
  render(<ModelAdvancedDrawer
    provider={{ ...provider, id: 'xd' }}
    row={{ id: primary.id, name: primary.name, avail: ['codex'], byAgent: { codex: primary } }}
    open onOpenChange={vi.fn()} onDisable={vi.fn()} disabled={false} paymentRequired={false}
    pricePresentationOf={() => modelPricePresentation({
      providerId: 'xd', modelId: primary.id, source: 'gateway', approximate: false,
      currency: 'CNY', inputPerMtok: 2, outputPerMtok: 10,
    }, primary.cost)}
  />);
  expect(screen.getByText('settings.providers.models.advanced.discount').parentElement?.textContent).toContain('↓40%');
  const outputRow = screen.getByText('settings.providers.models.advanced.price.output').parentElement!;
  expect(outputRow.nextElementSibling).toBe(screen.getByText('settings.providers.models.advanced.discount').parentElement);
});

// Unit: real editor commits normalized tokens, preserving precision and rejecting fractional tokens.
it.each([['1000000', 1_000_000], ['1M', 1_000_000], ['1.5m', 1_500_000], ['100万', 1_000_000], ['100萬', 1_000_000], ['262144', 262_144], ['1.000001M', 1_000_001], ['262.144K', 262_144]])('accepts context %s as %s tokens', (value, tokens) => {
  draw();
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value } }); fireEvent.blur(input);
  expect(mocks.setLimit).toHaveBeenLastCalledWith(tokens);
});
// Review #7836: the bare-number rejection does not exercise unit precision.
// Unit tier: the real editor must show invalid input and never persist fractional tokens.
// Use the local-runtime 1K floor so the 1.0001K case cannot pass on the 100K guard alone.
it.each(['1.0001K', '1.0000001M', '1.00001万'])('rejects context %s that converts to fractional tokens', (value) => {
  render(drawer(model, model.defaultEffort, model.efforts, { ...provider, id: 'ollama', source: 'user' }));
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value } });
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByText('settings.providers.models.advanced.contextInvalid')).toBeTruthy();
  fireEvent.blur(input);
  expect(mocks.setLimit).not.toHaveBeenCalled();
});
it('does not label an unverified working default as the upstream capacity', () => {
  draw({ ...model, contextWindow: 200_000, contextWindowMax: undefined, contextWindowVerified: false });
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '1M' } });
  expect(screen.queryByText('settings.providers.models.advanced.contextLimitOverWindow')).toBeNull();
  expect(screen.getByText('settings.providers.models.advanced.catalogMissing')).toBeTruthy();
  fireEvent.blur(input);
  expect(mocks.setLimit).toHaveBeenLastCalledWith(1_000_000);
});

it.each([true, false].flatMap(supported => [false, true].map(mixed => ({ supported, mixed }))))(
  'uses an explicit common image choice $supported when engine defaults differ (mixed overrides: $mixed)', async ({ supported, mixed }) => {
  mocks.imageMixed = mixed;
  const first = { ...model, supportsImageInput: true, imageInputDefault: { supportsImageInput: true } };
  const second = { ...model, id: 'chatgpt/gpt-6', supportsImageInput: false, imageInputDefault: { supportsImageInput: false } };
  render(<ModelAdvancedDrawer provider={provider}
    row={{ id: model.id, name: model.name, avail: ['codex', 'claude-code'], byAgent: { codex: first, 'claude-code': second } }}
    open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
  const trigger = screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' });
  expect(trigger.textContent).toBe('settings.providers.models.advanced.imageInputMixed');
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  await screen.findByRole('listbox');
  const items = enabledOptions();
  expect(items).toHaveLength(2);
  expect(items.some(item => item.textContent?.includes('imageInputDefault'))).toBe(false);
  fireEvent.click(items[supported ? 0 : 1]);
  expect(mocks.imageSet).toHaveBeenLastCalledWith(supported);
  expect(mocks.imageSet).not.toHaveBeenCalledWith(null);
});

// A saved override and an inherited value can agree despite different provenance.
it.each([true, false].flatMap(supported => [false, true].map(firstOverridden => ({ supported, firstOverridden }))))(
  'shows effective capability $supported when mixed overrides agree (first overridden: $firstOverridden)', async ({ supported, firstOverridden }) => {
  mocks.imageMixed = true;
  // The IPC returns the first stored override even when the target values differ.
  mocks.imageValue = firstOverridden ? supported : null;
  const primary = { ...model, supportsImageInput: supported, imageInputDefault: { supportsImageInput: firstOverridden ? !supported : supported } };
  const other = { ...model, id: 'chatgpt/gpt-6', supportsImageInput: supported, imageInputDefault: { supportsImageInput: firstOverridden ? supported : !supported } };
  render(<ModelAdvancedDrawer provider={provider}
    row={{ id: model.id, name: model.name, avail: ['codex', 'claude-code'], byAgent: { codex: primary, 'claude-code': other } }}
    open onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
  const trigger = screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' });
  expect(trigger.textContent).toBe(`settings.providers.models.advanced.${supported ? 'supported' : 'unsupported'}`);
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  await screen.findByRole('listbox');
  const items = enabledOptions();
  expect(items).toHaveLength(2);
  expect(items.some(item => item.textContent?.includes('imageInputDefault'))).toBe(false);
  // Differing provenance is the current (disabled) row, so the agreeing value can still unify it.
  const selected = items[supported ? 0 : 1];
  expect(selected.getAttribute('aria-selected')).toBe('false');
  fireEvent.click(selected);
  expect(mocks.imageSet).toHaveBeenLastCalledWith(supported);
});

it.each([true, false, undefined].flatMap(supported => [false, true].map(readFailed => ({ supported, readFailed }))))(
  'uses chat default $supported independently of a same-ID Images connection (read failed: $readFailed)', async ({ supported, readFailed }) => {
  mocks.imageError = readFailed;
  const source = { ...buildUserProvider({ id: 'relay', name: 'Relay', auth: { method: 'apiKey' }, runtimes: {
    pi: { baseUrl: 'https://chat.example.invalid/v1', models: [{
      id: 'private-image', name: 'Image', supportsImageInput: supported,
    }] },
    codex: { baseUrl: 'https://images.example.invalid/v1', imageApi: 'openai-images', models: [{
      id: 'private-image', name: 'Image', mode: 'image_generation',
      modalities: { input: supported ? ['text'] : ['text', 'image'], output: ['image'] },
    }] },
  } }), connected: true } as ProviderView;
  render(<ModelAdvancedDrawer provider={source} row={{ id: 'private-image', name: 'Image', avail: ['pi', 'codex'],
    byAgent: { pi: source.models.pi![0], codex: source.models.codex![0] } }} open
    onOpenChange={vi.fn()} pricePresentationOf={() => null} onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
  const trigger = screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' });
  expect(trigger.textContent).toBe(supported === undefined ? 'settings.providers.models.advanced.undeclared'
    : `settings.providers.models.advanced.imageInputDefault settings.providers.models.advanced.${supported ? 'supported' : 'unsupported'}`);
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  await screen.findByRole('listbox');
  const items = enabledOptions();
  expect(items).toHaveLength(2);
  if (supported === undefined) {
    expect(items.every(item => !item.textContent?.includes('imageInputDefault'))).toBe(true);
    fireEvent.click(screen.getByRole('option', { name: 'settings.providers.models.advanced.supported' }));
    expect(mocks.imageSet).toHaveBeenLastCalledWith(true);
    return;
  }
  const defaultName = 'settings.providers.models.advanced.imageInputDefault settings.providers.models.advanced.' +
    (supported ? 'supported' : 'unsupported');
  // Without an override the default choice is already selected; choosing it again is a no-op.
  expect(screen.getByRole('option', { name: defaultName }).getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('option', { name: 'settings.providers.models.advanced.' +
    (supported ? 'unsupported' : 'supported') }));
  expect(mocks.imageSet).toHaveBeenLastCalledWith(!supported);
});

// Unit regression: bridge names must not make identical inferred defaults look mixed.
// Exercise the real drawer and its outgoing clear-override action for the union row.
it('uses the union row identity to infer an undeclared bridge image default', async () => {
  // An explicit override equal to the inferred default keeps the clear-override choice selectable.
  mocks.imageValue = true;
  const primary = { ...model, id: 'gpt-5.6-sol', modalities: undefined, supportsImageInput: undefined };
  draw(primary);
  const trigger = screen.getByRole('combobox', { name: 'settings.providers.models.advanced.imageInput' });
  expect(trigger.textContent).toBe('settings.providers.models.advanced.supported');
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  await screen.findByRole('listbox');
  expect(enabledOptions()).toHaveLength(2);
  fireEvent.click(screen.getByRole('option', { name: 'settings.providers.models.advanced.imageInputDefault settings.providers.models.advanced.supported' }));
  expect(mocks.imageSet).toHaveBeenCalledWith(null);
});

// UI entry regression: replace the old launcher while retaining the existing pricing body.
// Dialog API/payload behavior is exercised by ModelPriceOverrideDialog.test.tsx (unit).
it('replaces the API-price launcher with the existing form in inline mode', () => {
  draw();
  expect(screen.getByTestId('inline-pricing')).toBeTruthy();
  expect(mocks.priceProps).toHaveBeenLastCalledWith(expect.objectContaining({ presentation: 'inline' }));
  expect(screen.queryByRole('button', { name: 'settings.providers.models.priceOverride.menu' })).toBeNull();
});

// Real drawer + pricing form: Radix handles Escape in document capture before
// the form's bubbling key handler, including when Shift+Tab reaches Reset.
it('saves a dirty quote on Escape from Reset before allowing the drawer to close', async () => {
  mocks.realPricing = true;
  const user = userEvent.setup();
  const previous = window.electronAPI;
  const quote = { currency: 'USD' as const, inputPerMtok: 1, outputPerMtok: 4 };
  const view = { target: { providerId: provider.id, agent: 'codex' as const, modelId: model.id },
    editable: true, effective: quote, reference: quote, override: null, conflict: false,
    allowedCurrencies: ['USD' as const], registryUpdatedAt: null };
  let finishSave!: (next: unknown) => void;
  const save = vi.fn(() => new Promise(resolve => { finishSave = resolve; }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {
    getModelPriceOverride: vi.fn(async () => view), setModelPriceOverride: save,
    resetModelPriceOverride: vi.fn(),
  } } });
  const onOpenChange = vi.fn();
  try {
    render(<ModelAdvancedDrawer provider={provider}
      row={{ id: model.id, name: model.name, avail: ['codex'], byAgent: { codex: model } }}
      open onOpenChange={onOpenChange} pricePresentationOf={() => null}
      onDisable={vi.fn()} disabled={false} paymentRequired={false} />);
    const input = screen.getByLabelText('settings.providers.models.priceOverride.input') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await user.click(input);
    await user.clear(input);
    await user.type(input, '7');
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'settings.providers.models.priceOverride.resetShort' }));
    expect(save).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(view.target, {
      currency: 'USD', inputPerMtok: 7, outputPerMtok: 4, cacheReadPerMtok: null, cacheCreatePerMtok: null,
    }));
    expect(onOpenChange).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onOpenChange).not.toHaveBeenCalled();
    finishSave({ ...view, effective: { ...quote, inputPerMtok: 7 }, override: { ...quote, inputPerMtok: 7 } });
    await waitFor(() => expect(input.readOnly).toBe(false));
    expect(input.value).toBe('7');
    await user.keyboard('{Escape}');
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  } finally {
    cleanup();
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: previous });
  }
});

// Claude 1M models default to 400K working context while retaining 1M upstream capacity.
// Model details must explain the 400K default and expose one-click presets (400K default / 700K / 1M)
// where clicking the default preset clears the override instead of snapshotting 400_000.
describe('Claude 400K default context hint and quick presets', () => {
  const anthropicProvider = {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    connected: true,
    agents: ['claude-code', 'pi'],
    models: {},
  } as ProviderView;
  const claudeOpus: CatalogModel = {
    id: 'claude-opus-5-5',
    name: 'Opus 5.5',
    group: 'anthropic',
    contextWindow: 400_000,
    contextWindowMax: 1_000_000,
    contextWindowVerified: true,
    maxOutput: 128_000,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
  };
  const claudeHaiku: CatalogModel = {
    id: 'claude-haiku-4-5',
    name: 'Haiku 4.5',
    group: 'anthropic',
    contextWindow: 200_000,
    contextWindowVerified: true,
    maxOutput: 64_000,
    efforts: [],
    defaultEffort: null,
  };

  it('shows Claude 400K hint and one-click presets, setting 1M and resetting default without snapshotting', () => {
    const row = {
      id: claudeOpus.id,
      name: claudeOpus.name,
      avail: ['claude-code', 'pi'] as ('claude-code' | 'pi')[],
      byAgent: { 'claude-code': claudeOpus, pi: claudeOpus },
    };
    const view = render(
      <ModelAdvancedDrawer
        provider={anthropicProvider}
        row={row}
        open
        onOpenChange={vi.fn()}
        pricePresentationOf={() => null}
        onDisable={vi.fn()}
        disabled={false}
        paymentRequired={false}
      />,
    );
    expect(
      screen.getByRole('button', { name: 'settings.providers.models.advanced.contextLimitClaudeHint' }),
    ).toBeTruthy();

    const presetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-context-limit-preset]'));
    expect(presetButtons.map((btn) => btn.getAttribute('data-context-limit-preset'))).toEqual([
      '400000',
      '700000',
      '1000000',
    ]);
    expect(presetButtons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(presetButtons[2]?.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(presetButtons[2]!);
    expect(mocks.setLimit).toHaveBeenCalledWith(1_000_000);
    expect(mocks.reset).not.toHaveBeenCalled();

    mocks.limit = 1_000_000;
    view.rerender(
      <ModelAdvancedDrawer
        provider={anthropicProvider}
        row={row}
        open
        onOpenChange={vi.fn()}
        pricePresentationOf={() => null}
        onDisable={vi.fn()}
        disabled={false}
        paymentRequired={false}
      />,
    );
    const updatedButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-context-limit-preset]'));
    expect(updatedButtons[2]?.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(updatedButtons[0]!);
    expect(mocks.reset).toHaveBeenCalledTimes(1);
    expect(mocks.setLimit).toHaveBeenCalledTimes(1);
  });

  it('omits preset buttons and Claude 400K hint on 200K models', () => {
    render(
      <ModelAdvancedDrawer
        provider={anthropicProvider}
        row={{
          id: claudeHaiku.id,
          name: claudeHaiku.name,
          avail: ['claude-code'],
          byAgent: { 'claude-code': claudeHaiku },
        }}
        open
        onOpenChange={vi.fn()}
        pricePresentationOf={() => null}
        onDisable={vi.fn()}
        disabled={false}
        paymentRequired={false}
      />,
    );
    expect(
      screen.queryByRole('button', { name: 'settings.providers.models.advanced.contextLimitClaudeHint' }),
    ).toBeNull();
    expect(document.querySelector('[data-context-limit-presets]')).toBeNull();
  });
});

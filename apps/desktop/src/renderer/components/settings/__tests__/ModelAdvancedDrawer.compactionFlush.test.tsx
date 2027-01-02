// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PluginEngineView } from '../../../../shared/pluginEngines';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseModelsListResponse, providerPresetOAuth, providerPresetOAuthRuntimes, resolveModelMetadata } from '@cindy/model-providers';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';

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
import { ModelAdvancedDrawer } from '../ModelAdvancedDrawer';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useCloudProviderCatalog } from '@/features/cloud-settings/cloudProviderCatalog';
import { ModelSettingsSourceContext } from '../modelSettingsSource';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const writes = vi.fn<(model: string, pct: number | null) => void>();
const remoteWrites = vi.fn<(device: string, model: string, pct: number | null) => void>();
let rejectPct: number | null = null;
const slider = 'settings.providers.models.advanced.compaction.sliderAria';

function drawer(id: string, open: boolean, onOpenChange: (open: boolean) => void = vi.fn()) {
  const model: CatalogModel = {
    id, name: id, contextWindow: 272_000, contextWindowMax: 1_050_000, maxOutput: 128_000,
    efforts: ['low', 'high'], defaultEffort: 'high', modalities: { input: ['text'], output: ['text'] },
  };
  const provider = {
    id: 'openai', name: 'OpenAI', source: 'builtin', connected: true, agents: ['codex'], models: {},
  } as ProviderView;
  return (
    <ModelAdvancedDrawer
      provider={provider}
      row={{ id, name: id, avail: ['codex'], byAgent: { codex: model } }}
      open={open}
      onOpenChange={onOpenChange}
      pricePresentationOf={() => null}
      onDisable={vi.fn()}
      disabled={false}
      paymentRequired={false}
    />
  );
}

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const elapse = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const thumb = () => screen.getByRole('slider', { name: slider });

async function changeTwiceWithinDebounce() {
  fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
  await flush();
  await elapse(100);
  fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
  await flush();
  expect(writes.mock.calls).toEqual([['gpt-a', 89]]);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.useFakeTimers();
  writes.mockClear();
  remoteWrites.mockClear();
  rejectPct = null;
  setDataOwnerGeneration('owner-a', 1);
  const saved: Record<string, number> = {};
  const view = (model: string) => ({
    limit: null, isCustomized: false,
    compaction: { pct: saved[model] ?? (model === 'gpt-b' ? 70 : 90), isCustomized: model in saved },
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onAuthStateChange: vi.fn(() => () => {}),
      deviceLink: {
        invoke: async (device: string, _channel: string, [request]: [Record<string, any>]) => {
          if (request.op === 'list') {
            return {
              version: 1, ownerGeneration: 1, providers: [], providerOrder: [], shareActions: [],
              visibility: { status: 'ready', revision: 'r1', overrides: {} }, supportedOps: ['model-call'],
            };
          }
          if (request.call === 'compaction-set') {
            remoteWrites(device, request.target.modelId, request.value);
            saved[request.target.modelId] = request.value;
          }
          return { ok: true, value: view(request.target.modelId) };
        },
      },
      maker: {
        getModelContextLimit: async (target: { modelId: string }) => view(target.modelId),
        setModelCompaction: async (target: { modelId: string }, pct: number) => {
          writes(target.modelId, pct);
          if (pct === rejectPct) throw new Error('WRITE_FAILED');
          saved[target.modelId] = pct;
          return view(target.modelId);
        },
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'electronAPI');
});

function RemoteDevice({ deviceId }: { deviceId: string }) {
  const catalog = useCloudProviderCatalog({ deviceId, online: true, active: true });
  if (!catalog.source) return null;
  return (
    <ModelSettingsSourceContext.Provider value={catalog.source}>
      {drawer('gpt-a', true)}
    </ModelSettingsSourceContext.Provider>
  );
}

it.each([
  ['MODEL_CONTEXT_LIMIT_SMALLER_WINDOW', 'ipcError.MODEL_CONTEXT_LIMIT_SMALLER_WINDOW'],
  ['MODEL_CONTEXT_LIMIT_HIGH_USAGE', 'ipcError.MODEL_CONTEXT_LIMIT_HIGH_USAGE'],
  ['INTERNAL', 'settings.providers.models.advanced.contextWriteFailed'],
])('explains a rejected context edit (%s), restores the saved value and clears the warning on retry', async (code, key) => {
  const write = vi.fn()
    .mockRejectedValueOnce(new Error(`Error invoking remote method 'maker:model-context-limit:set': Error: [${code}] private detail`))
    .mockResolvedValueOnce({ limit: 128_000, isCustomized: true });
  Object.assign(window.electronAPI.maker, { setModelContextLimit: write });
  render(drawer('gpt-a', true));
  await flush();
  const input = screen.getByLabelText<HTMLInputElement>('settings.providers.models.advanced.contextLimitAria');
  const save = async () => {
    fireEvent.change(input, { target: { value: '128000' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
  };
  await save();
  expect(screen.getByText(key).getAttribute('role')).toBe('status');
  expect(screen.queryByText(/private detail/)).toBeNull();
  expect(input.value).toBe('272000');
  await save();
  expect(write).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(key)).toBeNull();
});

describe('model compaction threshold changed within the save debounce', () => {
  it('saves the last value when the drawer stays open', async () => {
    const view = render(drawer('gpt-a', true));
    await flush();
    await changeTwiceWithinDebounce();
    await elapse(300);
    view.rerender(drawer('gpt-a', false));
    await elapse(1000);
    expect(writes.mock.calls).toEqual([['gpt-a', 89], ['gpt-a', 88]]);
  });

  it('saves the last value when Escape closes the drawer', async () => {
    let open = true;
    const view = render(drawer('gpt-a', true, (next) => { open = next; }));
    await flush();
    await changeTwiceWithinDebounce();
    fireEvent.keyDown(thumb(), { key: 'Escape' });
    expect(open).toBe(false);
    view.rerender(drawer('gpt-a', false));
    await elapse(1000);
    expect(writes.mock.calls).toEqual([['gpt-a', 89], ['gpt-a', 88]]);
  });

  it('saves the last value to the old model when another model is selected', async () => {
    const view = render(drawer('gpt-a', true));
    await flush();
    await changeTwiceWithinDebounce();
    view.rerender(drawer('gpt-b', true));
    await elapse(1000);
    expect(thumb().getAttribute('aria-valuenow')).toBe('70');
    expect(writes.mock.calls).toEqual([['gpt-a', 89], ['gpt-a', 88]]);
  });

  it('saves to the device the value was changed on when the settings page moves to another device', async () => {
    const view = render(<RemoteDevice key="device-a" deviceId="device-a" />);
    await flush();
    await flush();
    fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
    await flush();
    await elapse(100);
    fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
    await flush();
    expect(remoteWrites.mock.calls).toEqual([['device-a', 'gpt-a', 89]]);
    view.rerender(<RemoteDevice key="device-b" deviceId="device-b" />);
    await elapse(1000);
    expect(remoteWrites.mock.calls).toEqual([['device-a', 'gpt-a', 89], ['device-a', 'gpt-a', 88]]);
    expect(writes).not.toHaveBeenCalled();
  });

  it('does not write again when the pending value is the one already saved', async () => {
    const view = render(drawer('gpt-a', true));
    await flush();
    await changeTwiceWithinDebounce();
    fireEvent.keyDown(thumb(), { key: 'ArrowRight' });
    await flush();
    view.rerender(drawer('gpt-a', false));
    await elapse(1000);
    expect(writes.mock.calls).toEqual([['gpt-a', 89]]);
  });

  it('keeps the stored value when the save on close fails, like any failed save', async () => {
    const view = render(drawer('gpt-a', true));
    await flush();
    await changeTwiceWithinDebounce();
    rejectPct = 88;
    view.rerender(drawer('gpt-a', false));
    await elapse(1000);
    expect(writes.mock.calls).toEqual([['gpt-a', 89], ['gpt-a', 88]]);
    view.rerender(drawer('gpt-a', true));
    await flush();
    expect(thumb().getAttribute('aria-valuenow')).toBe('89');
    expect(screen.queryByText('settings.providers.models.advanced.contextWriteFailed')).toBeNull();
  });

  it('never writes the pending value after the account changes', async () => {
    const view = render(drawer('gpt-a', true));
    await flush();
    await changeTwiceWithinDebounce();
    act(() => setDataOwnerGeneration('owner-b', 2));
    view.rerender(drawer('gpt-a', false));
    await elapse(1000);
    expect(writes.mock.calls).toEqual([['gpt-a', 89]]);
  });

  it('flushes a return to the previous saved percentage when a completed write has not rendered yet', async () => {
    const view = render(drawer('gpt-a', true));
    await flush();
    fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
    await flush();
    await elapse(301);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const maker = window.electronAPI.maker;
    const save = maker.setModelCompaction;
    vi.spyOn(maker, 'setModelCompaction').mockImplementationOnce(async (...args) => {
      await blocked;
      return save(...args);
    });
    fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
    await flush();
    await elapse(50);
    fireEvent.keyDown(thumb(), { key: 'ArrowRight' });
    await flush();
    expect(thumb().getAttribute('aria-valuenow')).toBe('89');
    await act(async () => {
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes.mock.calls).toEqual([['gpt-a', 89], ['gpt-a', 88]]);
      view.rerender(drawer('gpt-a', false));
    });
    await elapse(500);
    expect(writes.mock.calls).toEqual([['gpt-a', 89], ['gpt-a', 88], ['gpt-a', 89]]);
  });

  it('writes an explicit percentage equal to the previous implicit default', async () => {
    const view = render(drawer('gpt-a', true));
    await flush();
    fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
    await flush();
    await elapse(50);
    fireEvent.keyDown(thumb(), { key: 'ArrowRight' });
    await flush();
    view.unmount();
    expect(writes.mock.calls).toEqual([['gpt-a', 89], ['gpt-a', 90]]);
  });

  it('writes the same percentage again on close when the earlier save of it failed', async () => {
    const view = render(drawer('gpt-a', true));
    await flush();
    rejectPct = 89;
    fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
    await flush();
    await elapse(50);
    expect(thumb().getAttribute('aria-valuenow')).toBe('90');
    rejectPct = null;
    fireEvent.keyDown(thumb(), { key: 'ArrowLeft' });
    await flush();
    view.rerender(drawer('gpt-a', false));
    await elapse(1000);
    expect(writes.mock.calls).toEqual([['gpt-a', 89], ['gpt-a', 89]]);
  });
});

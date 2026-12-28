// @vitest-environment jsdom

import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CatalogModel, ProviderView } from '@cindy/model-providers';

import type { ModelPriceOverrideView } from '../../../../shared/modelPriceOverride';
import { toast } from '@/lib/toast';
import { ModelPriceOverrideDialog } from '../ModelPriceOverrideDialog';
import type { UnionModelRow } from '../UnifiedModelList';

import zhCN from '@/i18n/locales/zh-CN/common.json';

function translate(key: string, options?: Record<string, unknown>): string {
  let node: unknown = zhCN;
  for (const part of key.split('.')) node = (node as Record<string, unknown> | undefined)?.[part];
  if (typeof node !== 'string') return key;
  return node.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''));
}
const i18n = { language: 'zh-CN' };
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate, i18n }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const BOTH = '请输入有效且不小于 0 的输入、输出价格';
const only = (fields: string) => `${fields}：请填写有效且不小于 0 的价格`;
const provider = { id: 'synthetic-provider', name: 'Synthetic', connected: true } as unknown as ProviderView;
const model = { id: 'synthetic-model', name: 'synthetic-model', contextWindow: 128_000, efforts: [], defaultEffort: null } as CatalogModel;
const row: UnionModelRow = { id: model.id, name: model.name, byAgent: { codex: model }, avail: ['codex'] };
const quote = { providerId: provider.id, modelId: model.id, currency: 'USD' as const, source: 'provider-reference' as const, approximate: false, inputPerMtok: 1, outputPerMtok: 4 };
const view = (priced: boolean): ModelPriceOverrideView => ({
  target: { providerId: provider.id, agent: 'codex', modelId: model.id }, editable: true,
  reference: priced ? quote : null, effective: priced ? quote : null, override: null, conflict: false, registryUpdatedAt: null, allowedCurrencies: ['USD'],
});

const getModelPriceOverride = vi.fn();
const setModelPriceOverride = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  setModelPriceOverride.mockImplementation(async () => view(true));
  (window as unknown as { electronAPI: unknown }).electronAPI = { maker: { getModelPriceOverride, setModelPriceOverride, resetModelPriceOverride: vi.fn() } };
});

type Presentation = 'dialog' | 'inline';
async function open(presentation: Presentation, priced: boolean) {
  getModelPriceOverride.mockResolvedValue(view(priced));
  const result = render(<ModelPriceOverrideDialog provider={provider} row={row} open onOpenChange={vi.fn()} presentation={presentation} />);
  const names = { input: '输入', output: '输出', cacheRead: '缓存读取', cacheCreate: '缓存写入' };
  const field = (label: keyof typeof names) => result.getByLabelText(names[label], { exact: true }) as HTMLInputElement;
  await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalled());
  await waitFor(() => expect(field('input').value).toBe(priced ? '1' : ''));
  if (presentation === 'inline') await waitFor(() => expect(field('input').disabled).toBe(false));
  const submit = (from: keyof typeof names = 'input') => {
    if (presentation === 'inline') fireEvent.blur(field(from));
    else fireEvent.click(result.getByRole('button', { name: '保存' }));
  };
  return { field, submit };
}
const saved = () => setModelPriceOverride.mock.calls[0]?.[1] as { inputPerMtok: number; outputPerMtok: number } | undefined;
const errors = () => vi.mocked(toast.error).mock.calls.map(([message]) => message);

describe.each(['dialog', 'inline'] as const)('price validation message in %s presentation', (presentation) => {
  it('saves 0.8 for both prices without any validation message', async () => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: '0.8' } });
    fireEvent.change(field('output'), { target: { value: '0.8' } });
    submit('output');
    await waitFor(() => expect(saved()).toMatchObject({ inputPerMtok: 0.8, outputPerMtok: 0.8 }));
    expect(errors()).toEqual([]);
  });

  it.each([
    ['input', '输出'],
    ['output', '输入'],
  ] as const)('names the missing price when only %s is filled with 0.8', async (filled, missing) => {
    const { field, submit } = await open(presentation, false);
    fireEvent.change(field(filled), { target: { value: '0.8' } });
    submit(filled);
    await waitFor(() => expect(errors()).toEqual([only(missing)]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(field(filled).value).toBe(presentation === 'inline' ? '' : '0.8');
  });

  it.each([
    ['cacheRead', '缓存读取'],
    ['cacheCreate', '缓存写入'],
  ] as const)('names only %s when it is the single invalid price', async (cache, name) => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: '0.8' } });
    fireEvent.change(field(cache), { target: { value: '-1' } });
    submit(cache);
    await waitFor(() => expect(errors()).toEqual([only(name)]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(field('input').value).toBe(presentation === 'inline' ? '1' : '0.8');
  });

  it('keeps a comma decimal as typed and refuses to save it', async () => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('output'), { target: { value: '0,8' } });
    expect(field('output').value).toBe('0,8');
    submit('output');
    await waitFor(() => expect(errors()).toEqual(['输出：请用小数点填写价格，例如 0.8']));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(field('output').value).toBe(presentation === 'inline' ? '4' : '0,8');
  });

  it('keeps the original message when input and output are both invalid', async () => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: '' } });
    fireEvent.change(field('output'), { target: { value: '-1' } });
    submit('output');
    await waitFor(() => expect(errors()).toEqual([BOTH]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(field('output').value).toBe(presentation === 'inline' ? '4' : '-1');
  });

  it('lists every invalid price when the combination is not just input and output', async () => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('output'), { target: { value: '' } });
    fireEvent.change(field('cacheRead'), { target: { value: '-1' } });
    fireEvent.change(field('cacheCreate'), { target: { value: '-2' } });
    submit('cacheCreate');
    const fields = new Intl.ListFormat('zh-CN', { style: 'short', type: 'conjunction' }).format(['输出', '缓存读取', '缓存写入']);
    await waitFor(() => expect(errors()).toEqual([only(fields)]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });
});

describe('price validation message translations', () => {
  it('provides the per-field message with its placeholder in every locale', async () => {
    const bundles = import.meta.glob<{ default: { settings: { providers: { models: { priceOverride: Record<string, string> } } } } }>('../../../i18n/locales/*/common.json', { eager: true });
    const entries = Object.entries(bundles);
    expect(entries).toHaveLength(13);
    const messages = entries.map(([, bundle]) => bundle.default.settings.providers.models.priceOverride.invalidFields);
    for (const message of messages) expect(message).toContain('{{fields}}');
    expect(new Set(messages).size).toBe(13);
  });
});

// @vitest-environment jsdom

import { fireEvent, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
const point = (fields: string) => `${fields}：请用小数点填写价格，例如 0.8`;
const only = (fields: string) => `${fields}：请填写有效且不小于 0 的价格`;
const provider = { id: 'synthetic-provider', name: 'Synthetic', connected: true } as unknown as ProviderView;
const model = { id: 'synthetic-model', name: 'synthetic-model', contextWindow: 128_000, efforts: [], defaultEffort: null } as CatalogModel;
const row: UnionModelRow = { id: model.id, name: model.name, byAgent: { codex: model }, avail: ['codex'] };
const quote = { providerId: provider.id, modelId: model.id, currency: 'USD' as const, source: 'provider-reference' as const, approximate: false, inputPerMtok: 1, outputPerMtok: 4 };
const cached = { ...quote, cacheReadPerMtok: 0.25, cacheCreatePerMtok: 1.25 };
const view = (priced: boolean | 'cached'): ModelPriceOverrideView => ({
  target: { providerId: provider.id, agent: 'codex', modelId: model.id }, editable: true,
  reference: priced === 'cached' ? cached : priced ? quote : null, effective: priced === 'cached' ? cached : priced ? quote : null, override: null, conflict: false, registryUpdatedAt: null, allowedCurrencies: ['USD'],
});

const getModelPriceOverride = vi.fn();
const setModelPriceOverride = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  setModelPriceOverride.mockImplementation(async () => view(true));
  (window as unknown as { electronAPI: unknown }).electronAPI = { maker: { getModelPriceOverride, setModelPriceOverride, resetModelPriceOverride: vi.fn() } };
});

type Presentation = 'dialog' | 'inline';
async function open(presentation: Presentation, priced: boolean | 'cached') {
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

const ACCEPTED: Array<[string, number]> = [
  ['.8', 0.8], ['0.8', 0.8], ['8e-1', 0.8], ['1E3', 1000], ['12.5', 12.5], ['0', 0], ['0.0', 0], ['007.50', 7.5], [' 0.8 ', 0.8], ['\t2 ', 2],
  ['０.８', 0.8], ['０．８', 0.8], ['0．8', 0.8], ['１２．５', 12.5], ['８', 8], ['．５', 0.5], ['8.', 8], ['0.', 0], ['８．', 8],
  ['+2', 2], ['+0.8', 0.8], ['+8.', 8], ['+.5', 0.5], ['+1e3', 1000], ['+0', 0], ['-0', 0], ['-0.0', 0], ['-0.', 0], ['-.0', 0], ['-000', 0], ['-0e5', 0], ['-0E-400', 0], ['-０', 0], ['0e-400', 0], ['0.000e999', 0], ['5e-324', 5e-324],
];
const SEPARATOR = ['-0,0', '+0,8', '0,0', '0,8', '0，8', '1,234.5', '1.234,5', '1，234．5', '8,', ',8', '０,８', '-1,5', '1,000', '1, 5'];
const REJECTED = [
  '0。8', '1 000', '1_000', "1'000", '0x10', '0b1', 'Infinity', '-Infinity', 'NaN', 'abc', '.', '．', '－１', '＋1', '1e-400', '+1e-400', '-1e-400', '2e-324', '0.0000001e-320', '-0.0000001', '-1e-999', '-0x0', '0x0', '-0b0', '-Infinity0', '-Inf', 'Inf', '+Infinity', '--0', '+-0', '-+0', '++1', '+', '-', '-.', '+.', '- 0', '0-', '-0-', '-0e', '-e0', '８ｅ-1', '0｡8', '⁸', '八', '①', '0·8',
  '-1', '-0.5', '1e', 'e5', '1e+', '$1', '1$', '0.8.1', '1e400', '٠٫٨',
];

describe.each(['dialog', 'inline'] as const)('decimal guard in %s presentation', (presentation) => {
  it('renders plain decimal text fields that keep what was entered', async () => {
    const { field } = await open(presentation, true);
    for (const name of ['input', 'output', 'cacheRead', 'cacheCreate'] as const) {
      expect(field(name).type).toBe('text');
      expect(field(name).inputMode).toBe('decimal');
      expect(field(name).hasAttribute('min')).toBe(false);
      expect(field(name).hasAttribute('step')).toBe(false);
    }
  });

  it.each(ACCEPTED)('saves the non-negative decimal %j as %d', async (text, value) => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: text } });
    expect(field('input').value).toBe(text);
    submit();
    await waitFor(() => expect(saved()).toMatchObject({ inputPerMtok: value, outputPerMtok: 4 }));
    expect(Object.is(saved()?.inputPerMtok, value)).toBe(true);
    expect(errors()).toEqual([]);
  });

  it.each(REJECTED)('keeps %j as typed, rejects it and names only that field', async (text) => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: text } });
    expect(field('input').value).toBe(text);
    submit();
    await waitFor(() => expect(errors()).toEqual([only('输入')]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(field('input').value).toBe(presentation === 'inline' ? '1' : text);
    expect(field('output').value).toBe('4');
  });

  it.each(SEPARATOR)('keeps %j as typed and asks for a decimal point in that field', async (text) => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: text } });
    expect(field('input').value).toBe(text);
    submit();
    await waitFor(() => expect(errors()).toEqual([point('输入')]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(field('input').value).toBe(presentation === 'inline' ? '1' : text);
    expect(field('output').value).toBe('4');
  });

  it('asks for a decimal point in every comma field and reports other bad fields separately', async () => {
    const { field, submit } = await open(presentation, 'cached');
    fireEvent.change(field('input'), { target: { value: '0,8' } });
    fireEvent.change(field('output'), { target: { value: 'abc' } });
    fireEvent.change(field('cacheRead'), { target: { value: '0，2' } });
    fireEvent.change(field('cacheCreate'), { target: { value: '-1' } });
    submit('cacheCreate');
    await waitFor(() => expect(errors()).toEqual([point('输入和缓存读取'), only('输出和缓存写入')]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it('keeps the original message for input and output when only a cache field has a comma', async () => {
    const { field, submit } = await open(presentation, 'cached');
    fireEvent.change(field('input'), { target: { value: '' } });
    fireEvent.change(field('output'), { target: { value: '-1' } });
    fireEvent.change(field('cacheCreate'), { target: { value: '1,25' } });
    submit('cacheCreate');
    await waitFor(() => expect(errors()).toEqual([point('缓存写入'), BOTH]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it('saves full-width digits in a cache field as the same amount', async () => {
    const { field, submit } = await open(presentation, 'cached');
    fireEvent.change(field('cacheRead'), { target: { value: '０．５' } });
    expect(field('cacheRead').value).toBe('０．５');
    submit('cacheRead');
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledOnce());
    expect(setModelPriceOverride.mock.calls[0][1]).toMatchObject({ inputPerMtok: 1, outputPerMtok: 4, cacheReadPerMtok: 0.5, cacheCreatePerMtok: 1.25 });
    expect(errors()).toEqual([]);
  });

  it.each([
    ['digits then a letter', '9'.repeat(60000) + 'x'],
    ['digits then two points', '9'.repeat(60000) + '..'],
    ['zeros then a letter after a sign', '-' + '0'.repeat(60000) + 'x'],
    ['an exponent with a bad tail', '1e' + '9'.repeat(60000) + 'x'],
  ])('rejects very long text made of %s without stalling', async (_label, text) => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: text } });
    const started = performance.now();
    submit();
    await waitFor(() => expect(errors()).toEqual([only('输入')]));
    expect(performance.now() - started).toBeLessThan(500);
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it.each([
    ['zeros', '0'.repeat(60000), 0],
    ['signed zeros with a fraction', '-' + '0'.repeat(30000) + '.' + '0'.repeat(30000), 0],
    ['leading zeros before a price', '0'.repeat(60000) + '2.5', 2.5],
  ])('saves very long %s as the plain amount', async (_label, text, value) => {
    const { submit, field } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: text } });
    submit();
    await waitFor(() => expect(saved()).toMatchObject({ outputPerMtok: 4 }));
    expect(Object.is(saved()?.inputPerMtok, value)).toBe(true);
    expect(errors()).toEqual([]);
  });

  it('rejects digits too large to be a finite price', async () => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('input'), { target: { value: '9'.repeat(400) } });
    submit();
    await waitFor(() => expect(errors()).toEqual([only('输入')]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it('treats a blank required price as missing and a blank cache price as not charged', async () => {
    const first = await open(presentation, 'cached');
    fireEvent.change(first.field('cacheRead'), { target: { value: '   ' } });
    first.submit('cacheRead');
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledOnce());
    expect(setModelPriceOverride.mock.calls[0][1]).toMatchObject({ inputPerMtok: 1, outputPerMtok: 4, cacheReadPerMtok: null, cacheCreatePerMtok: 1.25 });
    expect(errors()).toEqual([]);
  });

  it('names the required price left as whitespace', async () => {
    const { field, submit } = await open(presentation, true);
    fireEvent.change(field('output'), { target: { value: '   ' } });
    submit('output');
    await waitFor(() => expect(errors()).toEqual([only('输出')]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it.each(['cacheRead', 'cacheCreate'] as const)('does not silently clear %s when its text is not a decimal', async (cache) => {
    const { field, submit } = await open(presentation, 'cached');
    fireEvent.change(field(cache), { target: { value: '0,8' } });
    expect(field(cache).value).toBe('0,8');
    submit(cache);
    await waitFor(() => expect(errors()).toEqual([point(cache === 'cacheRead' ? '缓存读取' : '缓存写入')]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(field(cache).value).toBe(presentation === 'inline' ? (cache === 'cacheRead' ? '0.25' : '1.25') : '0,8');
  });

  it('keeps pasted grouping as pasted and rejects it, while a padded decimal paste is saved', async () => {
    const user = userEvent.setup();
    const first = await open(presentation, true);
    await user.clear(first.field('output'));
    await user.click(first.field('output'));
    await user.paste('1,234.5');
    expect(first.field('output').value).toBe('1,234.5');
    first.submit('output');
    await waitFor(() => expect(errors()).toEqual([point('输出')]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it('saves a pasted decimal with surrounding whitespace', async () => {
    const user = userEvent.setup();
    const { field, submit } = await open(presentation, true);
    await user.clear(field('output'));
    await user.click(field('output'));
    await user.paste(' 2.5\n');
    submit('output');
    await waitFor(() => expect(saved()).toMatchObject({ inputPerMtok: 1, outputPerMtok: 2.5 }));
    expect(errors()).toEqual([]);
  });

  it('still reports input and output together and lists mixed fields', async () => {
    const { field, submit } = await open(presentation, 'cached');
    fireEvent.change(field('input'), { target: { value: '0x8' } });
    fireEvent.change(field('output'), { target: { value: '－１' } });
    submit('output');
    await waitFor(() => expect(errors()).toEqual([BOTH]));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });
});

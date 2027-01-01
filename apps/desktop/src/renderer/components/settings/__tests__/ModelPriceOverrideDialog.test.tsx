// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CatalogModel, ProviderView } from '@cindy/model-providers';

import { toast } from '@/lib/toast';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ModelPriceOverrideView } from '../../../../shared/modelPriceOverride';
import { ModelPriceOverrideDialog } from '../ModelPriceOverrideDialog';
import { ModelSettingsSourceContext, type ModelSettingsSource } from '../modelSettingsSource';
import type { UnionModelRow } from '../UnifiedModelList';

const translate = (key: string) => key;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const provider = {
  id: 'openrouter',
  name: 'OpenRouter',
  connected: true,
} as unknown as ProviderView;

function row(modelId: string): UnionModelRow {
  const model = {
    id: modelId,
    name: modelId,
    contextWindow: 128_000,
    efforts: [],
    defaultEffort: null,
  } as CatalogModel;
  return {
    id: modelId,
    name: modelId,
    byAgent: { codex: model },
    avail: ['codex'],
  };
}

function priceView(
  modelId: string,
  agent: 'claude-code' | 'codex' = 'codex',
  hasOverride = false,
): ModelPriceOverrideView {
  return {
    target: { providerId: 'openrouter', agent, modelId },
    editable: true,
    reference: {
      providerId: 'openrouter',
      modelId,
      currency: 'USD',
      source: 'provider-reference',
      approximate: false,
      inputPerMtok: 1,
      outputPerMtok: 4,
    },
    effective: {
      providerId: 'openrouter',
      modelId,
      currency: 'USD',
      source: 'provider-reference',
      approximate: false,
      inputPerMtok: 1,
      outputPerMtok: 4,
    },
    override: hasOverride ? { currency: 'USD', inputPerMtok: 2, outputPerMtok: 8 } : null,
    conflict: false,
    registryUpdatedAt: null,
    allowedCurrencies: ['USD'],
  };
}

describe('ModelPriceOverrideDialog', () => {
  const getModelPriceOverride = vi.fn();
  const setModelPriceOverride = vi.fn();
  const resetModelPriceOverride = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getModelPriceOverride.mockReset();
    setModelPriceOverride.mockReset();
    resetModelPriceOverride.mockReset();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        getModelPriceOverride,
        setModelPriceOverride,
        resetModelPriceOverride,
      },
    };
  });

  it('shows the original CNY tariff when only USD overrides are allowed', async () => {
    const model = 'mimo-v2.6-pro';
    const view = priceView(model);
    view.allowedCurrencies = ['USD'];
    view.effective = null;
    view.reference = { ...view.reference!, currency: 'CNY', inputPerMtok: 3, outputPerMtok: 6 };
    getModelPriceOverride.mockResolvedValue(view);
    render(<ModelPriceOverrideDialog provider={provider} row={row(model)} open
      presentation="inline" onOpenChange={vi.fn()} />);
    const input = screen.getByLabelText('settings.providers.models.priceOverride.input') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('3'));
    expect(input.readOnly).toBe(true);
    expect(screen.getByText('CNY')).toBeTruthy();
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it('clears and disables the stale form when loading a new target fails', async () => {
    getModelPriceOverride
      .mockResolvedValueOnce(priceView('model-a'))
      .mockRejectedValueOnce(new Error('catalog unavailable'));

    const { getByRole, rerender } = render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-a')}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const save = getByRole('button', {
      name: 'settings.providers.models.priceOverride.save',
    });
    await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
    expect(document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe('1');

    rerender(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-b')}
        open
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(save.hasAttribute('disabled')).toBe(true));
    expect(document.querySelector<HTMLInputElement>('input[inputmode="decimal"]')?.value).toBe('');

    fireEvent.click(save);
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it('uses pill geometry for the currency selector and price inputs', async () => {
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-a'));

    render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-a')}
        open
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledOnce());
    const controls = [screen.getByRole('combobox', { name: 'settings.providers.models.priceOverride.currency' }),
      ...Array.from(document.querySelectorAll('input[inputmode="decimal"]'))];
    expect(controls).toHaveLength(5);
    for (const control of controls) {
      expect(control.classList.contains('rounded-full')).toBe(true);
      expect(control.classList.contains('rounded-lg')).toBe(false);
    }
  });

  it('does not add an unregistered shadow to the runtime segmented control', async () => {
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-a'));
    const claudeModel = row('model-a').byAgent.codex!;
    const dualRuntimeRow: UnionModelRow = {
      ...row('model-a'),
      byAgent: { 'claude-code': claudeModel, codex: claudeModel },
      avail: ['claude-code', 'codex'],
    };

    const { getByRole } = render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={dualRuntimeRow}
        open
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledOnce());
    expect(getByRole('radio', { name: 'Claude Code' }).classList.contains('shadow-sm')).toBe(false);
    expect(getByRole('radio', { name: 'Codex' }).classList.contains('shadow-sm')).toBe(false);
  });

  it('prevents switching runtime while a reset response is pending', async () => {
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-a', 'claude-code', true));
    let finishReset: ((view: ModelPriceOverrideView) => void) | undefined;
    resetModelPriceOverride.mockReturnValueOnce(
      new Promise<ModelPriceOverrideView>((resolve) => {
        finishReset = resolve;
      }),
    );
    const claudeModel = row('model-a').byAgent.codex!;
    const dualRuntimeRow: UnionModelRow = {
      ...row('model-a'),
      byAgent: { 'claude-code': claudeModel, codex: claudeModel },
      avail: ['claude-code', 'codex'],
    };

    const { getByRole } = render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={dualRuntimeRow}
        open
        onOpenChange={vi.fn()}
      />,
    );

    const reset = await waitFor(() =>
      getByRole('button', { name: 'settings.providers.models.priceOverride.reset' }),
    );
    fireEvent.click(reset);
    await waitFor(() => expect(resetModelPriceOverride).toHaveBeenCalledOnce());

    const codex = getByRole('radio', { name: 'Codex' });
    expect(codex.hasAttribute('disabled')).toBe(true);
    fireEvent.click(codex);
    expect(getModelPriceOverride).toHaveBeenCalledOnce();

    finishReset?.(priceView('model-a', 'claude-code'));
    await waitFor(() => expect(codex.hasAttribute('disabled')).toBe(false));
  });

  it('moves initial focus to the primary price input', async () => {
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-a'));
    const { getByLabelText } = render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-a')}
        open
        onOpenChange={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        getByLabelText('settings.providers.models.priceOverride.input'),
      ),
    );
  });

  it('invalidates a pending save when the dialog instance unmounts', async () => {
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-a'));
    let finishSave: ((view: ModelPriceOverrideView) => void) | undefined;
    setModelPriceOverride.mockReturnValueOnce(
      new Promise<ModelPriceOverrideView>((resolve) => {
        finishSave = resolve;
      }),
    );
    const onOpenChangeA = vi.fn();
    const first = render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-a')}
        open
        onOpenChange={onOpenChangeA}
      />,
    );
    const save = first.getByRole('button', {
      name: 'settings.providers.models.priceOverride.save',
    });
    await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledOnce());

    first.unmount();
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-b'));
    const second = render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-b')}
        open
        onOpenChange={vi.fn()}
      />,
    );
    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledTimes(2));

    finishSave?.(priceView('model-a', 'codex', true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onOpenChangeA).not.toHaveBeenCalled();
    expect(
      (second.getByLabelText('settings.providers.models.priceOverride.input') as HTMLInputElement)
        .value,
    ).toBe('1');
  });

  it('discards a late save response after the dialog is closed and reopened', async () => {
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-a'));
    let finishSave: ((view: ModelPriceOverrideView) => void) | undefined;
    setModelPriceOverride.mockReturnValueOnce(
      new Promise<ModelPriceOverrideView>((resolve) => {
        finishSave = resolve;
      }),
    );
    const onOpenChange = vi.fn();
    const { getByRole, getByLabelText, rerender } = render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-a')}
        open
        onOpenChange={onOpenChange}
      />,
    );
    const save = getByRole('button', {
      name: 'settings.providers.models.priceOverride.save',
    });
    await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledOnce());

    rerender(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-a')}
        open={false}
        onOpenChange={onOpenChange}
      />,
    );
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-b'));
    rerender(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-b')}
        open
        onOpenChange={onOpenChange}
      />,
    );
    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledTimes(2));

    finishSave?.(priceView('model-a', 'codex', true));
    const saveB = getByRole('button', {
      name: 'settings.providers.models.priceOverride.save',
    });
    await waitFor(() => expect(saveB.hasAttribute('disabled')).toBe(false));
    expect(
      (getByLabelText('settings.providers.models.priceOverride.input') as HTMLInputElement).value,
    ).toBe('1');
    expect(onOpenChange).not.toHaveBeenCalled();
  });
  const priceInput = (result: ReturnType<typeof render>, label = 'input') =>
    result.getByLabelText('settings.providers.models.priceOverride.' + label) as HTMLInputElement;
  const renderInline = async (view = priceView('model-a'), onPendingChange = vi.fn()) => {
    getModelPriceOverride.mockResolvedValue(view);
    const result = render(<ModelPriceOverrideDialog provider={provider} row={row(view.target.modelId)}
      open onOpenChange={vi.fn()} presentation="inline" onPendingChange={onPendingChange} />);
    await waitFor(() => expect(priceInput(result).disabled).toBe(false));
    return result;
  };

  it.each(['dialog', 'inline'] as const)('uses the same target and payload in %s presentation', async (presentation) => {
    getModelPriceOverride.mockResolvedValue(priceView('model-a'));
    setModelPriceOverride.mockResolvedValue(priceView('model-a'));
    const onOpenChange = vi.fn();
    const result = render(<ModelPriceOverrideDialog provider={provider} row={row('model-a')}
      open onOpenChange={onOpenChange} presentation={presentation} />);
    await waitFor(() => expect(priceInput(result).value).toBe('1'));
    fireEvent.change(priceInput(result), { target: { value: '0' } });
    fireEvent.change(priceInput(result, 'cacheRead'), { target: { value: '0.25' } });
    if (presentation === 'inline') fireEvent.blur(priceInput(result));
    else fireEvent.click(result.getByRole('button', { name: 'settings.providers.models.priceOverride.save' }));
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledExactlyOnceWith(
      { providerId: 'openrouter', agent: 'codex', modelId: 'model-a' },
      { currency: 'USD', inputPerMtok: 0, outputPerMtok: 4, cacheReadPerMtok: 0.25, cacheCreatePerMtok: null },
    ));
    await waitFor(() => expect(onOpenChange.mock.calls.length).toBe(presentation === 'inline' ? 0 : 1));
  });

  it('keeps editing while the currency list is open and saves the chosen currency on exit', async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const view = { ...priceView('model-a'), allowedCurrencies: ['USD', 'CNY'] as ModelPriceOverrideView['allowedCurrencies'] };
    const result = await renderInline(view);
    setModelPriceOverride.mockResolvedValue(view);
    fireEvent.change(priceInput(result), { target: { value: '7' } });
    const currency = result.getByRole('combobox', { name: 'settings.providers.models.priceOverride.currency' });
    fireEvent.keyDown(currency, { key: 'ArrowDown' });
    const option = await screen.findByRole('option', { name: 'CNY' });
    fireEvent.blur(priceInput(result), { relatedTarget: option });
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    fireEvent.click(option);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    fireEvent.blur(currency);
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledExactlyOnceWith(view.target, {
      currency: 'CNY', inputPerMtok: 7, outputPerMtok: 4, cacheReadPerMtok: null, cacheCreatePerMtok: null,
    }));
  });

  it('does not write on load, unchanged blur or equivalent numeric formatting', async () => {
    const result = await renderInline();
    fireEvent.blur(priceInput(result));
    fireEvent.change(priceInput(result), { target: { value: '1.00' } });
    fireEvent.blur(priceInput(result));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(priceInput(result).value).toBe('1');
  });

  it('reloads a refreshed catalog snapshot with the same IDs before editing its quote', async () => {
    const initialRow = row('model-a');
    const current = priceView('model-a');
    getModelPriceOverride.mockResolvedValueOnce(current);
    const props = { provider, row: initialRow, open: true, onOpenChange: vi.fn(), presentation: 'inline' as const };
    const result = render(<ModelPriceOverrideDialog {...props} />);
    await waitFor(() => expect(priceInput(result).value).toBe('1'));
    fireEvent.change(priceInput(result), { target: { value: '7' } });
    result.rerender(<ModelPriceOverrideDialog {...props} row={{ ...initialRow }} />);
    expect(getModelPriceOverride).toHaveBeenCalledOnce();
    expect(priceInput(result).value).toBe('7');
    const refreshed = { ...current, effective: { ...current.effective!, outputPerMtok: 8 },
      reference: { ...current.reference!, outputPerMtok: 8 } };
    getModelPriceOverride.mockResolvedValueOnce(refreshed);
    result.rerender(<ModelPriceOverrideDialog {...props} row={{ ...initialRow, byAgent: {
      codex: { ...initialRow.byAgent.codex!, name: 'refreshed catalog model' },
    } }} />);
    await waitFor(() => expect(priceInput(result, 'output').value).toBe('8'));
    expect(getModelPriceOverride).toHaveBeenCalledTimes(2);
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    setModelPriceOverride.mockResolvedValue(refreshed);
    getModelPriceOverride.mockResolvedValueOnce(refreshed);
    fireEvent.change(priceInput(result), { target: { value: '7' } });
    fireEvent.blur(priceInput(result));
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledExactlyOnceWith(current.target, {
      currency: 'USD', inputPerMtok: 7, outputPerMtok: 8, cacheReadPerMtok: null, cacheCreatePerMtok: null,
    }));
  });

  const priceQuote = (input: number, output: number, view = priceView('model-a')): ModelPriceOverrideView => ({
    ...view,
    effective: { ...view.effective!, inputPerMtok: input, outputPerMtok: output },
  });
  const pendingQuote = () => {
    let resolve!: (view: ModelPriceOverrideView) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<ModelPriceOverrideView>((done, failed) => { resolve = done; reject = failed; });
    return {
      promise,
      finish: (view: ModelPriceOverrideView) => act(async () => { resolve(view); }),
      fail: (reason: Error) => act(async () => { reject(reason); }),
    };
  };
  const priceEditor = (initialRow = row('model-a')) => {
    const props = { provider, open: true, onOpenChange: vi.fn(), presentation: 'inline' as const };
    const result = render(<ModelPriceOverrideDialog {...props} row={initialRow} />);
    return Object.assign(result, {
      refresh(nextRow = row('model-a')) {
        result.rerender(<ModelPriceOverrideDialog {...props} row={nextRow} />);
      },
    });
  };
  const changePrice = (input: HTMLInputElement, value: string) => fireEvent.change(input, { target: { value } });
  const resetPrice = (result: ReturnType<typeof render>) =>
    result.getByRole('button', { name: 'settings.providers.models.priceOverride.resetShort' });

  it.each([true, false])('uses the latest prices on same-target refresh, retaining only edited fields (%s)', async (edit) => {
    getModelPriceOverride.mockResolvedValueOnce(priceQuote(2, 4)).mockResolvedValueOnce(priceQuote(3, 8))
      .mockResolvedValueOnce(priceQuote(3, 8));
    setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 8));
    const result = priceEditor();
    const input = priceInput(result);
    await waitFor(() => expect(input.value).toBe('2'));
    input.focus();
    if (edit) changePrice(input, '7');
    result.refresh();
    await waitFor(() => expect(priceInput(result, 'output').value).toBe('8'));
    expect(getModelPriceOverride).toHaveBeenCalledTimes(2);
    expect(input.value).toBe(edit ? '7' : '3');
    expect(document.activeElement).toBe(input);
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    await act(async () => input.blur());
    if (edit) {
      expect(setModelPriceOverride).toHaveBeenCalledExactlyOnceWith(priceView('model-a').target,
        expect.objectContaining({ inputPerMtok: 7, outputPerMtok: 8 }));
    } else {
      expect(setModelPriceOverride).not.toHaveBeenCalled();
    }
  });

  it.each(['before', 'after'])('keeps a successful save when a stale refresh resolves %s it', async order => {
    const read = pendingQuote();
    const save = pendingQuote();
    getModelPriceOverride.mockResolvedValueOnce(priceQuote(2, 4)).mockResolvedValueOnce(priceQuote(2, 4))
      .mockReturnValueOnce(read.promise);
    setModelPriceOverride.mockReturnValueOnce(save.promise);
    const result = priceEditor();
    const input = priceInput(result);
    await waitFor(() => expect(input.value).toBe('2'));
    changePrice(input, '7');
    await act(async () => { fireEvent.blur(input); });
    expect(setModelPriceOverride).toHaveBeenCalledOnce();
    result.refresh();
    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledTimes(3));
    if (order === 'before') await read.finish(priceQuote(2, 4));
    await save.finish(priceQuote(7, 4));
    if (order === 'after') await read.finish(priceQuote(2, 4));
    expect(input.value).toBe('7');
    expect(input.readOnly).toBe(false);
    expect(setModelPriceOverride).toHaveBeenCalledOnce();
  });

  it('keeps the result of a reset when a refresh started during reset resolves later', async () => {
    const read = pendingQuote();
    const reset = pendingQuote();
    const original = priceQuote(2, 4, priceView('model-a', 'codex', true));
    getModelPriceOverride.mockResolvedValueOnce(original).mockReturnValueOnce(read.promise);
    resetModelPriceOverride.mockReturnValueOnce(reset.promise);
    const result = priceEditor();
    const input = priceInput(result);
    await waitFor(() => expect(input.value).toBe('2'));
    fireEvent.click(resetPrice(result));
    expect(resetModelPriceOverride).toHaveBeenCalledOnce();
    result.refresh();
    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledTimes(2));
    await reset.finish(priceQuote(1, 4));
    await read.finish(original);
    expect(input.value).toBe('1');
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it.each(['allowed currencies', 'quote currency', 'time-of-use schedule'] as const)(
    'discards the old price draft on a change to %s',
    async changed => {
      const initial: ModelPriceOverrideView = {
        ...priceQuote(2, 4),
        allowedCurrencies: ['USD', 'CNY'],
        ...(changed === 'time-of-use schedule' ? { timeOfUseSchedule: 'deepseek-official' } : {}),
      };
      const refreshed: ModelPriceOverrideView = {
        ...priceQuote(3, 8, initial),
        ...(changed === 'allowed currencies' ? { allowedCurrencies: ['CNY'] } : {}),
        ...(changed === 'quote currency' ? { effective: { ...initial.effective!, currency: 'CNY', inputPerMtok: 3, outputPerMtok: 8 } } : {}),
        ...(changed === 'time-of-use schedule' ? { timeOfUseSchedule: undefined } : {}),
      };
      getModelPriceOverride.mockResolvedValueOnce(initial);
      if (changed === 'time-of-use schedule') getModelPriceOverride.mockResolvedValueOnce(initial);
      getModelPriceOverride.mockResolvedValueOnce(refreshed);
      const result = priceEditor();
      const input = priceInput(result);
      await waitFor(() => expect(input.value).toBe('2'));
      if (changed === 'time-of-use schedule') {
        setModelPriceOverride.mockResolvedValueOnce({
          ...initial,
          effective: { ...initial.effective!, timeOfUse: {
            schedule: 'deepseek-official', offPeak: { inputPerMtok: 1, outputPerMtok: 2 },
          } },
        });
        fireEvent.click(result.getByRole('switch', { name: 'settings.providers.models.priceOverride.timeOfUse' }));
        const offPeakInput = (await result.findByLabelText(
          'settings.providers.models.priceOverride.offPeakRates · settings.providers.models.priceOverride.input',
        )) as HTMLInputElement;
        await waitFor(() => expect(offPeakInput.readOnly).toBe(false));
        changePrice(offPeakInput, '9');
        const peakInput = result.getByLabelText(
          'settings.providers.models.priceOverride.peakRates · settings.providers.models.priceOverride.input',
        ) as HTMLInputElement;
        changePrice(peakInput, '7');
        setModelPriceOverride.mockClear();
      } else {
        changePrice(input, '7');
      }
      result.refresh();
      await waitFor(() => expect(priceInput(result, 'output').value).toBe('8'));
      expect(priceInput(result).value).toBe('3');
      expect(result.queryByRole('switch', { name: 'settings.providers.models.priceOverride.timeOfUse' })).toBeNull();
      expect(result.queryByLabelText(
        'settings.providers.models.priceOverride.offPeakRates · settings.providers.models.priceOverride.input',
      )).toBeNull();
      fireEvent.blur(priceInput(result));
      expect(setModelPriceOverride).not.toHaveBeenCalled();
    },
  );

  it.each(['reset', 'invalid input', 'reverted input'] as const)('does not revive the discarded price after %s', async reason => {
    const stored = reason === 'reset';
    getModelPriceOverride.mockResolvedValueOnce(priceQuote(2, 4, priceView('model-a', 'codex', stored)))
      .mockResolvedValueOnce(priceQuote(3, 8));
    resetModelPriceOverride.mockResolvedValueOnce(priceQuote(1, 4));
    const result = priceEditor();
    const input = priceInput(result);
    await waitFor(() => expect(input.value).toBe('2'));
    changePrice(input, '7');
    if (reason === 'reset') {
      fireEvent.click(resetPrice(result));
      await waitFor(() => expect(input.value).toBe('1'));
    } else if (reason === 'invalid input') {
      changePrice(input, 'invalid');
      fireEvent.blur(input);
      expect(input.value).toBe('2');
    } else {
      changePrice(input, '2');
    }
    result.refresh();
    await waitFor(() => expect(priceInput(result, 'output').value).toBe('8'));
    expect(input.value).toBe('3');
    fireEvent.blur(input);
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it.each(['read', 'save'] as const)('ignores a late %s after the same model switches engines and returns', async operation => {
    const old = pendingQuote();
    const originalRow = row('model-a');
    const claudeRow: UnionModelRow = {
      ...originalRow, avail: ['claude-code'], byAgent: { 'claude-code': originalRow.byAgent.codex },
    };
    if (operation === 'read') {
      getModelPriceOverride.mockReturnValueOnce(old.promise);
    } else {
      getModelPriceOverride.mockResolvedValueOnce(priceQuote(2, 4)).mockResolvedValueOnce(priceQuote(2, 4));
      setModelPriceOverride.mockReturnValueOnce(old.promise);
    }
    getModelPriceOverride.mockResolvedValueOnce(priceQuote(5, 10, priceView('model-a', 'claude-code')))
      .mockResolvedValueOnce(priceQuote(6, 12));
    const result = priceEditor(originalRow);
    if (operation === 'save') {
      await waitFor(() => expect(priceInput(result).value).toBe('2'));
      changePrice(priceInput(result), '7');
      await act(async () => { fireEvent.blur(priceInput(result)); });
      expect(setModelPriceOverride).toHaveBeenCalledOnce();
    }
    result.refresh(claudeRow);
    await waitFor(() => expect(priceInput(result).value).toBe('5'));
    result.refresh(originalRow);
    await waitFor(() => expect(priceInput(result).value).toBe('6'));
    expect(getModelPriceOverride.mock.calls.map(([target]) => target.agent))
      .toEqual([...(operation === 'save' ? ['codex'] : []), 'codex', 'claude-code', 'codex']);
    await old.finish(priceQuote(7, 4));
    expect(priceInput(result).value).toBe('6');
    expect(priceInput(result, 'output').value).toBe('12');
  });

  it.each(['', '-1', 'Infinity'])('restores invalid inline input %j without saving', async (value) => {
    const result = await renderInline();
    fireEvent.change(priceInput(result), { target: { value } });
    fireEvent.blur(priceInput(result));
    expect(priceInput(result).value).toBe('1');
    expect(setModelPriceOverride).not.toHaveBeenCalled();
  });

  it('keeps a complete quote draft while moving between fields and saves once on exit', async () => {
    const empty = { ...priceView('model-a'), effective: null, reference: null };
    const result = await renderInline(empty);
    setModelPriceOverride.mockResolvedValue(priceView('model-a'));
    const input = priceInput(result), output = priceInput(result, 'output');
    fireEvent.change(input, { target: { value: '2' } });
    fireEvent.blur(input, { relatedTarget: output });
    expect(input.value).toBe('2');
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    fireEvent.change(output, { target: { value: '5' } });
    fireEvent.blur(output);
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledOnce());
    expect(setModelPriceOverride.mock.calls[0][1]).toMatchObject({ inputPerMtok: 2, outputPerMtok: 5 });
  });

  it.each([false, true])('resets a dirty quote without first saving it; stored override: %s', async (stored) => {
    const result = await renderInline(priceView('model-a', 'codex', stored));
    resetModelPriceOverride.mockResolvedValue(priceView('model-a'));
    const reset = result.getByRole('button', { name: 'settings.providers.models.priceOverride.resetShort' });
    fireEvent.change(priceInput(result), { target: { value: '7' } });
    fireEvent.blur(priceInput(result), { relatedTarget: reset });
    reset.focus();
    fireEvent.click(reset);
    await waitFor(() => expect(priceInput(result).value).toBe('1'));
    expect(setModelPriceOverride).not.toHaveBeenCalled();
    expect(resetModelPriceOverride.mock.calls.length).toBe(stored ? 1 : 0);
    if (stored) expect(resetModelPriceOverride).toHaveBeenCalledWith({ providerId: 'openrouter', agent: 'codex', modelId: 'model-a' });
    expect(document.activeElement).toBe(priceInput(result));
  });

  it('preserves a failed draft for the next ordinary blur retry', async () => {
    const result = await renderInline();
    setModelPriceOverride.mockRejectedValueOnce(new Error('write failed')).mockResolvedValueOnce(priceView('model-a'));
    fireEvent.change(priceInput(result), { target: { value: '7' } });
    fireEvent.blur(priceInput(result));
    await waitFor(() => expect(priceInput(result).readOnly).toBe(false));
    expect(priceInput(result).value).toBe('7');
    fireEvent.blur(priceInput(result));
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledTimes(2));
  });

  it('notifies the owner while saving and ignores duplicate save/reset activation', async () => {
    const pending = vi.fn();
    const result = await renderInline(priceView('model-a'), pending);
    let finish!: (view: ModelPriceOverrideView) => void;
    setModelPriceOverride.mockReturnValue(new Promise<ModelPriceOverrideView>(resolve => { finish = resolve; }));
    fireEvent.change(priceInput(result), { target: { value: '7' } });
    fireEvent.blur(priceInput(result));
    expect(priceInput(result).readOnly).toBe(true);
    expect(pending).toHaveBeenLastCalledWith(true);
    fireEvent.blur(priceInput(result));
    fireEvent.click(result.getByRole('button', { name: 'settings.providers.models.priceOverride.resetShort' }));
    await act(async () => {});
    expect(setModelPriceOverride).toHaveBeenCalledOnce();
    expect(resetModelPriceOverride).not.toHaveBeenCalled();
    await act(async () => finish(priceView('model-a')));
    expect(pending).toHaveBeenLastCalledWith(false);
  });

  it.each(['success', 'failure'])('keeps the inline quote visible and read-only during a harness switch (%s)', async outcome => {
    const original = {
      ...priceView('model-a'),
      allowedCurrencies: ['USD', 'CNY'],
      registryUpdatedAt: '2026-12-12',
    } satisfies ModelPriceOverrideView;
    const next = priceView('model-a', 'claude-code');
    next.effective = { ...next.effective!, inputPerMtok: 7 };
    let finish!: () => void;
    getModelPriceOverride.mockResolvedValueOnce(original)
      .mockImplementationOnce(() => new Promise<ModelPriceOverrideView>((resolve, reject) => {
        finish = () => outcome === 'success' ? resolve(next) : reject(new Error('quote unavailable'));
      }));
    const modelRow = row('model-a');
    const result = render(<ModelPriceOverrideDialog provider={provider}
      row={{ ...modelRow, avail: ['codex', 'claude-code'], byAgent: { codex: modelRow.byAgent.codex, 'claude-code': modelRow.byAgent.codex } }}
      subscriptionPricing={agent => agent === 'claude-code'}
      referenceDetails={<span>API reference</span>}
      open onOpenChange={vi.fn()} presentation="inline" />);
    const input = priceInput(result);
    const codex = result.getByRole('radio', { name: 'Codex' });
    const claude = result.getByRole('radio', { name: 'Claude Code' });
    const currency = 'settings.providers.models.priceOverride.currency';
    const registryDate = 'settings.providers.models.priceOverride.registryDate';
    const subscriptionHint = 'settings.providers.models.priceOverride.subscriptionEstimateHint';
    await waitFor(() => expect(input.value).toBe('1'));

    fireEvent.click(claude);

    expect(getModelPriceOverride).toHaveBeenLastCalledWith(next.target);
    expect(input.value).toBe('1');
    expect(input.disabled).toBe(true);
    expect((result.getByRole('combobox', { name: currency }) as HTMLButtonElement).disabled).toBe(true);
    expect(result.getByText(registryDate)).toBeTruthy();
    expect(result.getByText('API reference')).toBeTruthy();
    expect(result.queryByText(subscriptionHint)).toBeNull();
    expect(codex.getAttribute('aria-checked')).toBe('true');
    expect(setModelPriceOverride).not.toHaveBeenCalled();

    await act(async () => finish());

    expect(claude.getAttribute('aria-checked')).toBe('true');
    expect(input.value).toBe(outcome === 'success' ? '7' : '');
    expect(input.disabled).toBe(outcome === 'failure');
    expect(result.queryByRole('combobox', { name: currency })).toBeNull();
    expect(result.queryByText(registryDate)).toBeNull();
    expect(result.queryByText('API reference')).toBeNull();
    expect(result.queryByText(subscriptionHint) !== null).toBe(outcome === 'success');
  });

  it('saves the previous engine draft before switching to the next engine', async () => {
    const a = priceView('model-a', 'claude-code');
    getModelPriceOverride.mockResolvedValueOnce(a).mockResolvedValueOnce(a).mockResolvedValueOnce(priceView('model-a'));
    setModelPriceOverride.mockResolvedValue(a);
    const model = row('model-a').byAgent.codex!;
    const result = render(<ModelPriceOverrideDialog provider={provider}
      row={{ ...row('model-a'), avail: ['claude-code', 'codex'], byAgent: { 'claude-code': model, codex: model } }}
      open onOpenChange={vi.fn()} presentation="inline" />);
    await waitFor(() => expect(priceInput(result).value).toBe('1'));
    fireEvent.change(priceInput(result), { target: { value: '7' } });
    fireEvent.click(result.getByRole('radio', { name: 'Codex' }));
    await waitFor(() => expect(getModelPriceOverride).toHaveBeenLastCalledWith({ providerId: 'openrouter', agent: 'codex', modelId: 'model-a' }));
    expect(setModelPriceOverride.mock.calls[0][0].agent).toBe('claude-code');
  });

  it('tolerates a partial remote price view without allowedCurrencies', async () => {
    getModelPriceOverride.mockResolvedValue({} as unknown as ModelPriceOverrideView);
    const result = render(
      <ModelPriceOverrideDialog provider={provider} row={row('model-a')} open onOpenChange={vi.fn()} presentation="inline" />,
    );
    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledOnce());
    expect(priceInput(result).value).toBe('');
    expect(priceInput(result).disabled).toBe(true);
  });

  it('shows time-of-use controls only when timeOfUseSchedule is supported and saves custom peak/off-peak rates', async () => {
    const deepseekView: ModelPriceOverrideView = {
      ...priceView('deepseek-v4-pro'),
      target: { providerId: 'deepseek', agent: 'codex', modelId: 'deepseek-v4-pro' },
      allowedCurrencies: ['USD', 'CNY'],
      timeOfUseSchedule: 'deepseek-official',
    };
    const savedView: ModelPriceOverrideView = {
      ...deepseekView,
      effective: {
        ...deepseekView.effective!,
        inputPerMtok: 3,
        outputPerMtok: 9,
        timeOfUse: {
          schedule: 'deepseek-official',
          offPeak: { inputPerMtok: 1.2, outputPerMtok: 4.5 },
        },
      },
    };
    getModelPriceOverride.mockResolvedValueOnce(deepseekView);
    setModelPriceOverride.mockResolvedValueOnce(savedView);
    const onOpenChange = vi.fn();
    render(
      <ModelPriceOverrideDialog
        provider={{ ...provider, id: 'deepseek', name: 'DeepSeek' }}
        row={row('deepseek-v4-pro')}
        open
        onOpenChange={onOpenChange}
      />,
    );
    const toggle = await screen.findByRole('switch', {
      name: 'settings.providers.models.priceOverride.timeOfUse',
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(
      screen.getByText('settings.providers.models.priceOverride.deepseekScheduleNote'),
    ).toBeTruthy();

    const peakInput = screen.getByLabelText(
      'settings.providers.models.priceOverride.peakRates · settings.providers.models.priceOverride.input',
    ) as HTMLInputElement;
    const peakOutput = screen.getByLabelText(
      'settings.providers.models.priceOverride.peakRates · settings.providers.models.priceOverride.output',
    ) as HTMLInputElement;
    const offPeakInput = screen.getByLabelText(
      'settings.providers.models.priceOverride.offPeakRates · settings.providers.models.priceOverride.input',
    ) as HTMLInputElement;
    const offPeakOutput = screen.getByLabelText(
      'settings.providers.models.priceOverride.offPeakRates · settings.providers.models.priceOverride.output',
    ) as HTMLInputElement;
    expect(offPeakInput.value).toBe('0.5');
    expect(offPeakOutput.value).toBe('2');

    fireEvent.change(peakInput, { target: { value: '3' } });
    fireEvent.change(peakOutput, { target: { value: '9' } });
    fireEvent.change(offPeakInput, { target: { value: '1.2' } });
    fireEvent.change(offPeakOutput, { target: { value: '4.5' } });
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.providers.models.priceOverride.save' }),
    );
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledOnce());
    expect(setModelPriceOverride).toHaveBeenCalledWith(deepseekView.target, {
      currency: 'USD',
      inputPerMtok: 3,
      outputPerMtok: 9,
      cacheReadPerMtok: null,
      cacheCreatePerMtok: null,
      timeOfUse: {
        schedule: 'deepseek-official',
        offPeak: {
          inputPerMtok: 1.2,
          outputPerMtok: 4.5,
          cacheReadPerMtok: null,
          cacheCreatePerMtok: null,
        },
      },
    });
  });

  it('hides time-of-use controls for non-DeepSeek providers', async () => {
    getModelPriceOverride.mockResolvedValueOnce(priceView('model-a'));
    render(
      <ModelPriceOverrideDialog
        provider={provider}
        row={row('model-a')}
        open
        presentation="inline"
        onOpenChange={vi.fn()}
      />,
    );
    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledOnce());
    expect(
      screen.queryByRole('switch', { name: 'settings.providers.models.priceOverride.timeOfUse' }),
    ).toBeNull();
  });

  it('disables the inline time-of-use switch while a save is in flight', async () => {
    const deepseekView = {
      ...priceView('deepseek-chat'),
      target: { providerId: 'deepseek', agent: 'pi' as const, modelId: 'deepseek-chat' },
      timeOfUseSchedule: 'deepseek-official' as const,
    };
    let resolveSave!: (value: typeof deepseekView) => void;
    getModelPriceOverride.mockResolvedValue(deepseekView);
    setModelPriceOverride.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSave = resolve; }),
    );
    render(
      <ModelPriceOverrideDialog
        provider={{ ...provider, id: 'deepseek', name: 'DeepSeek' }}
        row={row('deepseek-chat')}
        open
        presentation="inline"
        onOpenChange={vi.fn()}
      />,
    );
    const toggle = (await screen.findByRole('switch', {
      name: 'settings.providers.models.priceOverride.timeOfUse',
    })) as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.disabled).toBe(true));
    await waitFor(() => expect(setModelPriceOverride).toHaveBeenCalledOnce());
    resolveSave({
      ...deepseekView,
      effective: {
        ...deepseekView.effective!,
        timeOfUse: {
          schedule: 'deepseek-official',
          offPeak: { inputPerMtok: 1, outputPerMtok: 5 },
        },
      },
    });
    await waitFor(() => expect(toggle.disabled).toBe(false));
  });


  describe('inline saves read the latest quote before writing', () => {
    let outside: HTMLButtonElement;
    beforeEach(() => {
      Element.prototype.scrollIntoView ??= () => {};
      outside = document.body.appendChild(document.createElement('button'));
    });
    afterEach(() => outside.remove());

    const saveFailed = 'settings.providers.models.priceOverride.saveFailed';
    const currencyName = 'settings.providers.models.priceOverride.currency';
    const touName = 'settings.providers.models.priceOverride.timeOfUse';
    const bothEngines = () => {
      const base = row('model-a');
      return { ...base, avail: ['codex', 'claude-code'] as UnionModelRow['avail'],
        byAgent: { codex: base.byAgent.codex, 'claude-code': base.byAgent.codex } };
    };
    const twoCurrencies = (input: number, output: number): ModelPriceOverrideView => ({
      ...priceQuote(input, output), allowedCurrencies: ['USD', 'CNY'],
    });
    const timed = (input: number, output: number, enabled = false): ModelPriceOverrideView => {
      const view = priceQuote(input, output);
      return { ...view, timeOfUseSchedule: 'deepseek-official', effective: { ...view.effective!, ...(enabled
        ? { timeOfUse: { schedule: 'deepseek-official' as const, offPeak: { inputPerMtok: 1, outputPerMtok: 2 } } }
        : {}) } };
    };
    const reading = () => {
      const read = pendingQuote();
      getModelPriceOverride.mockReturnValueOnce(read.promise);
      return read;
    };
    const editing = async ({ initial = priceQuote(1, 4), modelRow = row('model-a'), edit = '7' as string | null,
      source = null as ModelSettingsSource | null, initialRead = getModelPriceOverride } = {}) => {
      const user = userEvent.setup();
      initialRead.mockResolvedValueOnce(initial);
      const onPendingChange = vi.fn();
      const element = (next: UnionModelRow, open = true, from = source) => (
        <ModelSettingsSourceContext.Provider value={from}>
          <ModelPriceOverrideDialog provider={provider} row={next} open={open} presentation="inline"
            onOpenChange={vi.fn()} onPendingChange={onPendingChange} />
        </ModelSettingsSourceContext.Provider>
      );
      const result = render(element(modelRow));
      const input = () => priceInput(result);
      const output = () => priceInput(result, 'output');
      await waitFor(() => expect(output().value).toBe(String(initial.effective!.outputPerMtok)));
      await user.click(input());
      if (edit !== null) changePrice(input(), edit);
      const refresh = () => {
        const read = reading();
        const reads = getModelPriceOverride.mock.calls.length;
        result.rerender(element(modelRow.avail.length > 1 ? bothEngines() : row(modelRow.id)));
        expect(getModelPriceOverride).toHaveBeenCalledTimes(reads + 1);
        return read;
      };
      return { user, result, element, input, output, refresh, onPendingChange, leave: () => user.click(outside) };
    };
    const wrote = (input: number, output: number, extra: object = {}) =>
      expect(setModelPriceOverride).toHaveBeenCalledExactlyOnceWith(
        priceView('model-a').target, expect.objectContaining({ inputPerMtok: input, outputPerMtok: output, ...extra }),
      );
    const noWrite = () => expect(setModelPriceOverride).not.toHaveBeenCalled();
    const chooseCurrency = async (result: ReturnType<typeof render>, currency: string) => {
      fireEvent.keyDown(result.getByRole('combobox', { name: currencyName }), { key: 'ArrowDown' });
      fireEvent.click(await screen.findByRole('option', { name: currency }));
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    };

    it('writes the edited cell onto the latest quote even when no refresh arrived', async () => {
      const { input, output, onPendingChange, leave } = await editing();
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 5));
      await leave();
      noWrite();
      expect(input().readOnly).toBe(true);
      expect(onPendingChange).toHaveBeenLastCalledWith(true);
      await read.finish(priceQuote(3, 5));
      wrote(7, 5);
      expect(output().value).toBe('5');
      expect(onPendingChange).toHaveBeenLastCalledWith(false);
    });

    it('does not save a half-typed price when a refresh returns during typing', async () => {
      const { user, input, output, refresh, leave } = await editing();
      const refreshed = refresh();
      await user.tripleClick(output());
      await user.keyboard('1');
      await refreshed.finish(priceQuote(3, 5));
      noWrite();
      expect(output().value).toBe('1');
      expect(input().value).toBe('7');
      await user.keyboard('2');
      noWrite();
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 12));
      await leave();
      await read.finish(priceQuote(3, 5));
      wrote(7, 12);
    });

    it('lets a price be cleared and retyped while a refresh returns', async () => {
      const { user, output, refresh, leave } = await editing();
      const refreshed = refresh();
      await user.tripleClick(output());
      await user.keyboard('{Backspace}');
      await refreshed.finish(priceQuote(3, 5));
      noWrite();
      expect(toast.error).not.toHaveBeenCalled();
      expect(output().value).toBe('');
      await user.keyboard('6');
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 6));
      await leave();
      await read.finish(priceQuote(3, 5));
      wrote(7, 6);
    });

    it('writes once when a refresh returns after the save already started', async () => {
      const { user, input, refresh, leave } = await editing();
      const refreshed = refresh();
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 5));
      await leave();
      await refreshed.finish(priceQuote(2, 9));
      noWrite();
      await read.finish(priceQuote(3, 5));
      wrote(7, 5);
      await user.click(input());
      await leave();
      expect(setModelPriceOverride).toHaveBeenCalledOnce();
    });

    it.each([
      ['retyped with decimals', ['2.00']],
      ['changed and changed back', ['7', '2.00']],
      ['left with a trailing decimal point', ['2.']],
    ])('follows the refreshed price for an amount %s', async (_case, typed) => {
      const { input, refresh, leave } = await editing({ initial: priceQuote(2, 4), edit: null });
      for (const text of typed) changePrice(input(), text);
      await refresh().finish(priceQuote(3, 4));
      expect(input().value).toBe('3');
      await leave();
      noWrite();
    });

    it.each([
      ['2.0', '2.05', 2.05],
      ['2.', '2.5', 2.5],
    ])('keeps typing over %s intact when a refresh leaves the price unchanged', async (typed, shown, saved) => {
      const { user, input, refresh, leave } = await editing({ initial: priceQuote(2, 4), edit: null });
      await user.tripleClick(input());
      await user.keyboard(typed);
      await refresh().finish(priceQuote(2, 4));
      await user.keyboard('5');
      expect(input().value).toBe(shown);
      getModelPriceOverride.mockResolvedValue(priceQuote(2, 4));
      await leave();
      await waitFor(() => wrote(saved, 4));
    });

    it('takes the refreshed optional price over a cell holding only spaces', async () => {
      const cached = priceQuote(2, 4);
      const { result, refresh, leave } = await editing({ initial: priceQuote(2, 4), edit: null });
      const cacheRead = () => priceInput(result, 'cacheRead');
      changePrice(cacheRead(), ' ');
      await refresh().finish({ ...cached, effective: { ...cached.effective!, cacheReadPerMtok: 0.7 } });
      expect(cacheRead().value).toBe('0.7');
      await leave();
      noWrite();
    });

    it('relabels the refreshed amount, not the reformatted one, on a currency change', async () => {
      const usdOrCny = (input: number): ModelPriceOverrideView => ({ ...priceQuote(input, 4), allowedCurrencies: ['USD', 'CNY'] });
      const form = await editing({ initial: usdOrCny(2), edit: null });
      changePrice(form.input(), '2.00');
      await form.refresh().finish(usdOrCny(3));
      getModelPriceOverride.mockResolvedValue(usdOrCny(3));
      await chooseCurrency(form.result, 'CNY');
      await form.user.click(form.input());
      await form.leave();
      await waitFor(() => wrote(3, 4, { currency: 'CNY' }));
    });

    const offPeakInput = (result: ReturnType<typeof render>) => result.getByRole('textbox', {
      name: 'settings.providers.models.priceOverride.offPeakRates · settings.providers.models.priceOverride.input',
    }) as HTMLInputElement;
    const timedQuote = (offPeak: number): ModelPriceOverrideView => {
      const view = timed(2, 4, true);
      return { ...view, effective: { ...view.effective!, timeOfUse: {
        schedule: 'deepseek-official', offPeak: { inputPerMtok: offPeak, outputPerMtok: 2 } } } };
    };
    const reformattedOffPeak = async () => {
      const user = userEvent.setup();
      getModelPriceOverride.mockResolvedValueOnce(timedQuote(1));
      const element = () => <ModelPriceOverrideDialog provider={provider} row={row('model-a')} open
        onOpenChange={vi.fn()} presentation="inline" />;
      const result = render(element());
      await waitFor(() => expect(offPeakInput(result).value).toBe('1'));
      await user.click(offPeakInput(result));
      changePrice(offPeakInput(result), '1.00');
      return { user, result, element };
    };

    it('follows the refreshed off-peak price for a reformatted cell', async () => {
      const { user, result, element } = await reformattedOffPeak();
      getModelPriceOverride.mockResolvedValue(timedQuote(1.5));
      result.rerender(element());
      await waitFor(() => expect(offPeakInput(result).value).toBe('1.5'));
      await user.click(outside);
      noWrite();
    });

    it('does not fail the save over a reformatted off-peak amount the latest quote dropped', async () => {
      const { user, result } = await reformattedOffPeak();
      getModelPriceOverride.mockResolvedValue(timed(2, 4));
      setModelPriceOverride.mockResolvedValue(timed(2, 9));
      changePrice(result.getByRole('textbox', {
        name: 'settings.providers.models.priceOverride.peakRates · settings.providers.models.priceOverride.output',
      }) as HTMLInputElement, '9');
      await user.click(outside);
      await waitFor(() => wrote(2, 9));
    });

    it('saves after Escape and writes nothing on Enter', async () => {
      const { user } = await editing();
      await user.keyboard('{Enter}');
      noWrite();
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 5));
      await user.keyboard('{Escape}');
      await read.finish(priceQuote(3, 5));
      wrote(7, 5);
    });

    it('does not read or write when nothing was edited', async () => {
      const { leave } = await editing({ edit: null });
      await leave();
      expect(getModelPriceOverride).toHaveBeenCalledOnce();
      noWrite();
    });

    it('reads but writes nothing when the latest quote already has the edited price', async () => {
      const { input, leave } = await editing({ edit: '3' });
      const read = reading();
      await leave();
      await read.finish(priceQuote(3, 5));
      noWrite();
      expect(toast.error).not.toHaveBeenCalled();
      expect(input().readOnly).toBe(false);
    });

    it('writes nothing and shows the latest quote when the pricing basis changed', async () => {
      const { input, leave } = await editing();
      const read = reading();
      await leave();
      await read.finish({ ...priceQuote(3, 5), allowedCurrencies: ['USD', 'CNY'] });
      noWrite();
      expect(input().value).toBe('3');
      expect(toast.error).toHaveBeenCalledWith(saveFailed);
    });

    it('keeps the edit when the read fails, and reads again on the next leave', async () => {
      const { user, input, leave } = await editing();
      const failed = reading();
      await leave();
      await failed.fail(new Error('provider unavailable'));
      noWrite();
      expect(toast.error).toHaveBeenCalledWith(saveFailed);
      expect(input().value).toBe('7');
      expect(input().readOnly).toBe(false);
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 5));
      await user.click(input());
      await leave();
      await read.finish(priceQuote(3, 5));
      wrote(7, 5);
    });

    it('writes nothing when a refresh fails while editing', async () => {
      const { refresh, leave } = await editing();
      const refreshed = refresh();
      await refreshed.fail(new Error('provider unavailable'));
      await leave();
      noWrite();
      expect(toast.error).toHaveBeenCalledWith('settings.providers.models.priceOverride.loadFailed');
    });

    it('keeps the edit after a failed write without restoring older untouched prices', async () => {
      const { user, input, output, leave } = await editing();
      const read = reading();
      setModelPriceOverride.mockRejectedValueOnce(new Error('write failed')).mockResolvedValueOnce(priceQuote(7, 9));
      await leave();
      await read.finish(priceQuote(3, 5));
      wrote(7, 5);
      expect(input().value).toBe('7');
      expect(output().value).toBe('5');
      const again = reading();
      await user.click(input());
      await leave();
      await again.finish(priceQuote(3, 9));
      expect(setModelPriceOverride).toHaveBeenLastCalledWith(priceView('model-a').target,
        expect.objectContaining({ inputPerMtok: 7, outputPerMtok: 9 }));
    });

    it('switches engine only after the merged quote is written', async () => {
      const { user, result } = await editing({ modelRow: bothEngines() });
      const claude = () => result.getByRole('radio', { name: 'Claude Code' });
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 5));
      await user.click(claude());
      noWrite();
      expect(claude().getAttribute('aria-checked')).toBe('false');
      getModelPriceOverride.mockResolvedValueOnce(priceView('model-a', 'claude-code'));
      await read.finish(priceQuote(3, 5));
      wrote(7, 5);
      await waitFor(() => expect(claude().getAttribute('aria-checked')).toBe('true'));
    });

    it('stays on the engine when the save is abandoned', async () => {
      const { user, result } = await editing({ modelRow: bothEngines() });
      const claude = () => result.getByRole('radio', { name: 'Claude Code' });
      const read = reading();
      await user.click(claude());
      await read.finish({ ...priceQuote(3, 5), editable: false });
      noWrite();
      expect(claude().getAttribute('aria-checked')).toBe('false');
    });

    it.each(['closed', 'removed', 'moved to another model'] as const)(
      'still writes to the original model, without touching the screen, after the editor is %s', async how => {
        const { result, element, onPendingChange, leave } = await editing();
        const read = reading();
        setModelPriceOverride.mockResolvedValueOnce(priceQuote(7, 5));
        await leave();
        if (how === 'removed') result.unmount();
        else if (how === 'closed') result.rerender(element(row('model-a'), false));
        else {
          getModelPriceOverride.mockResolvedValueOnce(priceView('model-b'));
          result.rerender(element(row('model-b')));
          await waitFor(() => expect(priceInput(result).value).toBe('1'));
        }
        const notifications = onPendingChange.mock.calls.length;
        await read.finish(priceQuote(3, 5));
        wrote(7, 5);
        expect(toast.success).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
        expect(onPendingChange).toHaveBeenCalledTimes(notifications);
        if (how === 'moved to another model') {
          expect(priceInput(result).value).toBe('1');
          expect(priceInput(result, 'output').value).toBe('4');
        }
      },
    );

    describe('account changes while the pre-save read is pending', () => {
      const failingRead = () => {
        let reject!: (error: Error) => void;
        getModelPriceOverride.mockReturnValueOnce(new Promise<ModelPriceOverrideView>((_, no) => { reject = no; }));
        return { fail: () => act(async () => { reject(new Error('offline')); }) };
      };
      const switchTo = (id: string, generation: number) => act(() => setDataOwnerGeneration(id, generation));
      const saveStarted = async () => {
        setDataOwnerGeneration('account-a', 1);
        const editor = await editing();
        setModelPriceOverride.mockResolvedValue(priceQuote(7, 5));
        return editor;
      };

      it.each(['unmounted by the account switch', 'still on screen'] as const)(
        'drops the draft without a message when another account took over, editor %s', async how => {
          const { result, leave } = await saveStarted();
          const read = reading();
          await leave();
          switchTo('account-b', 2);
          if (how === 'unmounted by the account switch') result.unmount();
          await read.finish(priceQuote(3, 5));
          noWrite();
          expect(toast.error).not.toHaveBeenCalled();
          expect(toast.success).not.toHaveBeenCalled();
        },
      );

      it('drops the draft after switching away and back', async () => {
        const { result, leave } = await saveStarted();
        const read = reading();
        await leave();
        switchTo('account-b', 2);
        switchTo('account-a', 3);
        result.unmount();
        await read.finish(priceQuote(3, 5));
        noWrite();
        expect(toast.error).not.toHaveBeenCalled();
      });

      it('reports a failed save when the same account got a new generation, and saves on the next exit', async () => {
        const { user, input, output, leave, onPendingChange } = await saveStarted();
        const read = reading();
        await leave();
        switchTo('account-a', 2);
        await read.finish(priceQuote(3, 5));
        noWrite();
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(saveFailed);
        expect(onPendingChange).toHaveBeenLastCalledWith(false);
        expect(input().value).toBe('7');
        expect(output().value).toBe('4');
        getModelPriceOverride.mockResolvedValueOnce(priceQuote(3, 5));
        await user.click(input());
        await leave();
        await waitFor(() => wrote(7, 5));
      });

      it.each([['account-b', 0], ['account-a', 1]] as const)(
        'handles a failed read after the generation moved to %s', async (id, messages) => {
          const { input, leave, onPendingChange } = await saveStarted();
          const read = failingRead();
          await leave();
          switchTo(id, 2);
          await read.fail();
          noWrite();
          expect(toast.error).toHaveBeenCalledTimes(messages);
          expect(onPendingChange).toHaveBeenLastCalledWith(false);
          expect(input().value).toBe('7');
        },
      );

      it('still saves after unmount while the account is unchanged', async () => {
        const { result, leave } = await saveStarted();
        const read = reading();
        await leave();
        switchTo('account-a', 1);
        result.unmount();
        await read.finish(priceQuote(3, 5));
        wrote(7, 5);
      });
    });

    it('reads and writes on the device that started the save', async () => {
      const first = { maker: { getModelPriceOverride: vi.fn(), setModelPriceOverride: vi.fn(),
        resetModelPriceOverride: vi.fn() } } as unknown as ModelSettingsSource;
      const second = { maker: { getModelPriceOverride: vi.fn(), setModelPriceOverride: vi.fn(),
        resetModelPriceOverride: vi.fn() } } as unknown as ModelSettingsSource;
      const firstRead = vi.mocked(first.maker.getModelPriceOverride);
      const modelRow = row('model-a');
      const { result, element, leave } = await editing({ modelRow, source: first,
        initialRead: firstRead as typeof getModelPriceOverride });
      const read = pendingQuote();
      firstRead.mockReturnValueOnce(read.promise);
      vi.mocked(first.maker.setModelPriceOverride).mockResolvedValueOnce(priceQuote(7, 5));
      await leave();
      result.rerender(element(modelRow, true, second));
      await read.finish(priceQuote(3, 5));
      expect(first.maker.setModelPriceOverride).toHaveBeenCalledOnce();
      expect(second.maker.getModelPriceOverride).not.toHaveBeenCalled();
      expect(second.maker.setModelPriceOverride).not.toHaveBeenCalled();
    });

    it.each(['unchanged', 'moved'] as const)('saves a currency change only if the quote is %s', async quote => {
      const { input, result, leave } = await editing({ initial: twoCurrencies(1, 4), edit: null });
      await chooseCurrency(result, 'CNY');
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(twoCurrencies(1, 4));
      await leave();
      await read.finish(quote === 'unchanged' ? twoCurrencies(1, 4) : twoCurrencies(3, 5));
      if (quote === 'unchanged') {
        wrote(1, 4, { currency: 'CNY' });
      } else {
        noWrite();
        expect(input().value).toBe('3');
        expect(toast.error).toHaveBeenCalledWith(saveFailed);
      }
    });

    it.each(['unchanged', 'moved'] as const)('turns time-of-use on only if the quote is %s', async quote => {
      const { input, result } = await editing({ initial: timed(2, 4), edit: null });
      const read = reading();
      setModelPriceOverride.mockResolvedValueOnce(timed(2, 4, true));
      fireEvent.click(result.getByRole('switch', { name: touName }));
      await read.finish(quote === 'unchanged' ? timed(2, 4) : timed(6, 12));
      if (quote === 'unchanged') {
        wrote(2, 4, { timeOfUse: expect.objectContaining({
          offPeak: expect.objectContaining({ inputPerMtok: 1, outputPerMtok: 2 }),
        }) });
      } else {
        noWrite();
        expect(input().value).toBe('6');
        expect(toast.error).toHaveBeenCalledWith(saveFailed);
      }
    });

    it('does not drop an off-peak edit silently when time-of-use was turned off elsewhere', async () => {
      getModelPriceOverride.mockResolvedValueOnce(timed(2, 4, true));
      const result = priceEditor();
      const offPeak = await result.findByLabelText(
        'settings.providers.models.priceOverride.offPeakRates · settings.providers.models.priceOverride.input',
      ) as HTMLInputElement;
      await waitFor(() => expect(offPeak.value).toBe('1'));
      changePrice(offPeak, '0.5');
      const read = reading();
      fireEvent.blur(offPeak);
      await read.finish(timed(2, 4));
      noWrite();
      expect(toast.error).toHaveBeenCalledWith(saveFailed);
    });

    it('writes nothing when the latest quote cannot be edited', async () => {
      const { input, leave } = await editing();
      const read = reading();
      await leave();
      await read.finish({ ...priceQuote(3, 5), editable: false });
      noWrite();
      expect(input().value).toBe('3');
      expect(toast.error).toHaveBeenCalledWith(saveFailed);
    });
  });
});

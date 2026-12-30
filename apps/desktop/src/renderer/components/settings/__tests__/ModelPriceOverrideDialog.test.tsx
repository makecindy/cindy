// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CatalogModel, ProviderView } from '@cindy/model-providers';

import type { ModelPriceOverrideView } from '../../../../shared/modelPriceOverride';
import { ModelPriceOverrideDialog } from '../ModelPriceOverrideDialog';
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
    const promise = new Promise<ModelPriceOverrideView>(done => { resolve = done; });
    return { promise, finish: (view: ModelPriceOverrideView) => act(async () => { resolve(view); }) };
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
    getModelPriceOverride.mockResolvedValueOnce(priceQuote(2, 4)).mockResolvedValueOnce(priceQuote(3, 8));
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
    getModelPriceOverride.mockResolvedValueOnce(priceQuote(2, 4)).mockReturnValueOnce(read.promise);
    setModelPriceOverride.mockReturnValueOnce(save.promise);
    const result = priceEditor();
    const input = priceInput(result);
    await waitFor(() => expect(input.value).toBe('2'));
    changePrice(input, '7');
    fireEvent.blur(input);
    expect(setModelPriceOverride).toHaveBeenCalledOnce();
    result.refresh();
    await waitFor(() => expect(getModelPriceOverride).toHaveBeenCalledTimes(2));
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
      getModelPriceOverride.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);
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
      getModelPriceOverride.mockResolvedValueOnce(priceQuote(2, 4));
      setModelPriceOverride.mockReturnValueOnce(old.promise);
    }
    getModelPriceOverride.mockResolvedValueOnce(priceQuote(5, 10, priceView('model-a', 'claude-code')))
      .mockResolvedValueOnce(priceQuote(6, 12));
    const result = priceEditor(originalRow);
    if (operation === 'save') {
      await waitFor(() => expect(priceInput(result).value).toBe('2'));
      changePrice(priceInput(result), '7');
      fireEvent.blur(priceInput(result));
      expect(setModelPriceOverride).toHaveBeenCalledOnce();
    }
    result.refresh(claudeRow);
    await waitFor(() => expect(priceInput(result).value).toBe('5'));
    result.refresh(originalRow);
    await waitFor(() => expect(priceInput(result).value).toBe('6'));
    expect(getModelPriceOverride.mock.calls.map(([target]) => target.agent)).toEqual(['codex', 'claude-code', 'codex']);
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
    getModelPriceOverride.mockResolvedValueOnce(a).mockResolvedValueOnce(priceView('model-a'));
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
    getModelPriceOverride.mockResolvedValueOnce(deepseekView);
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
    expect(setModelPriceOverride).toHaveBeenCalledOnce();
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

});

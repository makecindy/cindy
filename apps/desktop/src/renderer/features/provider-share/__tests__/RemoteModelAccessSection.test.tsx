// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteModelAccessDialog, RemoteModelAccessSection } from '../RemoteModelAccessSection';
import type { RemoteModelAccessView } from '../../../../shared/remoteModelAccess';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { percent?: string }) => options?.percent ? `${key} ${options.percent}` : key, i18n: { language: 'en' } }) }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));
const local = vi.fn();
const remote = vi.fn();
const value = (): RemoteModelAccessView => ({ version: 1, models: null, providerModels: null,
  availableModels: [{ id: 'small', name: 'Small' }, { id: 'large', name: 'Large' }] });
async function chooseOption(field: string, option: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: field }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: option }));
}
beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  local.mockReset().mockImplementation(async () => value());
  remote.mockReset().mockImplementation(async (cmd) => local(cmd.request.command));
  Object.assign(window, { electronAPI: {
    providerShare: { command: local, onOwnedChanged: () => () => {} },
    providerGroup: { command: remote },
  } });
});
afterEach(() => cleanup());
describe('remote model settings', () => {
  const gptModels = [
    { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' },
    { id: 'chatgpt/gpt-6.1-sol', name: 'GPT-6.1-Sol' },
    { id: 'gpt-6.1-sol[1m]', name: 'GPT-6.1-Sol 1M' },
  ];
  it('groups engine aliases and saves both actual IDs so Pi remains available', async () => {
    local.mockResolvedValue({ ...value(), models: [], availableModels: gptModels });
    render(<RemoteModelAccessDialog providerId="openai" onClose={() => {}} />);
    await screen.findByRole('checkbox', { name: 'GPT-6.1-Sol 1M' });
    expect(screen.getAllByRole('checkbox', { name: 'GPT-6.1-Sol' })).toHaveLength(1);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'chatgpt/' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'GPT-6.1-Sol' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(local).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'set-model-access', models: ['gpt-6.1-sol', 'chatgpt/gpt-6.1-sol'],
    })));
  });
  it('removes every engine alias when excluding a model from an unrestricted grant', async () => {
    local.mockResolvedValue({ ...value(), availableModels: gptModels });
    render(<RemoteModelAccessDialog providerId="openai" onClose={() => {}} />);
    await screen.findByRole('checkbox', { name: 'GPT-6.1-Sol 1M' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'GPT-6.1-Sol' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(local).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'set-model-access', models: ['gpt-6.1-sol[1m]'],
    })));
  });
  it.each([false, true])('preserves an old partial grant without silently enabling Pi (missing alias: %s)', async missingAlias => {
    const selected = missingAlias ? 'chatgpt/gpt-6.1-sol' : 'gpt-6.1-sol';
    local.mockResolvedValue({ ...value(), models: [selected], availableModels: missingAlias ? [gptModels[0]] : gptModels });
    render(<RemoteModelAccessDialog providerId="openai" onClose={() => {}} />);
    const row = await screen.findByRole('checkbox', { name: 'GPT-6.1-Sol' });
    expect((row as HTMLInputElement).indeterminate).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(local).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'set-model-access', models: [selected] })));
  });
  it.each([undefined, 'studio'])('respects a Pi-only provider ceiling when editing a member: %s', async deviceId => {
    local.mockResolvedValue({ ...value(), models: [], providerModels: ['chatgpt/gpt-6.1-sol'], availableModels: gptModels });
    render(<RemoteModelAccessDialog providerId="openai" deviceId={deviceId} memberId="alice" onClose={() => {}} />);
    await screen.findByRole('checkbox', { name: 'GPT-6.1-Sol 1M' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'GPT-6.1-Sol' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(local).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'set-model-access', memberId: 'alice', models: ['chatgpt/gpt-6.1-sol'],
    })));
    if (deviceId) expect(remote).toHaveBeenCalledWith(expect.objectContaining({ action: 'remote-manage', deviceId }));
  });
  it('saves member limits in the model access panel without broadening the model grant', async () => {
    local.mockResolvedValue({ ...value(), models: ['small'], budgetSupported: true, budgetAvailable: true });
    render(<RemoteModelAccessDialog providerId="p" memberId="alice" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'providerShare.memberBudget.addGroup' }));
    expect(screen.getByRole('checkbox', { name: 'providerShare.modelAccess.inherit' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(local).toHaveBeenCalledWith(expect.objectContaining({ action: 'set-model-access', providerId: 'p', memberId: 'alice', models: ['small'],
      memberBudget: expect.objectContaining({ enabled: false, rules: [expect.objectContaining({ models: ['small'], maxPercent: 30 })] }) })));
  });
  it('shows recorded ratios immediately when adding and changing an unsaved model limit', async () => {
    local.mockResolvedValue({ ...value(), budgetSupported: true, budgetAvailable: true,
      budgetStatus: { state: 'recorded', totalTokens: 100, modelUsage: [{ model: 'small', tokens: 20 }, { model: 'large', tokens: 80 }], rules: [] } });
    render(<RemoteModelAccessDialog providerId="p" memberId="alice" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'providerShare.memberBudget.addGroup' }));
    expect(screen.getByText('providerShare.memberBudget.used 20.00')).toBeTruthy();
    await chooseOption('providerShare.memberBudget.chooseModels', 'Large');
    expect(screen.getByText('providerShare.memberBudget.used 80.00')).toBeTruthy();
    expect(screen.getByText('providerShare.memberBudget.draftExceeded')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'providerShare.memberBudget.enable' }) as HTMLInputElement).checked).toBe(false);
    expect(local).toHaveBeenCalledTimes(1);
  });
  it('opens the global selection from settings and saves only the checked model', async () => {
    render(<RemoteModelAccessSection providerId="p" />);
    const choose = screen.getByRole('button', { name: 'providerShare.modelAccess.choose' });
    await waitFor(() => expect((choose as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(choose);
    const dialog = screen.getByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'Large' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(local).toHaveBeenCalledWith({ action: 'set-model-access', providerId: 'p', memberId: undefined, models: ['small'] }));
  });
  it.each([undefined, 'studio'])('respects the remote ceiling and allows an explicit empty personal grant: %s', async (deviceId) => {
    local.mockImplementation(async () => ({ ...value(), providerModels: ['small'] }));
    render(<RemoteModelAccessDialog providerId="p" memberId="alice" memberName="Alice" deviceId={deviceId} onClose={() => {}} />);
    const large = await screen.findByRole('checkbox', { name: 'Large' }) as HTMLInputElement;
    expect(large.disabled).toBe(true);
    expect(large.checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Small' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(local).toHaveBeenCalledWith({ action: 'set-model-access', providerId: 'p', memberId: 'alice', models: [] }));
    if (deviceId) expect(remote).toHaveBeenCalledWith({ action: 'remote-manage', deviceId, request: { action: 'manage-share', command: expect.objectContaining({ action: 'set-model-access', memberId: 'alice', models: [] }) } });
    else expect(remote).not.toHaveBeenCalled();
  });
  it('keeps the selection available for retry when saving fails', async () => {
    local.mockImplementation(async (cmd) => { if (cmd.action === 'set-model-access') throw new Error('save failed'); return value(); });
    render(<RemoteModelAccessDialog providerId="p" onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Large' }));
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    expect((await screen.findByRole('alert')).textContent).toContain('providerShare.modelAccess.saveFailed');
    expect((screen.getByRole('checkbox', { name: 'Large' }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('checkbox', { name: 'Small' }) as HTMLInputElement).checked).toBe(true);
  });
  it('requires a supporting host instead of treating an old reply as unrestricted access', async () => {
    local.mockResolvedValue({});
    render(<RemoteModelAccessDialog providerId="p" deviceId="studio" onClose={() => {}} />);
    expect((await screen.findByRole('alert')).textContent).toContain('providerShare.modelAccess.needsUpdate');
    expect((screen.getByRole('button', { name: 'settings.providers.custom.save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(local).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'set-model-access' }));
  });

  it('retains a single-model percentage budget and recommendation after failed save, then retries the same values', async () => {
    const memberBudget = { rules: [{ id: 'premium', models: ['large'], maxPercent: 30 }], recommendedModel: 'small', basis: 'member-input-output-7d' as const, enabled: false };
    let fail = true;
    local.mockImplementation(async command => {
      if (command.action === 'set-model-access' && fail) throw new Error('offline');
      return { ...value(), budgetSupported: true, budgetAvailable: true, memberBudget };
    });
    const closed = vi.fn();
    render(<RemoteModelAccessDialog providerId="p" memberId="alice" onClose={closed} />);
    const percent = await screen.findByLabelText('providerShare.memberBudget.maxPercent');
    fireEvent.change(percent, { target: { value: '25' } });
    await chooseOption('providerShare.memberBudget.recommended', 'Large');
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await screen.findByRole('alert');
    expect((percent as HTMLInputElement).value).toBe('25');
    expect(closed).not.toHaveBeenCalled();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));
    await waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(local).toHaveBeenLastCalledWith({ action: 'set-model-access', providerId: 'p', memberId: 'alice', models: null,
      memberBudget: { ...memberBudget, recommendedModel: 'large', rules: [{ ...memberBudget.rules[0], maxPercent: 25 }] } });
  });

  it('shows share quota reserve controls when supported and saves preset, off, custom, and follow modes', async () => {
    let currentReserve: number | null = null;
    local.mockImplementation(async (cmd) => {
      if (cmd.action === 'set-model-access' && 'shareReservePercent' in cmd) {
        currentReserve = cmd.shareReservePercent;
      }
      return {
        ...value(),
        models: ['small'],
        shareReserveSupported: true,
        shareReservePercent: currentReserve,
        inheritedReservePercent: 5,
      };
    });
    render(<RemoteModelAccessSection providerId="anthropic" />);
    const row = await screen.findByTestId('remote-share-reserve-row');
    expect(row.textContent).toContain('providerShare.modelAccess.shareReserve.hintFollowActive 5');
    expect(within(row).getByRole('button', { name: 'providerShare.modelAccess.shareReserve.followRoutingValue 5' })
      .classList.contains('text-[var(--surface)]')).toBe(true);

    fireEvent.click(within(row).getByRole('button', { name: '20%' }));
    await waitFor(() => expect(local).toHaveBeenLastCalledWith({
      action: 'set-model-access',
      providerId: 'anthropic',
      models: ['small'],
      shareReservePercent: 20,
    }));
    expect(within(row).getByRole('button', { name: '20%' }).classList.contains('text-[var(--surface)]')).toBe(true);

    fireEvent.click(within(row).getByRole('button', { name: 'modelGroups.settings.reservePercent.presetOff' }));
    await waitFor(() => expect(local).toHaveBeenLastCalledWith({
      action: 'set-model-access',
      providerId: 'anthropic',
      models: ['small'],
      shareReservePercent: 0,
    }));

    fireEvent.click(within(row).getByRole('button', { name: 'providerShare.modelAccess.shareReserve.followRoutingValue 5' }));
    await waitFor(() => expect(local).toHaveBeenLastCalledWith({
      action: 'set-model-access',
      providerId: 'anthropic',
      models: ['small'],
      shareReservePercent: null,
    }));

    const callsBeforeEscape = local.mock.calls.length;
    const input = within(row).getByTestId('remote-share-reserve-input') as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(input.value).toBe('5');
    expect(local.mock.calls.length).toBe(callsBeforeEscape);
  });

  it('hides share quota reserve controls when host does not advertise shareReserveSupported', async () => {
    render(<RemoteModelAccessSection providerId="anthropic" />);
    await waitFor(() => expect((screen.getByRole('button', { name: 'providerShare.modelAccess.choose' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId('remote-share-reserve-row')).toBeNull();
  });
});

describe('member budget percentage drafts', () => {
  const memberBudget = {
    rules: [{ id: 'premium', models: ['large'], maxPercent: 30 }],
    recommendedModel: 'small', basis: 'member-input-output-7d' as const, enabled: true,
  };
  async function start() {
    local.mockResolvedValue({ ...value(), budgetSupported: true, budgetAvailable: true, memberBudget });
    render(<RemoteModelAccessDialog providerId="p" memberId="alice" onClose={() => {}} />);
    return await screen.findByLabelText('providerShare.memberBudget.maxPercent') as HTMLInputElement;
  }
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.save' }));

  it('keeps the decimal while typing and never saves 1.05 as 15', async () => {
    const input = await start();
    for (const value of ['', '1', '1.0']) fireEvent.change(input, { target: { value } });
    fireEvent.change(input, { target: { value: input.value + '5' } });
    fireEvent.blur(input);
    save();
    expect(local).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'set-model-access' }));
    expect((await screen.findByRole('alert')).textContent).toContain('providerShare.memberBudget.invalid');
    expect(input.value).toBe('1.05');
  });

  it.each(['', '0', '101', 'not-a-number'])('rejects an invalid percentage (%s) and accepts a corrected integer', async raw => {
    const input = await start();
    fireEvent.change(input, { target: { value: raw } });
    save();
    expect((await screen.findByRole('alert')).textContent).toContain('providerShare.memberBudget.invalid');
    expect(local).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'set-model-access' }));
    fireEvent.change(input, { target: { value: '1.0' } });
    save();
    await waitFor(() => expect(local).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'set-model-access',
      memberBudget: { ...memberBudget, rules: [{ ...memberBudget.rules[0], maxPercent: 1 }] },
    })));
  });
});

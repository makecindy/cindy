// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CollaborationSection } from '../CollaborationSection';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ModelSelectorProps } from '@/components/new-chat/ModelSelector';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['codex'] }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: [] }) }));
vi.mock('../useSettingsPluginEngines', () => ({ useSettingsPluginEngines: () => ({ hasSources: false }) }));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: (props: ModelSelectorProps) => <>
    <button disabled={props.purpose !== 'remote-worker-default'} onClick={() => props.onUnifiedSelect?.({
      engine: 'codex', modelId: 'gpt-5.7', providerId: 'worker-only', effort: 'high', fast: false, favoriteUid: null,
      agentDevice: { deviceId: 'desk-2', name: 'Studio Mac' },
    })}>choose from own computer</button>
    <button onClick={() => props.onUnifiedSelect?.({
      engine: 'codex', modelId: 'gpt-5.5', providerId: 'lead-only', effort: 'high', fast: false, favoriteUid: null,
    })}>choose</button>
    <button onClick={() => props.onEffortChange('low')}>{props.modelId}/{props.effort}</button>
    <button onClick={() => props.fallbackOption?.onSelect()}>{props.fallbackOption?.active ? 'automatic' : 'clear'}</button>
  </>,
}));

type Wire = {
  workerSoftLimit: number;
  workerHardLimit: number;
  workerIdleReleaseMinutes: number;
  isCustomized?: boolean;
};

const DEFAULT_WIRE: Wire = {
  workerSoftLimit: 5,
  workerHardLimit: 8,
  workerIdleReleaseMinutes: 30,
  isCustomized: false,
};

function installElectronApi(initial: Wire) {
  let current = { ...initial };
  const getCollaborationSettings = vi.fn(async () => current);
  const setCollaborationSetting = vi.fn(async (key: string, value: number) => {
    current = { ...current, [key]: value, isCustomized: true };
    return current;
  });
  const resetCollaborationSettings = vi.fn(async () => {
    current = { ...DEFAULT_WIRE };
    return current;
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    localDb: {
      orcaWorkflows: {
        getCollaborationSettings,
        setCollaborationSetting,
        resetCollaborationSettings,
      },
    },
  };
  return { getCollaborationSettings, setCollaborationSetting, resetCollaborationSettings };
}

function limitInputs(): HTMLInputElement[] {
  return screen.getAllByRole('spinbutton') as HTMLInputElement[];
}

describe('CollaborationSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
  });

  it('allows the remote Worker default to use an own computer catalog without saving a route', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    fireEvent.click(await screen.findByText('choose from own computer'));
    expect(api.setCollaborationSetting).toHaveBeenCalledWith('remoteWorkerModel', {
      agent: 'codex', model: 'gpt-5.7', effort: 'high',
    });
    await screen.findByText('gpt-5.7/high');
  });

  it('keeps automatic selection until the user chooses a model and clears it separately from limits', async () => {
    const api = installElectronApi({ ...DEFAULT_WIRE, workerHardLimit: 12 });
    render(<CollaborationSection />);
    await screen.findByText('automatic');
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('choose'));
    fireEvent.click(await screen.findByText('gpt-5.5/high'));
    await screen.findByText('gpt-5.5/low');
    expect(api.setCollaborationSetting).toHaveBeenLastCalledWith('remoteWorkerModel', {
      agent: 'codex', model: 'gpt-5.5', effort: 'low',
    });
    fireEvent.click(screen.getByText('clear'));
    await screen.findByText('automatic');
    expect(api.setCollaborationSetting).toHaveBeenLastCalledWith('remoteWorkerModel', null);
    expect(api.resetCollaborationSettings).not.toHaveBeenCalled();
    expect(limitInputs()[1]!.value).toBe('12');
  });

  it('shows the remote Worker choice while saving and restores the prior value on failure', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    const saving = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(saving.promise);
    render(<CollaborationSection />);
    fireEvent.click(await screen.findByText('choose'));
    expect(screen.getByText('gpt-5.5/high')).toBeTruthy();
    saving.reject(new Error('write failed'));
    await screen.findByText('automatic');
    expect(screen.queryByText('gpt-5.5/high')).toBeNull();
  });

  it('validates, saves and resets companion limits independently', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    fireEvent.click(await screen.findByText('settings.collaboration.rotation.title'));
    const tokens = () => screen.getByLabelText('settings.collaboration.rotation.contextTokens') as HTMLInputElement;
    expect(tokens().value).toBe('');
    fireEvent.change(tokens(), { target: { value: '0' } });
    fireEvent.click(screen.getByText('pluginUi.save'));
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
    fireEvent.change(tokens(), { target: { value: '80000' } });
    fireEvent.click(screen.getByText('pluginUi.save'));
    await waitFor(() => expect(api.setCollaborationSetting).toHaveBeenCalledWith('botRotation', {
      softMessages: 800, hardMessages: 2000, softBytes: 8388608, hardBytes: 16777216,
      idleMinutes: 30, intervalMinutes: 60, contextTokens: 80000,
    }));
    fireEvent.click(await screen.findByLabelText('settings.collaboration.rotation.reset'));
    await waitFor(() => expect(tokens().value).toBe(''));
    expect(api.setCollaborationSetting).toHaveBeenLastCalledWith('botRotation', null);
    expect(api.resetCollaborationSettings).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure', 'edited while pending'])('handles rotation drafts on section reset: %s', async scenario => {
    const api = installElectronApi({ ...DEFAULT_WIRE, workerHardLimit: 12, isCustomized: true });
    const reset = Promise.withResolvers<Wire>();
    api.resetCollaborationSettings.mockReturnValueOnce(reset.promise);
    render(<CollaborationSection />);
    fireEvent.click(await screen.findByText('settings.collaboration.rotation.title'));
    const tokens = () => screen.getByLabelText('settings.collaboration.rotation.contextTokens') as HTMLInputElement;
    fireEvent.change(tokens(), { target: { value: '80000' } });
    const idle = screen.getByLabelText('settings.collaboration.rotation.idleMinutes') as HTMLInputElement;
    fireEvent.change(idle, { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    expect(api.resetCollaborationSettings).toHaveBeenCalledTimes(1);
    if (scenario === 'edited while pending') fireEvent.change(tokens(), { target: { value: '90000' } });
    if (scenario === 'failure') await act(async () => reset.reject(new Error('reset failed')));
    else await act(async () => reset.resolve(DEFAULT_WIRE));
    expect(idle.value).toBe(scenario === 'failure' ? '15' : '30');
    expect(tokens().value).toBe(scenario === 'success' ? '' : scenario === 'failure' ? '80000' : '90000');
    expect((screen.getByText('pluginUi.save') as HTMLButtonElement).disabled).toBe(scenario === 'success');
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
  });

  it('keeps a rotation draft for retry when a save started during reset fails', async () => {
    const api = installElectronApi({ ...DEFAULT_WIRE, workerHardLimit: 12, isCustomized: true });
    const reset = Promise.withResolvers<Wire>();
    const save = Promise.withResolvers<Wire>();
    api.resetCollaborationSettings.mockReturnValueOnce(reset.promise);
    api.setCollaborationSetting.mockReturnValueOnce(save.promise);
    render(<CollaborationSection />);
    fireEvent.click(await screen.findByText('settings.collaboration.rotation.title'));
    const idle = screen.getByLabelText('settings.collaboration.rotation.idleMinutes') as HTMLInputElement;
    fireEvent.change(idle, { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    const button = screen.getByText('pluginUi.save') as HTMLButtonElement;
    fireEvent.click(button);
    expect(api.setCollaborationSetting).toHaveBeenCalledWith('botRotation', expect.objectContaining({ idleMinutes: 15 }));
    await act(async () => reset.resolve(DEFAULT_WIRE));
    expect(idle.value).toBe('15');
    api.getCollaborationSettings.mockResolvedValueOnce(DEFAULT_WIRE);
    await act(async () => save.reject(new Error('save failed')));
    expect(idle.value).toBe('15');
    expect(button.disabled).toBe(false);
  });

  it('renders the three worker limits', async () => {
    installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);

    await waitFor(() => {
      expect(screen.getByText('settings.collaboration.title')).toBeTruthy();
    });
    expect(limitInputs().map((i) => i.value)).toEqual(['5', '8', '30']);
    for (const input of limitInputs()) {
      expect(input.className).toContain('text-[var(--settings-input-text)]');
      expect(input.className).toContain('border-[var(--settings-input-border)]');
      expect(input.className).toContain('focus:border-[var(--settings-input-border-focus)]');
    }
  });

  it('falls back to the shared defaults, releasing idle Workers after 30 minutes, when settings cannot be read', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    api.getCollaborationSettings.mockRejectedValueOnce(new Error('unavailable'));
    render(<CollaborationSection />);

    await waitFor(() => {
      expect(limitInputs().map((i) => i.value)).toEqual(['5', '8', '30']);
    });
  });

  it('shows an explicitly saved zero so the user keeps auto-release off', async () => {
    installElectronApi({ ...DEFAULT_WIRE, workerIdleReleaseMinutes: 0, isCustomized: true });
    render(<CollaborationSection />);

    await waitFor(() => {
      expect(limitInputs().map((i) => i.value)).toEqual(['5', '8', '0']);
    });
  });

  it('writes the soft limit on change without waiting for blur', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    await waitFor(() => limitInputs());

    fireEvent.change(limitInputs()[0]!, { target: { value: '6' } });
    await waitFor(() => {
      expect(api.setCollaborationSetting).toHaveBeenCalledWith('workerSoftLimit', 6);
    });
  });

  it('lets Backspace clear either limit and only saves the replacement once', async () => {
    const user = userEvent.setup();
    const api = installElectronApi(DEFAULT_WIRE);
    const view = render(<CollaborationSection />);
    const [soft, hard] = await screen.findAllByRole<HTMLInputElement>('spinbutton');
    await user.click(hard!);
    await user.keyboard('{End}{Backspace}');
    expect(hard!.value).toBe('');
    await user.keyboard('1');
    expect(hard!.value).toBe('1');
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
    await user.keyboard('0{Enter}');
    expect(hard!.value).toBe('10');
    await user.click(soft!);
    await user.keyboard('{End}{Backspace}');
    expect(soft!.value).toBe('');
    await user.keyboard('3{Tab}');
    expect(api.setCollaborationSetting.mock.calls).toEqual([
      ['workerHardLimit', 10],
      ['workerSoftLimit', 3],
    ]);
    view.unmount();
    render(<CollaborationSection />);
    await waitFor(() => expect(limitInputs().map(input => input.value)).toEqual(['3', '10', '30']));
  });

  it('discards blank and invalid drafts and keeps the idle-release zero independent', async () => {
    const user = userEvent.setup();
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    const [soft, hard, idle] = await screen.findAllByRole<HTMLInputElement>('spinbutton');
    await user.clear(soft!);
    await user.tab();
    expect(soft!.value).toBe('5');
    await user.clear(hard!);
    await user.keyboard('0{Enter}');
    expect(hard!.value).toBe('8');
    fireEvent.change(soft!, { target: { value: '2.5' } });
    fireEvent.blur(soft!);
    expect(soft!.value).toBe('5');
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
    await user.clear(idle!);
    expect(api.setCollaborationSetting.mock.calls).toEqual([['workerIdleReleaseMinutes', 0]]);
  });

  it('keeps a possible two-digit prefix local even when the first digit is valid', async () => {
    const user = userEvent.setup();
    const api = installElectronApi({ ...DEFAULT_WIRE, workerHardLimit: 20 });
    render(<CollaborationSection />);
    const [soft, hard] = await screen.findAllByRole<HTMLInputElement>('spinbutton');
    await user.clear(soft!);
    await user.keyboard('1');
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
    await user.keyboard('5{Tab}');
    expect(hard!.min).toBe('15');
    await user.clear(hard!);
    await user.keyboard('1{Enter}');
    expect(api.setCollaborationSetting.mock.calls).toEqual([
      ['workerSoftLimit', 15],
      ['workerHardLimit', 15],
    ]);
  });

  it('discards an unfinished limit on Escape or restore without saving the prefix', async () => {
    const user = userEvent.setup();
    const api = installElectronApi({ ...DEFAULT_WIRE, workerHardLimit: 12, isCustomized: true });
    render(<CollaborationSection />);
    const hard = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerHardLimit');
    await user.clear(hard);
    await user.keyboard('1{Escape}');
    expect(hard.value).toBe('12');
    await user.clear(hard);
    await user.keyboard('1');
    await user.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    expect(hard.value).toBe('8');
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
    expect(api.resetCollaborationSettings).toHaveBeenCalledTimes(1);
  });

  it('recovers the saved value after a rejected write and allows a retry', async () => {
    const user = userEvent.setup();
    const api = installElectronApi(DEFAULT_WIRE);
    api.setCollaborationSetting.mockRejectedValueOnce(new Error('write failed'));
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');
    await user.clear(soft);
    await user.keyboard('3');
    await waitFor(() => expect(soft.value).toBe('5'));
    await user.clear(soft);
    await user.keyboard('3{Tab}');
    expect(soft.value).toBe('3');
    expect(api.setCollaborationSetting.mock.calls).toEqual([['workerSoftLimit', 3], ['workerSoftLimit', 3]]);
  });

  it('keeps the last confirmed soft limit when both pending writes and the recovery read fail', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    const first = Promise.withResolvers<Wire>();
    const second = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.change(soft, { target: { value: '6' } });
    fireEvent.change(soft, { target: { value: '7' } });
    expect(soft.value).toBe('7');
    api.getCollaborationSettings.mockRejectedValueOnce(new Error('Host unavailable'));
    await act(async () => {
      first.reject(new Error('Host unavailable'));
      second.reject(new Error('Host unavailable'));
    });

    expect(api.getCollaborationSettings).toHaveBeenCalledTimes(2);
    expect(soft.value).toBe('5');
    fireEvent.change(soft, { target: { value: '6' } });
    await waitFor(() => expect(api.setCollaborationSetting.mock.calls).toEqual([
      ['workerSoftLimit', 6], ['workerSoftLimit', 7], ['workerSoftLimit', 6],
    ]));
    expect(soft.value).toBe('6');
  });

  it.each(['before', 'after'])('uses the confirmed hard limit when its reply arrives %s a failed soft-limit recovery', async (order) => {
    const initial = { ...DEFAULT_WIRE, workerSoftLimit: 4, workerHardLimit: 9, isCustomized: true };
    const api = installElectronApi(initial);
    const hardWrite = Promise.withResolvers<Wire>();
    const softWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(hardWrite.promise).mockReturnValueOnce(softWrite.promise);
    render(<CollaborationSection />);
    const [soft, hard] = await screen.findAllByRole<HTMLInputElement>('spinbutton');

    fireEvent.change(hard!, { target: { value: '12' } });
    fireEvent.change(soft!, { target: { value: '8' } });
    expect(soft!.value).toBe('8');
    const acknowledgeHard = () => act(async () => {
      hardWrite.resolve({ ...initial, workerHardLimit: 12 });
    });
    if (order === 'before') {
      await acknowledgeHard();
      expect(soft!.value).toBe('8');
    }

    api.getCollaborationSettings.mockRejectedValueOnce(new Error('Host unavailable'));
    await act(async () => softWrite.reject(new Error('Host unavailable')));
    expect(soft!.value).toBe('4');
    if (order === 'after') {
      expect(hard!.value).toBe('9');
      await acknowledgeHard();
    }
    expect(hard!.value).toBe('12');
    expect(soft!.max).toBe('12');
  });

  it('ignores a failed save from the previous account before the settings page remounts', async () => {
    const previousOwner = getDataOwnerGeneration();
    setDataOwnerGeneration('owner-a');
    try {
      const api = installElectronApi(DEFAULT_WIRE);
      const write = Promise.withResolvers<Wire>();
      api.setCollaborationSetting.mockReturnValueOnce(write.promise);
      const view = render(<CollaborationSection key="owner-a" />);
      const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');
      fireEvent.change(soft, { target: { value: '6' } });

      await act(async () => {
        setDataOwnerGeneration('owner-b');
        write.reject(new Error('Owner changed'));
      });
      expect(api.getCollaborationSettings).toHaveBeenCalledTimes(1);
      const nextApi = installElectronApi({ ...DEFAULT_WIRE, workerSoftLimit: 4 });
      view.rerender(<CollaborationSection key="owner-b" />);
      expect((await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit')).value).toBe('4');
      expect(nextApi.setCollaborationSetting).not.toHaveBeenCalled();
    } finally {
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it.each([
    ['number', 'before'],
    ['number', 'after'],
    ['model', 'before'],
    ['model', 'after'],
  ])('reports a reset failure during a %s edit when reset settles %s the edit without replacing it', async (field, order) => {
    const initial = { ...DEFAULT_WIRE, workerHardLimit: 12, isCustomized: true };
    const api = installElectronApi(initial);
    const reset = Promise.withResolvers<Wire>();
    const edit = Promise.withResolvers<Wire>();
    api.resetCollaborationSettings.mockReturnValueOnce(reset.promise);
    api.setCollaborationSetting.mockReturnValueOnce(edit.promise);
    render(<CollaborationSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.defaults.restore' }));
    const [soft, hard] = limitInputs();
    if (field === 'number') fireEvent.change(soft!, { target: { value: '6' } });
    else fireEvent.click(screen.getByText('choose'));
    expect(api.setCollaborationSetting).toHaveBeenCalledTimes(1);
    const saved = field === 'number'
      ? { ...initial, workerSoftLimit: 6 }
      : { ...initial, remoteWorkerModel: { agent: 'codex', model: 'gpt-5.5', effort: 'high' } };
    if (order === 'after') await act(async () => edit.resolve(saved));
    await act(async () => reset.reject(new Error('reset failed')));
    if (order === 'before') await act(async () => edit.resolve(saved));

    expect(toast.error).toHaveBeenCalledExactlyOnceWith('settings.defaults.restoreFailed');
    expect(toast.success).not.toHaveBeenCalled();
    expect(api.getCollaborationSettings).toHaveBeenCalledTimes(1);
    expect(hard!.value).toBe('12');
    if (field === 'number') expect(soft!.value).toBe('6');
    else expect(screen.getByText('gpt-5.5/high')).toBeTruthy();
  });

  it('does not report a reset failure superseded by a second successful reset', async () => {
    const api = installElectronApi({ ...DEFAULT_WIRE, workerHardLimit: 12, isCustomized: true });
    const first = Promise.withResolvers<Wire>();
    api.resetCollaborationSettings.mockReturnValueOnce(first.promise);
    render(<CollaborationSection />);
    const reset = await screen.findByRole('button', { name: 'settings.defaults.restore' });
    fireEvent.click(reset);
    await act(async () => { fireEvent.click(reset); });
    await act(async () => first.reject(new Error('earlier reset failed')));

    expect(api.resetCollaborationSettings).toHaveBeenCalledTimes(2);
    expect(api.getCollaborationSettings).toHaveBeenCalledTimes(1);
    expect(limitInputs()[1]!.value).toBe('8');
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith('settings.defaults.restored');
  });

  it('recovers saved limits when a numeric edit and a following remote-model change both fail', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    const softWrite = Promise.withResolvers<Wire>();
    const modelWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(softWrite.promise).mockReturnValueOnce(modelWrite.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.change(soft, { target: { value: '6' } });
    fireEvent.click(screen.getByText('choose'));
    await act(async () => {
      softWrite.reject(new Error('soft failed'));
      modelWrite.reject(new Error('model failed'));
    });

    await screen.findByText('automatic');
    expect(soft.value).toBe('5');
    expect(api.getCollaborationSettings).toHaveBeenCalledTimes(2);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('localAgent.saveFailed');
  });

  it('rolls back to the confirmed snapshot and accepts an earlier confirmed write when remote-model recovery read fails', async () => {
    const initial = { ...DEFAULT_WIRE, workerSoftLimit: 4, workerHardLimit: 9, isCustomized: true };
    const api = installElectronApi(initial);
    const hardWrite = Promise.withResolvers<Wire>();
    const softWrite = Promise.withResolvers<Wire>();
    const modelWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting
      .mockReturnValueOnce(hardWrite.promise)
      .mockReturnValueOnce(softWrite.promise)
      .mockReturnValueOnce(modelWrite.promise);
    render(<CollaborationSection />);
    const [soft, hard] = await screen.findAllByRole<HTMLInputElement>('spinbutton');

    fireEvent.change(hard!, { target: { value: '12' } });
    fireEvent.change(soft!, { target: { value: '8' } });
    fireEvent.click(screen.getByText('choose'));
    api.getCollaborationSettings.mockRejectedValueOnce(new Error('read failed'));
    await act(async () => {
      softWrite.reject(new Error('soft failed'));
      modelWrite.reject(new Error('model failed'));
    });

    await screen.findByText('automatic');
    expect(soft!.value).toBe('4');
    expect(hard!.value).toBe('9');
    await act(async () => {
      hardWrite.resolve({ ...initial, workerHardLimit: 12 });
    });
    expect(hard!.value).toBe('12');
    expect(soft!.max).toBe('12');
  });

  it('recovers saved limits when a numeric edit and restore-defaults both fail', async () => {
    const api = installElectronApi({ ...DEFAULT_WIRE, isCustomized: false });
    const softWrite = Promise.withResolvers<Wire>();
    const resetWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(softWrite.promise);
    api.resetCollaborationSettings.mockReturnValueOnce(resetWrite.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.change(soft, { target: { value: '6' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    await act(async () => {
      softWrite.reject(new Error('soft failed'));
      resetWrite.reject(new Error('reset failed'));
    });

    expect(soft.value).toBe('5');
    expect(api.getCollaborationSettings).toHaveBeenCalledTimes(2);
    expect(toast.error).toHaveBeenCalledWith('settings.defaults.restoreFailed');
  });

  it('rolls back to defaults when a numeric edit and restore-defaults fail and the recovery read also fails', async () => {
    const api = installElectronApi({ ...DEFAULT_WIRE, isCustomized: false });
    const softWrite = Promise.withResolvers<Wire>();
    const resetWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(softWrite.promise);
    api.resetCollaborationSettings.mockReturnValueOnce(resetWrite.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.change(soft, { target: { value: '6' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    api.getCollaborationSettings.mockRejectedValueOnce(new Error('read failed'));
    await act(async () => {
      softWrite.reject(new Error('soft failed'));
      resetWrite.reject(new Error('reset failed'));
    });

    expect(soft.value).toBe('5');
    expect(screen.queryByRole('button', { name: 'settings.defaults.restore' })).toBeNull();
  });

  it('suppresses stale error toasts when a remote-model or restore write rejects after unmount', async () => {
    const api = installElectronApi({ ...DEFAULT_WIRE, isCustomized: true });
    const modelWrite = Promise.withResolvers<Wire>();
    const resetWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(modelWrite.promise);
    api.resetCollaborationSettings.mockReturnValueOnce(resetWrite.promise);
    const view = render(<CollaborationSection />);
    await screen.findByText('automatic');

    fireEvent.click(screen.getByText('choose'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    view.unmount();
    await act(async () => {
      modelWrite.reject(new Error('late model error'));
      resetWrite.reject(new Error('late reset error'));
    });

    expect(toast.error).not.toHaveBeenCalled();
  });

  it('suppresses stale error toasts when a remote-model or restore write rejects after switching accounts', async () => {
    const previousOwner = getDataOwnerGeneration();
    setDataOwnerGeneration('owner-a');
    try {
      const api = installElectronApi({ ...DEFAULT_WIRE, isCustomized: true });
      const modelWrite = Promise.withResolvers<Wire>();
      const resetWrite = Promise.withResolvers<Wire>();
      api.setCollaborationSetting.mockReturnValueOnce(modelWrite.promise);
      api.resetCollaborationSettings.mockReturnValueOnce(resetWrite.promise);
      render(<CollaborationSection />);
      await screen.findByText('automatic');

      fireEvent.click(screen.getByText('choose'));
      fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
      await act(async () => {
        setDataOwnerGeneration('owner-b');
        modelWrite.reject(new Error('stale owner model error'));
        resetWrite.reject(new Error('stale owner reset error'));
      });

      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('keeps the failed numeric edit toast out of silence when a following remote-model change succeeds', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    const softWrite = Promise.withResolvers<Wire>();
    const modelWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(softWrite.promise).mockReturnValueOnce(modelWrite.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.change(soft, { target: { value: '6' } });
    fireEvent.click(screen.getByText('choose'));
    await act(async () => {
      softWrite.reject(new Error('soft failed'));
      modelWrite.resolve({ ...DEFAULT_WIRE, isCustomized: true, remoteWorkerModel: { agent: 'codex', model: 'gpt-5.5', effort: 'high' } } as Wire);
    });

    await screen.findByText('gpt-5.5/high');
    expect(soft.value).toBe('5');
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('localAgent.saveFailed');
  });

  it('handles reverse settlement order when a remote-model reply lands before a failed numeric edit', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    const softWrite = Promise.withResolvers<Wire>();
    const modelWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(softWrite.promise).mockReturnValueOnce(modelWrite.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.change(soft, { target: { value: '6' } });
    fireEvent.click(screen.getByText('choose'));
    await act(async () => {
      modelWrite.resolve({ ...DEFAULT_WIRE, isCustomized: true, remoteWorkerModel: { agent: 'codex', model: 'gpt-5.5', effort: 'high' } } as Wire);
    });
    await act(async () => {
      softWrite.reject(new Error('soft failed'));
    });

    await screen.findByText('gpt-5.5/high');
    expect(soft.value).toBe('5');
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('localAgent.saveFailed');
  });

  it('emits only one error toast when a remote-model failure settles before an earlier failed numeric edit', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    const softWrite = Promise.withResolvers<Wire>();
    const modelWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(softWrite.promise).mockReturnValueOnce(modelWrite.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.change(soft, { target: { value: '6' } });
    fireEvent.click(screen.getByText('choose'));
    await act(async () => {
      modelWrite.reject(new Error('model failed'));
    });
    await act(async () => {
      softWrite.reject(new Error('soft failed'));
    });

    await screen.findByText('automatic');
    expect(soft.value).toBe('5');
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('localAgent.saveFailed');
  });

  it.each(['before', 'after'])('reports a failed remote-model save once when it settles %s a later numeric save and keeps every edit', async (order) => {
    const user = userEvent.setup();
    const api = installElectronApi(DEFAULT_WIRE);
    const modelWrite = Promise.withResolvers<Wire>();
    const softWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(modelWrite.promise).mockReturnValueOnce(softWrite.promise);
    render(<CollaborationSection />);
    const [soft, hard] = await screen.findAllByRole<HTMLInputElement>('spinbutton');

    fireEvent.click(screen.getByText('choose'));
    fireEvent.change(soft!, { target: { value: '6' } });
    await user.clear(hard!);
    await user.keyboard('1');
    const rejectModel = () => act(async () => modelWrite.reject(new Error('model failed')));
    const acknowledgeSoft = () => act(async () => {
      softWrite.resolve({ ...DEFAULT_WIRE, workerSoftLimit: 6, isCustomized: true });
    });
    if (order === 'before') {
      await rejectModel();
      expect(soft!.value).toBe('6');
      expect(hard!.value).toBe('1');
      await acknowledgeSoft();
    } else {
      await acknowledgeSoft();
      expect(toast.error).not.toHaveBeenCalled();
      await rejectModel();
    }

    expect(screen.getByText('automatic')).toBeTruthy();
    expect(soft!.value).toBe('6');
    expect(hard!.value).toBe('1');
    expect(vi.mocked(toast.error).mock.calls).toEqual([['localAgent.saveFailed']]);
    expect(api.getCollaborationSettings).toHaveBeenCalledTimes(1);

    const retry = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByText('choose'));
    const choice = { agent: 'codex', model: 'gpt-5.5', effort: 'high' };
    await act(async () => {
      retry.resolve({ ...DEFAULT_WIRE, workerSoftLimit: 6, isCustomized: true, remoteWorkerModel: choice } as Wire);
    });
    expect(api.setCollaborationSetting.mock.calls).toEqual([
      ['remoteWorkerModel', choice], ['workerSoftLimit', 6], ['remoteWorkerModel', choice],
    ]);
    expect(screen.getByText('gpt-5.5/high')).toBeTruthy();
    expect(soft!.value).toBe('6');
    expect(hard!.value).toBe('1');
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it.each(['model', 'number'])('reports once and restores saved values when a remote-model save and a later numeric save both fail, %s first', async (first) => {
    const api = installElectronApi(DEFAULT_WIRE);
    const modelWrite = Promise.withResolvers<Wire>();
    const softWrite = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(modelWrite.promise).mockReturnValueOnce(softWrite.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.click(screen.getByText('choose'));
    fireEvent.change(soft, { target: { value: '6' } });
    const writes = first === 'model' ? [modelWrite, softWrite] : [softWrite, modelWrite];
    for (const write of writes) await act(async () => write.reject(new Error('write failed')));

    expect(screen.getByText('automatic')).toBeTruthy();
    expect(soft.value).toBe('5');
    expect(vi.mocked(toast.error).mock.calls).toEqual([['localAgent.saveFailed']]);
  });

  it('drops an unreported remote-model failure once the same choice is retried and saved', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    const modelWrite = Promise.withResolvers<Wire>();
    const softWrite = Promise.withResolvers<Wire>();
    const retry = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(modelWrite.promise)
      .mockReturnValueOnce(softWrite.promise).mockReturnValueOnce(retry.promise);
    render(<CollaborationSection />);
    const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');

    fireEvent.click(screen.getByText('choose'));
    fireEvent.change(soft, { target: { value: '6' } });
    await act(async () => modelWrite.reject(new Error('model failed')));
    fireEvent.click(screen.getByText('choose'));
    const saved = { ...DEFAULT_WIRE, workerSoftLimit: 6, isCustomized: true };
    await act(async () => softWrite.resolve(saved));
    await act(async () => {
      retry.resolve({ ...saved, remoteWorkerModel: { agent: 'codex', model: 'gpt-5.5', effort: 'high' } } as Wire);
    });

    expect(screen.getByText('gpt-5.5/high')).toBeTruthy();
    expect(soft.value).toBe('6');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(['switching accounts', 'leaving the page', 'restoring defaults'])('keeps a late remote-model failure silent after a numeric edit and %s', async (event) => {
    const previousOwner = getDataOwnerGeneration();
    setDataOwnerGeneration('owner-a');
    try {
      const api = installElectronApi({ ...DEFAULT_WIRE, isCustomized: true });
      const modelWrite = Promise.withResolvers<Wire>();
      api.setCollaborationSetting.mockReturnValueOnce(modelWrite.promise);
      const view = render(<CollaborationSection />);
      const soft = await screen.findByLabelText<HTMLInputElement>('settings.collaboration.workerSoftLimit');
      fireEvent.click(screen.getByText('choose'));
      await act(async () => { fireEvent.change(soft, { target: { value: '6' } }); });
      await act(async () => {
        if (event === 'switching accounts') setDataOwnerGeneration('owner-b');
        else if (event === 'leaving the page') view.unmount();
        else fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
      });
      await act(async () => modelWrite.reject(new Error('late model error')));

      expect(toast.error).not.toHaveBeenCalled();
      expect(api.getCollaborationSettings).toHaveBeenCalledTimes(1);
    } finally {
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  });

  it('ignores older save replies during editing, after another commit and after reset', async () => {
    const user = userEvent.setup();
    const api = installElectronApi(DEFAULT_WIRE);
    const first = Promise.withResolvers<Wire>();
    const second = Promise.withResolvers<Wire>();
    const third = Promise.withResolvers<Wire>();
    api.setCollaborationSetting.mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    render(<CollaborationSection />);
    const [soft, hard] = await screen.findAllByRole<HTMLInputElement>('spinbutton');
    await user.clear(soft!);
    await user.keyboard('3');
    await user.clear(hard!);
    await user.keyboard('1');
    await act(async () => first.resolve({ ...DEFAULT_WIRE, workerSoftLimit: 3, isCustomized: true }));
    expect(hard!.value).toBe('1');
    await user.keyboard('0');
    await user.clear(hard!);
    await user.keyboard('12');
    await act(async () => second.resolve({ ...DEFAULT_WIRE, workerSoftLimit: 3, workerHardLimit: 10 }));
    expect(hard!.value).toBe('12');
    await user.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    await act(async () => third.resolve({ ...DEFAULT_WIRE, workerHardLimit: 12, isCustomized: true }));
    expect(limitInputs().map(input => input.value)).toEqual(['5', '8', '30']);
    expect(api.resetCollaborationSettings).toHaveBeenCalledTimes(1);
  });

  it('clamps the soft limit to the current hard limit', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    await waitFor(() => limitInputs());

    fireEvent.change(limitInputs()[0]!, { target: { value: '99' } });
    await waitFor(() => {
      expect(api.setCollaborationSetting).toHaveBeenCalledWith('workerSoftLimit', 8);
    });
  });

  it('clamps the hard limit between the current soft limit and 20', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    await waitFor(() => limitInputs());

    fireEvent.change(limitInputs()[1]!, { target: { value: '99' } });
    await waitFor(() => {
      expect(api.setCollaborationSetting).toHaveBeenCalledWith('workerHardLimit', 20);
    });

    fireEvent.change(limitInputs()[1]!, { target: { value: '1' } });
    expect(api.setCollaborationSetting).toHaveBeenCalledTimes(1);
    fireEvent.blur(limitInputs()[1]!);
    await waitFor(() => {
      expect(api.setCollaborationSetting).toHaveBeenCalledWith('workerHardLimit', 5);
    });
  });

  it('clamps the idle-release minutes into range and truncates decimals', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    await waitFor(() => limitInputs());

    fireEvent.change(limitInputs()[2]!, { target: { value: '999' } });
    await waitFor(() => {
      expect(api.setCollaborationSetting).toHaveBeenCalledWith('workerIdleReleaseMinutes', 120);
    });

    fireEvent.change(limitInputs()[2]!, { target: { value: '7.9' } });
    await waitFor(() => {
      expect(api.setCollaborationSetting).toHaveBeenCalledWith('workerIdleReleaseMinutes', 7);
    });
  });
});

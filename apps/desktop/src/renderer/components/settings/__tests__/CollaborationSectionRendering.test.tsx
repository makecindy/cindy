// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CollaborationSection } from '../CollaborationSection';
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

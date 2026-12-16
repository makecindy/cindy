// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

  it.each([
    [0, 'workerSoftLimit', '3'],
    [1, 'workerHardLimit', '10'],
  ] as const)('allows replacing the last digit without saving an empty value or a partial lower limit for input %i', async (index, key, text) => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    const input = (await waitFor(() => limitInputs()))[index]!;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    if (text === '10') {
      fireEvent.change(input, { target: { value: '1' } });
      expect(input.value).toBe('1');
    }
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: text } });
    expect(input.value).toBe(text);
    expect(api.setCollaborationSetting).toHaveBeenCalledWith(key, Number(text));
    fireEvent.blur(input);
    await waitFor(() => expect(input.value).toBe(text));
    expect(api.setCollaborationSetting).toHaveBeenCalledTimes(1);
  });

  it('cancels an unfinished hard limit without writing it', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    const hard = (await waitFor(() => limitInputs()))[1]!;
    fireEvent.focus(hard);
    fireEvent.change(hard, { target: { value: '' } });
    fireEvent.change(hard, { target: { value: '1' } });
    fireEvent.keyDown(hard, { key: 'Escape' });
    fireEvent.blur(hard);
    expect(hard.value).toBe('8');
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();
  });

  it('keeps the saved limit when leaving an empty field and clamps an unfinished number on Enter', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);
    const hard = (await waitFor(() => limitInputs()))[1]!;
    fireEvent.focus(hard);
    fireEvent.change(hard, { target: { value: '' } });
    fireEvent.blur(hard);
    expect(hard.value).toBe('8');
    expect(api.setCollaborationSetting).not.toHaveBeenCalled();

    fireEvent.focus(hard);
    fireEvent.change(hard, { target: { value: '' } });
    fireEvent.change(hard, { target: { value: '1' } });
    fireEvent.keyDown(hard, { key: 'Enter' });
    await waitFor(() => expect(hard.value).toBe('5'));
    expect(api.setCollaborationSetting).toHaveBeenCalledTimes(1);
    expect(api.setCollaborationSetting).toHaveBeenCalledWith('workerHardLimit', 5);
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

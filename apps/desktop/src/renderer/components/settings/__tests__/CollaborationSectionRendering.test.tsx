// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CollaborationSection } from '../CollaborationSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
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
  workerIdleReleaseMinutes: 0,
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

  it('renders the three worker limits', async () => {
    installElectronApi(DEFAULT_WIRE);
    render(<CollaborationSection />);

    await waitFor(() => {
      expect(screen.getByText('settings.collaboration.title')).toBeTruthy();
    });
    expect(limitInputs().map((i) => i.value)).toEqual(['5', '8', '0']);
    for (const input of limitInputs()) {
      expect(input.className).toContain('text-[var(--settings-input-text)]');
      expect(input.className).toContain('border-[var(--settings-input-border)]');
      expect(input.className).toContain('focus:border-[var(--settings-input-border-focus)]');
    }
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

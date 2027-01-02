// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toast } from '@/lib/toast';
import { AgentResourceSection } from '../AgentResourceSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/components/ui/switch', () => ({
  Switch: (props: { checked: boolean; onCheckedChange: (next: boolean) => void; ['aria-label']?: string }) => (
    <button
      role="switch"
      aria-checked={props.checked}
      aria-label={props['aria-label']}
      onClick={() => props.onCheckedChange(!props.checked)}
    />
  ),
}));

function visiblePresetHint(): string | null {
  const shown = Array.from(document.querySelectorAll('[data-preset-hint]')).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true',
  );
  expect(shown).toHaveLength(1);
  return shown[0]?.textContent ?? null;
}

type WireShape = {
  maxConcurrentCommands: number;
  processPriority: 'normal' | 'low' | 'lowest';
  capToolchainThreads: boolean;
  maxDelegationDepth: number;
  saveWhenPowerIsShort?: boolean;
  isCustomized: boolean;
  customizedKeys: string[];
  defaults: {
    maxConcurrentCommands: number;
    processPriority: 'normal' | 'low' | 'lowest';
    capToolchainThreads: boolean;
    maxDelegationDepth: number;
  };
};

const DEFAULT_WIRE: WireShape = {
  maxConcurrentCommands: 0,
  processPriority: 'normal',
  capToolchainThreads: false,
  maxDelegationDepth: 4,
  isCustomized: false,
  customizedKeys: [],
  defaults: { maxConcurrentCommands: 0, processPriority: 'normal', capToolchainThreads: false, maxDelegationDepth: 4 },
};

function settingInput(id: string): HTMLInputElement {
  return document.querySelector(`[data-setting-id="${id}"]`) as HTMLInputElement;
}
const concurrencyInput = () => settingInput('settings.agentResource.maxConcurrent');
const delegationDepthInput = () => settingInput('settings.agentResource.delegationDepth');

function installElectronApi(initial: WireShape, platform = 'win32') {
  let current = { ...initial };
  const settingsGet = vi.fn(async () => current);
  const settingsSet = vi.fn(async (key: string, value: number | string | boolean) => {
    current = { ...current, [key]: value, isCustomized: true };
    return current;
  });
  const settingsReset = vi.fn(async () => {
    current = { ...DEFAULT_WIRE };
    return current;
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform,
    maker: {
      agentResourceSettingsGet: settingsGet,
      agentResourceSettingsSet: settingsSet,
      agentResourceSettingsReset: settingsReset,
    },
  };
  return { settingsGet, settingsSet, settingsReset };
}

describe('AgentResourceSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
  });

  it('renders defaults with the full-speed preset highlighted', async () => {
    installElectronApi(DEFAULT_WIRE);
    render(<AgentResourceSection />);

    await waitFor(() => {
      expect(screen.getByText('settings.agentResource.title')).toBeTruthy();
    });
    const fullBtn = screen.getByText('settings.agentResource.presets.full');
    expect(fullBtn.getAttribute('aria-checked')).toBe('true');
    expect(visiblePresetHint()).toBe('settings.agentResource.presetHints.full');
    const numberInput = concurrencyInput();
    expect(numberInput.value).toBe('0');
    expect(delegationDepthInput().value).toBe('4');
    expect(numberInput.className).toContain('text-[var(--settings-input-text)]');
    expect(numberInput.className).toContain('border-[var(--settings-input-border)]');
    expect(numberInput.className).toContain('focus:border-[var(--settings-input-border-focus)]');
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  });

  it('highlights balanced by default, sized by the computer being configured', async () => {
    const defaults = { maxConcurrentCommands: 23, processPriority: 'low' as const, capToolchainThreads: true, maxDelegationDepth: 4 };
    const api = installElectronApi({ ...DEFAULT_WIRE, ...defaults, defaults });
    render(<AgentResourceSection />);
    const balanced = await screen.findByText('settings.agentResource.presets.balanced');
    expect(balanced.getAttribute('aria-checked')).toBe('true');
    expect(visiblePresetHint()).toBe('settings.agentResource.presetHints.balanced');

    fireEvent.click(screen.getByText('settings.agentResource.presets.full'));
    await waitFor(() => expect(api.settingsSet).toHaveBeenCalledWith('capToolchainThreads', false));
    await waitFor(() => expect(balanced.getAttribute('aria-disabled') ?? 'false').toBe('false'));
    fireEvent.click(balanced);
    await waitFor(() => expect(api.settingsSet).toHaveBeenCalledWith('maxConcurrentCommands', 23));
  });

  it('lists auto first, ahead of the two fixed presets', async () => {
    installElectronApi(DEFAULT_WIRE);
    render(<AgentResourceSection />);
    const presets = await screen.findByRole('radiogroup', { name: 'settings.agentResource.preset' });
    expect(within(presets).getAllByRole('radio').map((option) => option.textContent)).toEqual([
      'settings.agentResource.presets.balanced',
      'settings.agentResource.presets.full',
      'settings.agentResource.presets.background',
    ]);
  });

  it('offers power saving only on a Mac and leaves the preset alone when it is switched off', async () => {
    const wire = { ...DEFAULT_WIRE, saveWhenPowerIsShort: true };
    installElectronApi(wire);
    render(<AgentResourceSection />);
    await waitFor(() => screen.getByText('settings.agentResource.title'));
    expect(screen.queryByRole('switch', { name: 'settings.agentResource.powerSaving' })).toBeNull();
    cleanup();

    const api = installElectronApi(wire, 'darwin');
    render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch', { name: 'settings.agentResource.powerSaving' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    await waitFor(() => expect(api.settingsSet).toHaveBeenCalledWith('saveWhenPowerIsShort', false));
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(visiblePresetHint()).toBe('settings.agentResource.presetHints.full');
  });

  it('applies a preset by writing all three fields', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<AgentResourceSection />);
    await waitFor(() => screen.getByText('settings.agentResource.presets.background'));

    fireEvent.click(screen.getByText('settings.agentResource.presets.background'));

    await waitFor(() => {
      expect(api.settingsSet).toHaveBeenCalledTimes(3);
    });
    expect(api.settingsSet).toHaveBeenNthCalledWith(1, 'maxConcurrentCommands', 2);
    expect(api.settingsSet).toHaveBeenNthCalledWith(2, 'processPriority', 'lowest');
    expect(api.settingsSet).toHaveBeenNthCalledWith(3, 'capToolchainThreads', true);
    await waitFor(() => {
      expect(
        screen
          .getByText('settings.agentResource.presets.background')
          .getAttribute('aria-checked'),
      ).toBe('true');
    });
  });

  it('shows the custom hint when values match no preset', async () => {
    installElectronApi({
      ...DEFAULT_WIRE,
      maxConcurrentCommands: 7,
      processPriority: 'lowest',
      capToolchainThreads: false,
      isCustomized: true,
      customizedKeys: ['maxConcurrentCommands', 'processPriority'],
    });
    render(<AgentResourceSection />);

    await waitFor(() => {
      expect(visiblePresetHint()).toBe('settings.agentResource.presetHints.custom');
    });
    for (const preset of ['full', 'balanced', 'background']) {
      expect(
        screen.getByText(`settings.agentResource.presets.${preset}`).getAttribute('aria-checked'),
      ).toBe('false');
    }
  });

  it('refetches authoritative state when a preset write fails mid-sequence', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    api.settingsSet.mockImplementationOnce(async (key: string, value: number | string | boolean) => {
      return { ...DEFAULT_WIRE, [key]: value, isCustomized: true };
    });
    api.settingsSet.mockImplementationOnce(async () => {
      throw new Error('write failed');
    });
    render(<AgentResourceSection />);
    await waitFor(() => screen.getByText('settings.agentResource.presets.background'));
    const getCallsBefore = api.settingsGet.mock.calls.length;

    fireEvent.click(screen.getByText('settings.agentResource.presets.background'));

    await waitFor(() => {
      expect(api.settingsGet.mock.calls.length).toBeGreaterThan(getCallsBefore);
    });
  });

  it('ignores a second preset click while the first three-key sequence is in flight', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    let releaseFirstWrite: (() => void) | null = null;
    api.settingsSet.mockImplementationOnce(
      (key: string, value: number | string | boolean) =>
        new Promise((resolve) => {
          releaseFirstWrite = () =>
            resolve({ ...DEFAULT_WIRE, [key]: value, isCustomized: true });
        }),
    );
    render(<AgentResourceSection />);
    await waitFor(() => screen.getByText('settings.agentResource.presets.background'));

    fireEvent.click(screen.getByText('settings.agentResource.presets.background'));
    fireEvent.click(screen.getByText('settings.agentResource.presets.full'));

    releaseFirstWrite!();
    await waitFor(() => {
      expect(api.settingsSet).toHaveBeenCalledTimes(3);
    });
    expect(api.settingsSet.mock.calls.map((c) => c[0])).toEqual([
      'maxConcurrentCommands',
      'processPriority',
      'capToolchainThreads',
    ]);
  });

  it('discards a late failure-refetch snapshot when a newer write landed meanwhile', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    api.settingsSet.mockImplementationOnce(async (key: string, value: number | string | boolean) => {
      return { ...DEFAULT_WIRE, [key]: value, isCustomized: true };
    });
    api.settingsSet.mockImplementationOnce(async () => {
      throw new Error('write failed');
    });
    let releaseStaleGet: (() => void) | null = null;
    api.settingsGet.mockImplementationOnce(async () => DEFAULT_WIRE);
    api.settingsGet.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseStaleGet = () => resolve({ ...DEFAULT_WIRE, maxConcurrentCommands: 2 });
        }),
    );
    render(<AgentResourceSection />);
    await waitFor(() => screen.getByText('settings.agentResource.presets.background'));

    fireEvent.click(screen.getByText('settings.agentResource.presets.background'));
    await waitFor(() => {
      expect(api.settingsGet).toHaveBeenCalledTimes(2);
    });

    fireEvent.change(concurrencyInput(), { target: { value: '7' } });
    fireEvent.blur(concurrencyInput());
    await waitFor(() => {
      expect((concurrencyInput() as HTMLInputElement).value).toBe('7');
    });

    releaseStaleGet!();
    await new Promise((r) => setTimeout(r, 0));
    expect((concurrencyInput() as HTMLInputElement).value).toBe('7');
  });

  it('keeps concurrency edits as draft and only commits valid values on blur', async () => {
    const api = installElectronApi({
      ...DEFAULT_WIRE,
      maxConcurrentCommands: 10,
      isCustomized: true,
    });
    render(<AgentResourceSection />);
    await waitFor(() => concurrencyInput());

    fireEvent.change(concurrencyInput(), { target: { value: '0' } });
    fireEvent.change(concurrencyInput(), { target: { value: '20' } });
    expect(api.settingsSet).not.toHaveBeenCalled();

    fireEvent.blur(concurrencyInput());
    await waitFor(() => {
      expect(api.settingsSet).toHaveBeenCalledTimes(1);
    });
    expect(api.settingsSet).toHaveBeenCalledWith('maxConcurrentCommands', 20);

    for (const bad of ['-1', '3.5', '99', '']) {
      fireEvent.change(concurrencyInput(), { target: { value: bad } });
      fireEvent.blur(concurrencyInput());
    }
    expect(api.settingsSet).toHaveBeenCalledTimes(1);
    expect((concurrencyInput() as HTMLInputElement).value).toBe('20');

    fireEvent.change(concurrencyInput(), { target: { value: '20' } });
    fireEvent.blur(concurrencyInput());
    expect(api.settingsSet).toHaveBeenCalledTimes(1);
  });

  it('keeps delegation depth edits as draft and only commits valid values on blur', async () => {
    const api = installElectronApi({
      ...DEFAULT_WIRE,
      maxDelegationDepth: 4,
      isCustomized: true,
    });
    render(<AgentResourceSection />);
    await waitFor(() => delegationDepthInput());

    fireEvent.change(delegationDepthInput(), { target: { value: '0' } });
    fireEvent.change(delegationDepthInput(), { target: { value: '8' } });
    expect(api.settingsSet).not.toHaveBeenCalled();

    fireEvent.blur(delegationDepthInput());
    await waitFor(() => {
      expect(api.settingsSet).toHaveBeenCalledTimes(1);
    });
    expect(api.settingsSet).toHaveBeenCalledWith('maxDelegationDepth', 8);
    expect(delegationDepthInput().value).toBe('8');

    for (const bad of ['-1', '3.5', '17', '']) {
      fireEvent.change(delegationDepthInput(), { target: { value: bad } });
      fireEvent.blur(delegationDepthInput());
    }
    expect(api.settingsSet).toHaveBeenCalledTimes(1);
    expect(delegationDepthInput().value).toBe('8');

    fireEvent.change(delegationDepthInput(), { target: { value: '0' } });
    fireEvent.blur(delegationDepthInput());
    await waitFor(() => {
      expect(api.settingsSet).toHaveBeenCalledWith('maxDelegationDepth', 0);
    });
    expect(api.settingsSet).toHaveBeenCalledTimes(2);
    fireEvent.blur(delegationDepthInput());
    expect(api.settingsSet).toHaveBeenCalledTimes(2);
  });

  it('persists single-field edits through the settings IPC', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    render(<AgentResourceSection />);
    await waitFor(() => concurrencyInput());

    fireEvent.change(concurrencyInput(), { target: { value: '5' } });
    fireEvent.blur(concurrencyInput());
    await waitFor(() => {
      expect(api.settingsSet).toHaveBeenCalledWith('maxConcurrentCommands', 5);
    });

    fireEvent.click(screen.getByText('settings.agentResource.priorityOptions.low'));
    await waitFor(() => {
      expect(api.settingsSet).toHaveBeenCalledWith('processPriority', 'low');
    });

    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => {
      expect(api.settingsSet).toHaveBeenCalledWith('capToolchainThreads', true);
    });
  });

  it('rolls back to the last confirmed state when save and refetch both fail', async () => {
    const settingsGet = vi
      .fn<() => Promise<WireShape>>()
      .mockResolvedValueOnce(DEFAULT_WIRE)
      .mockRejectedValueOnce(new Error('host offline'));
    const settingsSet = vi
      .fn<(key: string, value: number | string | boolean) => Promise<WireShape>>()
      .mockRejectedValueOnce(new Error('host offline'));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        agentResourceSettingsGet: settingsGet,
        agentResourceSettingsSet: settingsSet,
        agentResourceSettingsReset: vi.fn(),
      },
    };

    render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.agentResource.saveFailed');
    });
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('false');
    });
    expect(screen.getByText('settings.agentResource.presets.full').getAttribute('aria-checked')).toBe('true');
  });

  it('rolls back to the last confirmed state when preset save and refetch both fail', async () => {
    const settingsGet = vi
      .fn<() => Promise<WireShape>>()
      .mockResolvedValueOnce(DEFAULT_WIRE)
      .mockRejectedValueOnce(new Error('host offline'));
    const settingsSet = vi
      .fn<(key: string, value: number | string | boolean) => Promise<WireShape>>()
      .mockRejectedValueOnce(new Error('host offline'));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        agentResourceSettingsGet: settingsGet,
        agentResourceSettingsSet: settingsSet,
        agentResourceSettingsReset: vi.fn(),
      },
    };

    render(<AgentResourceSection />);
    await waitFor(() => screen.getByText('settings.agentResource.presets.background'));

    fireEvent.click(screen.getByText('settings.agentResource.presets.background'));

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.agentResource.saveFailed');
    });
    await waitFor(() => {
      expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
      expect(screen.getByText('settings.agentResource.presets.full').getAttribute('aria-checked')).toBe('true');
    });
  });

  it('serializes rapid edits so the second write waits for the first and both values remain', async () => {
    const firstWrite = Promise.withResolvers<WireShape>();
    const secondWrite = Promise.withResolvers<WireShape>();
    const settingsGet = vi.fn(async () => DEFAULT_WIRE);
    const settingsSet = vi
      .fn<(key: string, value: number | string | boolean) => Promise<WireShape>>()
      .mockReturnValueOnce(firstWrite.promise)
      .mockReturnValueOnce(secondWrite.promise);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        agentResourceSettingsGet: settingsGet,
        agentResourceSettingsSet: settingsSet,
        agentResourceSettingsReset: vi.fn(),
      },
    };

    render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');
    const lowPriorityBtn = screen.getByText('settings.agentResource.priorityOptions.low');

    fireEvent.click(lowPriorityBtn);
    fireEvent.click(toggle);

    expect(lowPriorityBtn.getAttribute('aria-checked')).toBe('true');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(settingsSet).toHaveBeenCalledTimes(1);
    expect(settingsSet).toHaveBeenNthCalledWith(1, 'processPriority', 'low');

    await act(async () => {
      firstWrite.resolve({
        ...DEFAULT_WIRE,
        processPriority: 'low',
        capToolchainThreads: false,
        isCustomized: true,
        customizedKeys: ['processPriority'],
      });
    });

    await waitFor(() => {
      expect(settingsSet).toHaveBeenCalledTimes(2);
    });
    expect(settingsSet).toHaveBeenNthCalledWith(2, 'capToolchainThreads', true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      secondWrite.resolve({
        ...DEFAULT_WIRE,
        processPriority: 'low',
        capToolchainThreads: true,
        isCustomized: true,
        customizedKeys: ['processPriority', 'capToolchainThreads'],
      });
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(lowPriorityBtn.getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the first saved edit when the second queued write and refetch both fail', async () => {
    const firstWrite = Promise.withResolvers<WireShape>();
    const secondWrite = Promise.withResolvers<WireShape>();
    const settingsGet = vi
      .fn<() => Promise<WireShape>>()
      .mockResolvedValueOnce(DEFAULT_WIRE)
      .mockRejectedValueOnce(new Error('host offline'));
    const settingsSet = vi
      .fn<(key: string, value: number | string | boolean) => Promise<WireShape>>()
      .mockReturnValueOnce(firstWrite.promise)
      .mockReturnValueOnce(secondWrite.promise);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        agentResourceSettingsGet: settingsGet,
        agentResourceSettingsSet: settingsSet,
        agentResourceSettingsReset: vi.fn(),
      },
    };

    render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');
    const lowPriorityBtn = screen.getByText('settings.agentResource.priorityOptions.low');

    fireEvent.click(lowPriorityBtn);
    fireEvent.click(toggle);

    await act(async () => {
      firstWrite.resolve({
        ...DEFAULT_WIRE,
        processPriority: 'low',
        capToolchainThreads: false,
        isCustomized: true,
        customizedKeys: ['processPriority'],
      });
    });
    await waitFor(() => {
      expect(settingsSet).toHaveBeenCalledTimes(2);
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      secondWrite.reject(new Error('host offline'));
    });

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.agentResource.saveFailed');
    });
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(lowPriorityBtn.getAttribute('aria-checked')).toBe('true');
    });
  });

  it.each([1, 2] as const)(
    'keeps %i successful preset writes when the next step and refetch both fail',
    async (count) => {
      const api = installElectronApi(DEFAULT_WIRE);
      render(<AgentResourceSection />);
      const toggle = await screen.findByRole('switch');
      api.settingsGet.mockRejectedValueOnce(new Error('offline'));
      const step1: WireShape = {
        ...DEFAULT_WIRE,
        maxConcurrentCommands: 2,
        isCustomized: true,
        customizedKeys: ['maxConcurrentCommands'],
      };
      api.settingsSet.mockResolvedValueOnce(step1);
      if (count === 2) {
        api.settingsSet.mockResolvedValueOnce({
          ...step1,
          processPriority: 'lowest',
          customizedKeys: ['maxConcurrentCommands', 'processPriority'],
        });
      }
      api.settingsSet.mockRejectedValueOnce(new Error('offline'));

      await act(async () => {
        fireEvent.click(screen.getByText('settings.agentResource.presets.background'));
      });

      await waitFor(() => {
        expect(api.settingsGet).toHaveBeenCalledTimes(2);
      });
      const lowest = screen.getByText('settings.agentResource.priorityOptions.lowest');
      await waitFor(() => {
        expect(concurrencyInput().value).toBe('2');
        expect(lowest.getAttribute('aria-checked')).toBe(count === 2 ? 'true' : 'false');
        expect(toggle.getAttribute('aria-checked')).toBe('false');
      });
    },
  );

  it('queues reset behind an in-flight edit so the older edit never overwrites defaults', async () => {
    const firstWrite = Promise.withResolvers<WireShape>();
    const resetWrite = Promise.withResolvers<WireShape>();
    const settingsGet = vi.fn(async () => ({
      ...DEFAULT_WIRE,
      processPriority: 'low' as const,
      isCustomized: true,
      customizedKeys: ['processPriority'],
    }));
    const settingsSet = vi
      .fn<(key: string, value: number | string | boolean) => Promise<WireShape>>()
      .mockReturnValueOnce(firstWrite.promise);
    const settingsReset = vi.fn<() => Promise<WireShape>>().mockReturnValueOnce(resetWrite.promise);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        agentResourceSettingsGet: settingsGet,
        agentResourceSettingsSet: settingsSet,
        agentResourceSettingsReset: settingsReset,
      },
    };

    render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');
    const resetBtn = screen.getByRole('button', { name: 'settings.defaults.restore' });

    fireEvent.click(toggle);
    fireEvent.click(resetBtn);
    expect(settingsSet).toHaveBeenCalledTimes(1);
    expect(settingsReset).not.toHaveBeenCalled();

    await act(async () => {
      firstWrite.resolve({
        ...DEFAULT_WIRE,
        processPriority: 'low',
        capToolchainThreads: true,
        isCustomized: true,
        customizedKeys: ['processPriority', 'capToolchainThreads'],
      });
    });
    await waitFor(() => {
      expect(settingsReset).toHaveBeenCalledTimes(1);
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      resetWrite.resolve(DEFAULT_WIRE);
    });
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(screen.getByText('settings.agentResource.presets.full').getAttribute('aria-checked')).toBe('true');
    });
  });

  it('still applies authoritative server state when save fails and refetch succeeds', async () => {
    const serverState: WireShape = {
      ...DEFAULT_WIRE,
      processPriority: 'low',
      capToolchainThreads: false,
      isCustomized: true,
      customizedKeys: ['processPriority'],
    };
    const settingsGet = vi
      .fn<() => Promise<WireShape>>()
      .mockResolvedValueOnce(DEFAULT_WIRE)
      .mockResolvedValueOnce(serverState);
    const settingsSet = vi
      .fn<(key: string, value: number | string | boolean) => Promise<WireShape>>()
      .mockRejectedValueOnce(new Error('transient error'));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        agentResourceSettingsGet: settingsGet,
        agentResourceSettingsSet: settingsSet,
        agentResourceSettingsReset: vi.fn(),
      },
    };

    render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.agentResource.saveFailed');
    });
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(screen.getByText('settings.agentResource.priorityOptions.low').getAttribute('aria-checked')).toBe('true');
    });
  });

  function installRevisionApi() {
    const api = installElectronApi(DEFAULT_WIRE);
    let listener: ((event: unknown) => void) | null = null;
    Object.assign(window.electronAPI, {
      appPreferenceControl: {
        onSettingsChanged(cb: (event: unknown) => void) {
          listener = cb;
          return () => {
            listener = null;
          };
        },
      },
    });
    const emitRevision = () =>
      act(async () => {
        listener?.({
          section: 'agent-resources',
          ownerStamp: { dataOwnerId: null, ownerGeneration: 0 },
        });
      });
    return { ...api, emitRevision };
  }

  it.each(['queued', 'preset'] as const)(
    'keeps optimistic state on a settings revision read while %s writes are pending',
    async (mode) => {
      const api = installRevisionApi();
      const first = Promise.withResolvers<WireShape>();
      const second = Promise.withResolvers<WireShape>();
      api.settingsSet.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const afterOne: WireShape = {
        ...DEFAULT_WIRE,
        processPriority: 'low',
        isCustomized: true,
        customizedKeys: ['processPriority'],
      };
      const afterBoth: WireShape = {
        ...afterOne,
        capToolchainThreads: true,
        customizedKeys: ['processPriority', 'capToolchainThreads'],
      };
      const partial: WireShape =
        mode === 'preset'
          ? {
              ...DEFAULT_WIRE,
              maxConcurrentCommands: 2,
              isCustomized: true,
              customizedKeys: ['maxConcurrentCommands'],
            }
          : afterOne;

      render(<AgentResourceSection />);
      const toggle = await screen.findByRole('switch');
      if (mode === 'preset') {
        api.settingsSet.mockResolvedValueOnce({
          ...partial,
          processPriority: 'lowest',
          capToolchainThreads: true,
        });
        fireEvent.click(screen.getByText('settings.agentResource.presets.background'));
      } else {
        fireEvent.click(screen.getByText('settings.agentResource.priorityOptions.low'));
        fireEvent.click(toggle);
      }

      expect(toggle.getAttribute('aria-checked')).toBe('true');
      await act(async () => {
        first.resolve(partial);
      });
      expect(toggle.getAttribute('aria-checked')).toBe('true');

      api.settingsGet.mockResolvedValueOnce({ ...partial, maxDelegationDepth: 6 });
      await api.emitRevision();
      expect(api.settingsGet).toHaveBeenCalledTimes(2);
      expect(toggle.getAttribute('aria-checked')).toBe('true');

      const saved: WireShape = mode === 'preset'
        ? { ...partial, processPriority: 'lowest', capToolchainThreads: true }
        : afterBoth;
      api.settingsGet.mockResolvedValueOnce({ ...saved, maxDelegationDepth: 6 });
      await act(async () => {
        second.resolve(
          mode === 'preset' ? { ...partial, processPriority: 'lowest' } : afterBoth,
        );
      });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(delegationDepthInput().value).toBe('6');
    },
  );

  it('discards a stale revision read that resolves after a write succeeds without polluting confirmed state', async () => {
    const api = installRevisionApi();
    const save = Promise.withResolvers<WireShape>();
    const read = Promise.withResolvers<WireShape>();
    api.settingsSet.mockReturnValueOnce(save.promise);

    render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');

    fireEvent.click(toggle);
    api.settingsGet.mockReturnValueOnce(read.promise).mockRejectedValueOnce(new Error('offline'));
    await api.emitRevision();
    expect(api.settingsGet).toHaveBeenCalledTimes(2);

    await act(async () => {
      save.resolve({
        ...DEFAULT_WIRE,
        capToolchainThreads: true,
        isCustomized: true,
        customizedKeys: ['capToolchainThreads'],
      });
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      read.resolve({ ...DEFAULT_WIRE, maxDelegationDepth: 6 });
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    api.settingsGet.mockRejectedValueOnce(new Error('offline'));
    api.settingsSet.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      fireEvent.click(screen.getByText('settings.agentResource.priorityOptions.low'));
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it.each(['lowest', 'low'] as const)(
    'keeps the last priority %s after remounting with a queued edit',
    async (priority) => {
      const api = installElectronApi(DEFAULT_WIRE);
      const firstReply = Promise.withResolvers<void>();
      const persist = api.settingsSet.getMockImplementation()!;
      api.settingsSet.mockImplementationOnce(async (key, value) => {
        const saved = await persist(key, value);
        await firstReply.promise;
        return saved;
      });

      const page = render(<AgentResourceSection />);
      fireEvent.click(await screen.findByRole('switch'));
      fireEvent.click(screen.getByText('settings.agentResource.priorityOptions.low'));
      page.unmount();

      render(<AgentResourceSection />);
      const choice = await screen.findByText('settings.agentResource.priorityOptions.' + priority);
      if (priority === 'lowest') fireEvent.click(choice);
      await act(async () => { firstReply.resolve(); });

      expect((await api.settingsGet()).processPriority).toBe(priority);
      expect(choice.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
      expect(api.settingsSet.mock.calls).toEqual([
        ['capToolchainThreads', true],
        ['processPriority', 'low'],
        ...(priority === 'lowest' ? [['processPriority', 'lowest']] : []),
      ]);
    },
  );

  it('finishes queued writes in order after unmount', async () => {
    const api = installElectronApi(DEFAULT_WIRE);
    const first = Promise.withResolvers<WireShape>();
    const afterOne: WireShape = { ...DEFAULT_WIRE, processPriority: 'low', isCustomized: true };
    const afterBoth: WireShape = { ...afterOne, capToolchainThreads: true };
    api.settingsSet.mockReturnValueOnce(first.promise).mockResolvedValueOnce(afterBoth);

    const { unmount } = render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');
    fireEvent.click(screen.getByText('settings.agentResource.priorityOptions.low'));
    fireEvent.click(toggle);
    unmount();

    await act(async () => {
      first.resolve(afterOne);
    });
    expect(api.settingsSet.mock.calls).toEqual([
      ['processPriority', 'low'],
      ['capToolchainThreads', true],
    ]);
  });

  it.each([
    ['toggle', 'success', 'refetch-first'],
    ['toggle', 'success', 'revision-first'],
    ['toggle', 'failure', 'refetch-first'],
    ['toggle', 'failure', 'revision-first'],
    ['preset', 'success', 'refetch-first'],
    ['preset', 'failure', 'revision-first'],
  ] as const)(
    'rolls back unsaved %s changes when the newer revision read fails (refetch %s, %s)',
    async (mode, result, order) => {
      const api = installRevisionApi();
      const refetch = Promise.withResolvers<WireShape>();
      const revision = Promise.withResolvers<WireShape>();
      render(<AgentResourceSection />);
      const toggle = await screen.findByRole('switch');
      const confirmed = mode === 'preset'
        ? { ...DEFAULT_WIRE, maxConcurrentCommands: 2, isCustomized: true, customizedKeys: ['maxConcurrentCommands'] }
        : DEFAULT_WIRE;
      if (mode === 'preset') api.settingsSet.mockResolvedValueOnce(confirmed);
      api.settingsSet.mockRejectedValueOnce(new Error('save failed'));
      api.settingsGet.mockReturnValueOnce(refetch.promise).mockReturnValueOnce(revision.promise);

      await act(async () => {
        fireEvent.click(mode === 'preset' ? screen.getByText('settings.agentResource.presets.background') : toggle);
      });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(api.settingsGet).toHaveBeenCalledTimes(2);
      await api.emitRevision();
      expect(api.settingsGet).toHaveBeenCalledTimes(3);

      const finishRefetch = () => act(async () => {
        if (result === 'success') refetch.resolve(confirmed);
        else refetch.reject(new Error('refetch failed'));
      });
      const failRevision = () => act(async () => {
        revision.reject(new Error('revision read failed'));
      });
      if (order === 'refetch-first') await finishRefetch();
      await failRevision();
      if (order === 'revision-first') await finishRefetch();

      expect(toggle.getAttribute('aria-checked')).toBe('false');
      const normal = screen.getByText('settings.agentResource.priorityOptions.normal');
      expect(normal.getAttribute('aria-checked')).toBe('true');
      if (mode === 'preset') expect(concurrencyInput().value).toBe('2');
    },
  );

  it('discards an older failure refetch when a newer revision read starts meanwhile', async () => {
    const api = installRevisionApi();
    const olderRefetch = Promise.withResolvers<WireShape>();
    const newerRevisionRead = Promise.withResolvers<WireShape>();
    api.settingsSet.mockRejectedValueOnce(new Error('offline'));
    api.settingsGet
      .mockResolvedValueOnce(DEFAULT_WIRE)
      .mockReturnValueOnce(olderRefetch.promise)
      .mockReturnValueOnce(newerRevisionRead.promise);

    render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');

    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(api.settingsGet).toHaveBeenCalledTimes(2);

    await api.emitRevision();
    expect(api.settingsGet).toHaveBeenCalledTimes(3);

    await act(async () => {
      newerRevisionRead.resolve({
        ...DEFAULT_WIRE,
        maxDelegationDepth: 7,
        isCustomized: true,
        customizedKeys: ['maxDelegationDepth'],
      });
    });
    expect(delegationDepthInput().value).toBe('7');

    await act(async () => {
      olderRefetch.resolve({
        ...DEFAULT_WIRE,
        maxDelegationDepth: 4,
      });
    });
    expect(delegationDepthInput().value).toBe('7');
  });

  async function holdSave(api: ReturnType<typeof installRevisionApi>) {
    const reply = Promise.withResolvers<'saved' | 'failed'>();
    const persist = api.settingsSet.getMockImplementation()!;
    api.settingsSet.mockImplementationOnce(async (key, value) => {
      const snapshot = await persist(key, value);
      if (await reply.promise === 'failed') throw new Error('offline');
      return snapshot;
    });
    const page = render(<AgentResourceSection />);
    const toggle = await screen.findByRole('switch');
    fireEvent.click(toggle);
    const changeElsewhere = () => persist('maxDelegationDepth', 6);
    const finishSave = (result: 'saved' | 'failed' = 'saved') => act(async () => { reply.resolve(result); });
    return { page, toggle, changeElsewhere, finishSave };
  }

  it.each(['read-first', 'save-first'] as const)(
    'reads again after a save when an outside change was announced meanwhile (%s)',
    async order => {
      const api = installRevisionApi();
      const { toggle, changeElsewhere, finishSave } = await holdSave(api);
      const announced = Promise.withResolvers<WireShape>();
      const changed = await changeElsewhere();
      api.settingsGet.mockReturnValueOnce(announced.promise);
      await api.emitRevision();
      const finishRead = () => act(async () => { announced.resolve(changed); });
      if (order === 'read-first') await finishRead();
      await finishSave();
      if (order === 'save-first') await finishRead();

      expect(delegationDepthInput().value).toBe('6');
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(api.settingsGet).toHaveBeenCalledTimes(3);
    },
  );

  it('reads once after all queued saves however many changes were announced', async () => {
    const api = installRevisionApi();
    const { toggle, changeElsewhere, finishSave } = await holdSave(api);
    fireEvent.click(screen.getByText('settings.agentResource.priorityOptions.low'));
    await changeElsewhere();
    await api.emitRevision();
    await api.emitRevision();
    await api.emitRevision();
    expect(api.settingsGet).toHaveBeenCalledTimes(4);
    await finishSave();

    expect(api.settingsGet).toHaveBeenCalledTimes(5);
    expect(delegationDepthInput().value).toBe('6');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('settings.agentResource.priorityOptions.low').getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the saved value and confirms nothing new when the read after a save fails', async () => {
    const api = installRevisionApi();
    const { toggle, changeElsewhere, finishSave } = await holdSave(api);
    await changeElsewhere();
    await api.emitRevision();
    api.settingsGet.mockRejectedValueOnce(new Error('offline'));
    await finishSave();

    expect(api.settingsGet).toHaveBeenCalledTimes(3);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(delegationDepthInput().value).toBe('4');
    api.settingsGet.mockRejectedValueOnce(new Error('offline'));
    api.settingsSet.mockRejectedValueOnce(new Error('offline'));
    await act(async () => { fireEvent.click(toggle); });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(delegationDepthInput().value).toBe('4');
  });

  it.each(['succeeds', 'fails'] as const)(
    'rolls back a failed save and then %s reading an announced change',
    async result => {
      const api = installRevisionApi();
      const { toggle, finishSave } = await holdSave(api);
      const changed: WireShape = { ...DEFAULT_WIRE, maxDelegationDepth: 6 };
      api.settingsGet.mockResolvedValueOnce(changed).mockRejectedValueOnce(new Error('offline'));
      if (result === 'succeeds') api.settingsGet.mockResolvedValueOnce(changed);
      else api.settingsGet.mockRejectedValueOnce(new Error('offline'));
      await api.emitRevision();
      await finishSave('failed');

      expect(api.settingsGet).toHaveBeenCalledTimes(4);
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(delegationDepthInput().value).toBe('6');
    },
  );

  it('keeps a newer edit made while reading after a save', async () => {
    const api = installRevisionApi();
    const { toggle, changeElsewhere, finishSave } = await holdSave(api);
    const changed = await changeElsewhere();
    await api.emitRevision();
    const later = Promise.withResolvers<WireShape>();
    api.settingsGet.mockReturnValueOnce(later.promise);
    await finishSave();
    expect(api.settingsGet).toHaveBeenCalledTimes(3);
    await act(async () => {
      fireEvent.click(screen.getByText('settings.agentResource.priorityOptions.low'));
    });
    await act(async () => { later.resolve(changed); });

    expect(screen.getByText('settings.agentResource.priorityOptions.low').getAttribute('aria-checked')).toBe('true');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(delegationDepthInput().value).toBe('6');
  });

  it('does not read after a save once the page is gone', async () => {
    const api = installRevisionApi();
    const { page, changeElsewhere, finishSave } = await holdSave(api);
    await changeElsewhere();
    await api.emitRevision();
    page.unmount();
    await finishSave();

    expect(api.settingsGet).toHaveBeenCalledTimes(2);
  });

  it('reads an announced change after a save started before the page was reopened', async () => {
    const api = installRevisionApi();
    const { page, changeElsewhere, finishSave } = await holdSave(api);
    page.unmount();
    render(<AgentResourceSection />);
    await screen.findByRole('switch');
    fireEvent.click(screen.getByText('settings.agentResource.priorityOptions.low'));
    await changeElsewhere();
    await api.emitRevision();
    await finishSave();

    expect(delegationDepthInput().value).toBe('6');
    expect(screen.getByText('settings.agentResource.priorityOptions.low').getAttribute('aria-checked')).toBe('true');
  });
});

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

function installElectronApi(initial: WireShape) {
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
});

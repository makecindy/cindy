// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_AGENT_ISLAND_SOUND_SETTINGS } from '../../../../shared/agentIsland';

let enabled = true;
const setPlayWithoutDisplay = vi.fn();
const setSoundVolume = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { percent?: number }) =>
      options?.percent === undefined ? key : `${key}:${options.percent}`,
  }),
}));

vi.mock('@/hooks/useAgentIslandSettings', () => ({
  useAgentIslandSettings: () => ({
    enabled,
    setPlayWithoutDisplay,
    setEnabled: vi.fn(),
    subtleReminders: false,
    subtleRemindersCustomized: false,
    setSubtleReminders: vi.fn(),
    resetSubtleReminders: vi.fn(),
    liveActivity: false,
    liveActivityCustomized: false,
    liveActivitySupported: false,
    setLiveActivity: vi.fn(),
    resetLiveActivity: vi.fn(),
    soundSettings: DEFAULT_AGENT_ISLAND_SOUND_SETTINGS,
    soundCustomized: true,
    mascotSkin: 'cindy',
    displayTarget: { mode: 'all' },
    displayOptions: [],
    setSoundEnabled: vi.fn(),
    setSoundVolume,
    setSound: vi.fn(),
    resetSoundSettings: vi.fn(),
    setMascotSkin: vi.fn(),
    setDisplayTarget: vi.fn(),
    previewSound: vi.fn(),
    selectSoundFile: vi.fn(),
    supported: true,
  }),
}));

const { AgentIslandSection } = await import('../AgentIslandSection');

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  enabled = true;
  setSoundVolume.mockClear();
});

describe('AgentIslandSection sound volume', () => {
  it('offers sound-only playback when the capsule is off and Live Activities are unsupported', () => {
    enabled = false;
    render(<AgentIslandSection />);
    const toggle = screen.getByLabelText('settings.agentIsland.playWithoutDisplay');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(setPlayWithoutDisplay).toHaveBeenCalledWith(true);
    expect(screen.getByRole('slider', { name: 'settings.agentIsland.soundVolume' })).toBeTruthy();
  });

  it('shows the shared volume and updates it from the slider', () => {
    render(<AgentIslandSection />);
    const slider = screen.getByRole('slider', { name: 'settings.agentIsland.soundVolume' });
    expect(slider.getAttribute('aria-valuetext')).toBe('settings.agentIsland.soundVolumeValue:58');
    expect(slider.getAttribute('aria-valuenow')).toBe('0.58');

    fireEvent.keyDown(slider, { key: 'ArrowLeft' });

    expect(setSoundVolume).toHaveBeenCalledTimes(1);
    expect(setSoundVolume.mock.calls[0]?.[0]).toBeCloseTo(0.57, 5);
  });
});

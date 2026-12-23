// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { AppearanceSection } from '../AppearanceSection';

const liveView = vi.hoisted(() => ({ available: true, enabled: false, toggle: vi.fn() }));
vi.mock('@/lib/liveView', () => ({ useLiveView: () => liveView }));

const themeState = vi.hoisted(() => ({ familyId: 'cindy' }));
const themeCreation = vi.hoisted(() => ({ navigate: vi.fn(), prepareDraft: vi.fn(), error: vi.fn() }));

vi.mock('react-router-dom', () => ({ useNavigate: () => themeCreation.navigate }));
vi.mock('@/lib/themeCreatorDraft', () => ({
  prefillThemeCreatorDraft: (prompt: string) => themeCreation.prepareDraft(prompt),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: themeCreation.error, success: vi.fn() } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useTheme', () => ({
  resolveIsDark: () => false,
  useTheme: () => ({
    theme: 'system',
    setTheme: vi.fn(),
    familyId: themeState.familyId,
    setFamily: vi.fn(),
  }),
}));

vi.mock('@/hooks/useFontSettings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useFontSettings')>()),
  useFontSettings: () => ({
    uiFamily: '',
    codeFamily: '',
    uiSize: 14,
    codeSize: 14,
    terminalFamily: '',
    terminalSize: 13,
    setUiFamily: vi.fn(),
    setCodeFamily: vi.fn(),
    setUiSize: vi.fn(),
    setCodeSize: vi.fn(),
    setTerminalFamily: vi.fn(),
    setTerminalSize: vi.fn(),
    resetUiFamily: vi.fn(),
    resetCodeFamily: vi.fn(),
    resetUiSize: vi.fn(),
    resetCodeSize: vi.fn(),
    resetTerminalFamily: vi.fn(),
    resetTerminalSize: vi.fn(),
  }),
}));

vi.mock('@/hooks/useWallpaperSettings', () => ({
  useWallpaperSettings: () => ({
    wallpaperId: 'none',
    wallpaperOverlay: 0,
    wallpaperMotion: 'static',
    setWallpaper: vi.fn(),
    visibility: 0.37,
    setVisibility: vi.fn(),
    previewVisibility: vi.fn(),
    previewBlur: vi.fn(),
    setMotion: vi.fn(),
    resetWallpaper: vi.fn(),
  }),
}));

vi.mock('@/hooks/useSidebarCardMode', () => ({
  useSidebarCardMode: () => ({ mode: 'text', setMode: vi.fn() }),
  useSidebarMainViewMode: () => ({ mode: 'list', setMode: vi.fn() }),
}));

vi.mock('@/themes/local-themes', () => ({
  buildCopyFromTheme: vi.fn(),
  getLocalThemes: () => [],
  onLocalThemesChange: () => () => {},
  refreshLocalThemes: vi.fn(async () => {}),
}));

vi.mock('@/components/ui/popover', () => ({
  Popover: ({ children }: { children: React.ReactNode }) => children,
  PopoverContent: ({ children }: { children: React.ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('@/components/ui/slider', () => ({
  Slider: ({
    value,
    onValueChange: _onValueChange,
    onValueCommit: _onValueCommit,
    ...props
  }: React.InputHTMLAttributes<HTMLInputElement> & {
    value?: number[];
    onValueChange?: (value: number[]) => void;
    onValueCommit?: (value: number[]) => void;
  }) => {
    void _onValueChange;
    void _onValueCommit;
    return <input type="range" value={value?.[0]} readOnly {...props} />;
  },
}));

vi.mock('../FontFamilyPicker', () => ({ FontFamilyPicker: () => null, FontFamilyResetButton: () => null }));
vi.mock('../LayoutResetControl', () => ({ LayoutResetControl: () => null }));

async function chooseEffect(trigger: HTMLElement, optionName: string): Promise<void> {
  Element.prototype.scrollIntoView = vi.fn();
  fireEvent.click(trigger);
  const option = await screen.findByRole('option', { name: optionName });
  await act(async () => {
    fireEvent.click(option);
  });
}

describe('AppearanceSection accessibility', () => {
  it('keeps assistant bubbles opt-in and remembers the switch across mounts', () => {
    const selector = { name: 'settings.appearance.assistantBubble.label' };
    const { unmount } = render(<AppearanceSection />);
    const control = screen.getByRole('switch', selector);
    expect(control.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(control);
    expect(localStorage.getItem('chat.assistantBubble')).toBe('true');
    unmount();
    render(<AppearanceSection />);
    const restored = screen.getByRole('switch', selector);
    expect(restored.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(restored);
    expect(restored.getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem('chat.assistantBubble')).toBeNull();
  });

  it('keeps the wide preview unpadded until bubbles are enabled in another window', () => {
    const key = 'chat.assistantBubble';
    render(<AppearanceSection />);
    fireEvent.click(screen.getByRole('radio', { name: 'settings.appearance.chatLayout.wide' }));
    const reply = screen.getByTestId('chat-layout-preview-column').lastElementChild!;
    expect(reply.classList.contains('px-1')).toBe(false);
    localStorage.setItem(key, 'true');
    fireEvent(window, new StorageEvent('storage', { key }));
    expect(reply.classList.contains('border')).toBe(true);
    localStorage.removeItem(key);
    fireEvent(window, new StorageEvent('storage', { key: null }));
    expect(reply.classList.contains('border')).toBe(false);
    fireEvent.click(screen.getByRole('radio', { name: 'settings.appearance.chatLayout.standard' }));
  });

  it('offers a single live window switch with a privacy notice and tracks window state', () => {
    const { rerender } = render(<AppearanceSection />);
    const selector = { name: 'settings.appearance.liveView.label' };
    const control = screen.getByRole('switch', selector);
    expect(control.getAttribute('aria-checked')).toBe('false');
    expect(control.getAttribute('aria-describedby')).toBe(screen.getByText('settings.appearance.liveView.hint').id);
    fireEvent.click(control);
    expect(liveView.toggle).toHaveBeenCalledTimes(1);
    try {
      liveView.enabled = true;
      rerender(<AppearanceSection />);
      expect(screen.getByRole('switch', selector).getAttribute('aria-checked')).toBe('true');
      liveView.available = false;
      rerender(<AppearanceSection />);
      expect(screen.queryByRole('switch', selector)).toBeNull();
      expect(screen.queryByText('settings.appearance.liveView.hint')).toBeNull();
    } finally {
      liveView.available = true;
      liveView.enabled = false;
    }
  });

  it('opens the theme creation draft from the named theme action', async () => {
    themeCreation.navigate.mockClear();
    themeCreation.prepareDraft.mockResolvedValue('prepared');
    render(<AppearanceSection />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.appearance.createTheme.label' }));
    await waitFor(() =>
      expect(themeCreation.navigate).toHaveBeenCalledWith('/cc-agent/new', {
        state: expect.objectContaining({
          workspacePrompt: 'dialogue',
          workspaceTargetRequest: expect.objectContaining({
            deviceId: null,
            deviceName: null,
            workingDir: null,
            explicitNoProject: true,
          }),
        }),
      }),
    );
  });

  it('keeps the user in appearance settings when the creation Skill is unavailable', async () => {
    themeCreation.navigate.mockClear();
    themeCreation.error.mockClear();
    themeCreation.prepareDraft.mockResolvedValue('unavailable');
    render(<AppearanceSection />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.appearance.createTheme.label' }));
    await waitFor(() => expect(themeCreation.error).toHaveBeenCalledWith('settings.appearance.createTheme.unavailable'));
    expect(themeCreation.navigate).not.toHaveBeenCalled();
  });

  it('labels the UI, code and terminal font-size number inputs', () => {
    render(<AppearanceSection />);
    const visibility = screen.getByRole('slider', {
      name: 'settings.appearance.wallpaper.desktopVisibilityLabel',
    });
    expect(visibility.getAttribute('min')).toBe('0');
    expect(visibility.getAttribute('max')).toBe('1');
    expect(visibility.getAttribute('step')).toBe('0.01');
    expect(visibility.getAttribute('aria-describedby')).toBe('wallpaper-visibility-hint');
    expect(screen.getByText('37%')).toBeTruthy();
    const blur = screen.getByRole('slider', { name: 'settings.appearance.wallpaper.desktopBlurLabel' });
    expect(blur.getAttribute('min')).toBe('0');
    expect(blur.getAttribute('max')).toBe('20');
    expect(blur.getAttribute('step')).toBe('1');
    expect(blur.getAttribute('aria-describedby')).toBe('wallpaper-blur-hint');
    expect(blur.hasAttribute('disabled')).toBe(false);

    const wallpapers = within(
      screen.getByRole('radiogroup', { name: 'settings.appearance.wallpaper.aria' }),
    );
    expect(
      wallpapers.getAllByRole('radio').map((option) => option.getAttribute('aria-label')),
    ).toEqual([
      'settings.appearance.wallpaper.options.none',
      'settings.appearance.wallpaper.options.cindy-whisper',
      'settings.appearance.wallpaper.options.cindy-night-glance',
      'settings.appearance.wallpaper.options.cindy-scarlet-stroll',
      'settings.appearance.wallpaper.options.cindy-neon',
      'settings.appearance.wallpaper.options.cindy-prism',
      'settings.appearance.wallpaper.options.night-launch',
      'settings.appearance.wallpaper.options.silent-orbits',
      'settings.appearance.wallpaper.options.dune-dawn',
      'settings.appearance.wallpaper.options.planet-dawn',
      'settings.appearance.wallpaper.options.indigo-folds',
      'settings.appearance.wallpaper.options.dune-sphere',
      'settings.appearance.wallpaper.options.ocean-clouds',
      'settings.appearance.wallpaper.options.rose-quartz',
      'settings.appearance.wallpaper.options.custom',
    ]);
    expect(
      screen.getByRole('spinbutton', { name: 'settings.appearance.font.uiSize.label' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('spinbutton', { name: 'settings.appearance.font.codeSize.label' }),
    ).toBeTruthy();
    expect(
      screen.getByRole('spinbutton', { name: 'settings.appearance.font.terminalSize.label' }),
    ).toBeTruthy();
  });

  it('locks the appearance mode to the only variant of a single-variant theme', () => {
    themeState.familyId = 'eclipse';
    try {
      render(<AppearanceSection />);

      const modes = within(
        screen.getByRole('radiogroup', { name: 'settings.appearance.modeLabel' }),
      ).getAllByRole('radio');
      expect(modes.map((mode) => (mode as HTMLButtonElement).disabled)).toEqual([true, true, true]);
      expect(modes.map((mode) => mode.getAttribute('aria-checked'))).toEqual([
        'false',
        'true',
        'false',
      ]);
      expect(screen.getByText('settings.appearance.singleVariant.darkNotice')).toBeTruthy();
    } finally {
      themeState.familyId = 'cindy';
    }
  });

  it('keeps the saved appearance mode selectable for two-variant themes', () => {
    render(<AppearanceSection />);

    const modes = within(
      screen.getByRole('radiogroup', { name: 'settings.appearance.modeLabel' }),
    ).getAllByRole('radio');
    expect(modes.some((mode) => (mode as HTMLButtonElement).disabled)).toBe(false);
    expect(modes.map((mode) => mode.getAttribute('aria-checked'))).toEqual([
      'false',
      'false',
      'true',
    ]);
    expect(screen.queryByText(/settings\.appearance\.singleVariant\..*Notice/)).toBeNull();
  });

  it('chooses the seasonal interface effect from a dropdown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 9, 12));
    try {
      localStorage.removeItem('appearance.limitedAppearancePreference');
      render(<AppearanceSection />);

      const trigger = screen.getByRole('combobox', { name: 'settings.appearance.limitedAppearance.label' });
      expect(trigger.textContent).toContain('settings.appearance.limitedAppearance.options.christmas');
      const mascot = screen.getByRole('checkbox', { name: 'settings.appearance.limitedAppearance.mascot' });
      expect((mascot as HTMLInputElement).checked).toBe(true);
      fireEvent.click(mascot);
      expect(localStorage.getItem('appearance.limitedAppearanceMascot')).toBe('off');
      fireEvent.click(mascot);
      expect(localStorage.getItem('appearance.limitedAppearanceMascot')).toBeNull();

      await chooseEffect(trigger, 'settings.appearance.limitedAppearance.options.off');
      await waitFor(() => expect(localStorage.getItem('appearance.limitedAppearancePreference')).toBe('off'));
      expect(trigger.textContent).toContain('settings.appearance.limitedAppearance.options.off');
      expect(screen.queryByRole('checkbox', { name: 'settings.appearance.limitedAppearance.mascot' })).toBeNull();

      await chooseEffect(trigger, 'settings.appearance.limitedAppearance.options.christmas');
      await waitFor(() => expect(localStorage.getItem('appearance.limitedAppearancePreference')).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the interface effect row when no effect is in season', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 6, 1, 12));
    try {
      render(<AppearanceSection />);
      expect(screen.queryByRole('combobox', { name: 'settings.appearance.limitedAppearance.label' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

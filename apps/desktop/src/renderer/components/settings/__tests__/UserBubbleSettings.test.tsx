// @vitest-environment jsdom

import { USER_BUBBLE_PRESETS } from '@cindy/maker-shared';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetDesktopUserBubblePreferenceForTest,
  mountDesktopUserBubbleAppearance,
} from '@/appearance/userBubblePreference';
import { UserBubbleSettings } from '../UserBubbleSettings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('UserBubbleSettings', () => {
  let unmountAppearance: (() => void) | undefined;

  beforeEach(() => {
    window.localStorage.clear();
    __resetDesktopUserBubblePreferenceForTest();
    document.documentElement.removeAttribute('data-own-bubble-color');
    unmountAppearance = mountDesktopUserBubbleAppearance();
  });

  afterEach(() => {
    cleanup();
    unmountAppearance?.();
    unmountAppearance = undefined;
  });

  it('renders preview with own bubble only and updates preset, custom color, and reset', () => {
    render(<UserBubbleSettings />);

    const preview = screen.getByRole('group', { name: 'settings.appearance.userBubble.preview' });
    const ownSample = within(preview).getByText('settings.appearance.userBubble.sampleUser');
    const assistantSample = within(preview).getByText('settings.appearance.userBubble.sampleAssistant');
    expect(ownSample.className).toContain('chat-own-bubble');
    expect(assistantSample.className).not.toContain('chat-own-bubble');

    const radioGroup = screen.getByRole('radiogroup', { name: 'settings.appearance.userBubble.presets' });
    const radios = within(radioGroup).getAllByRole('radio') as HTMLInputElement[];
    expect(radios).toHaveLength(USER_BUBBLE_PRESETS.length);
    expect(radios[0].checked).toBe(true);

    const sageRadio = within(radioGroup).getByLabelText('settings.appearance.userBubble.sage') as HTMLInputElement;
    fireEvent.click(sageRadio);
    expect(sageRadio.checked).toBe(true);
    expect(window.localStorage.getItem('appearance.userBubbleColor')).toBe('sage');
    expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(true);

    const colorInput = screen.getByLabelText('settings.appearance.userBubble.custom') as HTMLInputElement;
    fireEvent.change(colorInput, { target: { value: '#123456' } });
    expect(window.localStorage.getItem('appearance.userBubbleColor')).toBe('#123456');
    expect(colorInput.closest('label')?.getAttribute('data-custom-selected')).toBe('true');
    expect(radios.every(radio => !radio.checked)).toBe(true);

    const resetButton = screen.getByRole('button', { name: 'settings.defaults.restore' });
    fireEvent.click(resetButton);
    expect(window.localStorage.getItem('appearance.userBubbleColor')).toBeNull();
    expect(document.documentElement.hasAttribute('data-own-bubble-color')).toBe(false);
    expect(radios[0].checked).toBe(true);
    expect(colorInput.closest('label')?.getAttribute('data-custom-selected')).toBeNull();
  });
});

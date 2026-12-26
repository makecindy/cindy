// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string | null>) => {
      const translations: Record<string, string> = {
        'settings.composer.title': 'Message input',
        'settings.composer.sendShortcut.label': 'Send shortcut',
        'settings.composer.sendShortcut.hint': 'Enter sends. Shift+Enter inserts a new line.',
        'settings.composer.sendShortcut.hintSmart':
          'Enter sends single lines. {{shortcut}} sends multi-line messages; Enter inserts a new line.',
        'settings.composer.sendShortcut.hintModifierEnter': '{{shortcut}} sends. Enter inserts a new line.',
        'settings.composer.sendShortcut.ariaLabel': 'Message send shortcut',
        'settings.composer.sendShortcut.options.enter': 'Enter',
        'settings.composer.sendShortcut.options.smart': 'Smart',
        'settings.composer.sendShortcut.options.modifierEnter': '{{shortcut}}',
        'settings.composer.followUp.label': 'While a task is running',
        'settings.composer.followUp.hintQueue': 'Send button and {{send}} queue.',
        'settings.composer.followUp.hintSteer': 'Send button and {{send}} steer.',
        'settings.composer.followUp.hintAuto': 'Send button and {{send}} insert into the running turn when possible.',
        'settings.composer.followUp.ariaLabel': 'Delivery while a task is running',
        'settings.composer.followUp.options.auto': 'Auto',
        'settings.composer.followUp.options.queue': 'Queue',
        'settings.composer.followUp.options.steer': 'Steer',
        'settings.defaults.customizedBadge': 'Customized',
        'settings.defaults.restore': 'Restore default',
        'settings.defaults.restored': 'Restored default',
        'settings.shortcuts.errors.composerVoiceConflict':
          'Conflicts with the voice input shortcut. Change either shortcut.',
      };
      return (translations[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name) => String(options?.[name] ?? ''));
    },
  }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('@/lib/toast', () => ({
  toast: toastMocks,
}));

import {
  COMPOSER_FOLLOW_UP_STORAGE_KEY,
  _resetComposerFollowUpPreferenceForTests,
} from '@/hooks/useComposerFollowUpPreference';
import {
  COMPOSER_SEND_SHORTCUT_STORAGE_KEY,
  _resetComposerSendShortcutPreferenceForTests,
} from '@/hooks/useComposerSendShortcutPreference';
import { ComposerSendShortcutSection } from '../ComposerSendShortcutSection';

function setPlatform(platform: string): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform, voiceInput: { onDataChanged: () => () => {} } },
  });
}

function setVoiceInputShortcut(shortcut: object | null): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      voiceInput: {
        getDataSnapshot: () => ({ settings: { shortcut } }),
        onDataChanged: () => () => {},
      },
    },
  });
}

describe('ComposerSendShortcutSection', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetComposerSendShortcutPreferenceForTests();
    _resetComposerFollowUpPreferenceForTests();
    toastMocks.error.mockReset();
    toastMocks.success.mockReset();
    setPlatform('win32');
  });

  it('shows the default Enter mode and platform-specific shortcut options', () => {
    setPlatform('darwin');

    render(<ComposerSendShortcutSection />);

    expect(screen.getByRole('radiogroup', { name: 'Message send shortcut' })).not.toBeNull();
    expect(screen.queryByText('Send shortcut')).not.toBeNull();
    expect(screen.getByRole('radio', { name: 'Enter' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: 'Smart' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('radio', { name: '⌘+Enter' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText('Enter sends. Shift+Enter inserts a new line.')).not.toBeNull();
  });

  it('synchronizes smart and modifier-enter modes across subscribers and updates hint copy', () => {
    render(
      <>
        <ComposerSendShortcutSection />
        <ComposerSendShortcutSection />
      </>,
    );

    const smartRadios = screen.getAllByRole('radio', { name: 'Smart' });
    const modRadios = screen.getAllByRole('radio', { name: 'Ctrl+Enter' });
    const enterRadios = screen.getAllByRole('radio', { name: 'Enter' });

    fireEvent.click(smartRadios[0]);
    expect(localStorage.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBe('smart');
    expect(smartRadios[0].getAttribute('aria-checked')).toBe('true');
    expect(smartRadios[1].getAttribute('aria-checked')).toBe('true');
    expect(
      screen.getAllByText(
        'Enter sends single lines. Ctrl+Enter sends multi-line messages; Enter inserts a new line.',
      ),
    ).toHaveLength(2);
    expect(screen.getAllByText('Send button and Enter / Ctrl+Enter queue.')).toHaveLength(2);

    fireEvent.click(modRadios[0]);
    expect(localStorage.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBe('modifier-enter');
    expect(modRadios[0].getAttribute('aria-checked')).toBe('true');
    expect(modRadios[1].getAttribute('aria-checked')).toBe('true');
    expect(screen.getAllByText('Ctrl+Enter sends. Enter inserts a new line.')).toHaveLength(2);

    fireEvent.click(enterRadios[1]);
    expect(localStorage.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBeNull();
    expect(enterRadios[0].getAttribute('aria-checked')).toBe('true');
    expect(enterRadios[1].getAttribute('aria-checked')).toBe('true');
  });

  it.each(['Smart', '⌘+Enter'] as const)(
    'rejects selecting %s when Cmd+Enter is already used by Voice Input',
    (optionLabel) => {
      setVoiceInputShortcut({
        trigger: 'keyboard',
        code: 'Enter',
        key: 'Enter',
        modifiers: { meta: true, ctrl: false, alt: false, shift: false, fn: false },
      });

      render(<ComposerSendShortcutSection />);

      fireEvent.click(screen.getByRole('radio', { name: optionLabel }));

      expect(localStorage.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBeNull();
      expect(screen.getByRole('radio', { name: 'Enter' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('radio', { name: optionLabel }).getAttribute('aria-checked')).toBe('false');
      expect(toastMocks.error).toHaveBeenCalledWith(
        'Conflicts with the voice input shortcut. Change either shortcut.',
      );
    },
  );

  it('shows the Auto/Queue/Steer choice, with no override badge or restore control', () => {
    setPlatform('darwin');
    render(<ComposerSendShortcutSection />);

    expect(screen.getByRole('radiogroup', { name: 'Delivery while a task is running' })).not.toBeNull();
    expect(screen.getByText('While a task is running')).not.toBeNull();
    expect(screen.getByRole('radio', { name: 'Queue' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Send button and Enter queue.')).not.toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: 'Steer' }));
    expect(localStorage.getItem(COMPOSER_FOLLOW_UP_STORAGE_KEY)).toBe('steer');
    expect(localStorage.getItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY)).toBeNull();
    expect(screen.getByText('Send button and Enter steer.')).not.toBeNull();
    expect(screen.queryByText('Customized')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restore default' })).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: 'Auto' }));
    expect(localStorage.getItem(COMPOSER_FOLLOW_UP_STORAGE_KEY)).toBe('auto');
    expect(screen.getByText('Send button and Enter insert into the running turn when possible.')).not.toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: 'Queue' }));
    expect(localStorage.getItem(COMPOSER_FOLLOW_UP_STORAGE_KEY)).toBeNull();
    expect(screen.getByText('Send button and Enter queue.')).not.toBeNull();
  });

  it('names the configured send key for the selected mode, never another key', () => {
    setPlatform('win32');
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'modifier-enter');
    localStorage.setItem(COMPOSER_FOLLOW_UP_STORAGE_KEY, 'steer');
    _resetComposerSendShortcutPreferenceForTests();
    _resetComposerFollowUpPreferenceForTests();
    render(<ComposerSendShortcutSection />);

    expect(screen.getByText('Send button and Ctrl+Enter steer.')).not.toBeNull();
    expect(screen.queryByText(/Shift/)).toBeNull();
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { dispatchForwardedAppShortcut } from '@/lib/desktopShortcutCommands';
import { CompanionShortcutBindings } from '../CompanionShortcutBindings';

const h = vi.hoisted(() => ({
  profiles: ['alpha', 'beta'].map(id => ({
    id, name: id, status: 'active',
    sessions: [{ id: 'main-' + id, role: 'canonical', status: 'active' }],
  })),
}));
vi.mock('../botStore', () => ({ getBotProfiles: () => h.profiles }));
vi.mock('../companionCloudStore', () => ({
  getCompanionCloudSnapshot: () => ({ enabled: false, demotedBotIds: [] }),
}));

function Destination() {
  const location = useLocation();
  return <output>{location.state?.companionShortcut && location.pathname}</output>;
}

afterEach(() => {
  cleanup();
  delete document.body.dataset.appShortcutRecording;
  Reflect.deleteProperty(window, 'electronAPI');
});

// #15768 / unit. Exercise the installed key listeners and router with two saved
// Windows bindings. Roster position, display names and task order all change.
it('opens the bound main chat on keydown and yields during recording', () => {
  const combo = (code: string) => ({ code, ctrl: true, alt: true, meta: false, shift: false });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'win32', appShortcuts: {
      getState: () => ({ platform: 'win32', overrides: {
        'open-companion:alpha': combo('KeyJ'), 'open-companion:beta': combo('KeyL'),
      } }),
      onChanged: () => () => {},
    } },
  });
  render(<MemoryRouter><CompanionShortcutBindings /><Destination /></MemoryRouter>);
  const press = (code: string) => fireEvent.keyDown(window, { code, ctrlKey: true, altKey: true });
  document.body.dataset.appShortcutRecording = '1';
  press('KeyJ');
  expect(screen.getByRole('status').textContent).toBe('');
  delete document.body.dataset.appShortcutRecording;
  press('KeyL');
  expect(screen.getByRole('status').textContent).toBe('/bots/beta/session/main-beta');
  h.profiles.reverse().forEach(bot => {
    bot.name = 'Renamed';
    bot.sessions.unshift({ id: 'recent-' + bot.id, role: 'history', status: 'active' });
  });
  press('KeyJ');
  expect(screen.getByRole('status').textContent).toBe('/bots/alpha/session/main-alpha');
  act(() => { expect(dispatchForwardedAppShortcut('open-companion:beta')).toBe(true); });
  expect(screen.getByRole('status').textContent).toBe('/bots/beta/session/main-beta');
});

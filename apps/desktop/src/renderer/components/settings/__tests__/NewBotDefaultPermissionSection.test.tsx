// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  mode: null as 'auto' | 'bypassPermissions' | null,
  save: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/state/newMakerDraft', () => ({
  useNewMakerDraft: () => ({ newBotDefaultPermissionMode: state.mode }),
  setNewBotDefaultPermissionMode: state.save,
}));
vi.mock('@/hooks/useAgentCapabilities', () => ({ useAgentCapabilities: () => ({
  capabilities: { permissionModes: [
    { id: 'auto', displayName: 'Auto-review' },
    { id: 'bypassPermissions', displayName: 'Full access' },
  ] },
}) }));

import { NewBotDefaultPermissionSection } from '../NewBotDefaultPermissionSection';

beforeEach(() => {
  vi.clearAllMocks();
  state.mode = null;
});
afterEach(cleanup);

function select(mode: 'auto' | 'bypassPermissions') {
  fireEvent.click(screen.getByRole('button', { name: /settings.newBotDefaults.title/ }));
  fireEvent.click(screen.getByRole('option', {
    name: `newChat.permissionSelector.modes.claude-code.${mode}.label`,
  }));
}

it('defaults new buddies to auto-review and saves full access immediately', () => {
  render(<NewBotDefaultPermissionSection />);
  expect(screen.getByRole('button', { name: /settings.newBotDefaults.title/ }).textContent)
    .toContain('newChat.permissionSelector.modes.claude-code.auto.label');
  select('bypassPermissions');
  expect(state.save).toHaveBeenCalledExactlyOnceWith('bypassPermissions');
});

it('restores the default new-buddy permission', () => {
  state.mode = 'bypassPermissions';
  render(<NewBotDefaultPermissionSection />);
  select('auto');
  expect(state.save).toHaveBeenCalledWith('auto');
  fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
  expect(state.save).toHaveBeenLastCalledWith(null);
});

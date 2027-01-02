// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ModelPickerPreferenceStore } from '@/components/new-chat/modelPickerPreferences';
import type { Session } from '@/lib/ccAgent.types';
import { getModelEngineOverride } from '@/state/modelEnginePrefs';
import BulkSettingsDialog from '../BulkSettingsDialog';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useAgentCapabilities', () => ({ useAgentCapabilities: () => ({ capabilities: null }) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['codex', 'pi'] }));
vi.mock('@/components/new-chat/PermissionSelector', () => ({
  PermissionSelector: ({ vendorKey }: { vendorKey: string }) => <div data-testid="permission-vendor">{vendorKey}</div>,
}));
vi.mock('@/components/new-chat/FullAccessConfirmContent', () => ({ FullAccessConfirmContent: () => null }));
vi.mock('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: ({ content }: { content: ReactNode }) => content }));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: ({ preferenceStore }: { preferenceStore: ModelPickerPreferenceStore }) => (
    <button onClick={() => preferenceStore.engines.set('demo', 'model', 'pi')}>
      {preferenceStore.engines.get('demo', 'model') ?? 'default'}
    </button>
  ),
}));

afterEach(cleanup);

it('discards draft engine overrides when closing the batch picker', () => {
  const open = () => {
    const dialog = render(<BulkSettingsDialog sessions={[{ agentKind: 'codex' } as Session]}
      running={new Set()} refresh={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByLabelText('ccAgent.sidebar.bulkSettings.model'));
    return dialog;
  };
  const dialog = open();
  fireEvent.click(screen.getByRole('button', { name: 'default' }));
  expect(screen.getByRole('button', { name: 'pi' })).toBeTruthy();
  expect(getModelEngineOverride('demo', 'model')).toBeUndefined();
  dialog.unmount();
  open();
  expect(screen.getByRole('button', { name: 'default' })).toBeTruthy();
});

it('uses a supported built-in agent for mixed permission controls', () => {
  render(<BulkSettingsDialog sessions={[{ agentKind: 'acp' }, { agentKind: 'codex' }] as Session[]}
    running={new Set()} refresh={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByLabelText('ccAgent.sidebar.bulkSettings.permission'));
  expect(screen.getByTestId('permission-vendor').textContent).toBe('codex');
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import enCommon from '@/i18n/locales/en/common.json';
import { GHOST_CONTROL_POINTS } from '../../../../../shared/ghost';
import { TaskRuntimePluginsDialog } from '../TaskRuntimePluginsDialog';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const runtimePlugins = vi.fn();
const candidates = vi.fn();
const dismiss = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner');
  runtimePlugins.mockResolvedValue({});
  candidates.mockImplementation(async (point: string) => [{ pluginId: point, name: point }]);
  Object.assign(window, { electronAPI: { ghosts: { runtimePlugins,
    listControlPointCandidates: candidates,
  } } });
});
afterEach(cleanup);
const session = { id: 'task', agentKind: 'pi', status: 'active' } as Session;

it('does not render empty runtime control groups', async () => {
  candidates.mockImplementation(async (point: string) => point === 'will-compose-context'
    ? [{ pluginId: 'reference', name: 'Reference provider' }] : []);
  render(<TaskRuntimePluginsDialog session={session} onDismiss={dismiss} />);
  await screen.findByRole('checkbox', { name: 'Reference provider' });
  expect(screen.getAllByRole('group')).toHaveLength(1);
});

it('starts unselected and saves only explicit task choices', async () => {
  render(<TaskRuntimePluginsDialog session={session} onDismiss={dismiss} />);
  const router = await screen.findByRole('checkbox', { name: 'will-start-turn' });
  const editor = screen.getByRole('checkbox', { name: 'will-model-request' });
  expect((router as HTMLInputElement).checked).toBe(false);
  expect((editor as HTMLInputElement).checked).toBe(false);
  fireEvent.click(router);
  fireEvent.click(screen.getByRole('button', { name: 'runtimePlugins.save' }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledOnce());
  expect(runtimePlugins.mock.calls).toEqual([['task'], ['task', {
    'will-start-turn': [{ pluginId: 'will-start-turn', onFailure: 'block' }],
  }]]);
});

it('enables request control on local Codex and managed ACP, and ignores stale owner saves', async () => {
  const { rerender } = render(<TaskRuntimePluginsDialog session={{ ...session, agentKind: 'codex' }} onDismiss={dismiss} />);
  const codexEditor = await screen.findByRole('checkbox', { name: 'will-model-request' });
  expect((codexEditor as HTMLInputElement).disabled).toBe(false);

  rerender(<TaskRuntimePluginsDialog session={{ ...session, providerId: 'acp-plugin:fixture:dsh@provider' }} onDismiss={dismiss} />);
  expect((screen.getByRole('checkbox', { name: 'will-model-request' }) as HTMLInputElement).disabled).toBe(false);
  rerender(<TaskRuntimePluginsDialog session={{ ...session, providerId: 'acp-plugin:fixture:dsh' }} onDismiss={dismiss} />);
  expect((screen.getByRole('checkbox', { name: 'will-model-request' }) as HTMLInputElement).disabled).toBe(true);

  rerender(<TaskRuntimePluginsDialog session={{ ...session, providerId: 'acp-plugin:fixture:dsh@provider', remoteHostId: 'ssh-box' }} onDismiss={dismiss} />);
  const remoteEditor = await screen.findByRole('checkbox', { name: 'will-model-request' });
  expect((remoteEditor as HTMLInputElement).disabled).toBe(true);
  setDataOwnerGeneration('other-owner');
  fireEvent.click(screen.getByRole('button', { name: 'runtimePlugins.save' }));
  expect(runtimePlugins).toHaveBeenCalledTimes(1);
  expect(dismiss).not.toHaveBeenCalled();
});

it('provides localized labels for every control point failureAction', () => {
  const labels = enCommon.scheduler.editor.preRunPlugin.onFailure as Record<string, string>;
  for (const spec of Object.values(GHOST_CONTROL_POINTS)) {
    for (const action of spec.failureActions) {
      expect(typeof labels[action]).toBe('string');
      expect(labels[action].trim().length).toBeGreaterThan(0);
    }
  }
});

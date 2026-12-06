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

// Unit, production dialog: empty controls must not turn into five placeholder
// sections. Existing coverage gave every control a candidate and missed this case.
it('does not render empty runtime control groups', async () => {
  candidates.mockImplementation(async (point: string) => point === 'will-compose-context'
    ? [{ pluginId: 'reference', name: 'Reference provider' }] : []);
  render(<TaskRuntimePluginsDialog session={session} onDismiss={dismiss} />);
  await screen.findByRole('checkbox', { name: 'Reference provider' });
  expect(screen.getAllByRole('group')).toHaveLength(1);
});

// Unit, real dialog/checkbox/save path: installation does not opt tasks in.
// The saved IPC payload must contain only explicit choices, with no extra calls.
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

it('enables request control on local codex, disables it on remote or acp tasks, and ignores stale owner saves', async () => {
  const { rerender } = render(<TaskRuntimePluginsDialog session={{ ...session, agentKind: 'codex' }} onDismiss={dismiss} />);
  const codexEditor = await screen.findByRole('checkbox', { name: 'will-model-request' });
  expect((codexEditor as HTMLInputElement).disabled).toBe(false);

  rerender(<TaskRuntimePluginsDialog session={{ ...session, remoteHostId: 'ssh-box' }} onDismiss={dismiss} />);
  const remoteEditor = await screen.findByRole('checkbox', { name: 'will-model-request' });
  expect((remoteEditor as HTMLInputElement).disabled).toBe(true);
  setDataOwnerGeneration('other-owner');
  fireEvent.click(screen.getByRole('button', { name: 'runtimePlugins.save' }));
  expect(runtimePlugins).toHaveBeenCalledTimes(1);
  expect(dismiss).not.toHaveBeenCalled();
});

// Unit, production control-point spec vs real English locale: every failureAction rendered by
// TaskRuntimePluginsDialog (including `skip-optimization` on optimizing points) must have a
// translated label so the dropdown never leaks an internal i18n key.
it('provides localized labels for every control point failureAction', () => {
  const labels = enCommon.scheduler.editor.preRunPlugin.onFailure as Record<string, string>;
  for (const spec of Object.values(GHOST_CONTROL_POINTS)) {
    for (const action of spec.failureActions) {
      expect(typeof labels[action]).toBe('string');
      expect(labels[action].trim().length).toBeGreaterThan(0);
    }
  }
});

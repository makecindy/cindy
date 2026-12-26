import { expect, it, vi } from 'vitest';
import { createTaskActionConfirmation } from '../taskActionConfirmation.js';

it('discloses task history access when confirming an assignment', async () => {
  const runHostInteraction = vi.fn(async (_request: unknown, _dispatch: unknown) => ({ kind: 'permission', behavior: 'allow' }));
  const unsubscribe = vi.fn();
  const session = { onStatusChange: vi.fn(() => unsubscribe), runHostInteraction };
  const confirm = createTaskActionConfirmation({
    getSession: () => session as never,
    t: (key) => ({
      'taskActionConfirmation.title': 'Confirm task action',
      'taskActionConfirmation.once': 'Confirm once.',
      'taskActionConfirmation.teammateHistoryAccess': 'The teammate can search task history.',
    })[key] ?? key,
  });

  await expect(confirm('caller', 'set_task_teammate', { teammate_id: 'bot-1', session_ids: ['task-1'] })).resolves.toBe(true);
  expect(runHostInteraction.mock.calls[0]?.[0]).toMatchObject({
    description: 'Confirm once.\nThe teammate can search task history.',
    input: { teammate_id: 'bot-1', session_ids: ['task-1'] },
  });
  await confirm('caller', 'set_task_teammate', { teammate_id: null, session_ids: ['task-1'] });
  expect(runHostInteraction.mock.calls[1]?.[0]).toMatchObject({ description: 'Confirm once.' });
  await confirm('caller', 'archive_sessions', { session_ids: ['task-1'] });
  expect(runHostInteraction.mock.calls[2]?.[0]).toMatchObject({ description: 'Confirm once.' });
  expect(unsubscribe).toHaveBeenCalledTimes(3);
});

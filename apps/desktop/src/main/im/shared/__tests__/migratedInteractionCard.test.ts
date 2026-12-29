import { expect, it, vi } from 'vitest';

import { publishMigratedCard } from '../migratedInteractionCard';

it('dismisses plan and ask_user_question, but not permission, when a migrated card cannot be sent', async () => {
  const send = async (): Promise<{ messageId: string }> => { throw new Error('delivery unavailable'); };
  const plan = vi.fn();
  await publishMigratedCard('plan', 'plan_review', plan, send, {}, vi.fn());
  expect(plan.mock.calls).toEqual([[{
    kind: 'plan_review', behavior: 'deny', reason: 'card send failed: delivery unavailable', dismissed: true,
  }, 'system']]);
  const ask = vi.fn();
  await publishMigratedCard('ask', 'ask_user_question', ask, send, {}, vi.fn());
  expect(ask.mock.calls).toEqual([[{
    kind: 'ask_user_question', answers: {}, dismissed: true,
  }]]);
  const permission = vi.fn();
  await publishMigratedCard('permission', 'permission', permission, send, {}, vi.fn());
  expect(permission.mock.calls).toEqual([[{
    kind: 'permission', behavior: 'deny', reason: 'card send failed: delivery unavailable',
  }]]);
});

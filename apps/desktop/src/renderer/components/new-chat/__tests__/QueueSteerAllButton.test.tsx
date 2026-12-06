// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { QueuedMessage } from '@/lib/makerChatStore';

const { previewQueueSteer, executeQueueSteer, refreshInputProjection } = vi.hoisted(() => ({
  previewQueueSteer: vi.fn(async (): Promise<import('../../../../shared/agentInputQueue').QueueSteerPreview> => ({ token: 'turn', rows: [{ clientId: 'a', reason: null }, { clientId: 'b', reason: null }] })),
  executeQueueSteer: vi.fn(async () => ({ steered: 2, remaining: 0 })),
  refreshInputProjection: vi.fn(),
}));
vi.mock('@/lib/makerTransport', () => ({ makerApiForSticky: () => ({ input: { previewQueueSteer, executeQueueSteer } }) }));
vi.mock('@/lib/makerChatStore', async () => ({
  UI_ACTION_TRIGGER_PREFIX: (await import('../../../../shared/interruptedTurn')).UI_ACTION_TRIGGER_PREFIX,
  makerChatStore: { refreshInputProjection },
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), info: vi.fn() } }));
vi.mock('react-i18next', async (importOriginal) => ({ ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string, opts?: { count?: number }) => opts?.count === undefined ? key : `${key} ${opts.count}` }) }));

import { QueueSteerAllButton } from '../QueueSteerAllButton';

afterEach(() => { cleanup(); vi.clearAllMocks(); });
const taskMessage = (clientId: string): QueuedMessage => ({
  clientId, text: clientId, persistedContent: clientId, model: 'model', effort: 'medium', permissionMode: 'ask', workingDir: '/repo',
  createOpts: { agentKind: 'codex', workingDir: '/repo', model: 'model' },
  chatMessage: { clientId, role: 'user', content: clientId, createdAt: '2026-12-04T00:00:00Z' },
  origin: { kind: 'session', senderSessionId: 'sender', displayText: clientId },
});

// Unit: real Desktop preview and confirm; #15364 mixed-queue dogfood showed
// zero remaining even though the middle user row stayed queued. Coordinator
// tests cover delivery, not the visible preview; minimum input is task/user/task.
it('shows the remaining non-task message and steers only the two task messages', async () => {
  const user = { ...taskMessage('user-message'), origin: undefined };
  render(<QueueSteerAllButton sessionId="receiver" queue={[taskMessage('a'), user, taskMessage('b')]} available onRetain={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'newChat.pendingQueue.steerAll' }));
  expect(await screen.findByText('newChat.pendingQueue.steerAllExcluded 1')).toBeTruthy();
  expect(screen.getByText('newChat.pendingQueue.steerAllOtherSources 1')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'newChat.pendingQueue.steerAllConfirm 2' }));
  await waitFor(() => expect(executeQueueSteer).toHaveBeenCalledExactlyOnceWith('receiver', 'turn', ['a', 'b']));
});

// Unit: real preview popover, reports from #15364 dogfood can be blocked by
// Auto-review. Existing tests cover remaining counts, not mode-specific copy.
// Minimum inputs: two eligible rows, a partial preview, and a non-Auto mode.
it.each([
  ['auto', 2, true],
  ['auto', 1, false],
  ['ask', 2, false],
  ['bypassPermissions', 2, false],
] as const)('shows the Auto-review notice only for multiple eligible rows (%s, %s)', async (permissionMode, count, visible) => {
  previewQueueSteer.mockResolvedValueOnce({ token: 'turn', rows: [{ clientId: 'a', reason: null }, { clientId: 'b', reason: count === 2 ? null : 'pending' }] });
  render(<QueueSteerAllButton sessionId="receiver" queue={[taskMessage('a'), taskMessage('b')]} permissionMode={permissionMode} available onRetain={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'newChat.pendingQueue.steerAll' }));
  await screen.findByText('newChat.pendingQueue.steerAllIncluded ' + count);
  expect(!!screen.queryByText('newChat.pendingQueue.steerAllAutoReviewNotice')).toBe(visible);
});

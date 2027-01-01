// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { ImExistingTask } from '../../../../shared/imExistingTasks';
import { ImExistingTasksNote, useImExistingTasks } from '../ImExistingTasksNote';

vi.mock('react-i18next', () => {
  const t = (key: string, values?: { count?: number }) => values?.count === undefined ? key : `${key}:${values.count}`;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const tasks: ImExistingTask[] = [
  { sessionId: 'a', title: 'A', channel: 'telegram', personal: true, workspace: null, followsDefault: false },
  { sessionId: 'b', title: 'B', channel: 'telegram', personal: true, workspace: null, followsDefault: true },
  { sessionId: 'c', title: 'C', channel: 'feishu', personal: true, workspace: null, followsDefault: false },
];

function Telegram() {
  return <ImExistingTasksNote state={useImExistingTasks()} covers={(task) => task.channel === 'telegram'} />;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('只提示这个机器人里没跟随的任务，点一下只换它们，换完提示消失', async () => {
  const follow = vi.fn(async () => ({ changed: 1, tasks: tasks.map((task) => ({ ...task, followsDefault: task.sessionId !== 'c' })) }));
  vi.stubGlobal('electronAPI', { maker: { imExistingTasksList: async () => ({ tasks }), imExistingTasksFollowDefault: follow } });
  render(<Telegram />);

  await screen.findByText('settings.imBot.existing.notFollowing:1');
  fireEvent.click(screen.getByRole('button', { name: 'settings.imBot.existing.follow' }));

  await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
  expect(follow.mock.calls).toEqual([[['a']]]);
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { GoalIndicator } from '@/components/new-chat/GoalIndicator';
import { toast } from '@/lib/toast';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => true } }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const goalOf = (sessionId: string) =>
  ({ sessionId, objective: `Goal ${sessionId}`, status: 'active', turnsUsed: 1, startedAt: 10 }) as unknown as GoalStatusPayload;

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

function mount(pauseGoal: (sessionId: string) => Promise<{ ok: boolean }>) {
  const stored = new Map([['A', goalOf('A')], ['B', goalOf('B')]]);
  vi.stubGlobal('window', { electronAPI: { maker: {
    getGoalStatus: async (id: string) => stored.get(id)!,
    onGoalStatusChanged: () => () => {},
    pauseGoal,
  } } });
  const view = render(createElement(GoalIndicator, { sessionId: 'A' }));
  const show = async (sessionId: string) => {
    view.rerender(createElement(GoalIndicator, { sessionId }));
    await act(async () => {});
  };
  return { stored, show };
}

it.each(['refused', 'accepted'] as const)(
  'shows the real goal and working controls after switching away while a pause was pending (%s)',
  async (outcome) => {
    vi.spyOn(toast, 'error').mockReturnValue('error');
    const gate = Promise.withResolvers<{ ok: boolean }>();
    const { stored, show } = mount(() => gate.promise);
    await act(async () => {});
    fireEvent.click(button('goal.pause'));
    await show('B');
    await act(async () => {
      if (outcome === 'refused') gate.reject(new Error('offline'));
      else {
        stored.set('A', { ...goalOf('A'), status: 'paused' });
        gate.resolve({ ok: true });
      }
    });
    await show('A');
    expect(screen.getByText('Goal A')).toBeTruthy();
    expect(screen.getByText(outcome === 'refused' ? 'goal.status.active' : 'goal.status.paused')).toBeTruthy();
    expect(button(outcome === 'refused' ? 'goal.pause' : 'goal.resume').disabled).toBe(false);
    expect(button('goal.clear').disabled).toBe(false);
  },
);

it.each(['B', 'A'])('keeps the pending pause of task B when the earlier result of task A arrives while viewing %s', async (viewing) => {
  const gates = { A: Promise.withResolvers<{ ok: boolean }>(), B: Promise.withResolvers<{ ok: boolean }>() };
  const { stored, show } = mount((id) => gates[id as 'A' | 'B'].promise);
  await act(async () => {});
  fireEvent.click(button('goal.pause'));
  await show('B');
  fireEvent.click(button('goal.pause'));
  await show(viewing);
  await act(async () => gates.A.resolve({ ok: true }));
  await show('B');
  expect(screen.getByText('goal.status.paused')).toBeTruthy();
  expect(button('goal.resume').disabled).toBe(true);
  expect(button('goal.clear').disabled).toBe(true);
  stored.set('B', { ...goalOf('B'), status: 'paused' });
  await act(async () => gates.B.resolve({ ok: true }));
  expect(screen.getByText('goal.status.paused')).toBeTruthy();
  expect(button('goal.resume').disabled).toBe(false);
});

import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ state: null as Record<string, unknown> | null }));
vi.mock('../../../task-migration/moveFence.js', () => ({ readTaskMoveStateSafely: () => h.state }));
vi.mock('../imText.js', () => ({
  imText: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${String(vars.name)})` : key),
}));
import { taskMoveImNotice } from '../taskMoveNotice';

beforeEach(() => {
  h.state = null;
});

it('tells an IM chat where a moved task went, that a moving one is busy, and nothing otherwise', () => {
  expect(taskMoveImNotice('task')).toBeNull();
  h.state = { state: 'moved', deviceId: 'B', deviceName: 'Studio', sessionId: 'new' };
  expect(taskMoveImNotice('task')).toBe('imBot.text.shared.takeover.movedAway(Studio)');
  h.state = { state: 'moving', deviceId: 'B', sessionId: 'new' };
  expect(taskMoveImNotice('task')).toBe(
    'imBot.text.shared.takeover.movingAway(imBot.text.shared.takeover.anotherComputer)',
  );
});

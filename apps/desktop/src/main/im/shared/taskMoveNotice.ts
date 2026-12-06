import { readTaskMoveStateSafely } from '../../task-migration/moveFence.js';
import { imText } from './imText.js';

/**
 * What an IM chat is told about a task that moved (or is moving) to another computer, which
 * takes no input here any more. Null for a task that takes input here.
 */
export function taskMoveImNotice(sessionId: string): string | null {
  const state = readTaskMoveStateSafely(sessionId);
  if (!state) return null;
  const name = state.deviceName || imText('imBot.text.shared.takeover.anotherComputer');
  return imText(
    state.state === 'moved'
      ? 'imBot.text.shared.takeover.movedAway'
      : 'imBot.text.shared.takeover.movingAway',
    { name },
  );
}

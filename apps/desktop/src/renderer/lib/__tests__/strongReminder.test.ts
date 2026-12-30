// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

import {
  STRONG_REMINDER_FLASH_MS,
  observeReminderFlash,
} from '../strongReminder';

describe('observeReminderFlash', () => {
  it('does not flash a state that already existed when it is first seen', () => {
    expect(observeReminderFlash('row', 'done', 1_000)).toBeNull();
  });

  it('continues one flash across remounts and stops when the window ends', () => {
    observeReminderFlash('row', 'running', 0);
    expect(observeReminderFlash('row', 'done', 1_000)).toBe(0);
    expect(observeReminderFlash('row', 'done', 1_400)).toBe(400);
    expect(observeReminderFlash('row', 'done', 1_000 + STRONG_REMINDER_FLASH_MS)).toBeNull();
  });

  it('never flashes while a task is running', () => {
    observeReminderFlash('row', 'time', 0);
    expect(observeReminderFlash('row', 'running', 1_000)).toBeNull();
  });
});

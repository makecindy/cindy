// @vitest-environment jsdom

import { afterEach, expect, it } from 'vitest';
import {
  __resetSecondaryWindowStateForTests,
  applySecondaryWindowAssignment,
  getBootDeviceId,
  getBootMessageClientId,
  getBootSessionId,
  getSecondaryWindowAssignment,
  isPrewarmedSecondaryWindowQuery,
  isSecondaryWindowWaitingForAssignment,
} from '../secondaryWindow';

afterEach(() => {
  __resetSecondaryWindowStateForTests();
  window.history.replaceState(null, '', '/');
});

// Production entry: apply a real window assignment, then lose module memory as
// a renderer reload would. BootGate's IPC mocks cannot catch a stale spare URL.
// One assigned remote task with a message anchor exercises recovery (tier: unit).
it('restores an assigned window from its boot URL after losing renderer memory', () => {
  const historyState = { idx: 0, key: 'boot' };
  window.history.replaceState(historyState, '', '/?secondaryWindow=1&spare=1#/cc-agent/boot');
  expect(isSecondaryWindowWaitingForAssignment()).toBe(true);

  applySecondaryWindowAssignment({
    assignmentId: 7,
    sessionId: 'remote-task',
    deviceId: 'remote host',
    messageClientId: 'message-1',
  });
  expect(getSecondaryWindowAssignment()?.assignmentId).toBe(7);
  expect(window.location.hash).toBe('#/cc-agent/boot');
  expect(window.history.state).toEqual(historyState);

  __resetSecondaryWindowStateForTests();
  expect(getSecondaryWindowAssignment()).toBeNull();
  expect(isPrewarmedSecondaryWindowQuery()).toBe(false);
  expect(isSecondaryWindowWaitingForAssignment()).toBe(false);
  expect(getBootSessionId()).toBe('remote-task');
  expect(getBootDeviceId()).toBe('remote host');
  expect(getBootMessageClientId()).toBe('message-1');
});

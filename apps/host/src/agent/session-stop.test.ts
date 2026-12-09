import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostSessionAbort, type HostSessionStopPort } from './session-stop.ts';

function recordingPort(live: boolean) {
  const calls: string[] = [];
  const port: HostSessionStopPort = {
    markManualInterrupt: (id, reason) => { calls.push(`interrupt:${id}:${reason}`); },
    pauseGoal: id => { calls.push(`goal:${id}`); return undefined; },
    resetAutoResume: id => { calls.push(`reset:${id}`); },
    isLive: () => live,
    abortTurn: async id => { calls.push(`abort:${id}`); },
    settlePendingInteractions: id => { calls.push(`settle:${id}`); },
  };
  return { calls, abort: createHostSessionAbort(port) };
}

test('aborting a task with no live runtime still resets its auto-resume, as Desktop main does', async () => {
  const { calls, abort } = recordingPort(false);
  await abort('idle');
  assert.deepEqual(calls, ['interrupt:idle:abort_session', 'goal:idle', 'reset:idle']);
});

test('aborting a live task stops the turn before settling its prompts and leaves auto-resume to the turn', async () => {
  const { calls, abort } = recordingPort(true);
  await abort('live');
  assert.deepEqual(calls, ['interrupt:live:abort_session', 'goal:live', 'abort:live', 'settle:live']);
});

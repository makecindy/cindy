import { describe, expect, it } from 'vitest';

import { unrecordedSubagentsStopped } from '../lostSubagentRuns';

const local = { deviceLinkDeviceId: null, remoteHostId: null, agentDeviceId: null };
const idle = { session: local, remoteDeviceId: undefined, recordsComplete: true, running: false };

describe('unrecordedSubagentsStopped', () => {
  it('trusts missing records for an idle task that runs on this computer', () => {
    expect(unrecordedSubagentsStopped(idle)).toBe(true);
  });

  it.each([
    ['records are incomplete', { recordsComplete: false }],
    ['the task is running', { running: true }],
    ['the task is not known yet', { session: null }],
    ['the task is viewed from another computer', { remoteDeviceId: 'device' }],
    ['the task belongs to a linked computer', { session: { ...local, deviceLinkDeviceId: 'device' } }],
    ['the task runs over SSH', { session: { ...local, remoteHostId: 'host' } }],
    ['the agent runs on another computer', { session: { ...local, agentDeviceId: 'device' } }],
  ])('does not decide when %s', (_case, change) => {
    expect(unrecordedSubagentsStopped({ ...idle, ...change })).toBe(false);
  });
});

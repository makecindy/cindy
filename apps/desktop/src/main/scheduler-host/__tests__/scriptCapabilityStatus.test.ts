import { describe, expect, it } from 'vitest';

import { resolveScriptCapabilityStatusesFromGhostStates } from '../script-capability-status';

describe('resolveScriptCapabilityStatusesFromGhostStates', () => {
  it('marks ghost-backed capabilities ok when their ghosts are installed and awake', () => {
    const statuses = resolveScriptCapabilityStatusesFromGhostStates([
      { id: 'xd-atlassian', name: 'XD Atlassian', enabled: true },
      { id: 'xd-feishu', name: 'XD Feishu', enabled: true },
    ]);
    expect(statuses).toEqual([
      { capability: 'github.read', state: 'ok' },
      { capability: 'jira.read', state: 'ok' },
      { capability: 'jira.comment', state: 'ok' },
      { capability: 'sessions.dispatch', state: 'ok' },
      { capability: 'feishu.read', state: 'ok' },
      { capability: 'settings.read', state: 'ok' },
      { capability: 'usage.read', state: 'ok' },
      { capability: 'state.get', state: 'ok' },
      { capability: 'state.set', state: 'ok' },
      { capability: 'notify', state: 'ok' },
    ]);
  });

  it('marks feishu.read against xd-feishu availability (2026-07-17 ghost pipe 切换)', () => {
    const asleep = resolveScriptCapabilityStatusesFromGhostStates([
      { id: 'xd-feishu', name: 'XD Feishu', enabled: false },
    ]);
    expect(asleep.find((s) => s.capability === 'feishu.read')).toEqual({
      capability: 'feishu.read',
      state: 'ghost-asleep',
      ghostName: 'XD Feishu',
    });
    const missing = resolveScriptCapabilityStatusesFromGhostStates([]);
    expect(missing.find((s) => s.capability === 'feishu.read')).toEqual({
      capability: 'feishu.read',
      state: 'ghost-missing',
      ghostName: 'xd-feishu',
    });
  });

  it('marks jira capabilities ghost-asleep when the ghost is disabled', () => {
    const statuses = resolveScriptCapabilityStatusesFromGhostStates([
      { id: 'xd-atlassian', name: 'XD Atlassian', enabled: false },
    ]);
    expect(statuses.find((s) => s.capability === 'jira.read')).toEqual({
      capability: 'jira.read',
      state: 'ghost-asleep',
      ghostName: 'XD Atlassian',
    });
    expect(statuses.find((s) => s.capability === 'sessions.dispatch')?.state).toBe('ok');
  });

  it('marks jira capabilities ghost-missing (name falls back to id) when not installed', () => {
    const statuses = resolveScriptCapabilityStatusesFromGhostStates([]);
    expect(statuses.find((s) => s.capability === 'jira.comment')).toEqual({
      capability: 'jira.comment',
      state: 'ghost-missing',
      ghostName: 'xd-atlassian',
    });
  });
});

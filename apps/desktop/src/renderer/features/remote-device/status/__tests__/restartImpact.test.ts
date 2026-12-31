import { describe, expect, it } from 'vitest';
import { describeRestartImpact, NO_RESTART_IMPACT, runningWork, type RestartImpact, type RestartWork } from '../restartImpact';
import { t } from './statusFixtures';

const CONFIRM = 'statusDevices.update.confirm';
const DIALOG = 'settings.devices.updateDialog';
const describeImpact = (impact: Partial<RestartImpact>) => describeRestartImpact({ ...NO_RESTART_IMPACT, ...impact }, t);

describe('work a restart would interrupt', () => {
  it.each([
    [{ busy: false }, 'none'],
    [{ busy: true }, 'unspecified'],
    [{ busy: true, activeTaskCount: 2 }, { tasks: 2, background: false }],
    [{ busy: true, activeTaskCount: 0, hasNonResumableBackgroundWork: true }, { tasks: 0, background: true }],
  ] as [Parameters<typeof runningWork>[0], RestartWork][])('%o', (entry, work) => {
    expect(runningWork(entry)).toEqual(work);
  });
});

describe('what the update confirmation warns about', () => {
  it('has nothing to ask when nobody is affected', () => {
    expect(describeImpact({})).toEqual([]);
  });

  it.each([
    ['your own session', { mine: true }, [`${CONFIRM}.you`]],
    ['one other device', { others: ['iPad'] }, [`${CONFIRM}.peer(iPad)`]],
    ['several other devices', { others: ['iPad', 'iPhone'] }, [`${CONFIRM}.peers(2)`]],
    ['running tasks', { work: { tasks: 2, background: false } }, [`${DIALOG}.activityTasksOnly(2)`]],
    ['tasks and background work', { work: { tasks: 1, background: true } }, [`${DIALOG}.activityTasksAndBackground(1)`]],
    ['background work alone', { work: { tasks: 0, background: true } }, [`${DIALOG}.activityBackgroundOnly`]],
    ['work of an older version', { work: 'unspecified' }, [`${DIALOG}.busyHint`]],
    ['a cloud computer', { work: 'cloud' }, [`${DIALOG}.cloudHost.forceConfirmDescription`]],
    ['someone who used it a moment ago', { presence: 'recent' }, [`${CONFIRM}.recent`]],
    ['not knowing whether someone is there', { presence: 'unknown' }, [`${CONFIRM}.unknown`]],
    ['a password that is asked there', { password: true }, [`${CONFIRM}.password`]],
  ] as [string, Partial<RestartImpact>, string[]][])('%s', (_name, impact, lines) => {
    expect(describeImpact(impact)).toEqual(lines);
  });

  it('does not guess about someone being there when it already names who is connected', () => {
    expect(describeImpact({ mine: true, others: ['iPad'], presence: 'recent', work: { tasks: 1, background: false } })).toEqual([
      `${CONFIRM}.you`, `${CONFIRM}.peer(iPad)`, `${DIALOG}.activityTasksOnly(1)`,
    ]);
  });
});

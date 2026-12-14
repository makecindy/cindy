// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { projectKeyComparisonKey } from '../../../../../shared/projectKeys';
import type { MainListEntry } from '../../lib/mainListModel';
import { applyProjectOrderHold, holdProjectOrderForArchive, selectDraftProject } from '../../lib/projectOrderHold';
import { useProjectOrderHold } from '../useProjectOrderHold';

function project(projectKey: string, ...ids: string[]): MainListEntry {
  const deviceLinkDeviceId = projectKey.startsWith('device:') ? projectKey.split(':')[1] : undefined;
  const sessions = ids.map(id => ({ id, deviceLinkDeviceId }));
  return { kind: 'project', project: { projectKey, sessions } } as MainListEntry;
}

const comparisonKey = (key: string) => projectKeyComparisonKey(key, 'win32') ?? key;

const a = project('a', 'latest', 'older');
const older = project('a', 'older');
const b = project('b', 'other');
const dialogue: MainListEntry = { kind: 'dialogue-group', sessions: [] };

describe('applyProjectOrderHold', () => {
  it('uses fresh project objects without moving groups or unknown projects or resurrecting removed projects', () => {
    const c = project('c');
    const entries = [b, dialogue, c, older];
    expect(applyProjectOrderHold(entries, undefined, comparisonKey)).toBe(entries);
    expect(applyProjectOrderHold(entries, ['a', 'removed', 'b'], comparisonKey)).toEqual([older, dialogue, c, b]);
    expect(entries).toEqual([b, dialogue, c, older]);
  });
});

const initialProps = { entries: [a, dialogue, b], scope: 'activity', viewed: 'latest' };
const archived = { entries: [b, dialogue, older], scope: 'activity', viewed: 'new' };
function mount(props: typeof initialProps & { deviceId?: string } = initialProps) {
  return renderHook(({ entries, scope, viewed, deviceId }) => {
    const keys = useProjectOrderHold(entries, scope, comparisonKey, viewed, deviceId);
    return applyProjectOrderHold(entries, keys, comparisonKey);
  }, { initialProps: props });
}

describe('useProjectOrderHold', () => {
  it('keeps the visual order across the archive redirect and same-project navigation only', () => {
    const { result, rerender } = mount();
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender(archived);
    act(() => selectDraftProject('a'));
    expect(result.current).toEqual([older, dialogue, b]);
    rerender({ ...archived, viewed: 'older' });
    expect(result.current).toEqual([older, dialogue, b]);
    rerender({ ...archived, viewed: 'other' });
    expect(result.current).toBe(archived.entries);
  });

  it('keeps Windows project order across case changes in the draft, refreshed rows and viewed project', () => {
    const repo = project('local:d:/repo', 'latest', 'older');
    const refreshed = project('local:D:/Repo', 'older');
    const { result, rerender } = mount({ ...initialProps, entries: [repo, b] });
    act(() => { holdProjectOrderForArchive(':latest'); });
    const entries = [b, refreshed];
    rerender({ ...archived, entries });
    act(() => selectDraftProject('local:D:/Repo'));
    expect(result.current).toEqual([refreshed, b]);
    rerender({ ...archived, entries, viewed: 'older' });
    expect(result.current).toEqual([refreshed, b]);
    act(() => selectDraftProject('local:D:/Other'));
    expect(result.current).toBe(entries);
  });

  it('tracks the viewed device when local and remote sessions share an id', () => {
    const local = project('local:/repo', 'shared', 'older');
    const remote = project('device:remote:/repo', 'shared', 'older', 'latest');
    const remaining = project('device:remote:/repo', 'shared', 'older');
    const props = { ...initialProps, entries: [local, remote, b], viewed: 'shared', deviceId: 'remote' };
    const { result, rerender } = mount(props);
    act(() => { holdProjectOrderForArchive('remote:latest'); });
    const entries = [local, b, remaining];
    rerender({ ...props, entries, viewed: 'older' });
    act(() => selectDraftProject('device:remote:/repo'));
    expect(result.current).toEqual([local, remaining, b]);
    rerender({ ...props, entries, deviceId: undefined });
    expect(result.current).toBe(entries);
  });

  it.each<[string, typeof initialProps]>([
    ['filter or sort', { ...archived, scope: 'priority' }],
    ['new session', { ...archived, entries: [b, project('a', 'older', 'created')] }],
  ])('releases permanently on %s', (_, next) => {
    const { result, rerender } = mount();
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender(archived);
    expect(result.current[0]).toBe(older);
    rerender(next);
    rerender(archived);
    expect(result.current).toBe(archived.entries);
  });

  it('releases on draft project selection or reload and ignores unrelated archives', () => {
    const { result, rerender, unmount } = mount();
    act(() => { holdProjectOrderForArchive('device:latest'); });
    rerender(archived);
    expect(result.current).toBe(archived.entries);
    rerender(initialProps);
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender(archived);
    act(() => selectDraftProject('b'));
    expect(result.current).toBe(archived.entries);
    act(() => { holdProjectOrderForArchive(':older'); });
    expect(result.current).not.toBe(archived.entries);
    unmount();
    expect(mount().result.current).toBe(initialProps.entries);
  });

  it('rolls back a cancelled archive without clearing an earlier hold', () => {
    const { result, rerender } = mount();
    let undo!: () => void;
    act(() => { undo = holdProjectOrderForArchive(':latest'); });
    rerender(archived);
    let undoSecond!: () => void;
    act(() => { undoSecond = holdProjectOrderForArchive(':older'); });
    act(() => undoSecond());
    expect(result.current[0]).toBe(older);
    act(() => undo());
    expect(result.current).toBe(archived.entries);
  });
});

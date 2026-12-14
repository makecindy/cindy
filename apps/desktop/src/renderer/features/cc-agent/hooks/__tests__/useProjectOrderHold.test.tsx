// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectKeyComparisonKey } from '../../../../../shared/projectKeys';
import type { Session } from '@/lib/ccAgent.types';
import type { MainListEntry } from '../../lib/mainListModel';
import { applyProjectOrderHold, holdProjectOrderForArchive, selectDraftProject } from '../../lib/projectOrderHold';
import { useProjectOrderHold } from '../useProjectOrderHold';

function project(projectKey: string, ...ids: (string | { id: string; createdAt?: string })[]): MainListEntry {
  const deviceLinkDeviceId = projectKey.startsWith('device:') ? projectKey.split(':')[1] : undefined;
  const sessions = ids.map(row => ({ ...(typeof row === 'string' ? { id: row } : row), deviceLinkDeviceId }));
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
function mount(props: typeof initialProps & { deviceId?: string; sessions?: Session[] } = initialProps) {
  return renderHook(({ entries, scope, viewed, deviceId, sessions }) => {
    const keys = useProjectOrderHold(entries, scope, comparisonKey, sessions ?? [], viewed, deviceId);
    return applyProjectOrderHold(entries, keys, comparisonKey);
  }, { initialProps: props });
}

describe('useProjectOrderHold', () => {
  afterEach(() => {
    act(() => selectDraftProject(null));
    vi.restoreAllMocks();
  });

  it.each(['b', null])('preserves the draft selection %s when archiving another project from new', draftKey => {
    const { result, rerender } = mount({ ...initialProps, viewed: 'new' });
    act(() => selectDraftProject(draftKey));
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender(archived);
    act(() => selectDraftProject(draftKey));
    expect(result.current).toEqual([older, dialogue, b]);
    act(() => selectDraftProject('a'));
    expect(result.current).toBe(archived.entries);
  });

  it('ignores the previous draft through redirect and overlapping archives until a new selection arrives', async () => {
    selectDraftProject('b');
    const { result, rerender } = mount();
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender({ ...archived, viewed: 'latest' });
    expect(result.current).toEqual([older, dialogue, b]);
    rerender(archived);
    expect(result.current).toEqual([older, dialogue, b]);
    act(() => { holdProjectOrderForArchive(':other'); });
    await act(async () => {
      await Promise.resolve();
      selectDraftProject('a');
    });
    expect(result.current).toEqual([older, dialogue, b]);
    act(() => selectDraftProject('b'));
    expect(result.current).toBe(archived.entries);
  });

  it('uses the archive target if the route changes before the hold starts', () => {
    selectDraftProject('b');
    const { result, rerender } = mount({ ...initialProps, viewed: 'new' });
    act(() => { holdProjectOrderForArchive(':latest', 'a'); });
    rerender(archived);
    expect(result.current).toEqual([older, dialogue, b]);
    act(() => selectDraftProject('a'));
    expect(result.current).toEqual([older, dialogue, b]);
    act(() => selectDraftProject('b'));
    expect(result.current).toBe(archived.entries);
  });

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

  it.each(['pinned', 'automation'])('holds the actual project of a viewed %s task', viewed => {
    const repo = project('local:/repo', 'other');
    const pinnedAt = viewed === 'pinned' ? '2026-04-19T00:00:00.000Z' : null;
    const sessions = [{ id: viewed, workingDir: '/repo', pinnedAt }] as Session[];
    const groups: MainListEntry[] = pinnedAt ? [] : [{ kind: 'automations-group', sessions }];
    const props = { ...initialProps, entries: [a, ...groups, repo], viewed, sessions };
    const { result, rerender } = mount(props);
    act(() => { holdProjectOrderForArchive(':latest'); });
    const entries = [repo, ...groups, older];
    rerender({ ...props, entries, viewed: 'other' });
    expect(result.current).toEqual([older, ...groups, repo]);
    rerender({ ...props, entries, viewed: 'older' });
    expect(result.current).toBe(entries);
  });

  it.each([{ workspaceKind: 'dialogue' }, { dialogueId: 'chat' }])('does not infer a project from a pinned dialogue directory: %o', membership => {
    const sessions = [{ id: 'chat', workingDir: '/repo', ...membership }] as Session[];
    const repo = project('local:/repo', 'other');
    const props = { ...initialProps, entries: [a, repo], viewed: 'chat', sessions };
    const { result, rerender } = mount(props);
    act(() => { holdProjectOrderForArchive(':latest'); });
    const entries = [repo, older];
    rerender({ ...props, entries });
    expect(result.current).toEqual([older, repo]);
    rerender({ ...props, entries, viewed: 'other' });
    expect(result.current).toBe(entries);
  });

  it('releases when the same viewed task moves to another project', () => {
    const props = { ...initialProps, viewed: 'older' };
    const { result, rerender } = mount(props);
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender({ ...props, entries: archived.entries });
    expect(result.current).toEqual([older, dialogue, b]);
    const entries = [project('b', 'other', 'older'), dialogue, project('a')];
    rerender({ ...props, entries });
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

  it('waits for an unresolved device row before deciding whether navigation changed projects', () => {
    const { result, rerender } = mount();
    act(() => { holdProjectOrderForArchive(':latest'); });
    const pending = { ...archived, viewed: 'other', deviceId: 'remote' };
    rerender(pending);
    expect(result.current).toEqual([older, dialogue, b]);
    const sessions = [{ id: 'other', deviceLinkDeviceId: 'remote', workingDir: '/repo' }] as Session[];
    rerender({ ...pending, sessions });
    expect(result.current).toBe(archived.entries);
  });

  it('keeps a no-project baseline until navigating into the archived project', () => {
    const sessions = [{ id: 'free', workingDir: null }] as Session[];
    const props = { ...initialProps, viewed: 'free', sessions };
    const { result, rerender } = mount(props);
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender({ ...props, entries: archived.entries });
    expect(result.current).toEqual([older, dialogue, b]);
    rerender({ ...archived, viewed: 'older', sessions });
    expect(result.current).toBe(archived.entries);
  });

  it('releases when an unresolved viewed session resolves without a project', () => {
    const { result, rerender } = mount();
    act(() => { holdProjectOrderForArchive(':latest'); });
    const pending = { ...archived, viewed: 'free' };
    rerender(pending);
    expect(result.current).toEqual([older, dialogue, b]);
    rerender({ ...pending, sessions: [{ id: 'free', workingDir: null }] as Session[] });
    expect(result.current).toBe(archived.entries);
  });

  it('releases for a new linked-device row even when its clock is behind', () => {
    const heldAt = Date.UTC(2026, 0, 1);
    vi.spyOn(Date, 'now').mockReturnValue(heldAt);
    const remote = project('device:remote:/repo', 'existing');
    const { result, rerender } = mount({ ...initialProps, entries: [a, remote] });
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender({ ...archived, entries: [remote, older] });
    expect(result.current).toEqual([older, remote]);
    const updated = project('device:remote:/repo', 'existing', { id: 'created', createdAt: new Date(heldAt - 60000).toISOString() });
    const entries = [updated, older];
    rerender({ ...archived, entries });
    expect(result.current).toBe(entries);
  });

  it('keeps vacancy backfills held until a session created after the archive appears', () => {
    const heldAt = Date.UTC(2026, 0, 1);
    vi.spyOn(Date, 'now').mockReturnValue(heldAt);
    const { result, rerender } = mount();
    act(() => { holdProjectOrderForArchive(':latest'); });
    const filled = project('a', 'older', 'missing',
      { id: 'backfill', createdAt: new Date(heldAt - 1).toISOString() },
      { id: 'same-time', createdAt: new Date(heldAt).toISOString() },
      { id: 'invalid', createdAt: 'invalid' },
    );
    rerender({ ...archived, entries: [b, filled] });
    expect(result.current).toEqual([filled, b]);
    const created = project('b', 'other', { id: 'created', createdAt: new Date(heldAt + 1).toISOString() });
    rerender({ ...archived, entries: [created, filled] });
    expect(result.current[0]).toBe(created);
    rerender(archived);
    expect(result.current).toBe(archived.entries);
  });

  it('releases permanently on filter or sort', () => {
    const { result, rerender } = mount();
    act(() => { holdProjectOrderForArchive(':latest'); });
    rerender(archived);
    expect(result.current[0]).toBe(older);
    rerender({ ...archived, scope: 'priority' });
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

  it('honors the last owner when both archives and an earlier failure are batched', () => {
    const { result, rerender } = mount();
    let rollback!: () => void;
    act(() => {
      const stale = holdProjectOrderForArchive(':latest');
      rollback = holdProjectOrderForArchive(':older');
      stale();
    });
    rerender(archived);
    expect(result.current).toEqual([older, dialogue, b]);
    act(rollback);
    expect(result.current).toBe(archived.entries);
  });

  it.each(['oldest', 'newest'])('never restores a previous hold when the %s archive fails first', first => {
    const { result, rerender } = mount();
    let undo!: () => void;
    act(() => { undo = holdProjectOrderForArchive(':latest'); });
    rerender(archived);
    let undoSecond!: () => void;
    act(() => { undoSecond = holdProjectOrderForArchive(':older'); });
    expect(result.current[0]).toBe(older);
    act(first === 'oldest' ? undo : undoSecond);
    expect(result.current[0]).toBe(first === 'oldest' ? older : b);
    act(first === 'oldest' ? undoSecond : undo);
    expect(result.current).toBe(archived.entries);
    act(() => { holdProjectOrderForArchive(':older'); });
    act(() => { undo(); undoSecond(); });
    expect(result.current).not.toBe(archived.entries);
  });
});

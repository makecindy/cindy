// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { MainListEntry } from '../../lib/mainListModel';
import { applyProjectOrderHold, holdProjectOrderForArchive, selectDraftProject } from '../../lib/projectOrderHold';
import { useProjectOrderHold } from '../useProjectOrderHold';

function project(projectKey: string, ...ids: string[]): MainListEntry {
  return { kind: 'project', project: { projectKey, sessions: ids.map(id => ({ id })) } } as MainListEntry;
}

const a = project('a', 'latest', 'older');
const older = project('a', 'older');
const b = project('b', 'other');
const dialogue: MainListEntry = { kind: 'dialogue-group', sessions: [] };

describe('applyProjectOrderHold', () => {
  it('uses fresh project objects without moving groups or unknown projects or resurrecting removed projects', () => {
    const c = project('c');
    const entries = [b, dialogue, c, older];
    expect(applyProjectOrderHold(entries)).toBe(entries);
    expect(applyProjectOrderHold(entries, ['a', 'removed', 'b'])).toEqual([older, dialogue, c, b]);
    expect(entries).toEqual([b, dialogue, c, older]);
  });
});

const initialProps = { entries: [a, dialogue, b], scope: 'activity', viewed: 'latest' };
const archived = { entries: [b, dialogue, older], scope: 'activity', viewed: 'new' };
function mount() {
  return renderHook(({ entries, scope, viewed }) => {
    const keys = useProjectOrderHold(entries, scope, viewed);
    return applyProjectOrderHold(entries, keys);
  }, { initialProps });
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

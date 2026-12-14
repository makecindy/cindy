import { describe, expect, it } from 'vitest';

import {
  changeSelectionKey,
  clearChangeSelection,
  enterChangesView,
  exitChangesView,
  isChangesView,
  parseChangeSelection,
  readChangeSelection,
  selectChange,
} from '../changesParams';
import { buildNormalFileSelectionParams } from '../../lib/fileSelectionParams';

describe('changes view params', () => {
  it('only treats the exact view value as the changes view', () => {
    expect(isChangesView(new URLSearchParams('view=changes'))).toBe(true);
    expect(isChangesView(new URLSearchParams('view=Changes'))).toBe(false);
    expect(isChangesView(new URLSearchParams())).toBe(false);
  });

  it('parses a source and a path split at the first colon', () => {
    expect(parseChangeSelection('unstaged:src/app.ts')).toEqual({
      source: 'unstaged',
      path: 'src/app.ts',
    });
    expect(parseChangeSelection('staged:notes%2FA%3AB.md')).toEqual({
      source: 'staged',
      path: 'notes/A:B.md',
    });
    expect(parseChangeSelection('staged:%E4%B8%AD%E6%96%87.md')?.path).toBe('中文.md');
  });

  it.each([null, '', 'unstaged', ':app.ts', 'branch:app.ts', 'unstaged:', 'staged:%E0%A4%A'])(
    'rejects malformed selection %s',
    (raw) => {
      expect(parseChangeSelection(raw)).toBeNull();
    },
  );

  it('ignores a change param outside the changes view', () => {
    expect(readChangeSelection(new URLSearchParams('change=staged:app.ts'))).toBeNull();
    expect(
      readChangeSelection(new URLSearchParams('view=changes&change=staged:app.ts')),
    ).toEqual({ source: 'staged', path: 'app.ts' });
  });

  it('entering keeps other params but drops any stale selection', () => {
    const next = enterChangesView(new URLSearchParams('file=a.ts&change=staged:b.ts&device=d'));
    expect(next.toString()).toBe('file=a.ts&device=d&view=changes');
    expect(isChangesView(next)).toBe(true);
    expect(readChangeSelection(next)).toBeNull();
  });

  it('selecting always lands in the changes view and round-trips special characters', () => {
    const next = selectChange(new URLSearchParams('file=a.ts'), {
      source: 'unstaged',
      path: 'docs/plan #1.md',
    });
    expect(isChangesView(next)).toBe(true);
    expect(readChangeSelection(next)).toEqual({ source: 'unstaged', path: 'docs/plan #1.md' });
    expect(changeSelectionKey({ source: 'unstaged', path: 'docs/plan #1.md' })).toBe(
      'unstaged:docs/plan #1.md',
    );
  });

  it('clearing the selection stays in the changes view', () => {
    const next = clearChangeSelection(new URLSearchParams('view=changes&change=staged:b.ts'));
    expect(next.toString()).toBe('view=changes');
  });

  it('exiting removes both params and never mutates the input', () => {
    const prev = new URLSearchParams('file=a.ts&view=changes&change=staged:a.ts');
    const next = exitChangesView(prev);
    expect(next.toString()).toBe('file=a.ts');
    expect(prev.toString()).toBe('file=a.ts&view=changes&change=staged%3Aa.ts');
  });

  it('opening a normal file leaves the changes view', () => {
    const next = buildNormalFileSelectionParams(
      new URLSearchParams('file=a.ts&view=changes&change=staged:a.ts&search=x&line=3'),
      'b.ts',
    );
    expect(next.toString()).toBe('file=b.ts');
  });
});

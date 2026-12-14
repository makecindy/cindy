// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { PlainUnifiedDiff } from '../PlainUnifiedDiff';
import type { DiffLine, FileDiff, Hunk } from '@/lib/gitReview.types';

function line(index: number, type: DiffLine['type'], content: string): DiffLine {
  return {
    index,
    type,
    content,
    raw: content,
    oldLineNumber: index + 1,
    newLineNumber: index + 1,
    originalLineNumber: index + 1,
    selectable: true,
    noTrailingNewLine: false,
  };
}

function diffWithLines(count: number, viewMode: 'split' | 'unified'): FileDiff {
  const lines: DiffLine[] = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(line(index, 'add', `line ${index}`));
  }
  const hunk: Hunk = {
    index: 0,
    header: '@@ -1,' + count + ' +1,' + count + ' @@',
    oldStart: 1,
    oldLines: count,
    newStart: 1,
    newLines: count,
    section: '',
    lines,
    selectableLines: lines.map((item) => item.index),
    raw: '',
  };
  return {
    id: 'unstaged:a.ts',
    source: 'unstaged',
    path: 'a.ts',
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 10,
    additions: count,
    deletions: 0,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks: [hunk],
    error: null,
  };
}

const SHORT = diffWithLines(3, 'split');
const LONG = diffWithLines(260, 'split');

function rootClass(container: HTMLElement, virtualized: boolean): string {
  const root = virtualized
    ? container.querySelector('[data-virtualized-diff="true"]')
    : container.firstElementChild;
  return root?.className ?? '';
}

afterEach(cleanup);

describe('PlainUnifiedDiff fill layout', () => {
  it('lets a filling diff scroll inside its parent instead of a capped card', () => {
    const { container } = render(<PlainUnifiedDiff diff={SHORT} viewMode="split" wordWrap fill />);
    const className = rootClass(container, false);
    expect(className).toContain('h-full');
    expect(className).toContain('overflow-y-auto');
    expect(className).toContain('select-text');
    expect(className).not.toContain('rounded-lg');
    expect(className).not.toContain('max-h-[70vh]');
    expect(container.querySelector('[data-virtualized-diff]')).toBeNull();
  });

  it('keeps the embedded card presentation by default', () => {
    const { container } = render(<PlainUnifiedDiff diff={SHORT} viewMode="split" wordWrap />);
    const className = rootClass(container, false);
    expect(className).toContain('rounded-lg');
    expect(className).toContain('overflow-x-hidden');
    expect(className).not.toContain('h-full');
  });

  it('drops the viewport height cap for long filling diffs that stay virtualized', () => {
    const { container } = render(<PlainUnifiedDiff diff={LONG} viewMode="split" wordWrap fill />);
    const className = rootClass(container, true);
    expect(className).toContain('h-full');
    expect(className).toContain('overflow-y-auto');
    expect(className).not.toContain('max-h-[70vh]');
    expect(className).not.toContain('rounded-lg');
  });

  it('keeps the viewport height cap for long embedded diffs', () => {
    const { container } = render(<PlainUnifiedDiff diff={LONG} viewMode="split" wordWrap />);
    const className = rootClass(container, true);
    expect(className).toContain('max-h-[70vh]');
    expect(className).toContain('rounded-lg');
    expect(className).not.toContain('h-full');
  });

  it('scrolls both axes for an unwrapped unified filling diff', () => {
    const { container } = render(<PlainUnifiedDiff diff={SHORT} viewMode="unified" wordWrap={false} fill />);
    const className = rootClass(container, false);
    expect(className).toContain('overflow-auto');
    expect(className).toContain('h-full');
    const embedded = render(<PlainUnifiedDiff diff={SHORT} viewMode="unified" wordWrap={false} />);
    expect(rootClass(embedded.container, false)).toContain('overflow-x-auto');
  });
});

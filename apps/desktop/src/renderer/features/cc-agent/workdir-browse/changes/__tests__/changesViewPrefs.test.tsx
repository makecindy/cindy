// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { DiffTools } from '../DiffTools';
import {
  _resetChangesViewPrefsForTests,
  getChangesViewPrefs,
  setChangesDiffViewMode,
  setChangesWordWrap,
  useChangesViewPrefs,
} from '../changesViewPrefs';

const KEY = 'cc-agent.workdirBrowse.changesView.v1';

beforeEach(() => {
  localStorage.clear();
  _resetChangesViewPrefsForTests();
});

afterEach(cleanup);

describe('changes view preferences', () => {
  it('defaults to side by side with word wrap', () => {
    expect(getChangesViewPrefs()).toEqual({ viewMode: 'split', wordWrap: true });
    const { result } = renderHook(() => useChangesViewPrefs());
    expect(result.current).toEqual({ viewMode: 'split', wordWrap: true });
  });

  it('changes layout and wrap independently and persists both', () => {
    const { result } = renderHook(() => useChangesViewPrefs());
    act(() => setChangesDiffViewMode('unified'));
    expect(result.current).toEqual({ viewMode: 'unified', wordWrap: true });
    act(() => setChangesWordWrap(false));
    expect(result.current).toEqual({ viewMode: 'unified', wordWrap: false });
    expect(JSON.parse(localStorage.getItem(KEY) ?? 'null')).toEqual({
      viewMode: 'unified',
      wordWrap: false,
    });
  });

  it.each([
    ['not json', { viewMode: 'split', wordWrap: true }],
    ['{"viewMode":"diag","wordWrap":"yes"}', { viewMode: 'split', wordWrap: true }],
    ['{"viewMode":"unified","wordWrap":false}', { viewMode: 'unified', wordWrap: false }],
    ['[1,2]', { viewMode: 'split', wordWrap: true }],
    ['null', { viewMode: 'split', wordWrap: true }],
  ])('reads the stored value %s defensively', (stored, expected) => {
    localStorage.setItem(KEY, stored);
    expect(getChangesViewPrefs()).toEqual(expected);
  });

  it('rereads the stored value once every consumer has unmounted', () => {
    const first = renderHook(() => useChangesViewPrefs());
    expect(first.result.current.viewMode).toBe('split');
    first.unmount();
    localStorage.setItem(KEY, JSON.stringify({ viewMode: 'unified', wordWrap: false }));
    _resetChangesViewPrefsForTests();
    const second = renderHook(() => useChangesViewPrefs());
    expect(second.result.current).toEqual({ viewMode: 'unified', wordWrap: false });
  });
});

describe('DiffTools', () => {
  function renderTools(onOpenFile: (() => void) | null = vi.fn()) {
    const props = { onViewModeChange: vi.fn(), onWordWrapChange: vi.fn() };
    render(<DiffTools viewMode="split" wordWrap onOpenFile={onOpenFile} {...props} />);
    return props;
  }

  it('exposes the two layouts as pressed-state toggles', () => {
    const { onViewModeChange } = renderTools();
    const split = screen.getByRole('button', { name: 'ccAgent.workdirBrowse.changes.viewMode.split' });
    const unified = screen.getByRole('button', { name: 'ccAgent.workdirBrowse.changes.viewMode.unified' });
    expect(split.getAttribute('aria-pressed')).toBe('true');
    expect(unified.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(unified);
    expect(onViewModeChange).toHaveBeenCalledWith('unified');
    expect(screen.getByRole('group', { name: 'ccAgent.workdirBrowse.changes.viewModeAria' })).toBeTruthy();
  });

  it('toggles word wrap and opens the file', () => {
    const open = vi.fn();
    const { onWordWrapChange } = renderTools(open);
    const wrap = screen.getByRole('button', { name: 'ccAgent.workdirBrowse.changes.wordWrap' });
    expect(wrap.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(wrap);
    expect(onWordWrapChange).toHaveBeenCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.workdirBrowse.changes.openFile' }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('hides the open-file action when the file cannot be opened', () => {
    renderTools(null);
    expect(screen.queryByRole('button', { name: 'ccAgent.workdirBrowse.changes.openFile' })).toBeNull();
  });
});

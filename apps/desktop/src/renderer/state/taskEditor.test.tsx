// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getTaskEditor, setTaskEditor, useTaskEditor } from './taskEditor';

function TaskEditorProbe({ ownerId }: { ownerId: string | null }) {
  const editor = useTaskEditor(ownerId);
  return <output>{editor ?? 'off'}</output>;
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('task editor preference', () => {
  it('isolates values by account and removes a cleared preference', () => {
    setTaskEditor('owner-a', 'vscode');
    setTaskEditor('owner-b', 'cursor');

    expect(getTaskEditor('owner-a')).toBe('vscode');
    expect(getTaskEditor('owner-b')).toBe('cursor');

    setTaskEditor('owner-a', null);
    expect(getTaskEditor('owner-a')).toBeNull();
    expect(getTaskEditor('owner-b')).toBe('cursor');
  });

  it('ignores invalid stored values', () => {
    localStorage.setItem('cindy:taskEditor:v1:owner-a', 'xcode');

    expect(getTaskEditor('owner-a')).toBeNull();
    expect(getTaskEditor(null)).toBeNull();
  });

  it('updates in the same window and switches snapshots by account', () => {
    setTaskEditor('owner-a', 'vscode');
    setTaskEditor('owner-b', 'cursor');
    const view = render(<TaskEditorProbe ownerId="owner-a" />);
    expect(screen.getByText('vscode')).toBeTruthy();

    view.rerender(<TaskEditorProbe ownerId="owner-b" />);
    expect(screen.getByText('cursor')).toBeTruthy();

    act(() => setTaskEditor('owner-a', null));
    expect(screen.getByText('cursor')).toBeTruthy();
  });

  it('refreshes from a cross-window storage event for the matching account', () => {
    render(<TaskEditorProbe ownerId="owner-a" />);
    localStorage.setItem('cindy:taskEditor:v1:owner-a', 'cursor');

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'cindy:taskEditor:v1:owner-a',
        newValue: 'cursor',
        storageArea: localStorage,
      }));
    });

    expect(screen.getByText('cursor')).toBeTruthy();
  });
});

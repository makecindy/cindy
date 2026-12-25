// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getTaskEditor } from '@/state/taskEditor';
import { TaskEditorSection } from '../TaskEditorSection';

const toastError = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
  setDataOwnerGeneration('owner-a');
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  setDataOwnerGeneration(null);
});

describe('TaskEditorSection', () => {
  it('shows no selected editor by default and saves the chosen editor for the account', async () => {
    render(<TaskEditorSection ownerId="owner-a" />);
    const select = screen.getByRole('combobox', { name: 'settings.taskEditor.label' });

    expect(select.textContent).toContain('settings.taskEditor.off');
    fireEvent.click(select);
    fireEvent.click(await screen.findByRole('option', { name: 'VS Code' }));

    expect(getTaskEditor('owner-a')).toBe('vscode');
    expect(getTaskEditor('owner-b')).toBeNull();
  });

  it('marks the off option as selected while no editor is chosen', async () => {
    render(<TaskEditorSection ownerId="owner-a" />);
    const select = screen.getByRole('combobox', { name: 'settings.taskEditor.label' });
    fireEvent.click(select);
    expect((await screen.findByRole('option', { name: 'settings.taskEditor.off' })).getAttribute('aria-selected')).toBe('true');
  });

  it('can clear a saved editor by selecting the off option', async () => {
    localStorage.setItem('cindy:taskEditor:v1:owner-a', 'vscode');
    render(<TaskEditorSection ownerId="owner-a" />);
    const select = screen.getByRole('combobox', { name: 'settings.taskEditor.label' });
    expect(select.textContent).toContain('VS Code');
    fireEvent.click(select);
    fireEvent.click(await screen.findByRole('option', { name: 'settings.taskEditor.off' }));

    expect(getTaskEditor('owner-a')).toBeNull();
    expect(select.textContent).toContain('settings.taskEditor.off');
  });

  it('does not save through a stale account view and reports storage failures', async () => {
    render(<TaskEditorSection ownerId="owner-a" />);
    const select = screen.getByRole('combobox', { name: 'settings.taskEditor.label' });
    fireEvent.click(select);
    setDataOwnerGeneration('owner-b');
    fireEvent.click(await screen.findByRole('option', { name: 'Cursor' }));
    expect(getTaskEditor('owner-a')).toBeNull();

    setDataOwnerGeneration('owner-a');
    fireEvent.click(select);
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    fireEvent.click(await screen.findByRole('option', { name: 'Cursor' }));
    expect(toastError).toHaveBeenCalledWith('settings.taskEditor.saveFailed');
    setItem.mockRestore();
  });
});

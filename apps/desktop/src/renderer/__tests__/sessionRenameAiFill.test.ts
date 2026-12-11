// @vitest-environment jsdom

import { createElement, useState } from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { regenerateSessionTitleFor } from '@/lib/makerTransport';
import { SessionRenameInput } from '../features/cc-agent/SessionRenameInput';

const toastWarning = vi.hoisted(() => vi.fn());

vi.mock('@/lib/makerTransport', () => ({
  regenerateSessionTitleFor: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({
  toast: { warning: toastWarning },
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function Harness(props: { onCommit: (raw: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState('旧标题');
  return createElement(SessionRenameInput, {
    sessionId: 's1',
    value,
    onValueChange: setValue,
    onCommit: props.onCommit,
    onCancel: props.onCancel,
  });
}

async function renderAndGenerate(onCommit: (raw: string) => void, onCancel: () => void) {
  vi.mocked(regenerateSessionTitleFor).mockResolvedValue({ title: ' AI 标题 ' });
  const { container } = render(createElement(Harness, { onCommit, onCancel }));
  const input = container.querySelector('input')!;
  const button = container.querySelector('button')!;
  fireEvent.click(button);
  await waitFor(() => expect(input.value).toBe('AI 标题'));
  return { input, container };
}

describe('SessionRenameInput AI rename fills edit state', () => {
  it('uses a neutral pill editor and reserves blue focus for keyboard navigation', () => {
    const onCommit = vi.fn();
    const { container } = render(
      createElement(SessionRenameInput, {
        sessionId: 's1',
        value: '旧标题',
        onValueChange: () => {},
        onCommit,
        onCancel: () => {},
      }),
    );

    const input = container.querySelector('input')!;
    const button = container.querySelector('button')!;
    expect(input.classList.contains('rounded-full')).toBe(true);
    expect(input.classList.contains('border')).toBe(true);
    expect(input.classList.contains('border-[var(--border-default)]')).toBe(true);
    expect(input.classList.contains('border-[1.5px]')).toBe(false);
    expect(input.classList.contains('border-[var(--focus-ring)]')).toBe(false);
    expect(input.classList.contains('ring-2')).toBe(false);

    fireEvent.blur(input, { relatedTarget: button });
    fireEvent.focus(button);
    fireEvent.blur(button, { relatedTarget: input });
    fireEvent.focus(input);
    expect(input.classList.contains('ring-2')).toBe(true);
    expect(input.classList.contains('ring-[var(--focus-ring-soft)]')).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.pointerDown(button);
    expect(input.classList.contains('ring-2')).toBe(false);

    expect(button.classList.contains('rounded-full')).toBe(true);
    expect(button.classList.contains('rounded')).toBe(false);
    expect(button.classList.contains('focus-visible:ring-2')).toBe(true);
    expect(button.classList.contains('focus-visible:ring-[var(--focus-ring-soft)]')).toBe(true);
  });

  it('uses the active foreground for both rename controls on an active sidebar row', () => {
    const { container } = render(createElement(SessionRenameInput, {
      sessionId: 's1',
      value: '旧标题',
      onValueChange: () => {},
      onCommit: () => {},
      onCancel: () => {},
      inputClassName: 'text-foreground',
      activeForeground: true,
    }));

    const input = container.querySelector('input')!;
    const button = container.querySelector('button')!;
    expect(input.classList.contains('text-sidebar-item-active-foreground')).toBe(true);
    expect(input.classList.contains('text-foreground')).toBe(false);
    expect(input.classList.contains('border-[var(--border-default)]')).toBe(false);
    expect(
      input.classList.contains(
        'border-[color-mix(in_srgb,var(--sidebar-item-active-foreground)_28%,transparent)]',
      ),
    ).toBe(true);
    expect(button.classList.contains('text-sidebar-item-active-foreground')).toBe(true);
    expect(button.classList.contains('hover:text-sidebar-item-active-foreground')).toBe(true);
  });

  it('clears a stale pointer-focus marker when the input blurs before pointerup', () => {
    const onCommit = vi.fn();
    const { container } = render(
      createElement(SessionRenameInput, {
        sessionId: 's1',
        value: '旧标题',
        onValueChange: () => {},
        onCommit,
        onCancel: () => {},
      }),
    );

    const input = container.querySelector('input')!;
    const button = container.querySelector('button')!;

    fireEvent.pointerDown(input);
    fireEvent.blur(input, { relatedTarget: button });
    fireEvent.focus(button);
    fireEvent.pointerUp(button);
    fireEvent.blur(button, { relatedTarget: input });
    fireEvent.focus(input);

    expect(input.classList.contains('ring-2')).toBe(true);
    expect(input.classList.contains('ring-[var(--focus-ring-soft)]')).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('generated title fills the input without committing; Enter commits it', async () => {
    const onCommit = vi.fn();
    const { input, container } = await renderAndGenerate(onCommit, () => {});
    expect(onCommit).not.toHaveBeenCalled();
    expect(container.querySelector('.animate-spin')).toBeNull();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('AI 标题');
  });

  it.each([
    ['TITLE_NO_MATERIAL', 'aiRename:noMaterial'],
    ['TITLE_PROVIDER_UNSUPPORTED', 'aiRename:providerUnsupported'],
  ])('maps %s to the matching user action', async (code, expectedKey) => {
    vi.mocked(regenerateSessionTitleFor).mockRejectedValue(
      new Error(`[${code}] safe main-process message`),
    );
    const { container } = render(
      createElement(Harness, { onCommit: () => {}, onCancel: () => {} }),
    );

    fireEvent.click(container.querySelector('button')!);

    await waitFor(() => expect(toastWarning).toHaveBeenCalledWith(expectedKey));
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(container.querySelector('input')?.value).toBe('旧标题');
  });

  it('keeps the generic fallback for an old host returning null or an unknown error', async () => {
    vi.mocked(regenerateSessionTitleFor).mockResolvedValueOnce({ title: null });
    const first = render(createElement(Harness, { onCommit: () => {}, onCancel: () => {} }));
    fireEvent.click(first.container.querySelector('button')!);
    await waitFor(() =>
      expect(toastWarning).toHaveBeenCalledWith('ccAgent.rename.aiRenameFailed'),
    );
    first.unmount();

    toastWarning.mockClear();
    vi.mocked(regenerateSessionTitleFor).mockRejectedValueOnce(new Error('[UNKNOWN] failed'));
    const second = render(createElement(Harness, { onCommit: () => {}, onCancel: () => {} }));
    fireEvent.click(second.container.querySelector('button')!);
    await waitFor(() =>
      expect(toastWarning).toHaveBeenCalledWith('ccAgent.rename.aiRenameFailed'),
    );
  });

  it('Escape after fill cancels without committing', async () => {
    const onCommit = vi.fn();
    const onCancel = vi.fn();
    const { input } = await renderAndGenerate(onCommit, onCancel);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('double-click inside the input does not bubble to the row double-click', async () => {
    const rowDoubleClick = vi.fn();
    vi.mocked(regenerateSessionTitleFor).mockResolvedValue({ title: 'AI 标题' });
    const { container } = render(
      createElement(
        'div',
        { onDoubleClick: rowDoubleClick },
        createElement(Harness, { onCommit: () => {}, onCancel: () => {} }),
      ),
    );
    const input = container.querySelector('input')!;
    fireEvent.click(container.querySelector('button')!);
    await waitFor(() => expect(input.value).toBe('AI 标题'));

    fireEvent.doubleClick(input);
    expect(rowDoubleClick).not.toHaveBeenCalled();
    expect(input.value).toBe('AI 标题');
  });

  it('late result arriving after the editor is closed is dropped', async () => {
    let resolveTitle!: (value: { title: string }) => void;
    vi.mocked(regenerateSessionTitleFor).mockReturnValue(
      new Promise((resolve) => {
        resolveTitle = resolve;
      }),
    );
    const onCommit = vi.fn();
    const onValueChange = vi.fn();
    const { container, unmount } = render(createElement(SessionRenameInput, {
      sessionId: 's1',
      value: '旧标题',
      onValueChange,
      onCommit,
      onCancel: () => {},
    }));

    fireEvent.click(container.querySelector('button')!);
    unmount();
    resolveTitle({ title: 'AI 标题' });
    await Promise.resolve();
    await Promise.resolve();

    expect(onValueChange).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });
});

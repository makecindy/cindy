// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTwoFilesPatch } from 'diff';
import { ToolPayloadLightbox } from '@/components/chat/ToolPayloadLightbox';
import { Tooltip } from '@/components/ui/tooltip';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/chat/DiffView', () => ({
  DiffView: () => <div data-testid="diff-view" />,
}));

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin' },
  });
});

afterEach(() => {
  act(() => vi.runOnlyPendingTimers());
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderEditable(
  options: {
    onSave?: (text: string) => void;
    onClose?: () => void;
  } = {},
) {
  const onSave = options.onSave ?? vi.fn();
  const onClose = options.onClose ?? vi.fn();
  render(
    <Tooltip.Provider>
      <ToolPayloadLightbox
        payload={{ kind: 'text', title: 'Edit Pasted Text', text: 'first\nsecond' }}
        textEdit={{ cancelLabel: 'Cancel Editing', saveLabel: 'Save Text', onSave }}
        onClose={onClose}
      />
    </Tooltip.Provider>,
  );
  return { onSave, onClose };
}

describe('ToolPayloadLightbox editable text mode', () => {
  it('focuses the full text draft and saves it verbatim', () => {
    vi.useFakeTimers();
    const onSave = vi.fn();
    renderEditable({ onSave });

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe('first\nsecond');

    fireEvent.change(textarea, { target: { value: ' edited\n<text>  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Text' }));
    expect(onSave).toHaveBeenCalledWith(' edited\n<text>  ');
  });

  it('copies the current draft rather than the original payload', () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    renderEditable();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new draft' } });
    fireEvent.click(screen.getByLabelText('chat.lightbox.copyContent'));

    expect(writeText).toHaveBeenCalledWith('new draft');
  });

  it.each(['cancel', 'escape', 'close', 'background'] as const)(
    '%s closes without saving',
    (closeMethod) => {
      vi.useFakeTimers();
      const onSave = vi.fn();
      const onClose = vi.fn();
      renderEditable({ onSave, onClose });
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'unsaved' } });

      if (closeMethod === 'cancel') {
        fireEvent.click(screen.getByRole('button', { name: 'Cancel Editing' }));
      } else if (closeMethod === 'escape') {
        fireEvent.keyDown(document, { key: 'Escape' });
      } else if (closeMethod === 'close') {
        const closeButtons = screen.getAllByLabelText('chat.lightbox.close');
        fireEvent.click(closeButtons[closeButtons.length - 1]);
      } else {
        const panel = document.querySelector('[data-preview-window-panel]');
        expect(panel).toBeInstanceOf(HTMLElement);
        expect(document.querySelector('[data-preview-scrim]')).toBeNull();
        fireEvent.click(panel as HTMLElement);
      }

      expect(onSave).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(200));
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  it('leaves Ctrl/Cmd+A to a focused background input', () => {
    vi.useFakeTimers();
    render(
      <Tooltip.Provider>
        <input aria-label="composer" />
        <ToolPayloadLightbox
          payload={{ kind: 'text', title: 'Pasted Text', text: 'preview text' }}
          onClose={vi.fn()}
        />
      </Tooltip.Provider>,
    );
    const composer = screen.getByLabelText('composer') as HTMLInputElement;
    composer.focus();
    expect(fireEvent.keyDown(document, { key: 'a', metaKey: true })).toBe(true);
    expect(document.activeElement).toBe(composer);

    const previewText = screen.getByRole('textbox', { name: 'Pasted Text' });
    previewText.focus();
    expect(fireEvent.keyDown(document, { key: 'a', metaKey: true })).toBe(false);
    expect(document.activeElement).toBe(previewText);
  });

  it('closes only the foreground preview on one Escape', () => {
    vi.useFakeTimers();
    const older = vi.fn();
    const newer = vi.fn();
    render(
      <Tooltip.Provider>
        <ToolPayloadLightbox payload={{ kind: 'text', title: 'Older', text: 'one' }} onClose={older} />
        <ToolPayloadLightbox payload={{ kind: 'text', title: 'Newer', text: 'two' }} onClose={newer} />
      </Tooltip.Provider>,
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(200));
    expect(newer).toHaveBeenCalledTimes(1);
    expect(older).not.toHaveBeenCalled();
  });

  it('keeps ordinary text and JSON payloads read-only', () => {
    vi.useFakeTimers();
    const { unmount } = render(
      <Tooltip.Provider>
        <ToolPayloadLightbox
          payload={{ kind: 'text', title: 'Pasted Text', text: 'read only' }}
          onClose={() => undefined}
        />
      </Tooltip.Provider>,
    );
    const textPreview = screen.getByRole('textbox', { name: 'Pasted Text' });
    expect(textPreview).toHaveProperty('readOnly', true);
    expect(textPreview).toHaveProperty('value', 'read only');
    expect(document.activeElement).toBe(textPreview);
    expect(screen.queryByRole('button', { name: 'Save Text' })).toBeNull();

    unmount();
    render(
      <Tooltip.Provider>
        <ToolPayloadLightbox
          payload={{ kind: 'json', title: 'Tool Input', toolInput: { ok: true } }}
          onClose={() => undefined}
        />
      </Tooltip.Provider>,
    );
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save Text' })).toBeNull();
  });

  it('keeps select-all scoped to the focused read-only text preview', () => {
    vi.useFakeTimers();
    render(
      <Tooltip.Provider>
        <ToolPayloadLightbox
          payload={{ kind: 'text', title: 'Pasted Text', text: 'first\nsecond' }}
          onClose={() => undefined}
        />
      </Tooltip.Provider>,
    );

    const textPreview = screen.getByRole('textbox', { name: 'Pasted Text' }) as HTMLTextAreaElement;
    fireEvent.keyDown(document, { key: 'a', metaKey: true });

    expect(textPreview.selectionStart).toBe(0);
    expect(textPreview.selectionEnd).toBe(textPreview.value.length);
  });
});

describe('ToolPayloadLightbox shared file diff mode', () => {
  function renderedLines() {
    return Array.from(document.querySelectorAll('.diff-hscroll pre > div'), (line) =>
      Array.from(line.children).slice(1).map((cell) => cell.textContent));
  }

  it('preserves a one-space indentation edit in a unified patch', () => {
    vi.useFakeTimers();
    const rawDiff = createTwoFilesPatch('main.ts', 'main.ts', 'before\nx\nafter\n', 'before\n x\nafter\n');
    render(
      <Tooltip.Provider>
        <ToolPayloadLightbox
          payload={{
            kind: 'diff',
            files: [{ key: 'main.ts', filePath: 'main.ts', diffs: [{ key: 'acp:0', rawDiff }] }],
          }}
          onClose={() => undefined}
        />
      </Tooltip.Provider>,
    );

    expect(renderedLines().slice(-4)).toEqual([
      [' ', 'before'],
      ['-', 'x'],
      ['+', ' x'],
      [' ', 'after'],
    ]);
  });

  it('renders Claude old/new and Codex unified diffs in one multi-file view', () => {
    vi.useFakeTimers();
    render(
      <Tooltip.Provider>
        <ToolPayloadLightbox
          payload={{
            kind: 'diff',
            files: [
              {
                key: 'claude',
                filePath: '/repo/src/claude.ts',
                diffs: [{ key: 'edit:0', oldString: 'old', newString: 'new' }],
              },
              {
                key: 'codex',
                filePath: '/repo/src/codex.ts',
                diffs: [{ key: 'file-change:0', rawDiff: '-before\n+after' }],
              },
            ],
          }}
          onClose={() => undefined}
        />
      </Tooltip.Provider>,
    );

    expect(screen.getByText('claude.ts')).toBeTruthy();
    expect(screen.getByText('codex.ts')).toBeTruthy();
    expect(screen.getByTestId('diff-view')).toBeTruthy();
    expect(renderedLines()).toEqual([['-', 'before'], ['+', 'after']]);
    expect(screen.queryByLabelText('chat.lightbox.openInExplorer')).toBeNull();
  });

  it('copies every file path and both diff formats without exposing raw tool JSON', () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    render(
      <Tooltip.Provider>
        <ToolPayloadLightbox
          payload={{
            kind: 'diff',
            files: [
              {
                key: 'claude',
                filePath: '/repo/a.ts',
                diffs: [{ key: 'edit:0', oldString: 'old', newString: 'new' }],
              },
              {
                key: 'codex',
                filePath: '/repo/b.ts',
                diffs: [{ key: 'file-change:0', rawDiff: '-before\n+after' }],
              },
            ],
          }}
          onClose={() => undefined}
        />
      </Tooltip.Provider>,
    );

    fireEvent.click(screen.getByLabelText('chat.lightbox.copyContent'));
    expect(writeText).toHaveBeenCalledWith(
      '--- /repo/a.ts ---\n--- old\nold\n+++ new\nnew\n\n--- /repo/b.ts ---\n-before\n+after',
    );
  });
});

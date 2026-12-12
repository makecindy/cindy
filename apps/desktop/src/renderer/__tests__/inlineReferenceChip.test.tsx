// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { File } from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InlineReferenceChip } from '@/components/chat/InlineReferenceChip';

afterEach(cleanup);

describe('InlineReferenceChip', () => {
  it('keeps one compact pill geometry with primary text and no close action', () => {
    const { container } = render(
      <InlineReferenceChip label="src/very-long-file-name.ts" icon={<File />} />,
    );
    const chip = container.querySelector('[data-inline-reference-chip]');
    expect(chip?.className).toContain('rounded-full');
    expect(chip?.className).toContain('gap-1.5');
    expect(chip?.className).toContain('text-12');
    expect(chip?.className).toContain('px-2');
    expect(chip?.className).toContain('text-[var(--text-primary)]');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders sent/static chips without remove or drag controls', () => {
    const { container } = render(<InlineReferenceChip label="Static reference" />);
    const chip = container.querySelector('[data-inline-reference-chip]');
    expect(chip?.className).toContain('px-2');
    expect(screen.queryByRole('button')).toBeNull();
    expect(chip?.getAttribute('draggable')).toBeNull();
    expect(chip?.getAttribute('title')).toBeNull();
    expect(chip?.getAttribute('tabindex')).toBeNull();
  });

  it('stays a <span> even when interactive, so pasted HTML keeps the label', () => {
    const { container } = render(<InlineReferenceChip label="endpoint.json" onClick={() => {}} />);
    const chip = container.querySelector('[data-inline-reference-chip]');
    expect(chip?.tagName).toBe('SPAN');
    expect(container.querySelector('button')).toBeNull();
    expect(chip?.getAttribute('role')).toBe('button');
    expect(chip?.getAttribute('tabindex')).toBe('0');
  });

  it('keeps chip text selectable by default, and only opts out for composer atoms', () => {
    const { container: sent } = render(<InlineReferenceChip label="sent.ts" />);
    expect(sent.querySelector('[data-inline-reference-chip]')?.className).not.toContain(
      'select-none',
    );

    const { container: composer } = render(
      <InlineReferenceChip label="composer.ts" textSelectable={false} />,
    );
    expect(composer.querySelector('[data-inline-reference-chip]')?.className).toContain(
      'select-none',
    );
  });

  it('activates on Enter and Space like the native button it replaced', async () => {
    const user = userEvent.setup();
    let clicks = 0;
    const { container } = render(
      <InlineReferenceChip
        label="endpoint.json"
        onClick={() => {
          clicks += 1;
        }}
      />,
    );
    const chip = container.querySelector('[data-inline-reference-chip]') as HTMLElement;
    chip.focus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(clicks).toBe(2);
  });

  it('keeps primary activation and the keyboard menu independent', () => {
    const onClick = vi.fn();
    const onContextMenu = vi.fn();
    render(
      <InlineReferenceChip label="Reference" onClick={onClick} onContextMenu={onContextMenu} />,
    );
    const chip = screen.getByRole('button', { name: 'Reference' });
    expect(chip.classList.contains('underline')).toBe(true);
    expect(chip.classList.contains('cursor-pointer')).toBe(true);
    fireEvent.keyDown(chip, { key: 'Enter', shiftKey: true });
    expect(onClick).toHaveBeenCalledOnce();
    expect(onClick.mock.calls[0][0].shiftKey).toBe(true);
    expect(onContextMenu).not.toHaveBeenCalled();
    fireEvent.keyDown(chip, { key: 'F10', shiftKey: true });
    expect(onContextMenu).toHaveBeenCalledOnce();
    expect(onClick).toHaveBeenCalledOnce();
  });
});

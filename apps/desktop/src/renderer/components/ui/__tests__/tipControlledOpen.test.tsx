// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Tip } from '../tooltip';

function ControlledTip() {
  const [open, setOpen] = useState(false);
  return (
    <Tip text="tip" delay={0} controlledOpen={open} onOpenChange={setOpen}>
      <button type="button" onPointerOver={() => setOpen(true)}>
        hover
      </button>
    </Tip>
  );
}

describe('Tip controlledOpen transitions', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('does not warn when controlledOpen goes from boolean back to undefined', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { rerender } = render(
      <Tip text="tip" controlledOpen={undefined}>
        <button type="button">voice</button>
      </Tip>,
    );
    rerender(
      <Tip text="tip" controlledOpen>
        <button type="button">voice</button>
      </Tip>,
    );
    rerender(
      <Tip text="tip" controlledOpen={undefined}>
        <button type="button">voice</button>
      </Tip>,
    );

    const messages = [...warn.mock.calls, ...error.mock.calls].map((call) => String(call[0]));
    expect(messages.filter((message) => /uncontrolled to controlled|controlled to uncontrolled/i.test(message))).toEqual([]);
  });
});

describe('tooltip window deactivation', () => {
  afterEach(cleanup);

  it('closes a controlled hover tooltip when the window loses focus', async () => {
    render(<ControlledTip />);
    fireEvent.pointerOver(screen.getByRole('button'));
    await screen.findByRole('tooltip');

    fireEvent.blur(window);

    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  });

  it('leaves uncontrolled tooltips to Radix when the window loses focus', async () => {
    render(
      <Tip text="tip" delay={0}>
        <button type="button">hover</button>
      </Tip>,
    );
    fireEvent.pointerMove(screen.getByRole('button'), { pointerType: 'mouse' });
    await screen.findByRole('tooltip');

    fireEvent.blur(window);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole('tooltip')).not.toBeNull();
  });

  it('hands the close request to a controlled caller', async () => {
    const onOpenChange = vi.fn();
    render(
      <Tip text="tip" controlledOpen onOpenChange={onOpenChange}>
        <button type="button">hover</button>
      </Tip>,
    );
    await screen.findByRole('tooltip');

    fireEvent.blur(window);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(onOpenChange.mock.calls.length).toBeGreaterThan(1));
  });

});

describe('tooltip focus modality', () => {
  afterEach(cleanup);

  it('does not open on focus handed back after a pointer-dismissed menu', async () => {
    render(
      <Tip text="tip" delay={0}>
        <button type="button">more</button>
      </Tip>,
    );

    fireEvent.pointerDown(document.body);
    fireEvent.focus(screen.getByRole('button'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));

    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('still opens on keyboard focus', async () => {
    render(
      <Tip text="tip" delay={0}>
        <button type="button">more</button>
      </Tip>,
    );

    fireEvent.keyDown(document.body, { key: 'Tab' });
    fireEvent.focus(screen.getByRole('button'));

    expect(await screen.findByRole('tooltip')).not.toBeNull();
  });
});

describe('tooltip close requests', () => {
  afterEach(cleanup);

  it('forwards close requests only, never Radix open requests', async () => {
    const onOpenChange = vi.fn();
    render(
      <Tip text="tip" delay={0} controlledOpen={false} onOpenChange={onOpenChange}>
        <button type="button">hover</button>
      </Tip>,
    );

    fireEvent.pointerMove(screen.getByRole('button'), { pointerType: 'mouse' });
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    fireEvent.blur(window);

    expect(onOpenChange.mock.calls).toEqual([[false]]);
  });

  it('renders shortcut keycap only when shortcut is non-empty', async () => {
    const view = render(
      <Tip text="Collapse sidebar" shortcut="⌘B" delay={0}>
        <button type="button">toggle</button>
      </Tip>,
    );
    fireEvent.keyDown(document.body, { key: 'Tab' });
    fireEvent.focus(screen.getByRole('button'));
    const tip = await screen.findByRole('tooltip');
    expect(tip.textContent).toContain('Collapse sidebar');
    const kbd = tip.querySelector('kbd');
    expect(kbd?.textContent).toBe('⌘B');
    expect(kbd?.getAttribute('aria-hidden')).toBe('true');

    view.rerender(
      <Tip text="Collapse sidebar" shortcut="" delay={0}>
        <button type="button">toggle</button>
      </Tip>,
    );
    expect(screen.getByRole('tooltip').querySelector('kbd')).toBeNull();
  });
});

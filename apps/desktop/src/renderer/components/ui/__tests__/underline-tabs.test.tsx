// @vitest-environment jsdom

import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnderlineTabs, type UnderlineTabItem } from '../underline-tabs';

afterEach(cleanup);

type Key = 'a' | 'b' | 'c';

const items: readonly UnderlineTabItem<Key>[] = [
  { value: 'a', label: 'Alpha', id: 'tab-a', 'aria-controls': 'panel-a', count: 3 },
  { value: 'b', label: 'Beta', id: 'tab-b', 'aria-controls': 'panel-b', disabled: true },
  { value: 'c', label: 'Gamma', id: 'tab-c', 'aria-controls': 'panel-c' },
];

function Example({ disabled = false }: { disabled?: boolean }) {
  const [value, setValue] = useState<Key>('a');
  return (
    <UnderlineTabs
      aria-label="Sections"
      value={value}
      items={items}
      onValueChange={setValue}
      disabled={disabled}
    />
  );
}

describe('UnderlineTabs', () => {
  it('exposes tab semantics with one Tab entry and panel relationships', () => {
    render(<Example />);
    expect(screen.getByRole('tablist', { name: 'Sections' })).toBeTruthy();
    const [alpha, beta, gamma] = screen.getAllByRole('tab');
    expect(alpha.getAttribute('aria-selected')).toBe('true');
    expect(alpha.getAttribute('aria-controls')).toBe('panel-a');
    expect(alpha.id).toBe('tab-a');
    expect(alpha.textContent).toBe('Alpha3');
    expect([alpha.tabIndex, beta.tabIndex, gamma.tabIndex]).toEqual([0, -1, -1]);
    expect((beta as HTMLButtonElement).disabled).toBe(true);
  });

  it('moves focus and selection with arrows, Home and End, skipping disabled tabs', () => {
    render(<Example />);
    const [alpha, , gamma] = screen.getAllByRole('tab');
    alpha.focus();
    fireEvent.keyDown(alpha, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(gamma);
    expect(gamma.getAttribute('aria-selected')).toBe('true');
    expect(gamma.tabIndex).toBe(0);
    fireEvent.keyDown(gamma, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(alpha);
    fireEvent.keyDown(alpha, { key: 'End' });
    expect(document.activeElement).toBe(gamma);
    fireEvent.keyDown(gamma, { key: 'Home' });
    expect(document.activeElement).toBe(alpha);
    expect(alpha.getAttribute('aria-selected')).toBe('true');
  });

  it('reverses horizontal arrows in RTL', () => {
    const change = vi.fn();
    render(<UnderlineTabs aria-label="Sections" value="a" items={items} onValueChange={change} />);
    const [alpha, , gamma] = screen.getAllByRole('tab');
    alpha.style.direction = 'rtl';
    fireEvent.keyDown(alpha, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(gamma);
    expect(change).toHaveBeenLastCalledWith('c');
  });

  it('keeps the selection but blocks activation while the whole strip is disabled', () => {
    const change = vi.fn();
    render(
      <UnderlineTabs
        aria-label="Sections"
        value="a"
        items={items}
        onValueChange={change}
        disabled
      />,
    );
    const tabs = screen.getAllByRole('tab');
    expect(tabs.every((tab) => (tab as HTMLButtonElement).disabled)).toBe(true);
    fireEvent.click(tabs[2]);
    expect(change).not.toHaveBeenCalled();
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
  });

  it('tracks the selected tab position with a gliding indicator when layout is measured', () => {
    const widthSpy = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.id === 'tab-a') return 64;
      if (this.id === 'tab-c') return 82;
      return 0;
    });
    const leftSpy = vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.id === 'tab-a') return 0;
      if (this.id === 'tab-c') return 140;
      return 0;
    });
    try {
      render(<Example />);
      const indicator = document.querySelector<HTMLElement>('[data-underline-tabs-indicator]');
      expect(indicator).not.toBeNull();
      expect(indicator?.style.width).toBe('64px');
      expect(indicator?.style.transform).toBe('translateX(0px)');

      fireEvent.click(screen.getByRole('tab', { name: 'Gamma' }));
      expect(indicator?.style.width).toBe('82px');
      expect(indicator?.style.transform).toBe('translateX(140px)');
    } finally {
      widthSpy.mockRestore();
      leftSpy.mockRestore();
    }
  });
});

// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { LayoutChangeEvent } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ComposerPaletteSourceBounds, ComposerPaletteSourceLabel } from '@/session/ComposerPaletteSourceBounds';

const native = vi.hoisted(() => ({ os: 'android' }));
vi.mock('react-native', () => ({ Platform: { get OS() { return native.os; } } }));
vi.mock('@/components/AppText', () => ({
  Text: ({ style, children }: { style: { maxWidth: number } | [{ maxWidth: number }, { maxWidth: number }]; children: ReactNode }) =>
    <span style={Object.assign({}, ...[style].flat())}>{children}</span>,
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: Root;
let reportLayout: ((event: LayoutChangeEvent) => void) | undefined;
const choose = vi.fn();
const source = 'A very long Skill package source for the shared workspace';

beforeEach(() => {
  native.os = 'android';
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  reportLayout = undefined;
  choose.mockClear();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function render(enabled = true) {
  act(() => root.render(
    <ComposerPaletteSourceBounds enabled={enabled} render={(onLayout) => {
      reportLayout = onLayout;
      return <div role="list">
        {['/prepare-report', '/compare-notes'].map(command => (
          <button key={command} aria-label={command} onClick={() => choose(command)}>
            {command}<ComposerPaletteSourceLabel style={{ maxWidth: 160 }}>{source}</ComposerPaletteSourceLabel>
          </button>
        ))}
      </div>;
    }} />,
  ));
}
function resize(width: number) {
  act(() => reportLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width, height: 120 } } } as LayoutChangeEvent));
}
const sourceWidth = () => host.querySelector('span')?.style.maxWidth;

it('resizes long labels in an Android narrow pane without losing the focused command', () => {
  render();
  resize(380);
  const row = host.querySelector<HTMLButtonElement>('[aria-label="/compare-notes"]')!;
  row.focus();
  expect(sourceWidth()).toBe('160px');
  resize(216);
  expect(sourceWidth()).toBe('64px');
  expect(host.querySelector('[aria-label="/compare-notes"]')).toBe(row);
  expect(document.activeElement).toBe(row);
  act(() => row.click());
  expect(choose).toHaveBeenCalledExactlyOnceWith('/compare-notes');
  resize(344);
  expect(sourceWidth()).toBe('160px');
  expect(document.activeElement).toBe(row);
});

it('prioritizes the command name in the narrow new-task panel as well', () => {
  render();
  resize(240);
  expect(sourceWidth()).toBe('72px');
  expect(host.querySelector('span')?.textContent).toBe(source);
});

it('does not shorten a regular Android phone label and ignores transient empty measurements', () => {
  render();
  resize(296);
  expect(sourceWidth()).toBe('160px');
  resize(0);
  expect(sourceWidth()).toBe('160px');
});

it('does not attach Android measurement for the same compact frame on iOS', () => {
  native.os = 'ios';
  render();
  expect(reportLayout).toBeUndefined();
  resize(216);
  expect(sourceWidth()).toBe('160px');
});

it('does not change non-slash palettes', () => {
  render(false);
  expect(reportLayout).toBeUndefined();
  resize(216);
  expect(sourceWidth()).toBe('160px');
});

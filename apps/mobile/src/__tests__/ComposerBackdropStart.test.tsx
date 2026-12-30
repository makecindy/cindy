// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ComposerBackdropStart } from '@/session/ComposerBackdropStart';

const mocks = vi.hoisted(() => ({ platform: 'ios' }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    Platform: { get OS() { return mocks.platform; } },
    View: (props: any) => createElement('div', { 'data-testid': props.testID }, props.children),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
beforeEach(() => { container = document.createElement('div'); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); });

const render = (suggestion: boolean) => act(async () => root.render(createElement(ComposerBackdropStart, {
  onLayout: vi.fn(),
  children: suggestion ? createElement('p', { 'data-testid': 'suggestion' }) : null,
})));
const order = () => Array.from(container.children, (node) => node.getAttribute('data-testid'));

it.each([
  ['ios', ['session.composerInputTop', 'suggestion']],
  ['android', ['suggestion', 'session.composerInputTop']],
])('places the backdrop start around the standalone suggestion on %s', async (platform, expected) => {
  mocks.platform = platform;
  await render(true);
  expect(order()).toEqual(expected);
});

it.each(['ios', 'android'])('keeps one measured start while the suggestion comes and goes on %s', async (platform) => {
  mocks.platform = platform;
  await render(false);
  const start = container.firstElementChild;
  expect(order()).toEqual(['session.composerInputTop']);
  await render(true);
  expect(container.querySelector('[data-testid="session.composerInputTop"]')).toBe(start);
  await render(false);
  expect(order()).toEqual(['session.composerInputTop']);
  expect(container.firstElementChild).toBe(start);
});

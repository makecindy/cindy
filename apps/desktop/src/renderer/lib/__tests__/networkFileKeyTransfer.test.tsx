// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { copyChatSelection } from '@/components/chat/chatSelectionClipboard';
import { installNetworkFileKeyTransferFilter } from '../networkFileKeyTransfer';

const PLAIN = 'xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fa.png&v=1';
const KEYED = PLAIN.replace('&v=1', '&network-key=issued-key&v=1');
let dispose = () => {};

beforeEach(() => {
  dispose = installNetworkFileKeyTransferFilter();
});

afterEach(() => {
  dispose();
  cleanup();
  document.getSelection()?.removeAllRanges();
});

function transfer(type: 'copy' | 'dragstart', target: Element, initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const data = {
    getData: (format: string) => values.get(format) ?? '',
    setData: (format: string, value: string) => void values.set(format, value),
  };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === 'copy' ? 'clipboardData' : 'dataTransfer', { value: data });
  target.dispatchEvent(event);
  return { values, event };
}

function select(element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

it.each([true, false])('copies message content without the key (chat handler: %s)', (withHandler) => {
  render(
    <div data-testid="message" onCopy={withHandler ? copyChatSelection : undefined}>
      <p>before <img src={KEYED} alt="a" /> after</p>
    </div>,
  );
  const message = screen.getByTestId('message');
  select(message);
  const { values, event } = transfer('copy', message);
  expect(event.defaultPrevented).toBe(true);
  expect(values.get('text/html')).toContain(PLAIN.replace('&', '&amp;'));
  expect(values.get('text/html')).not.toContain('issued-key');
  expect(values.get('text/plain')).toContain('before');
});

it('leaves an ordinary copy to the browser', () => {
  render(<p data-testid="message">text <img src={PLAIN} alt="a" /></p>);
  select(screen.getByTestId('message'));
  const { values, event } = transfer('copy', screen.getByTestId('message'));
  expect(event.defaultPrevented).toBe(false);
  expect(values.size).toBe(0);
});

it('drags an image without the key', () => {
  render(<img src={KEYED} alt="a" />);
  const { values, event } = transfer('dragstart', screen.getByAltText('a'), {
    'text/uri-list': KEYED,
    'text/plain': KEYED,
    'text/html': `<img src="${KEYED.replaceAll('&', '&amp;')}">`,
  });
  expect(event.defaultPrevented).toBe(false);
  expect(Object.fromEntries(values)).toEqual({
    'text/uri-list': PLAIN,
    'text/plain': PLAIN,
    'text/html': `<img src="${PLAIN.replaceAll('&', '&amp;')}">`,
  });
});

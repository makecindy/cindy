// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { copyChatSelection } from '@/components/chat/chatSelectionClipboard';
import { installNetworkFileKeyTransferFilter } from '../networkFileKeyTransfer';

const PLAIN = 'xdt-file://local/?path=%2F%2Fnas%2Fshare%2Fa.png&v=1';
const KEY = '3f0c1d9e-5b7a-4c2e-9a41-6d8e2b7f1c05';
const KEYED = PLAIN.replace('&v=1', `&network-key=${KEY}&v=1`);
const NAMED = '//nas/share/photo&network-key=blue.png';
let dispose = () => {};

beforeEach(() => {
  vi.stubGlobal('electronAPI', { networkFileKey: KEY });
  dispose = installNetworkFileKeyTransferFilter();
});

afterEach(() => {
  dispose();
  cleanup();
  vi.unstubAllGlobals();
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
  expect(values.get('text/html')).not.toContain(KEY);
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

it.each([true, false])('copies a file name that contains the parameter name (chat handler: %s)', (withHandler) => {
  render(
    <div data-testid="message" onCopy={withHandler ? copyChatSelection : undefined}>
      <p>{NAMED} <a href={NAMED}>link</a> <img src={KEYED} alt="a" /></p>
    </div>,
  );
  const message = screen.getByTestId('message');
  select(message);
  const { values } = transfer('copy', message);
  expect(values.get('text/plain')).toContain(NAMED);
  expect(values.get('text/html')).toContain(`>${NAMED.replace('&', '&amp;')} <a`);
  expect(values.get('text/html')).toContain(`href="${NAMED.replace('&', '&amp;')}"`);
  expect(values.get('text/html')).not.toContain(KEY);
});

it('leaves copying a file name that contains the parameter name to the browser', () => {
  render(<p data-testid="message">{NAMED}</p>);
  select(screen.getByTestId('message'));
  const { values, event } = transfer('copy', screen.getByTestId('message'));
  expect(event.defaultPrevented).toBe(false);
  expect(values.size).toBe(0);
});

it('drags a file name that contains the parameter name unchanged', () => {
  render(<a href={NAMED}>link</a>);
  const initial = {
    'text/uri-list': NAMED,
    'text/plain': NAMED,
    'text/html': `<a href="${NAMED.replace('&', '&amp;')}">link</a>`,
  };
  expect(Object.fromEntries(transfer('dragstart', screen.getByText('link'), initial).values)).toEqual(initial);
});

it('copies message text that shows an address without the key', () => {
  render(<p data-testid="message">{`${NAMED} ${KEYED}`}</p>);
  select(screen.getByTestId('message'));
  const { values } = transfer('copy', screen.getByTestId('message'));
  expect(values.get('text/plain')).toBe(`${NAMED} ${PLAIN}`);
});

it.each([
  ['in the middle', `see ${KEYED}, then ${NAMED}`, `see ${PLAIN}, then ${NAMED}`],
  ['at the end', `(${PLAIN}&network-key=${KEY})`, `(${PLAIN})`],
  ['before a fragment', `${PLAIN}&network-key=${KEY}#t=5`, `${PLAIN}#t=5`],
  ['encoded', encodeURIComponent(KEYED), encodeURIComponent(PLAIN)],
  ['encoded twice', encodeURIComponent(encodeURIComponent(KEYED)), encodeURIComponent(encodeURIComponent(PLAIN))],
  ['escaped twice', KEYED.replaceAll('&', '&amp;amp;'), PLAIN.replaceAll('&', '&amp;amp;')],
  ['more than once', `${KEYED} ${KEYED}`, `${PLAIN} ${PLAIN}`],
])('removes the key when it is %s', (_, value, expected) => {
  render(<img src={KEYED} alt="a" />);
  expect(transfer('dragstart', screen.getByAltText('a'), { 'text/plain': value }).values.get('text/plain')).toBe(expected);
});

it('removes the key from forms it does not recognize', () => {
  render(<img src={KEYED} alt="a" />);
  const { values } = transfer('dragstart', screen.getByAltText('a'), { 'text/plain': `{"url":"x\\u0026network-key=${KEY}"} ${KEY}` });
  expect(values.get('text/plain')).not.toContain(KEY);
});

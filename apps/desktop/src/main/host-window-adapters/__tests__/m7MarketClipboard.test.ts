import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { createM7MarketClipboard } from '../m7MarketClipboard.js';

const shareBase = 'https://market.invalid';
const result = { url: shareBase + '/s/' + 'A'.repeat(32), title: 'Plugin', imageSvg: '<svg />' };

function fixture() {
  const controller = new AbortController();
  let text = '';
  const clipboard = { writeText(value: string) { text = value; }, readText: () => text };
  const sender = Object.assign(new EventEmitter(), { id: 3, isFocused: (): boolean => true, isDestroyed: () => false,
    mainFrame: { frameToken: 'frame', detached: false } });
  const adapter = createM7MarketClipboard(sender, { document: 'doc', shareBase, signal: controller.signal,
    assertAuthorized: () => controller.signal.throwIfAborted(), clipboard });
  return { ...adapter, sender, event: { sender, senderFrame: sender.mainFrame }, controller, clipboard };
}

it('keeps issued links scoped to the focused original frame across same-document navigation', async () => {
  const first = fixture();
  const other = fixture();
  try {
    await first.prepare(first.event, first.controller.signal, async () => result);
    first.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    expect(() => other.copy(other.event, result.url)).toThrow();
    expect(() => first.copy(other.event, result.url)).toThrow();
    first.sender.isFocused = () => false;
    expect(() => first.copy(first.event, result.url)).toThrow();
    expect(first.clipboard.readText()).toBe('');
    first.sender.isFocused = () => true;
    first.copy(first.event, result.url);
    expect(first.clipboard.readText()).toBe(result.url);
    first.sender.emit('did-start-navigation', {}, '', false, true);
    expect(() => first.copy(first.event, result.url)).toThrow();
    expect(first.sender.eventNames()).toEqual([]);
  } finally { first.retire(); other.retire(); }
});

it('rejects unbound URLs, cancelled replies and navigation while preparing a link', async () => {
  const f = fixture();
  try {
    const request = new AbortController();
    await expect(f.prepare(f.event, request.signal, async () => ({ ...result, url: result.url + '?extra' }))).rejects.toThrow();
    await expect(f.prepare(f.event, request.signal, async () => { request.abort(); return result; })).rejects.toThrow();
    expect(() => f.copy(f.event, result.url)).toThrow();
    await expect(f.prepare(f.event, f.controller.signal, async () => {
      f.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      return result;
    })).rejects.toThrow();
    expect(f.registration.signal.aborted).toBe(true);
    expect(f.clipboard.readText()).toBe('');
  } finally { f.retire(); }
});

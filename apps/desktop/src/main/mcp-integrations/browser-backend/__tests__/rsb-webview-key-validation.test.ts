// @vitest-environment jsdom
import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import { RsbWebviewAutomation } from '../rsb-webview-automation.js';

describe('native key validation through the actual page translator', () => {
  it.each(['Enter', 'Shift+Enter', 'Ctrl+A'])('validates %s before native dispatch', async (key) => {
    const input = document.createElement('textarea');
    document.body.append(input);
    input.focus();
    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(async () => {});
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await automation.act('anonymous-tab', wc, { kind: 'press', key }, { nativeKeyDispatch });
      expect(executeJavaScript).toHaveBeenCalledTimes(key === 'Ctrl+A' ? 1 : 2);
      expect(nativeKeyDispatch.mock.calls).toEqual([
        ['keyDown', key === 'Ctrl+A' ? 'A' : 'ENTER', key === 'Shift+Enter' ? ['shift'] : key === 'Ctrl+A' ? ['control'] : []],
        ...(key === 'Ctrl+A' ? [] : [['char', '\r', key === 'Shift+Enter' ? ['shift'] : []]]),
        ['keyUp', key === 'Ctrl+A' ? 'A' : 'ENTER', key === 'Shift+Enter' ? ['shift'] : key === 'Ctrl+A' ? ['control'] : []],
      ]);
      expect(input.value).toBe('');
    } finally {
      automation.dispose();
      input.remove();
    }
  });
});

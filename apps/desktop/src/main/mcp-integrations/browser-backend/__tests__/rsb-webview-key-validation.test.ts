// @vitest-environment jsdom
import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import { dispatchGuestCdpInput, RsbWebviewAutomation } from '../rsb-webview-automation.js';

function dispatchSyntheticNativeKey(
  target: Element,
  type: 'keyDown' | 'keyUp' | 'char',
  keyCode: string,
  modifiers: string[],
): void {
  if (type !== 'keyDown' && type !== 'keyUp') return;
  const eventType = type === 'keyDown' ? 'keydown' : 'keyup';
  const key = keyCode.length === 1 ? keyCode.toLowerCase() : keyCode;
  const code = keyCode.length === 1 ? `Key${keyCode.toUpperCase()}` : keyCode;
  target.dispatchEvent(
    new KeyboardEvent(eventType, {
      bubbles: true,
      cancelable: true,
      composed: true,
      key,
      code,
      altKey: modifiers.includes('alt'),
      ctrlKey: modifiers.includes('control'),
      metaKey: modifiers.includes('meta'),
      shiftKey: modifiers.includes('shift'),
    }),
  );
}

describe('native key validation through the actual page translator', () => {
  it('runs the macOS select-all edit command unless the page cancels the shortcut', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
    const input = document.createElement('textarea');
    document.body.append(input);
    input.focus();
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    const wc = {
      executeJavaScript: (source: string) => window.eval(source),
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const nativeKeyDispatch = vi.fn(async () => {});
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    const press = () => automation.act('tab', wc, { kind: 'press', key: 'Meta+A' }, { nativeKeyDispatch });
    try {
      await press();
      expect(execCommand.mock.calls).toEqual([['selectAll']]);
      const onKey = vi.fn((event: KeyboardEvent) => event.preventDefault());
      input.addEventListener('keydown', onKey, { once: true });
      await press();
      expect(onKey.mock.calls[0][0]).toMatchObject({ key: 'a', code: 'KeyA', metaKey: true, target: input });
      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(nativeKeyDispatch).not.toHaveBeenCalled();
    } finally {
      automation.dispose();
      input.remove();
      Reflect.deleteProperty(document, 'execCommand');
      vi.unstubAllGlobals();
    }
  });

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

  it.each(['Meta+A', 'Cmd+A', 'ControlOrMeta+A'])(
    'executes selectAll on darwin for %s after observing uncancelled native keyDown',
    async (key) => {
      const board = document.createElement('div');
      board.setAttribute('contenteditable', 'true');
      Object.defineProperty(board, 'isContentEditable', { configurable: true, value: true });
      board.textContent = 'ABBOARD-7 initial text';
      document.body.append(board);
      board.focus();
      const selection = window.getSelection();
      const collapsed = document.createRange();
      collapsed.setStart(board.firstChild!, 2);
      collapsed.collapse(true);
      selection?.removeAllRanges();
      selection?.addRange(collapsed);

      const executeJavaScript = vi.fn(async (source: string, _userGesture?: boolean) =>
        window.eval(source),
      );
      const nativeKeyDispatch = vi.fn(
        async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
          dispatchSyntheticNativeKey(board, type, keyCode, modifiers);
        },
      );
      const wc = {
        executeJavaScript,
        debugger: { isAttached: () => true, sendCommand: vi.fn() },
      } as unknown as WebContents;
      const automation = new RsbWebviewAutomation({ warn: vi.fn() });
      try {
        await automation.act(
          'anonymous-tab',
          wc,
          { kind: 'press', key },
          { nativeKeyDispatch, platform: 'darwin' },
        );
        expect(window.getSelection()?.toString()).toBe('ABBOARD-7 initial text');
        expect(nativeKeyDispatch.mock.calls).toEqual([
          ['keyDown', 'A', ['meta']],
          ['keyUp', 'A', ['meta']],
        ]);
        expect(executeJavaScript).toHaveBeenLastCalledWith(expect.stringContaining('"type":"editCommand"'), true);
      } finally {
        automation.dispose();
        board.remove();
      }
    },
  );

  it('skips darwin editCommand when target keydown calls preventDefault and stopPropagation', async () => {
    const input = document.createElement('textarea');
    input.value = 'keep unselected';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(2, 2);
    input.addEventListener('keydown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(
      async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
        dispatchSyntheticNativeKey(input, type, keyCode, modifiers);
      },
    );
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Meta+A' },
        { nativeKeyDispatch, platform: 'darwin' },
      );
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
      expect(executeJavaScript).toHaveBeenCalledTimes(2);
      expect(nativeKeyDispatch.mock.calls).toEqual([
        ['keyDown', 'A', ['meta']],
        ['keyUp', 'A', ['meta']],
      ]);
    } finally {
      automation.dispose();
      input.remove();
    }
  });

  it('fails closed without running editCommand when darwin native keyDown is never observed', async () => {
    const input = document.createElement('textarea');
    input.value = 'keep unselected';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(2, 2);

    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(async () => {});
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Meta+A' },
        { nativeKeyDispatch, platform: 'darwin' },
      );
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
      expect(executeJavaScript).toHaveBeenCalledTimes(2);
      expect(nativeKeyDispatch.mock.calls).toEqual([
        ['keyDown', 'A', ['meta']],
        ['keyUp', 'A', ['meta']],
      ]);
    } finally {
      automation.dispose();
      input.remove();
    }
  });

  it('executes darwin Meta+V paste through clipboard reader and respects paste preventDefault', async () => {
    const input = document.createElement('textarea');
    input.value = 'start ';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    const readClipboardText = vi.fn(() => 'pasted');
    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(
      async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
        dispatchSyntheticNativeKey(input, type, keyCode, modifiers);
      },
    );
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Meta+V' },
        { nativeKeyDispatch, platform: 'darwin', readClipboardText },
      );
      expect(readClipboardText).toHaveBeenCalledTimes(1);
      expect(input.value).toBe('start pasted');

      input.addEventListener(
        'paste',
        (event) => {
          event.preventDefault();
        },
        { once: true },
      );
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Meta+V' },
        { nativeKeyDispatch, platform: 'darwin', readClipboardText },
      );
      expect(input.value).toBe('start pasted');
    } finally {
      automation.dispose();
      input.remove();
    }
  });

  it.each([
    ['Meta+C', 'C', ['meta'], 'copy'],
    ['Meta+X', 'X', ['meta'], 'cut'],
    ['Meta+Z', 'Z', ['meta'], 'undo'],
    ['Shift+Meta+Z', 'Z', ['meta', 'shift'], 'redo'],
  ] as const)(
    'executes darwin %s via document.execCommand(%s)',
    async (key, expectedKeyCode, expectedModifiers, expectedCommand) => {
      const input = document.createElement('textarea');
      input.value = 'editable';
      document.body.append(input);
      input.focus();
      const execCommand = vi.fn(() => true);
      const originalExecCommand = document.execCommand;
      Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });

      const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
      const nativeKeyDispatch = vi.fn(
        async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
          dispatchSyntheticNativeKey(input, type, keyCode, modifiers);
        },
      );
      const wc = {
        executeJavaScript,
        debugger: { isAttached: () => true, sendCommand: vi.fn() },
      } as unknown as WebContents;
      const automation = new RsbWebviewAutomation({ warn: vi.fn() });
      try {
        await automation.act(
          'anonymous-tab',
          wc,
          { kind: 'press', key },
          { nativeKeyDispatch, platform: 'darwin' },
        );
        expect(execCommand).toHaveBeenCalledWith(expectedCommand);
        expect(nativeKeyDispatch.mock.calls).toEqual([
          ['keyDown', expectedKeyCode, [...expectedModifiers]],
          ['keyUp', expectedKeyCode, [...expectedModifiers]],
        ]);
      } finally {
        automation.dispose();
        if (originalExecCommand === undefined) {
          Reflect.deleteProperty(document, 'execCommand');
        } else {
          Object.defineProperty(document, 'execCommand', {
            configurable: true,
            value: originalExecCommand,
          });
        }
        input.remove();
      }
    },
  );

  it('does not run post-keydown editCommand on non-darwin native dispatch or darwin Ctrl+A', async () => {
    const input = document.createElement('textarea');
    input.value = 'no double command';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(2, 2);

    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(
      async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
        dispatchSyntheticNativeKey(input, type, keyCode, modifiers);
      },
    );
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Ctrl+A' },
        { nativeKeyDispatch, platform: 'win32' },
      );
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Ctrl+A' },
        { nativeKeyDispatch, platform: 'darwin' },
      );
      expect(executeJavaScript).toHaveBeenCalledTimes(2);
      expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
    } finally {
      automation.dispose();
      input.remove();
    }
  });

  it('supports platform editing shortcuts in the non-native translated key fallback', async () => {
    const input = document.createElement('textarea');
    input.value = 'fallback text';
    document.body.append(input);
    input.focus();
    input.setSelectionRange(2, 2);

    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Ctrl+A' },
        { platform: 'win32' },
      );
      expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
    } finally {
      automation.dispose();
      input.remove();
    }
  });

  it('rejects darwin editCommand and still dispatches keyUp when keydown moves focus off the stamped target', async () => {
    const primary = document.createElement('textarea');
    primary.value = 'primary';
    const decoy = document.createElement('textarea');
    decoy.value = 'decoy';
    document.body.append(primary, decoy);
    primary.focus();
    primary.setSelectionRange(1, 1);
    decoy.setSelectionRange(1, 1);
    primary.addEventListener('keydown', () => {
      decoy.focus();
    });

    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(
      async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
        dispatchSyntheticNativeKey(primary, type, keyCode, modifiers);
      },
    );
    const sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') return { result: { objectId: 'obj-primary' } };
      if (method === 'Runtime.callFunctionOn') {
        const fn = String(params?.functionDeclaration ?? '');
        const rawArgs = Array.isArray(params?.arguments)
          ? params.arguments.map((arg) => (arg as { value?: unknown }).value)
          : [];
        if (fn.includes('cindy.rsb.action-target')) {
          Reflect.set(primary, Symbol.for('cindy.rsb.action-target'), rawArgs[0]);
          return { result: { value: true } };
        }
        if (fn.includes('this.focus')) {
          primary.focus();
          return { result: { value: { ok: true } } };
        }
        return { result: { value: { ok: true } } };
      }
      if (method === 'Runtime.releaseObject') return {};
      return {};
    });
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await expect(
        automation.act(
          'anonymous-tab',
          wc,
          { kind: 'press', selector: 'textarea', key: 'Meta+A' },
          { nativeKeyDispatch, platform: 'darwin' },
        ),
      ).rejects.toThrow('page changed the action target before input was dispatched');
      expect([decoy.selectionStart, decoy.selectionEnd]).toEqual([1, 1]);
      expect(nativeKeyDispatch.mock.calls).toEqual([
        ['keyDown', 'A', ['meta']],
        ['keyUp', 'A', ['meta']],
      ]);
    } finally {
      automation.dispose();
      primary.remove();
      decoy.remove();
    }
  });

  it('does not mutate readOnly inputs or duplicate insertText when execCommand returns false on Meta+V', async () => {
    const readOnlyInput = document.createElement('input');
    readOnlyInput.type = 'text';
    readOnlyInput.readOnly = true;
    readOnlyInput.value = 'immutable';
    document.body.append(readOnlyInput);
    readOnlyInput.focus();

    const readClipboardText = vi.fn(() => 'injected');
    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(
      async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
        const active = document.activeElement;
        if (active) dispatchSyntheticNativeKey(active, type, keyCode, modifiers);
      },
    );
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    const editableInput = document.createElement('textarea');
    editableInput.value = 'original';
    const beforeInputEvents: string[] = [];
    editableInput.addEventListener('beforeinput', (event) => {
      beforeInputEvents.push((event as InputEvent).inputType ?? event.type);
    });
    const originalExecCommand = document.execCommand;
    try {
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Meta+V' },
        { nativeKeyDispatch, platform: 'darwin', readClipboardText },
      );
      expect(readOnlyInput.value).toBe('immutable');

      document.body.append(editableInput);
      editableInput.focus();
      const execCommand = vi.fn(() => false);
      Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });

      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Meta+V' },
        { nativeKeyDispatch, platform: 'darwin', readClipboardText },
      );
      expect(execCommand).toHaveBeenCalledWith('insertText', false, 'injected');
      expect(editableInput.value).toBe('original');
      expect(beforeInputEvents).toEqual(['insertFromPaste']);
    } finally {
      automation.dispose();
      if (originalExecCommand === undefined) {
        Reflect.deleteProperty(document, 'execCommand');
      } else {
        Object.defineProperty(document, 'execCommand', {
          configurable: true,
          value: originalExecCommand,
        });
      }
      readOnlyInput.remove();
      editableInput.remove();
    }
  });

  it('rejects paste when the page moves focus after the paste event', async () => {
    const primary = document.createElement('textarea');
    primary.value = 'primary';
    const decoy = document.createElement('textarea');
    decoy.value = 'decoy';
    document.body.append(primary, decoy);
    primary.focus();
    primary.addEventListener('paste', () => {
      decoy.focus();
    });

    const readClipboardText = vi.fn(() => 'injected');
    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(
      async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
        const active = document.activeElement;
        if (active) dispatchSyntheticNativeKey(active, type, keyCode, modifiers);
      },
    );
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await expect(
        automation.act(
          'anonymous-tab',
          wc,
          { kind: 'press', key: 'Meta+V' },
          { nativeKeyDispatch, platform: 'darwin', readClipboardText },
        ),
      ).rejects.toThrow('page changed the action target before input was dispatched');
      expect(primary.value).toBe('primary');
      expect(decoy.value).toBe('decoy');
      expect(nativeKeyDispatch.mock.calls).toEqual([
        ['keyDown', 'V', ['meta']],
        ['keyUp', 'V', ['meta']],
      ]);
    } finally {
      automation.dispose();
      primary.remove();
      decoy.remove();
    }
  });

  it('settles darwin key observation and sends keyUp even when a focused same-origin iframe detaches', async () => {
    const iframe = document.createElement('iframe');
    document.body.append(iframe);
    const frameDoc = iframe.contentDocument!;
    const frameWin = iframe.contentWindow!;
    const frameInput = frameDoc.createElement('textarea');
    frameInput.value = 'inside iframe';
    frameDoc.body.append(frameInput);
    frameInput.focus();
    frameInput.addEventListener('keydown', (event) => {
      event.preventDefault();
      iframe.remove();
    });
    Object.defineProperty(frameWin, 'setTimeout', {
      configurable: true,
      value: () => {
        throw new Error('detached iframe timer should not be used');
      },
    });

    const executeJavaScript = vi.fn(async (source: string) => window.eval(source));
    const nativeKeyDispatch = vi.fn(
      async (type: 'keyDown' | 'keyUp' | 'char', keyCode: string, modifiers: string[]) => {
        if (type === 'keyDown') {
          dispatchSyntheticNativeKey(frameInput, type, keyCode, modifiers);
        }
      },
    );
    const wc = {
      executeJavaScript,
      debugger: { isAttached: () => true, sendCommand: vi.fn() },
    } as unknown as WebContents;
    const automation = new RsbWebviewAutomation({ warn: vi.fn() });
    try {
      await automation.act(
        'anonymous-tab',
        wc,
        { kind: 'press', key: 'Meta+A' },
        { nativeKeyDispatch, platform: 'darwin' },
      );
      expect(nativeKeyDispatch.mock.calls).toEqual([
        ['keyDown', 'A', ['meta']],
        ['keyUp', 'A', ['meta']],
      ]);
      expect(executeJavaScript).toHaveBeenCalledTimes(2);
    } finally {
      automation.dispose();
      iframe.remove();
    }
  });

  it('inserts text inside the guest translator without raw CDP and tolerates unfocused targets', async () => {
    const textarea = document.createElement('textarea');
    document.body.append(textarea);
    textarea.focus();
    const sendDebuggerCommand = vi.fn(async () => ({}));
    const wc = {
      executeJavaScript: (source: string) => window.eval(source),
    } as unknown as WebContents;
    try {
      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.insertText',
        { text: 'line1\nline2' },
        () => {},
      );
      expect(textarea.value).toBe('line1\nline2');
      expect(sendDebuggerCommand).not.toHaveBeenCalled();

      textarea.blur();
      await expect(
        dispatchGuestCdpInput(
          wc,
          sendDebuggerCommand,
          'Input.insertText',
          { text: 'ignored' },
          () => {},
        ),
      ).resolves.toEqual({});
      expect(textarea.value).toBe('line1\nline2');
      expect(sendDebuggerCommand).not.toHaveBeenCalled();
    } finally {
      textarea.remove();
    }
  });

  it('falls back to raw CDP with host focus restoration when clicking a cross-origin iframe', async () => {
    const iframe = document.createElement('iframe');
    document.body.append(iframe);
    Object.defineProperty(iframe, 'contentDocument', { configurable: true, value: null });
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: {} });
    const originalElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => iframe,
    });
    const hostInput = document.createElement('textarea');
    document.body.append(hostInput);
    hostInput.focus();
    const sendDebuggerCommand = vi.fn(async (method: string) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
      }
      if (method === 'Input.dispatchMouseEvent') {
        hostInput.blur();
      }
      return {};
    });
    const wc = {
      executeJavaScript: (source: string) => window.eval(source),
      hostWebContents: {
        isDestroyed: () => false,
        executeJavaScript: (source: string) => window.eval(source),
      },
    } as unknown as WebContents;
    try {
      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: 25, y: 25, button: 'left', clickCount: 1 },
        () => {},
      );
      expect(sendDebuggerCommand).toHaveBeenCalledWith('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: 25,
        y: 25,
        button: 'left',
        clickCount: 1,
      });
      expect(document.activeElement).toBe(hostInput);
    } finally {
      Object.defineProperty(document, 'elementFromPoint', {
        configurable: true,
        value: originalElementFromPoint,
      });
      iframe.remove();
      hostInput.remove();
    }
  });

  it('does not mutate readOnly or disabled controls on Input.insertText or Backspace', async () => {
    const readOnlyInput = document.createElement('input');
    readOnlyInput.type = 'text';
    readOnlyInput.readOnly = true;
    readOnlyInput.value = 'locked';
    const events: string[] = [];
    readOnlyInput.addEventListener('beforeinput', () => events.push('beforeinput'));
    readOnlyInput.addEventListener('input', () => events.push('input'));
    document.body.append(readOnlyInput);
    readOnlyInput.focus();

    const sendDebuggerCommand = vi.fn(async () => ({}));
    const wc = {
      executeJavaScript: (source: string) => window.eval(source),
    } as unknown as WebContents;
    try {
      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.insertText',
        { text: 'injected' },
        () => {},
      );
      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.dispatchKeyEvent',
        { type: 'keyDown', key: 'Backspace' },
        () => {},
      );
      expect(readOnlyInput.value).toBe('locked');
      expect(events).toEqual([]);
      expect(sendDebuggerCommand).not.toHaveBeenCalled();
    } finally {
      readOnlyInput.remove();
    }
  });

  it('falls back to raw CDP with host focus preservation when inserting text into a cross-origin iframe', async () => {
    const iframe = document.createElement('iframe');
    document.body.append(iframe);
    Object.defineProperty(iframe, 'contentDocument', { configurable: true, value: null });
    Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: {} });
    iframe.focus();

    const hostInput = document.createElement('textarea');
    document.body.append(hostInput);
    let hostActive: Element | null = hostInput;
    const hostDoc = {
      get activeElement() {
        return hostActive;
      },
      body: document.body,
      documentElement: document.documentElement,
    };
    const hostWindow: Record<string | symbol, unknown> = {};
    const hostFocus = vi.fn(() => {
      hostActive = hostInput;
    });
    Object.defineProperty(hostInput, 'focus', { configurable: true, value: hostFocus });

    const sendDebuggerCommand = vi.fn(async (method: string) => {
      if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent') {
        hostActive = null;
      }
      return {};
    });
    const wc = {
      executeJavaScript: (source: string) => window.eval(source),
      hostWebContents: {
        isDestroyed: () => false,
        executeJavaScript: (source: string) =>
          new Function('window', 'document', `return (${source});`)(hostWindow, hostDoc),
      },
    } as unknown as WebContents;

    try {
      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.insertText',
        { text: 'cross-origin text' },
        () => {},
      );
      expect(sendDebuggerCommand).toHaveBeenCalledWith('Input.insertText', {
        text: 'cross-origin text',
      });
      expect(hostActive).toBe(hostInput);

      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.dispatchKeyEvent',
        { type: 'keyDown', key: 'Enter' },
        () => {},
      );
      expect(sendDebuggerCommand).toHaveBeenCalledWith('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
      });
      expect(hostActive).toBe(hostInput);
    } finally {
      iframe.remove();
      hostInput.remove();
    }
  });

  it('keeps native CDP drag sequence intact for draggable targets and restores host focus only after mouseReleased', async () => {
    const card = document.createElement('div');
    card.setAttribute('draggable', 'true');
    const dropZone = document.createElement('div');
    document.body.append(card, dropZone);
    const originalElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (x: number) => (x < 100 ? card : dropZone),
    });

    const hostInput = document.createElement('textarea');
    document.body.append(hostInput);
    hostInput.focus();

    const cdpMouseTypes: string[] = [];
    const sendDebuggerCommand = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } };
      }
      if (method === 'Input.dispatchMouseEvent') {
        cdpMouseTypes.push(String(params?.type));
        if (params?.type === 'mousePressed') {
          hostInput.blur();
        }
      }
      return {};
    });
    const wc = {
      executeJavaScript: (source: string) => window.eval(source),
      hostWebContents: {
        isDestroyed: () => false,
        executeJavaScript: (source: string) => window.eval(source),
      },
    } as unknown as WebContents;

    try {
      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x: 20, y: 20, button: 'left', clickCount: 1 },
        () => {},
      );
      // Mid-drag: host focus is NOT restored yet so the active native drag is not interrupted.
      expect(document.activeElement).not.toBe(hostInput);

      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: 150, y: 20, button: 'left', buttons: 1 },
        () => {},
      );
      expect(document.activeElement).not.toBe(hostInput);

      await dispatchGuestCdpInput(
        wc,
        sendDebuggerCommand,
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: 150, y: 20, button: 'left', clickCount: 1 },
        () => {},
      );
      expect(cdpMouseTypes).toEqual(['mousePressed', 'mouseMoved', 'mouseReleased']);
      expect(document.activeElement).toBe(hostInput);
    } finally {
      Object.defineProperty(document, 'elementFromPoint', {
        configurable: true,
        value: originalElementFromPoint,
      });
      card.remove();
      dropZone.remove();
      hostInput.remove();
    }
  });
});

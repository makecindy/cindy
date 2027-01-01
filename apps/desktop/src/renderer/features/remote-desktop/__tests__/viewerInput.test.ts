// @vitest-environment jsdom
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { mountRemoteDesktopViewer } from '@cindy/maker-shared/remote-desktop-viewer';
import { DESKTOP_KEY_CODES, REMOTE_DESKTOP_NETWORK } from '@cindy/device-link';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const viewerCss = readFileSync(resolve(__dirname, '..', 'viewerWindow.css'), 'utf8');

let viewer: ReturnType<typeof mountRemoteDesktopViewer>;
let messages: Record<string, unknown>[];
let stage: HTMLElement;
let drawImage: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  document.body.innerHTML =
    '<div id="stage"><div id="bg"><canvas id="bg-canvas"></canvas></div><img id="image"><video id="video"></video><div id="cursor"><img id="cursor-image"></div></div><textarea id="keyboard-input"></textarea><div id="mouse-buttons"><button id="mouse-left"></button><button id="mouse-right"></button><button id="mouse-wheel"><span id="mouse-wheel-grip"></span></button></div>';
  stage = document.getElementById('stage')!;
  Object.defineProperties(stage, {
    clientWidth: { value: 1000, configurable: true },
    clientHeight: { value: 600, configurable: true },
  });
  stage.setPointerCapture = vi.fn();
  vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 52,
    left: 0,
    top: 52,
    width: 1000,
    height: 600,
    right: 1000,
    bottom: 652,
    toJSON() {},
  });
  messages = [];
  viewer = mountRemoteDesktopViewer(
    document,
    (message) => {
      messages.push(message);
      if (message.type === 'input')
        viewer.receive({ type: 'ack', epoch: message.epoch, sequence: message.sequence });
    },
    { desktop: true, net: REMOTE_DESKTOP_NETWORK, iceServers: [], keyCodes: DESKTOP_KEY_CODES },
  );
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600 });
  viewer.receive({ type: 'control', enabled: true });
});
afterEach(() => {
  viewer.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function pointer(type: string, x = 500, y = 352, button = 0) {
  const e = new MouseEvent(type, {
    clientX: x,
    clientY: y,
    button,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(e, 'pointerId', { value: 1 });
  stage.dispatchEvent(e);
}
function events() {
  return messages.flatMap((m) =>
    m.type === 'input' ? (m.events as Record<string, unknown>[]) : [],
  );
}

it('keeps a frameless picture hidden by the viewer stylesheet so it never paints a broken image', () => {
  const style = document.createElement('style');
  style.textContent = viewerCss;
  document.head.append(style);
  document.body.className = 'remote-viewer-content';
  const image = document.getElementById('image')!;
  try {
    expect(getComputedStyle(image).visibility).toBe('hidden');
    viewer.receive({ type: 'stop' });
    expect(getComputedStyle(image).visibility).toBe('hidden');
    viewer.receive({ type: 'init', epoch: 'next', width: 1000, height: 600 });
    viewer.receive({ type: 'frame', jpeg: 'AA==' });
    expect(getComputedStyle(image).visibility).toBe('visible');
  } finally {
    style.remove();
    document.body.className = '';
  }
});

it('discards retained pixels, cursor and late frames after a terminal stop', () => {
  const image = document.getElementById('image') as HTMLImageElement;
  const cursor = document.getElementById('cursor-image') as HTMLImageElement;
  viewer.receive({ type: 'frame', jpeg: 'QUJD' });
  const late = image.onload;
  viewer.receive({ type: 'stop', preserveFrame: true });
  expect(image.hasAttribute('src')).toBe(true);
  cursor.src = 'data:image/png;base64,QUJD';
  viewer.receive({ type: 'stop', preserveFrame: false });
  expect(image.hasAttribute('src')).toBe(false);
  expect(cursor.hasAttribute('src')).toBe(false);
  expect(image.onload).toBeNull();
  viewer.receive({ type: 'frame', jpeg: 'bGF0ZQ==' });
  late?.call(image, new Event('load'));
  expect(image.hasAttribute('src')).toBe(false);
  expect(messages.some((message) => message.type === 'framePresented')).toBe(false);
  viewer.receive({ type: 'init', epoch: 'next', width: 1000, height: 600 });
  viewer.receive({ type: 'frame', epoch: 'lease', jpeg: 'bGF0ZQ==' });
  expect(image.hasAttribute('src')).toBe(false);
  viewer.receive({ type: 'frame', epoch: 'next', jpeg: 'QUJD' });
  expect(image.hasAttribute('src')).toBe(true);
});

it('zooms locally within bounds and fit restores scale and position', () => {
  const image = document.getElementById('image')!;
  viewer.receive({ type: 'zoom', factor: 1.25 });
  expect(image.style.width).toBe('1250px');
  expect(image.style.left).toBe('-125px');
  viewer.receive({ type: 'zoom', factor: 0.8 });
  expect(image.style.width).toBe('1000px');
  viewer.receive({ type: 'zoom', factor: 100 });
  expect(image.style.width).toBe('5000px');
  viewer.receive({ type: 'zoom', factor: NaN });
  expect(image.style.width).toBe('5000px');
  viewer.receive({ type: 'fit' });
  expect(image.style.width).toBe('1000px');
  expect(image.style.left).toBe('0px');
  viewer.receive({ type: 'zoom', factor: 0.1 });
  expect(image.style.width).toBe('100px');
  viewer.receive({ type: 'zoom', factor: 0.1 });
  expect(image.style.width).toBe('100px');
  expect(events()).toEqual([]);
});

it('maps clicks through the zoomed picture and allows local zoom in view-only mode', () => {
  viewer.receive({ type: 'zoom', factor: 2 });
  pointer('pointerdown', 750, 352);
  pointer('pointerup', 750, 352);
  vi.advanceTimersByTime(40);
  expect(events()).toContainEqual({ kind: 'button', button: 0, down: true, x: 0.625, y: 0.5 });
  viewer.receive({ type: 'control', enabled: false });
  messages = [];
  viewer.receive({ type: 'zoom', factor: 1.25 });
  expect(document.getElementById('image')!.style.width).toBe('2500px');
  expect(events()).toEqual([]);
});

it('pans a zoomed view with middle drag, preserves middle click and resets with fit', () => {
  const image = document.getElementById('image')!;
  viewer.receive({ type: 'zoom', factor: 2 });
  pointer('pointerdown', 500, 352, 1);
  pointer('pointermove', 600, 352, 1);
  pointer('pointerup', 600, 352, 1);
  vi.advanceTimersByTime(250);
  expect(parseFloat(image.style.left)).toBeGreaterThan(-500);
  expect(events()).toEqual([]);
  viewer.receive({ type: 'fit' });
  expect(image.style.left).toBe('0px');
  viewer.receive({ type: 'zoom', factor: 2 });
  pointer('pointerdown', 500, 352, 1);
  pointer('pointerup', 500, 352, 1);
  vi.advanceTimersByTime(40);
  expect(
    events()
      .filter((e) => e.kind === 'button')
      .map((e) => [e.button, e.down]),
  ).toEqual([
    [1, true],
    [1, false],
  ]);
});

it('checks file hover once per paint while dragging and uses the actual release point', () => {
  viewer.dispose();
  const target = document.createElement('div');
  target.id = 'file-target';
  stage.append(target);
  const bounds = vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(400, 300, 200, 100));
  const listeners = vi.spyOn(stage, 'addEventListener');
  viewer = mountRemoteDesktopViewer(document, message => messages.push(message), {
    desktop: true, net: REMOTE_DESKTOP_NETWORK, iceServers: [], keyCodes: DESKTOP_KEY_CODES,
  });
  viewer.receive({ type: 'init', epoch: 'drag', width: 1000, height: 600, desktopFiles: true });
  viewer.receive({ type: 'control', enabled: true });
  const fire = (type: string, clientX: number) => {
    const listener = listeners.mock.calls.find(([name]) => name === type)?.[1] as EventListener;
    listener({ type, clientX, clientY: 350, isTrusted: true, button: 0, pointerId: 7, preventDefault() {} } as unknown as Event);
  };
  fire('pointerdown', 200);
  for (const x of [300, 350, 400, 500]) fire('pointerrawupdate', x);
  expect(target.hidden).toBe(false);
  expect(bounds).not.toHaveBeenCalled();
  vi.advanceTimersByTime(17);
  expect(bounds).toHaveBeenCalledOnce();
  expect(target.hasAttribute('data-active')).toBe(true);
  fire('pointerrawupdate', 550);
  fire('pointerup', 750);
  vi.advanceTimersByTime(50);
  expect(bounds).toHaveBeenCalledTimes(2);
  expect(target.hidden).toBe(true);
  expect(target.hasAttribute('data-active')).toBe(false);
  expect(messages.some(message => message.type === 'fileIntent')).toBe(false);
});

it('sends mouse moves from raw pointer updates without waiting for the next animation frame', () => {
  pointer('pointerrawupdate', 300, 352);
  pointer('pointermove', 300, 352);
  vi.advanceTimersByTime(40);
  pointer('pointerrawupdate', 700, 352);
  vi.advanceTimersByTime(40);
  const moves = events().filter((e) => e.kind === 'move');
  expect(moves).toEqual([
    { kind: 'move', x: 0.3, y: 0.5 },
    { kind: 'move', x: 0.7, y: 0.5 },
  ]);
  messages = [];
  pointer('pointermove', 900, 352);
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([]);
});
it('keeps pointer moves as the move source where raw pointer updates never arrive', () => {
  pointer('pointermove', 300, 352);
  vi.advanceTimersByTime(40);
  expect(events()).toContainEqual({ kind: 'move', x: 0.3, y: 0.5 });
});
it('uses the local pointer while retaining immediate remote input coordinates', () => {
  const cursor = {
    visible: true,
    x: 0.1,
    y: 0.1,
    width: 32,
    height: 32,
    hotX: 2,
    hotY: 3,
    png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  };
  viewer.receive({ type: 'frame', jpeg: 'frame', cursor });
  const overlay = document.getElementById('cursor')!;
  const changes = new MutationObserver(() => {});
  changes.observe(stage, { subtree: true, attributes: true, attributeFilter: ['style'] });
  pointer('pointermove', 800, 452);
  expect(changes.takeRecords()).toHaveLength(0);
  changes.disconnect();
  expect(overlay.style.display).toBe('none');
  expect(stage.style.cursor).toBe('default');
  expect(events()).toEqual([]);
  viewer.receive({ type: 'frame', jpeg: 'frame', cursor: { ...cursor, x: 0.2, y: 0.2 } });
  expect(overlay.style.left).toBe('798px');
  vi.advanceTimersByTime(34);
  expect(events()).toContainEqual({ kind: 'move', x: 0.8, y: 400 / 600 });
  viewer.receive({ type: 'control', enabled: false });
  viewer.receive({ type: 'frame', jpeg: 'frame', cursor });
  expect(overlay.style.left).toBe('98px');
});
it('uses the local system cursor to the remote picture regardless of window focus or cursor metadata', () => {
  expect(stage.style.cursor).toBe('default');
  viewer.receive({ type: 'frame', jpeg: 'frame' });
  expect(stage.style.cursor).toBe('default');
  pointer('pointerleave');
  expect(getComputedStyle(document.body).cursor).not.toBe('none');
  expect(getComputedStyle(document.getElementById('mouse-left')!).cursor).not.toBe('none');
  pointer('pointerenter');
  expect(stage.style.cursor).toBe('default');
  window.dispatchEvent(new Event('blur'));
  expect(stage.style.cursor).toBe('default');
  window.dispatchEvent(new Event('focus'));
  expect(stage.style.cursor).toBe('default');
  viewer.receive({ type: 'control', enabled: false });
  expect(stage.style.cursor).toBe('default');
  viewer.receive({ type: 'control', enabled: true });
  viewer.receive({ type: 'stop' });
  expect(stage.style.cursor).toBe('default');
});
it.each([
  'text',
  'pointer',
  'ew-resize',
  'grab',
  undefined,
  'future-shape',
  'url(https://invalid/cursor)',
])('uses only native cursor keywords for %s, regardless of remote size and zoom', (shape) => {
  viewer.receive({
    type: 'frame',
    jpeg: 'frame',
    cursor: {
      visible: true,
      x: 0.5,
      y: 0.5,
      width: 256,
      height: 256,
      hotX: 32,
      hotY: 32,
      png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
      shape,
    },
  });
  viewer.receive({ type: 'zoom', factor: 5 });
  expect(document.getElementById('cursor')!.style.display).toBe('none');
  expect(stage.style.cursor).toBe(
    ['text', 'pointer', 'ew-resize', 'grab'].includes(shape ?? '') ? shape : 'default',
  );
  viewer.receive({ type: 'control', enabled: false });
  expect(stage.style.cursor).toBe('default');
});

it.each(['control', 'meta'])(
  'forwards %s clipboard shortcuts to the remote computer as ordinary keys',
  (modifier) => {
    viewer.receive({
      type: 'init',
      epoch: 'lease',
      width: 1000,
      height: 600,
      clipboardModifier: modifier,
    });
    viewer.receive({ type: 'control', enabled: true });
    pointer('pointerdown');
    pointer('pointerup');
    messages = [];
    const input = document.getElementById('keyboard-input')!;
    const modifiers = { ctrlKey: modifier === 'control', metaKey: modifier === 'meta' };
    const modifierCode = modifier === 'meta' ? 'MetaLeft' : 'ControlLeft';
    const other = modifier === 'meta' ? 'ControlLeft' : 'MetaLeft';
    const otherFlags = { ctrlKey: modifier !== 'control', metaKey: modifier !== 'meta' };
    for (const code of ['KeyC', 'KeyV']) {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { code: other, ...otherFlags, bubbles: true }),
      );
      input.dispatchEvent(new KeyboardEvent('keydown', { code, ...otherFlags, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { code, ...otherFlags, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { code: other, bubbles: true }));
    }
    vi.advanceTimersByTime(34);
    expect(messages.some((m) => m.type === 'clipboardIntent')).toBe(false);
    expect(events().filter((event) => event.kind === 'key')).toHaveLength(8);
    messages = [];
    for (const code of ['KeyC', 'KeyV']) {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { code: modifierCode, ...modifiers, bubbles: true }),
      );
      const event = new KeyboardEvent('keydown', {
        code,
        ...modifiers,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      input.dispatchEvent(
        new KeyboardEvent('keyup', { code, ...modifiers, bubbles: true, cancelable: true }),
      );
      input.dispatchEvent(new KeyboardEvent('keyup', { code: modifierCode, bubbles: true }));
    }
    vi.advanceTimersByTime(34);
    expect(messages.some((message) => message.type === 'clipboard')).toBe(false);
    expect(messages.filter((m) => m.type === 'clipboardIntent').map((m) => m.action)).toEqual([
      'copy',
      'paste',
    ]);
    expect(events()).toEqual([]);
    viewer.receive({ type: 'inputGate' });
    expect(events().filter((event) => event.kind === 'key' || event.kind === 'text')).toEqual(
      ['KeyC', 'KeyV'].flatMap((code) => [
        { kind: 'key', code: modifierCode, down: true },
        { kind: 'key', code, down: true },
        { kind: 'key', code, down: false },
        { kind: 'key', code: modifierCode, down: false },
      ]),
    );
  },
);

it.each(['control', 'meta'])('orders file copy and paste and replays ordinary %s paste once', modifier => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, desktopFiles: true,
    fileClipboard: true, clipboardModifier: modifier, macKeyboard: modifier === 'meta' });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  const flags = { ctrlKey: modifier === 'control', metaKey: modifier === 'meta', bubbles: true };
  const key = (code: string) => {
    input.dispatchEvent(new KeyboardEvent('keydown', { code, ...flags }));
    input.dispatchEvent(new KeyboardEvent('keyup', { code, ...flags }));
    vi.advanceTimersByTime(34);
  };
  key('KeyC');
  key('KeyV');
  const intents = () => messages.filter(m => m.type === 'fileIntent');
  expect(intents().map(m => m.action)).toEqual(['copy']);
  viewer.receive({ type: 'hostPasteDone', pasteId: intents()[0].pasteId });
  vi.advanceTimersByTime(34);
  expect(intents().map(m => m.action)).toEqual(['copy', 'paste']);
  expect(events().filter(e => e.code === 'KeyV' && e.down)).toEqual([]);
  viewer.receive({ type: 'hostPasteDone', pasteId: intents()[1].pasteId, pasteText: true });
  vi.advanceTimersByTime(34);
  expect(events().filter(e => e.code === 'KeyV' && e.down)).toHaveLength(1);
  viewer.receive({ type: 'fileClipboard', enabled: false });
  key('KeyC');
  expect(intents()).toHaveLength(2);
  expect(messages.some(m => m.type === 'clipboardIntent' && m.action === 'copy')).toBe(true);
});

it.each([
  ['a', 256 * 1024],
  ['\n', 96 * 1024],
  ['a', 64 * 1024],
  ['汉', 11 * 1024],
  ['🎉', 8192],
  ['"', 16 * 1024],
  ['a', 32_600],
  ['a', 30 * 1024],
  ['a', 251],
  ['A', 121],
  ['🎉', 121],
] as const)('rejects an oversized fallback paste before queuing any input (%j × %i)', (character, count) => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600,
    fileClipboard: true, clipboardModifier: 'meta', ctrlPasteAsInput: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(50);
  messages = [];
  const input = stage;
  const key = (code: string, down: boolean) => input.dispatchEvent(new KeyboardEvent(
    down ? 'keydown' : 'keyup', { code, ctrlKey: code === 'ControlLeft' && down, bubbles: true },
  ));
  const paste = (text: string) => input.dispatchEvent(Object.assign(
    new Event('paste', { bubbles: true, cancelable: true }),
    { clipboardData: { files: [], getData: () => text } },
  ));
  key('ControlLeft', true);
  vi.advanceTimersByTime(50);
  paste(character.repeat(count));
  key('ControlLeft', false);
  vi.advanceTimersByTime(100);
  expect(messages.some(m => m.type === 'inputOverflow')).toBe(false);
  expect(messages.filter(m => m.type === 'pasteTooLong')).toHaveLength(1);
  expect(events().filter(e => e.kind === 'text')).toEqual([]);
  expect(events().filter(e => e.kind === 'key').map(e => [e.code, e.down])).toEqual([
    ['ControlLeft', true], ['ControlLeft', false],
  ]);
  paste('after');
  key('ArrowLeft', true);
  key('ArrowLeft', false);
  vi.advanceTimersByTime(100);
  expect(events().filter(e => e.kind === 'text')).toEqual([{ kind: 'text', text: 'after' }]);
  expect(events().filter(e => e.code === 'ArrowLeft').map(e => e.down)).toEqual([true, false]);
});

it('keeps complete fallback pastes within the native byte budget before the first native ack', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600,
    fileClipboard: true, clipboardModifier: 'meta', ctrlPasteAsInput: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(50);
  messages = [];
  const input = stage;
  const text = 'aA'.repeat(60);
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlLeft', ctrlKey: true, bubbles: true }));
  input.dispatchEvent(Object.assign(new Event('paste', { bubbles: true, cancelable: true }),
    { clipboardData: { files: [], getData: () => text } }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'ControlLeft', bubbles: true }));
  const rest = pasteSections(80);
  vi.advanceTimersByTime(149);
  const batches = messages.filter(m => m.type === 'input');
  expect(batches.length).toBeGreaterThan(1);
  const queued = batches.reduce((total, m) => total + Buffer.byteLength(JSON.stringify(m.events) + '\n'), 0);
  expect(queued).toBeLessThanOrEqual(32_768);
  expect(queued).toBeGreaterThan(30 * 1024);
  expect(events().filter(e => e.kind === 'text').map(e => e.text).join('')).toBe(text + rest);
  expect(messages.some(m => m.type === 'inputOverflow' || m.type === 'pasteTooLong')).toBe(false);
});

const pasteModes = [true, false].flatMap(desktopFiles =>
  [false, true].flatMap(localIme =>
    ['Left', 'Right'].flatMap(side => [false, true].map(swapCmdCtrl => ({
      desktopFiles, localIme, swapCmdCtrl, ctrl: 'Control' + side, sent: (swapCmdCtrl ? 'Meta' : 'Control') + side,
    }))),
  ),
);

it.each(pasteModes)('uses the local paste event once on an input-only Mac with $ctrl as $sent, localIme=$localIme, files=$desktopFiles', ({ desktopFiles, localIme, ctrl, swapCmdCtrl, sent }) => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, desktopFiles, localIme, swapCmdCtrl, extendedKeys: true,
    fileClipboard: true, clipboardModifier: 'meta', ctrlPasteAsInput: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  const input = localIme ? document.getElementById('keyboard-input')! : stage;
  expect(document.activeElement).toBe(input);
  const key = (code: string, down: boolean, repeat = false) =>
    input.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', {
      code, ctrlKey: down || code === 'KeyV', bubbles: true, repeat, cancelable: true,
    }));
  const paste = (files: unknown[]) => input.dispatchEvent(Object.assign(
    new Event('paste', { bubbles: true, cancelable: true }),
    { clipboardData: { files, getData: (type: string) => type === 'text/plain' ? '示例\u200b!😀' : '' } },
  ));
  key(ctrl, true);
  expect(key('KeyV', true)).toBe(true);
  expect(paste([])).toBe(false);
  expect(key('KeyV', true, true)).toBe(false);
  key('KeyV', false);
  key(ctrl, false);
  vi.advanceTimersByTime(100);
  expect(events().filter(e => e.kind === 'key' || e.kind === 'text')).toEqual([
    { kind: 'key', code: sent, down: true },
    { kind: 'key', code: sent, down: false },
    { kind: 'text', text: '示例\u200b!😀' },
    { kind: 'key', code: sent, down: true },
    { kind: 'key', code: sent, down: false },
  ]);
  expect(messages.filter(m => m.type === 'fileIntent' || m.type === 'clipboardIntent')).toEqual([]);
  paste([{}]);
  vi.advanceTimersByTime(100);
  expect(messages.filter(m => m.type === 'fileIntent')).toHaveLength(desktopFiles ? 1 : 0);
  viewer.receive({ type: 'control', enabled: false });
  paste([]);
  vi.advanceTimersByTime(100);
  expect(events().filter(e => e.kind === 'text')).toHaveLength(1);
});

it.each(pasteModes)('queues one Windows Ctrl+V for a Mac with $ctrl as $sent, localIme=$localIme, files=$desktopFiles', ({ desktopFiles, localIme, ctrl, swapCmdCtrl, sent }) => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, desktopFiles, localIme, swapCmdCtrl, extendedKeys: true,
    fileClipboard: true, clipboardModifier: 'meta', ctrlPasteOnHost: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  const input = localIme ? document.getElementById('keyboard-input')! : stage;
  expect(document.activeElement).toBe(input);
  const key = (code: string, down: boolean, repeat = false) =>
    input.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', {
      code, ctrlKey: down || code === 'KeyV', bubbles: true, repeat, cancelable: true,
    }));
  key(ctrl, true);
  vi.advanceTimersByTime(40);
  key('KeyV', true);
  key('KeyV', true, true);
  key('KeyV', false);
  key(ctrl, false);
  key('Enter', true);
  key('Enter', false);
  vi.advanceTimersByTime(1500);
  const intents = messages.filter(m => m.type === 'fileIntent' || m.type === 'clipboardIntent');
  expect(intents).toEqual([expect.objectContaining({
    type: desktopFiles ? 'fileIntent' : 'clipboardIntent', action: 'paste', pasteId: expect.any(Number),
  })]);
  expect(events().filter(e => e.kind === 'key').map(e => [e.code, e.down])).toEqual([
    [sent, true], [sent, false],
  ]);
  viewer.receive({ type: 'hostPasteDone', pasteId: intents[0].pasteId });
  vi.advanceTimersByTime(40);
  expect(events().filter(e => e.code === 'KeyV')).toEqual([]);
  expect(events().filter(e => e.kind === 'key').map(e => [e.code, e.down])).toEqual([
    [sent, true], [sent, false], ['Enter', true], ['Enter', false],
  ]);
});

function macToWindowsKeys(extendedKeys = false) {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600,
    desktopFiles: true, fileClipboard: true, macKeyboard: true, clipboardModifier: 'control',
    extendedKeys });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(70);
  messages = [];
  const target = document.getElementById('stage')!;
  return (code: string, down: boolean) => {
    target.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', {
      bubbles: true, code, metaKey: (code !== 'MetaLeft' && code !== 'MetaRight') || down,
    }));
    vi.advanceTimersByTime(70);
  };
}

it.each(['copy', 'paste'])('keeps the Mac Command key out of Windows file %s even when held across input batches', action => {
  const key = macToWindowsKeys();
  key('MetaLeft', true);
  key(action === 'copy' ? 'KeyC' : 'KeyV', true);
  key('MetaLeft', false);
  const intents = messages.filter(m => m.type === 'fileIntent');
  expect(intents.map(m => m.action)).toEqual([action]);
  viewer.receive({ type: 'hostPasteDone', pasteId: intents[0].pasteId });
  vi.advanceTimersByTime(70);
  expect(events().filter(e => e.kind === 'key')).toEqual([]);
});

it.each(['copy', 'paste'])('defers MetaRight on Mac-to-Windows file %s when extendedKeys is enabled and preserves intentional tap', action => {
  const key = macToWindowsKeys(true);
  key('MetaRight', true);
  key(action === 'copy' ? 'KeyC' : 'KeyV', true);
  const intents = messages.filter(m => m.type === 'fileIntent');
  expect(intents.map(m => m.action)).toEqual([action]);
  viewer.receive({ type: 'hostPasteDone', pasteId: intents[0].pasteId });
  vi.advanceTimersByTime(70);
  expect(events().filter(e => e.kind === 'key')).toEqual([]);
  key('MetaRight', false);
  expect(events().filter(e => e.kind === 'key')).toEqual([]);

  messages = [];
  key('MetaRight', true);
  key('MetaRight', false);
  expect(events().map(e => [e.code, e.down])).toEqual([
    ['MetaRight', true],
    ['MetaRight', false],
  ]);

  messages = [];
  key('MetaRight', true);
  key('KeyA', true);
  key('KeyC', true);
  const secondIntent = messages.find(m => m.type === 'fileIntent')!;
  viewer.receive({ type: 'hostPasteDone', pasteId: secondIntent.pasteId });
  vi.advanceTimersByTime(70);
  key('MetaRight', false);
  expect(events().map(e => [e.code, e.down])).toEqual([
    ['MetaRight', true],
    ['KeyA', true],
    ['KeyA', false],
    ['MetaRight', false],
  ]);
});

it('pastes ordinary text once using Ctrl+V after Mac file detection and keeps Command held for the next chord', () => {
  const key = macToWindowsKeys();
  key('MetaLeft', true);
  key('KeyV', true);
  const intent = messages.find(m => m.type === 'fileIntent')!;
  viewer.receive({ type: 'hostPasteDone', pasteId: intent.pasteId, pasteText: true });
  vi.advanceTimersByTime(70);
  expect(events().filter(e => e.kind === 'key').map(e => e.code)).toEqual([
    'ControlLeft', 'KeyV', 'KeyV', 'ControlLeft',
  ]);
  messages = [];
  key('KeyR', true);
  key('MetaLeft', false);
  expect(events().map(e => [e.code, e.down])).toEqual([
    ['MetaLeft', true], ['KeyR', true], ['KeyR', false], ['MetaLeft', false],
  ]);
});

it('keeps an intentional Windows key tap and modified clicks but forgets a pending Command on blur', () => {
  const key = macToWindowsKeys();
  key('MetaLeft', true);
  key('MetaLeft', false);
  expect(events().map(e => [e.code, e.down])).toEqual([['MetaLeft', true], ['MetaLeft', false]]);
  messages = [];
  key('MetaLeft', true);
  pointer('pointerdown');
  pointer('pointerup');
  key('MetaLeft', false);
  expect(events().map(e => e.code ?? e.kind)).toEqual(['MetaLeft', 'button', 'button', 'MetaLeft']);
  messages = [];
  key('MetaLeft', true);
  window.dispatchEvent(new Event('blur'));
  key('MetaLeft', false);
  expect(events().filter(e => e.kind === 'key')).toEqual([]);
});

it('does not replay Command pressed during an upload when it is released afterwards', () => {
  const key = macToWindowsKeys();
  viewer.receive({ type: 'fileProgress', active: true });
  key('MetaLeft', true);
  viewer.receive({ type: 'fileProgress', active: false });
  key('MetaLeft', false);
  expect(events().filter(e => e.kind === 'key')).toEqual([]);
});

it('does not latch a Windows key when the viewer only sees the end of a Mac copy chord', () => {
  const key = macToWindowsKeys();
  key('KeyC', true);
  const intent = messages.find(m => m.type === 'fileIntent')!;
  viewer.receive({ type: 'hostPasteDone', pasteId: intent.pasteId });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(70);
  expect(events().map(e => e.kind)).toEqual(['button', 'button']);
});

it('does not replay clicks typed during a long file upload into a different window', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600,
    desktopFiles: true, fileClipboard: true });
  viewer.receive({ type: 'control', enabled: true });
  viewer.receive({ type: 'fileProgress', active: true });
  messages = [];
  for (let i = 0; i < 40; i++) {
    pointer('pointerdown');
    pointer('pointerup');
  }
  viewer.receive({ type: 'fileProgress', active: false });
  vi.advanceTimersByTime(34);
  expect(messages.some(m => m.type === 'inputOverflow')).toBe(false);
  expect(events().filter(e => e.kind === 'button')).toHaveLength(0);
  pointer('pointerdown');
  pointer('pointerup');
  expect(events().filter(e => e.kind === 'button')).toHaveLength(2);
});

it('leaves Ctrl+Win shortcuts out of Windows clipboard sync', () => {
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  for (const code of ['KeyV', 'KeyC', 'KeyX']) {
    for (const type of ['keydown', 'keyup'])
      input.dispatchEvent(new KeyboardEvent(type, { code, ctrlKey: true, metaKey: true, bubbles: true }));
  }
  vi.advanceTimersByTime(34);
  expect(messages.filter((m) => m.type === 'clipboardIntent')).toEqual([]);
  expect(events().filter((e) => e.kind === 'key')).toHaveLength(6);
});

it('recognizes Shift+Insert paste and Ctrl+Insert copy on control-modifier hosts', () => {
  viewer.receive({
    type: 'init',
    epoch: 'lease',
    width: 1000,
    height: 600,
    clipboardModifier: 'control',
  });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(34);
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlLeft', ctrlKey: true, bubbles: true, cancelable: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'Insert', ctrlKey: true, bubbles: true, cancelable: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'Insert', ctrlKey: true, bubbles: true, cancelable: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'ControlLeft', ctrlKey: false, bubbles: true, cancelable: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'ShiftLeft', shiftKey: true, bubbles: true, cancelable: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'Insert', shiftKey: true, bubbles: true, cancelable: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'Insert', shiftKey: true, bubbles: true, cancelable: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'ShiftLeft', shiftKey: false, bubbles: true, cancelable: true }));
  expect(
    messages.filter((m) => m.type === 'clipboardIntent').map((m) => m.action),
  ).toEqual(['copy', 'paste']);
});
it('orders host paste before later input and restores held modifiers across the injected chord', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, clipboardModifier: 'meta', pasteOnHost: true, macKeyboard: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(34);
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  const key = (type: 'keydown' | 'keyup', code: string, metaKey = true) => {
    const event = new KeyboardEvent(type, { code, metaKey, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event;
  };
  key('keydown', 'MetaLeft');
  expect(key('keydown', 'KeyV').defaultPrevented).toBe(true);
  key('keyup', 'KeyV');
  key('keydown', 'KeyA');
  key('keyup', 'KeyA');
  key('keyup', 'MetaLeft', false);
  key('keydown', 'Tab', false);
  key('keyup', 'Tab', false);
  vi.advanceTimersByTime(2000);
  const paste = messages.find((m) => m.type === 'clipboardIntent')!;
  expect(paste).toMatchObject({ action: 'paste', pasteId: expect.any(Number) });
  expect(events().filter((event) => event.kind === 'key')).toEqual([
    { kind: 'key', code: 'MetaLeft', down: true },
  ]);
  viewer.receive({ type: 'hostPasteDone', pasteId: paste.pasteId });
  expect(events().filter((event) => event.kind === 'key')).toEqual([
    { kind: 'key', code: 'MetaLeft', down: true },
    { kind: 'key', code: 'MetaLeft', down: true },
    { kind: 'key', code: 'KeyA', down: true },
    { kind: 'key', code: 'KeyA', down: false },
    { kind: 'key', code: 'MetaLeft', down: false },
    { kind: 'key', code: 'Tab', down: true },
    { kind: 'key', code: 'Tab', down: false },
  ]);
});

it('sends a recovery release through the acknowledged path even while a host paste is pending', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, pasteOnHost: true });
  viewer.receive({ type: 'control', enabled: true });
  messages = [];
  viewer.receive({ type: 'hostPaste' });
  const paste = messages.find((m) => m.type === 'clipboardIntent')!;
  expect(paste).toMatchObject({ action: 'paste', pasteId: expect.any(Number) });
  viewer.receive({ type: 'control', enabled: false, release: true });
  expect(messages.at(-1)).toMatchObject({ type: 'input', epoch: 'lease', recoveryRelease: true });
  expect(events()).toEqual([{ kind: 'release' }]);
  viewer.receive({ type: 'hostPasteDone', pasteId: paste.pasteId });
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([{ kind: 'release' }]);
});

it('resumes desktop keys and fresh text only after control returns from a media interruption', () => {
  viewer.receive({ type: 'inputMode', localIme: true });
  pointer('pointerdown');
  pointer('pointerup');
  const input = document.getElementById('keyboard-input') as HTMLTextAreaElement;
  expect(document.activeElement).toBe(input);
  input.dispatchEvent(new CompositionEvent('compositionstart'));
  input.value = 'unfinished';
  messages = [];
  viewer.receive({ type: 'control', enabled: false, release: true });
  expect(document.activeElement).not.toBe(input);
  expect(input.readOnly).toBe(true);
  const arrow = () => {
    for (const type of ['keydown', 'keyup'])
      document.dispatchEvent(new KeyboardEvent(type, { code: 'ArrowUp', key: 'ArrowUp' }));
    vi.advanceTimersByTime(40);
  };
  arrow();
  expect(events()).toEqual([{ kind: 'release' }]);
  viewer.receive({ type: 'control', enabled: true });
  expect(document.activeElement).toBe(input);
  expect(input.readOnly).toBe(false);
  arrow();
  input.value += '字';
  input.dispatchEvent(new Event('input'));
  vi.advanceTimersByTime(40);
  expect(events().slice(1)).toEqual([
    { kind: 'key', code: 'ArrowUp', down: true },
    { kind: 'key', code: 'ArrowUp', down: false },
    { kind: 'text', text: '字' },
  ]);
});

it('does not start keyboard capture on recovery or restore it after switching to view-only', () => {
  const stage = document.getElementById('stage')!;
  viewer.receive({ type: 'control', enabled: false, release: true });
  viewer.receive({ type: 'control', enabled: true });
  expect(document.activeElement).not.toBe(stage);
  pointer('pointerdown');
  pointer('pointerup');
  expect(document.activeElement).toBe(stage);
  viewer.receive({ type: 'control', enabled: false });
  viewer.receive({ type: 'control', enabled: true });
  expect(document.activeElement).not.toBe(stage);
});

it.each<[string, () => void]>([
  ['focus moved elsewhere', () => {
    const button = document.getElementById('mouse-left')!;
    button.focus();
    expect(document.activeElement).toBe(button);
    button.blur();
  }],
  ['window blur', () => window.dispatchEvent(new Event('blur'))],
  ['hidden document', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    hidden.mockRestore();
  }],
  ['release', () => viewer.receive({ type: 'releaseInput' })],
  ['escape', () => document.dispatchEvent(
    new KeyboardEvent('keydown', { code: 'Escape', ctrlKey: true, altKey: true }),
  )],
  ['stop', () => viewer.receive({ type: 'stop', preserveFrame: true })],
  ['new lease', () => viewer.receive({ type: 'init', epoch: 'next', width: 1000, height: 600 })],
])('does not reclaim keyboard focus after %s during recovery', (_, interrupt) => {
  pointer('pointerdown');
  pointer('pointerup');
  const stage = document.getElementById('stage')!;
  const input = document.getElementById('keyboard-input') as HTMLTextAreaElement;
  expect(document.activeElement).toBe(stage);
  viewer.receive({ type: 'control', enabled: false, release: true });
  interrupt();
  viewer.receive({ type: 'control', enabled: true });
  expect(document.activeElement).not.toBe(stage);
  expect(input.readOnly).toBe(true);
  pointer('pointerdown');
  pointer('pointerup');
  expect(document.activeElement).toBe(stage);
  expect(input.readOnly).toBe(false);
});

it('orders panel and shortcut paste intents with intervening input in the same queue', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, clipboardModifier: 'meta', pasteOnHost: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  const input = document.getElementById('keyboard-input')!;
  input.blur();
  vi.advanceTimersByTime(34);
  messages = [];
  viewer.receive({ type: 'hostPaste' });
  const first = messages.find(m => m.type === 'clipboardIntent')!;
  expect(first).toMatchObject({ action: 'paste', pasteId: expect.any(Number) });
  pointer('pointerdown');
  pointer('pointerup');
  const key = (type: 'keydown' | 'keyup', code: string, metaKey = false) =>
    input.dispatchEvent(new KeyboardEvent(type, { code, metaKey, bubbles: true, cancelable: true }));
  key('keydown', 'Tab');
  key('keyup', 'Tab');
  key('keydown', 'MetaLeft', true);
  key('keydown', 'KeyV', true);
  key('keyup', 'KeyV', true);
  key('keyup', 'MetaLeft');
  input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }));
  vi.advanceTimersByTime(2000);
  expect(events()).toEqual([]);
  expect(messages.filter(m => m.type === 'clipboardIntent')).toHaveLength(1);
  viewer.receive({ type: 'hostPasteDone', pasteId: first.pasteId });
  vi.advanceTimersByTime(34);
  const second = messages.filter(m => m.type === 'clipboardIntent')[1];
  expect(second).toMatchObject({ action: 'paste', pasteId: expect.any(Number) });
  expect(second.pasteId).not.toBe(first.pasteId);
  expect(events().filter(event => event.kind === 'key').map(event => event.code)).toEqual(['Tab', 'Tab', 'MetaLeft']);
  viewer.receive({ type: 'hostPasteDone', pasteId: first.pasteId });
  vi.advanceTimersByTime(34);
  expect(events().some(event => event.code === 'Enter')).toBe(false);
  viewer.receive({ type: 'hostPasteDone', pasteId: second.pasteId });
  expect(events().filter(event => event.kind === 'key').map(event => event.code)).toEqual([
    'Tab', 'Tab', 'MetaLeft', 'MetaLeft', 'MetaLeft', 'Enter', 'Enter',
  ]);
});

it('does not replay queued post-paste input or restore released modifiers after picture blur', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, clipboardModifier: 'meta', pasteOnHost: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(34);
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  const down = (code: string) => input.dispatchEvent(new KeyboardEvent('keydown', { code, metaKey: true, bubbles: true, cancelable: true }));
  down('MetaLeft');
  down('KeyV');
  vi.advanceTimersByTime(34);
  const paste = messages.find((m) => m.type === 'clipboardIntent')!;
  down('KeyA');
  stage.blur();
  messages = [];
  vi.advanceTimersByTime(34);
  expect(events()).toEqual([]);
  viewer.receive({ type: 'hostPasteDone', pasteId: paste.pasteId });
  expect(events()).toEqual([{ kind: 'release' }]);
});
const macHost = () => {
  viewer.receive({
    type: 'init',
    epoch: 'lease',
    width: 1000,
    height: 600,
    clipboardModifier: 'meta',
  });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  const key = (type: 'keydown' | 'keyup', code: string) =>
    input.dispatchEvent(new KeyboardEvent(type, { code, metaKey: true, bubbles: true }));
  const chord = (code: string) => {
    key('keydown', 'MetaLeft');
    key('keydown', code);
    key('keyup', code);
    input.dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaLeft', bubbles: true }));
  };
  return { input, key, chord };
};
it('a held paste is dropped, not sent late, when the window loses focus', () => {
  const { key } = macHost();
  key('keydown', 'MetaLeft');
  key('keydown', 'KeyV');
  vi.advanceTimersByTime(34);
  expect(events()).toEqual([]);
  window.dispatchEvent(new Event('blur'));
  vi.advanceTimersByTime(34);
  expect(events()).toEqual([{ kind: 'release' }]);
  vi.advanceTimersByTime(1300);
  expect(events()).toEqual([{ kind: 'release' }]);
});
it('re-arming the paste gate never ages the held batch into an input overflow', () => {
  const { chord } = macHost();
  chord('KeyV');
  vi.advanceTimersByTime(900);
  chord('KeyV');
  vi.advanceTimersByTime(900);
  chord('KeyV');
  vi.advanceTimersByTime(300);
  expect(events()).toEqual([]);
  expect(messages.some((m) => m.type === 'inputOverflow')).toBe(false);
  viewer.receive({ type: 'inputGate' });
  vi.advanceTimersByTime(34);
  expect(events().filter((event) => event.kind === 'key')).toHaveLength(12);
  expect(messages.some((m) => m.type === 'inputOverflow')).toBe(false);
});
it('releases a paste that the controller never answers after 1.2s, and never holds a copy', () => {
  const { input, chord } = macHost();
  chord('KeyC');
  vi.advanceTimersByTime(34);
  expect(events().filter((event) => event.kind === 'key')).toHaveLength(4);
  chord('KeyV');
  vi.advanceTimersByTime(1100);
  expect(events().filter((event) => event.kind === 'key')).toHaveLength(4);
  vi.advanceTimersByTime(200);
  expect(events().filter((event) => event.kind === 'key')).toHaveLength(8);
  messages = [];
  input.dispatchEvent(
    new KeyboardEvent('keydown', { code: 'KeyV', metaKey: true, repeat: true, bubbles: true }),
  );
  vi.advanceTimersByTime(34);
  expect(messages.some((m) => m.type === 'clipboardIntent')).toBe(false);
  expect(events().filter((event) => event.kind === 'key')).toHaveLength(1);
});
it.each([
  {
    name: 'macOS Cmd+C with swallowed C keyup releases C with Command',
    macKeyboard: true,
    steps: ['+MetaLeft', '+KeyC', '-MetaLeft', '-KeyC'],
    remote: ['+MetaLeft', '+KeyC', '-KeyC', '-MetaLeft'],
  },
  {
    name: 'macOS key held before Command keeps waiting for its own keyup',
    macKeyboard: true,
    steps: ['+ArrowUp', '+MetaLeft', '-MetaLeft', '-ArrowUp'],
    remote: ['+ArrowUp', '+MetaLeft', '-MetaLeft', '-ArrowUp'],
  },
  {
    name: 'macOS auto-repeat of a key held before Command keeps it held',
    macKeyboard: true,
    steps: ['+ArrowUp', '+MetaLeft', '+ArrowUp', '-MetaLeft', '-ArrowUp'],
    remote: ['+ArrowUp', '+MetaLeft', '+ArrowUp', '-MetaLeft', '-ArrowUp'],
  },
  {
    name: 'macOS auto-repeat under Command still releases the key once',
    macKeyboard: true,
    steps: ['+MetaLeft', '+KeyC', '+KeyC', '-MetaLeft', '-KeyC'],
    remote: ['+MetaLeft', '+KeyC', '+KeyC', '-KeyC', '-MetaLeft'],
  },
  {
    name: 'macOS key still held after Command is re-pressed by its next auto-repeat',
    macKeyboard: true,
    steps: ['+MetaLeft', '+ArrowUp', '-MetaLeft', '+ArrowUp', '-ArrowUp'],
    remote: ['+MetaLeft', '+ArrowUp', '-ArrowUp', '-MetaLeft', '+ArrowUp', '-ArrowUp'],
  },
  {
    name: 'macOS delivered keyup is not released twice',
    macKeyboard: true,
    steps: ['+MetaLeft', '+KeyC', '-KeyC', '-MetaLeft'],
    remote: ['+MetaLeft', '+KeyC', '-KeyC', '-MetaLeft'],
  },
  {
    name: 'macOS other modifiers are never released early',
    macKeyboard: true,
    steps: ['+MetaLeft', '+ShiftLeft', '+KeyC', '-MetaLeft', '-ShiftLeft'],
    remote: ['+MetaLeft', '+ShiftLeft', '+KeyC', '-KeyC', '-MetaLeft', '-ShiftLeft'],
  },
  {
    name: 'Windows Win released first keeps the ordinary key down',
    macKeyboard: false,
    steps: ['+MetaLeft', '+KeyC', '-MetaLeft', '-KeyC'],
    remote: ['+MetaLeft', '+KeyC', '-MetaLeft', '-KeyC'],
  },
])('$name', ({ macKeyboard, steps, remote }) => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, macKeyboard });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  const held = new Set<string>();
  for (const step of steps) {
    const code = step.slice(1);
    const repeat = step[0] === '+' && held.has(code);
    if (step[0] === '+') held.add(code);
    else held.delete(code);
    input.dispatchEvent(
      new KeyboardEvent(step[0] === '+' ? 'keydown' : 'keyup', {
        code,
        metaKey: held.has('MetaLeft'),
        shiftKey: held.has('ShiftLeft'),
        repeat,
        bubbles: true,
        cancelable: true,
      }),
    );
  }
  vi.advanceTimersByTime(34);
  expect(
    events()
      .filter((event) => event.kind === 'key')
      .map((event) => (event.down ? '+' : '-') + event.code),
  ).toEqual(remote);
});
it('forgets Command-held keys when the picture loses keyboard focus', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, macKeyboard: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  const input = document.getElementById('keyboard-input')!;
  const key = (type: 'keydown' | 'keyup', code: string, metaKey = false) =>
    input.dispatchEvent(new KeyboardEvent(type, { code, metaKey, bubbles: true }));
  key('keydown', 'MetaLeft', true);
  key('keydown', 'KeyC', true);
  stage.blur();
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  key('keydown', 'MetaLeft', true);
  key('keyup', 'MetaLeft');
  vi.advanceTimersByTime(34);
  expect(
    events()
      .filter((event) => event.kind === 'key')
      .map((event) => (event.down ? '+' : '-') + event.code),
  ).toEqual(['+MetaLeft', '-MetaLeft']);
});
it.each(['key', 'button', 'scroll'])('keeps a held modifier around ordinary %s input', (kind) => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600 });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  input.dispatchEvent(
    new KeyboardEvent('keydown', { code: 'ControlLeft', ctrlKey: true, bubbles: true }),
  );
  if (kind === 'key') {
    input.dispatchEvent(
      new KeyboardEvent('keydown', { code: 'KeyA', ctrlKey: true, bubbles: true }),
    );
    input.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyA', ctrlKey: true, bubbles: true }));
  } else if (kind === 'button') {
    pointer('pointerdown');
    pointer('pointerup');
  } else {
    stage.dispatchEvent(
      new WheelEvent('wheel', { clientX: 500, clientY: 352, deltaY: 32, ctrlKey: true, bubbles: true, cancelable: true }),
    );
  }
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'ControlLeft', bubbles: true }));
  vi.advanceTimersByTime(34);
  expect(events()[0]).toEqual({ kind: 'key', code: 'ControlLeft', down: true });
  expect(events().at(-1)).toEqual({ kind: 'key', code: 'ControlLeft', down: false });
  expect(events().some((event) => event.kind === kind)).toBe(true);
  expect(events().some((event) => event.kind === 'release')).toBe(false);
});
it('forwards Cmd+W to the remote computer while the picture owns the keyboard', () => {
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  const input = document.getElementById('keyboard-input')!;
  input.dispatchEvent(
    new KeyboardEvent('keydown', { code: 'MetaLeft', metaKey: true, bubbles: true }),
  );
  const close = new KeyboardEvent('keydown', {
    code: 'KeyW',
    key: 'w',
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  input.dispatchEvent(close);
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW', metaKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaLeft', bubbles: true }));
  vi.advanceTimersByTime(34);
  expect(close.defaultPrevented).toBe(true);
  expect(events().filter((event) => event.kind === 'key')).toEqual([
    { kind: 'key', code: 'MetaLeft', down: true },
    { kind: 'key', code: 'KeyW', down: true },
    { kind: 'key', code: 'KeyW', down: false },
    { kind: 'key', code: 'MetaLeft', down: false },
  ]);
});
it('targets the zoomed picture before scrolling without a preceding mouse move', () => {
  viewer.receive({ type: 'zoom', factor: 2 });
  stage.dispatchEvent(new WheelEvent('wheel', { clientX: 750, clientY: 352, deltaY: 120 }));
  vi.advanceTimersByTime(33);
  expect(messages.filter((m) => m.type === 'input').map((m) => m.events)).toEqual([[
    { kind: 'move', x: 0.625, y: 0.5 },
    { kind: 'scroll', dx: 0, dy: 120 },
  ]]);
});

it('ignores wheel input in the letterbox and clears sub-pixel remainders on control loss', () => {
  viewer.receive({ type: 'zoom', factor: 0.5 });
  const wheel = (clientX: number, deltaY: number) =>
    stage.dispatchEvent(new WheelEvent('wheel', { clientX, clientY: 352, deltaY }));
  wheel(100, 120);
  vi.advanceTimersByTime(33);
  expect(events()).toEqual([]);
  wheel(500, 0.8);
  viewer.receive({ type: 'control', enabled: false });
  viewer.receive({ type: 'control', enabled: true });
  wheel(500, 0.4);
  vi.advanceTimersByTime(33);
  expect(events().filter((e) => e.kind === 'scroll')).toEqual([]);
});

it('maps real mouse movement, right button and wheel to the picture below the toolbar', () => {
  pointer('pointermove');
  vi.advanceTimersByTime(34);
  expect(events()).toContainEqual({ kind: 'move', x: 0.5, y: 0.5 });
  expect(document.getElementById('cursor')!.style.display).toBe('none');
  pointer('pointerdown', 500, 352, 2);
  pointer('pointerup', 500, 352, 2);
  stage.dispatchEvent(new WheelEvent('wheel', { clientX: 500, clientY: 352, deltaY: 32, bubbles: true, cancelable: true }));
  vi.advanceTimersByTime(33);
  expect(events()).toContainEqual({ kind: 'button', button: 2, down: true, x: 0.5, y: 0.5 });
  expect(events()).toContainEqual({ kind: 'button', button: 2, down: false, x: 0.5, y: 0.5 });
  expect(events()).toContainEqual({ kind: 'scroll', dx: 0, dy: 32 });
});
it('carries sub-pixel wheel deltas instead of letting hosts truncate them away', () => {
  pointer('pointermove');
  vi.advanceTimersByTime(34);
  const wheel = (deltaX: number, deltaY: number) =>
    stage.dispatchEvent(
      new WheelEvent('wheel', { clientX: 500, clientY: 352, deltaX, deltaY, bubbles: true, cancelable: true }),
    );
  wheel(0, 0.4);
  wheel(0, 0.4);
  expect(events().filter((e) => e.kind === 'scroll')).toEqual([]);
  wheel(-0.5, 0.4);
  vi.advanceTimersByTime(33);
  wheel(-0.7, 2.5);
  vi.advanceTimersByTime(33);
  expect(events().filter((e) => e.kind === 'scroll')).toEqual([
    { kind: 'scroll', dx: 0, dy: 1 },
    { kind: 'scroll', dx: -1, dy: 2 },
  ]);
});
it('coalesces a wheel burst on the input tick and flushes it before a button edge', () => {
  const wheel = (deltaY: number) =>
    stage.dispatchEvent(new WheelEvent('wheel', { clientX: 500, clientY: 352, deltaY, bubbles: true, cancelable: true }));
  wheel(2);
  vi.advanceTimersByTime(8);
  wheel(3);
  vi.advanceTimersByTime(24);
  expect(events()).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(messages.filter((m) => m.type === 'input')).toHaveLength(1);
  expect(events()).toEqual([
    { kind: 'move', x: 0.5, y: 0.5 },
    { kind: 'scroll', dx: 0, dy: 5 },
  ]);
  messages = [];
  wheel(4);
  wheel(5);
  pointer('pointerdown');
  expect(events().filter((e) => e.kind !== 'move')).toEqual([
    { kind: 'scroll', dx: 0, dy: 9 },
    { kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 },
  ]);
});
it('continues input over relay after the input channel closes without replacing video', async () => {
  const channel = {
    readyState: 'open', bufferedAmount: 0, send: vi.fn(), close: vi.fn(),
    onclose: null as (() => void) | null,
  };
  const close = vi.fn();
  class Peer {
    connectionState = 'connected';
    iceGatheringState = 'complete';
    localDescription = { sdp: 'offer' };
    close = close;
    createDataChannel() {
      return channel;
    }
    addTransceiver() {}
    async createOffer() {
      return this.localDescription;
    }
    async setLocalDescription() {}
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600 });
  const config = messages.findLast((message) => message.type === 'iceConfig')!;
  viewer.receive({
    type: 'iceConfig',
    epoch: 'lease',
    attemptId: config.attemptId,
    iceServers: [],
  });
  await vi.advanceTimersByTimeAsync(0);
  viewer.receive({ type: 'control', enabled: true });
  messages = [];
  pointer('pointermove');
  vi.advanceTimersByTime(33);
  const direct = JSON.parse(channel.send.mock.calls.at(-1)![0]);
  expect(direct.events).toEqual([{ kind: 'move', x: 0.5, y: 0.5 }]);
  expect(messages.filter((message) => message.type === 'input')).toEqual([]);
  channel.readyState = 'closed';
  channel.onclose?.();
  expect(messages).toContainEqual({ type: 'channelClosed', epoch: 'lease', attemptId: config.attemptId });
  pointer('pointerdown');
  expect(messages.find((message) => message.type === 'input')).toMatchObject({
    epoch: 'lease',
    sequence: direct.sequence + 1,
    events: expect.arrayContaining([{ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 }]),
  });
  expect(channel.send).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  expect(messages.some((message) => message.type === 'fallback')).toBe(false);
  viewer.receive({ type: 'stop' });
  messages = [];
  channel.onclose?.();
  expect(messages.some((message) => message.type === 'channelClosed')).toBe(false);
});
it('flushes discrete inputs immediately and coalesces motion on a short 8ms window over an open data channel', async () => {
  const channel = { readyState: 'open', bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
  class Peer {
    connectionState = 'connected';
    iceGatheringState = 'complete';
    localDescription = { sdp: 'offer' };
    close = vi.fn();
    createDataChannel() {
      return channel;
    }
    addTransceiver() {}
    async createOffer() {
      return this.localDescription;
    }
    async setLocalDescription() {}
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600 });
  const config = messages.findLast((message) => message.type === 'iceConfig')!;
  viewer.receive({
    type: 'iceConfig',
    epoch: 'lease',
    attemptId: config.attemptId,
    iceServers: [],
  });
  await vi.advanceTimersByTimeAsync(0);
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointermove', 200, 352);
  expect(channel.send).toHaveBeenCalledTimes(1);
  pointer('pointermove', 300, 352);
  pointer('pointermove', 400, 352);
  expect(channel.send).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(8);
  expect(channel.send).toHaveBeenCalledTimes(2);
  expect(JSON.parse(channel.send.mock.calls[1][0]).events).toEqual([
    { kind: 'move', x: 0.4, y: 0.5 },
  ]);
  const stage = document.getElementById('stage')!;
  stage.focus();
  stage.dispatchEvent(new KeyboardEvent('keydown', { code: 'Enter', key: 'Enter', bubbles: true }));
  expect(channel.send).toHaveBeenCalledTimes(3);
  expect(JSON.parse(channel.send.mock.calls[2][0]).events).toEqual([
    { kind: 'key', code: 'Enter', down: true },
  ]);
});
async function connectInputChannels(options: Record<string, unknown> = {}) {
  const channel = () => ({
    readyState: 'open', bufferedAmount: 0, send: vi.fn(), close: vi.fn(),
    onclose: null as (() => void) | null,
  });
  const reliable = channel();
  const unordered = channel();
  const configs: Array<{ label: string; init?: RTCDataChannelInit }> = [];
  class Peer {
    connectionState = 'connected';
    iceGatheringState = 'complete';
    localDescription = { sdp: 'offer' };
    close = vi.fn();
    createDataChannel(label: string, init?: RTCDataChannelInit) {
      configs.push({ label, init });
      return label === 'input-move-v1' ? unordered : reliable;
    }
    addTransceiver() {}
    async createOffer() {
      return this.localDescription;
    }
    async setLocalDescription() {}
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, ...options });
  const config = messages.findLast((message) => message.type === 'iceConfig')!;
  viewer.receive({
    type: 'iceConfig',
    epoch: 'lease',
    attemptId: config.attemptId,
    iceServers: [],
  });
  await vi.advanceTimersByTimeAsync(0);
  return { reliable, unordered, configs, config };
}

function pasteFallbackText(text: string, target = stage) {
  target.dispatchEvent(Object.assign(
    new Event('paste', { bubbles: true, cancelable: true }),
    { clipboardData: { files: [], getData: () => text } },
  ));
}

it('follows IME focus changes and normalizes right Ctrl for an older input-only Mac', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600,
    fileClipboard: true, clipboardModifier: 'meta', ctrlPasteAsInput: true });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  viewer.receive({ type: 'inputMode', localIme: true });
  const input = document.getElementById('keyboard-input')!;
  expect(document.activeElement).toBe(input);
  messages = [];
  pasteFallbackText('stale stage');
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlRight', ctrlKey: true, bubbles: true }));
  pasteFallbackText('本地', input);
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'ControlRight', bubbles: true }));
  vi.advanceTimersByTime(100);
  expect(events().filter(e => e.kind === 'key').map(e => [e.code, e.down])).toEqual([
    ['ControlLeft', true], ['ControlLeft', false], ['ControlLeft', true], ['ControlLeft', false],
  ]);
  viewer.receive({ type: 'inputMode', localIme: false });
  expect(document.activeElement).toBe(stage);
  pasteFallbackText('stale input', input);
  pasteFallbackText('远程');
  vi.advanceTimersByTime(100);
  expect(events().filter(e => e.kind === 'text').map(e => e.text)).toEqual(['本地', '远程']);
});

function pasteSections(count: number, target = stage) {
  const section = '汉'.repeat(120);
  for (let i = 0; i < count; i++) pasteFallbackText(section, target);
  return section.repeat(count);
}

it('gives each buffered fallback paste its own physical-key budget alongside IME input', async () => {
  const { reliable } = await connectInputChannels({ fileClipboard: true, clipboardModifier: 'meta', ctrlPasteAsInput: true });
  viewer.receive({ type: 'control', enabled: true });
  viewer.receive({ type: 'inputMode', localIme: true });
  viewer.receive({ type: 'focusInput' });
  const input = document.querySelector<HTMLTextAreaElement>('#keyboard-input')!;
  reliable.send.mockClear();
  reliable.bufferedAmount = 16384;
  input.value = 'ime';
  input.dispatchEvent(new Event('input'));
  pasteFallbackText('a'.repeat(251), input);
  const first = 'aA'.repeat(60);
  const second = '🎉'.repeat(120);
  pasteFallbackText(first, input);
  pasteFallbackText(second, input);
  expect(reliable.send).not.toHaveBeenCalled();
  reliable.bufferedAmount = 0;
  vi.advanceTimersByTime(150);
  expect(reliable.send.mock.calls.map(([data]) => JSON.parse(data).events)).toEqual(
    ['ime', first, second].map(text => [{ kind: 'text', text }]),
  );
  expect(messages.filter(m => m.type === 'pasteTooLong')).toHaveLength(1);
});

it.each(['a', '🎉'])('bounds two display viewers sharing a native queue before the first ack with %s', character => {
  const root = document.createElement('div');
  root.innerHTML = document.body.innerHTML.replaceAll('id="', 'id="other-');
  Object.assign(root, { getElementById: (id: string) => root.querySelector('#other-' + id) });
  const target = root.querySelector<HTMLElement>('#other-stage')!;
  const other = mountRemoteDesktopViewer(root, message => {
    messages.push(message);
    if (message.type === 'input')
      other.receive({ type: 'ack', epoch: message.epoch, sequence: message.sequence });
  }, { desktop: true, net: REMOTE_DESKTOP_NETWORK, iceServers: [], keyCodes: DESKTOP_KEY_CODES });
  try {
    document.body.append(root);
    const init = { type: 'init', width: 1000, height: 600, fileClipboard: true,
      clipboardModifier: 'meta', ctrlPasteAsInput: true, fallbackDisplayCount: 2 };
    const probe = character.repeat(120);
    const rejected = character === '🎉';
    messages = [];
    viewer.receive({ ...init, epoch: 'first' });
    viewer.receive({ type: 'control', enabled: true });
    viewer.receive({ type: 'focusInput' });
    const first = pasteSections(41);
    pasteFallbackText(probe);
    vi.advanceTimersByTime(70);
    other.receive({ ...init, epoch: 'second' });
    other.receive({ type: 'control', enabled: true });
    other.receive({ type: 'focusInput' });
    const second = pasteSections(41, target);
    pasteFallbackText(probe, target);
    vi.advanceTimersByTime(79);
    const bytes = messages.filter(m => m.type === 'input')
      .reduce((total, m) => total + Buffer.byteLength(JSON.stringify(m.events) + '\n'), 0);
    expect(bytes).toBeLessThanOrEqual(32_768);
    expect(messages.filter(m => m.type === 'pasteTooLong')).toHaveLength(rejected ? 2 : 0);
    const entered = () => events().filter(e => e.kind === 'text').map(e => e.text).join('');
    expect(entered()).toBe(rejected ? first + second : first + probe + second + probe);
    pasteFallbackText('继续', target);
    vi.advanceTimersByTime(70);
    expect(entered().endsWith('继续')).toBe(true);
    expect(messages.some(m => m.type === 'inputOverflow')).toBe(false);
  } finally {
    other.dispose();
    root.remove();
  }
});

it('counts pending and dispatched chunks together and clears reservations for the next lease', () => {
  const init = (epoch: string) => {
    viewer.receive({ type: 'init', epoch, width: 1000, height: 600,
      fileClipboard: true, clipboardModifier: 'meta', ctrlPasteAsInput: true });
    viewer.receive({ type: 'control', enabled: true });
    pointer('pointerdown');
    pointer('pointerup');
    vi.advanceTimersByTime(50);
    messages = [];
  };
  init('lease');
  const first = 'a'.repeat(32_000);
  const second = '🎉'.repeat(120);
  const entered = () => events().filter(e => e.kind === 'text').map(e => e.text).join('');
  viewer.receive({ type: 'inputMode', localIme: true });
  const input = document.querySelector<HTMLTextAreaElement>('#keyboard-input')!;
  input.value = first;
  input.dispatchEvent(new Event('input'));
  expect(entered().length).toBeGreaterThan(0);
  expect(entered().length).toBeLessThan(first.length);
  pasteFallbackText(second, input);
  vi.advanceTimersByTime(300);
  expect(messages.filter(m => m.type === 'pasteTooLong')).toHaveLength(1);
  expect(entered()).toBe(first);
  viewer.receive({ type: 'inputMode', localIme: false });
  viewer.receive({ type: 'stop' });
  init('next');
  pasteFallbackText(second);
  vi.advanceTimersByTime(100);
  expect(entered()).toBe(second);
});

it.each(['relay', 'direct', 'direct-to-relay'])(
  'reserves dispatched fallback input across consecutive pastes over %s',
  async route => {
    const options = { fileClipboard: true, clipboardModifier: 'meta', ctrlPasteAsInput: true };
    const channel = route === 'relay' ? null : (await connectInputChannels(options)).reliable;
    if (!channel) viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600, ...options });
    viewer.receive({ type: 'control', enabled: true });
    pointer('pointerdown');
    pointer('pointerup');
    vi.advanceTimersByTime(50);
    messages = [];
    channel?.send.mockClear();
    const batches = () => [
      ...(channel?.send.mock.calls.map(([data]) => JSON.parse(data).events) ?? []),
      ...messages.filter(m => m.type === 'input').map(m => m.events),
    ];
    const entered = () => batches().flat().filter(e => e.kind === 'text').map(e => e.text).join('');
    const first = pasteSections(83);
    const second = '🎉'.repeat(120);
    vi.advanceTimersByTime(70);
    expect(entered()).toBe(first);
    if (channel && route === 'direct-to-relay') {
      channel.readyState = 'closed';
      channel.onclose?.();
    }
    pasteFallbackText(second);
    vi.advanceTimersByTime(79);
    const bytes = batches().reduce((sum, batch) => sum + Buffer.byteLength(JSON.stringify(batch) + '\n'), 0);
    expect(bytes).toBeLessThanOrEqual(32_768);
    expect(messages.filter(m => m.type === 'pasteTooLong')).toHaveLength(1);
    expect(entered()).toBe(first);
    pasteFallbackText('小段😀');
    vi.advanceTimersByTime(100);
    expect(entered()).toBe(first + '小段😀');
    vi.advanceTimersByTime(10_100);
    pasteFallbackText(second);
    vi.advanceTimersByTime(100);
    expect(entered()).toBe(first + '小段😀' + second);
    expect(messages.some(m => m.type === 'inputOverflow')).toBe(false);
  },
);

it('keeps dragging through a busy reliable channel without passing unsent button edges', async () => {
  const { reliable, unordered } = await connectInputChannels();
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown', 200, 352);
  const press = JSON.parse(reliable.send.mock.calls[0][0]);
  reliable.bufferedAmount = 16384;
  pointer('pointermove', 300, 352);
  pointer('pointermove', 400, 352);
  vi.advanceTimersByTime(4);
  expect(unordered.send).toHaveBeenCalledOnce();
  expect(JSON.parse(unordered.send.mock.calls[0][0])).toMatchObject({
    after: press.sequence, events: [{ kind: 'move', x: 0.4, y: 0.5 }],
  });
  unordered.bufferedAmount = 16384;
  pointer('pointermove', 500, 352);
  vi.advanceTimersByTime(40);
  expect(unordered.send).toHaveBeenCalledOnce();
  pointer('pointerup', 600, 352);
  unordered.bufferedAmount = 0;
  pointer('pointermove', 700, 352);
  vi.advanceTimersByTime(40);
  expect(unordered.send).toHaveBeenCalledOnce();
  expect(reliable.send).toHaveBeenCalledOnce();
  expect(events()).toEqual([]);
  reliable.bufferedAmount = 0;
  vi.advanceTimersByTime(33);
  expect(JSON.parse(reliable.send.mock.calls[1][0]).events).toEqual([
    { kind: 'move', x: 0.5, y: 0.5 },
    { kind: 'button', button: 0, down: false, x: 0.6, y: 0.5 },
    { kind: 'move', x: 0.7, y: 0.5 },
  ]);
});

it('routes pure pointer moves over unordered input-move-v1 while keeping discrete clicks on input-v1', async () => {
  const { reliable, unordered, configs, config } = await connectInputChannels();
  expect(configs).toContainEqual({ label: 'input-v1', init: { protocol: 'portrait-crop-v1' } });
  expect(configs).toContainEqual({
    label: 'input-move-v1',
    init: { ordered: false, maxRetransmits: 0 },
  });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointermove', 200, 352);
  expect(unordered.send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(unordered.send.mock.calls[0][0])).toMatchObject({ after: 0 });
  expect(reliable.send).not.toHaveBeenCalled();
  pointer('pointerdown', 200, 352);
  expect(reliable.send).toHaveBeenCalledTimes(1);
  stage.dispatchEvent(new WheelEvent('wheel', { clientX: 200, clientY: 352, deltaX: -120 }));
  vi.advanceTimersByTime(4);
  expect(unordered.send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(reliable.send.mock.calls[1][0]).events).toEqual([
    { kind: 'move', x: 0.2, y: 0.5 },
    { kind: 'scroll', dx: -120, dy: 0 },
  ]);
  unordered.readyState = 'closed';
  unordered.onclose?.();
  expect(messages.some((message) => message.type === 'channelClosed')).toBe(false);
  vi.advanceTimersByTime(4);
  pointer('pointermove', 300, 352);
  expect(reliable.send).toHaveBeenCalledTimes(3);
  reliable.readyState = 'closed';
  reliable.onclose?.();
  expect(messages.filter((message) => message.type === 'channelClosed')).toEqual([
    { type: 'channelClosed', epoch: 'lease', attemptId: config.attemptId },
  ]);
});
it('forwards raw physical keys through stage focus by default so the remote IME composes natively', () => {
  pointer('pointerdown');
  pointer('pointerup');
  expect(document.activeElement).toBe(stage);
  messages = [];
  for (const [code, key] of [
    ['KeyF', 'f'],
    ['KeyD', 'Process'],
    ['Space', ' '],
    ['Digit1', '1'],
    ['Backspace', 'Backspace'],
    ['Enter', 'Enter'],
  ] as const) {
    const down = new KeyboardEvent('keydown', { code, key, bubbles: true, cancelable: true });
    stage.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    stage.dispatchEvent(new KeyboardEvent('keyup', { code, key, bubbles: true, cancelable: true }));
  }
  vi.advanceTimersByTime(34);
  expect(events().filter((e) => e.kind === 'text')).toEqual([]);
  expect(events().filter((e) => e.kind === 'key').map((e) => (e.down ? '+' : '-') + e.code)).toEqual([
    '+KeyF',
    '-KeyF',
    '+KeyD',
    '-KeyD',
    '+Space',
    '-Space',
    '+Digit1',
    '-Digit1',
    '+Backspace',
    '-Backspace',
    '+Enter',
    '-Enter',
  ]);
  stage.blur();
  messages = [];
  document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', key: 'a', bubbles: true }));
  vi.advanceTimersByTime(34);
  expect(events().some((e) => e.kind === 'key' && e.code === 'KeyA')).toBe(false);
});

it('gates CapsLock and right-side modifiers on extendedKeys and taps CapsLock on macOS keydown and keyup', () => {
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  stage.dispatchEvent(new KeyboardEvent('keydown', { code: 'ShiftRight', bubbles: true, cancelable: true }));
  stage.dispatchEvent(new KeyboardEvent('keyup', { code: 'ShiftRight', bubbles: true, cancelable: true }));
  stage.dispatchEvent(new KeyboardEvent('keydown', { code: 'CapsLock', bubbles: true, cancelable: true }));
  stage.dispatchEvent(new KeyboardEvent('keyup', { code: 'CapsLock', bubbles: true, cancelable: true }));
  vi.advanceTimersByTime(34);
  expect(events().filter((e) => e.kind === 'key')).toEqual([
    { kind: 'key', code: 'ShiftLeft', down: true },
    { kind: 'key', code: 'ShiftLeft', down: false },
  ]);

  viewer.receive({
    type: 'init',
    epoch: 'lease',
    width: 1000,
    height: 600,
    extendedKeys: true,
    macKeyboard: true,
  });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  messages = [];
  stage.dispatchEvent(new KeyboardEvent('keydown', { code: 'ShiftRight', bubbles: true, cancelable: true }));
  stage.dispatchEvent(new KeyboardEvent('keyup', { code: 'ShiftRight', bubbles: true, cancelable: true }));
  stage.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlRight', bubbles: true, cancelable: true }));
  stage.dispatchEvent(new KeyboardEvent('keyup', { code: 'ControlRight', bubbles: true, cancelable: true }));
  stage.dispatchEvent(new KeyboardEvent('keydown', { code: 'CapsLock', bubbles: true, cancelable: true }));
  stage.dispatchEvent(new KeyboardEvent('keyup', { code: 'CapsLock', bubbles: true, cancelable: true }));
  vi.advanceTimersByTime(34);
  expect(events().filter((e) => e.kind === 'key').map((e) => (e.down ? '+' : '-') + e.code)).toEqual([
    '+ShiftRight',
    '-ShiftRight',
    '+ControlRight',
    '-ControlRight',
    '+CapsLock',
    '-CapsLock',
    '+CapsLock',
    '-CapsLock',
  ]);
});

it('commits local IME text once, reports live composition preedit, and restores focus via focusInput', () => {
  pointer('pointerdown');
  pointer('pointerup');
  viewer.receive({ type: 'inputMode', localIme: true });
  const input = document.getElementById('keyboard-input') as HTMLTextAreaElement;
  expect(document.activeElement).toBe(input);
  messages = [];
  input.dispatchEvent(new CompositionEvent('compositionstart', { data: 'n', bubbles: true }));
  input.value = '\u200bni hao';
  input.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'ni hao', bubbles: true }));
  input.dispatchEvent(
    new KeyboardEvent('keydown', {
      code: 'KeyN',
      key: 'Process',
      isComposing: true,
      bubbles: true,
    }),
  );
  input.value = '\u200b你好';
  input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  expect(
    messages.filter((m) => m.type === 'composition').map(({ active, text }) => ({ active, text })),
  ).toEqual([
    { active: true, text: 'n' },
    { active: true, text: 'ni hao' },
    { active: false, text: '' },
  ]);
  expect(events().filter((e) => e.kind === 'text')).toEqual([{ kind: 'text', text: '你好' }]);
  input.blur();
  document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', key: 'a', bubbles: true }));
  vi.advanceTimersByTime(34);
  expect(events().some((e) => e.kind === 'key' && e.code === 'KeyA')).toBe(false);
  viewer.receive({ type: 'focusInput' });
  expect(document.activeElement).toBe(input);
  viewer.receive({ type: 'inputMode', localIme: false });
  expect(document.activeElement).toBe(stage);
});
it.each([false, true])('keeps CapsLock local while desktop local IME is enabled (macKeyboard=%s)', (macKeyboard) => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600,
    extendedKeys: true, macKeyboard });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointerdown');
  pointer('pointerup');
  viewer.receive({ type: 'inputMode', localIme: true });
  const input = document.getElementById('keyboard-input') as HTMLTextAreaElement;
  expect(document.activeElement).toBe(input);
  messages = [];
  const down = new KeyboardEvent('keydown', { code: 'CapsLock', key: 'CapsLock', bubbles: true, cancelable: true });
  input.dispatchEvent(down);
  const up = new KeyboardEvent('keyup', { code: 'CapsLock', key: 'CapsLock', bubbles: true, cancelable: true });
  input.dispatchEvent(up);
  vi.advanceTimersByTime(40);
  expect(down.defaultPrevented).toBe(false);
  expect(up.defaultPrevented).toBe(false);
  expect(events().filter((e) => e.kind === 'key' && e.code === 'CapsLock')).toEqual([]);
});

it('releases held buttons on window blur and disposal removes all timers', () => {
  pointer('pointerdown');
  window.dispatchEvent(new Event('blur'));
  expect(events()).toContainEqual({ kind: 'release' });
  viewer.dispose();
  messages = [];
  vi.advanceTimersByTime(5000);
  expect(messages).toEqual([]);
});

it.each([500, 2000, 10000])('shows a %spx desktop at 1:1 independently of fit bounds', (width) => {
  const image = document.getElementById('image')!;
  viewer.receive({ type: 'init', epoch: 'lease', width, height: width * 0.6 });
  viewer.receive({ type: 'actualSize' });
  expect(image.style.width).toBe(`${width}px`);
  expect(parseFloat(image.style.left)).toBe((1000 - width) / 2);
  expect(messages).toContainEqual(expect.objectContaining({ type: 'scaleMode', mode: 'actual' }));
  viewer.receive({ type: 'zoom', factor: 1.25 });
  expect(parseFloat(image.style.width)).toBe(width * 1.25);
  viewer.receive({ type: 'actualSize' });
  Object.defineProperty(stage, 'clientWidth', { value: 800 });
  viewer.receive({ type: 'control', enabled: true });
  expect(image.style.width).toBe(`${width}px`);
  expect(parseFloat(image.style.left)).toBe((800 - width) / 2);
  viewer.receive({ type: 'fit' });
  expect(image.style.width).toBe('800px');
});

it('maps input and pans an actual-size desktop larger than the window', () => {
  viewer.receive({ type: 'init', epoch: 'lease', width: 2000, height: 1200 });
  viewer.receive({ type: 'control', enabled: true });
  viewer.receive({ type: 'actualSize' });
  pointer('pointerdown', 750, 352);
  pointer('pointerup', 750, 352);
  vi.advanceTimersByTime(40);
  expect(events()).toContainEqual({ kind: 'button', button: 0, down: true, x: 0.625, y: 0.5 });
  pointer('pointerdown', 500, 352, 1);
  pointer('pointermove', 600, 352, 1);
  pointer('pointerup', 600, 352, 1);
  vi.advanceTimersByTime(300);
  expect(parseFloat(document.getElementById('image')!.style.left)).toBeGreaterThan(-500);
});

it('fills all margins of a shrunken desktop with the shared fitted backdrop', () => {
  const image = document.getElementById('image')!;
  const bg = document.getElementById('bg')!;
  Object.defineProperties(image, { naturalWidth: { value: 1000 }, naturalHeight: { value: 600 } });
  viewer.receive({ type: 'zoom', factor: 0.8 });
  vi.advanceTimersByTime(32);
  expect(image.style.width).toBe('800px');
  expect(image.style.left).toBe('100px');
  expect(image.style.top).toBe('60px');
  expect(bg.style.display).toBe('block');
  const backing = document.getElementById('bg-canvas') as HTMLCanvasElement;
  expect([backing.width, backing.height]).toEqual([250, 150]);
  expect(drawImage).toHaveBeenCalledTimes(3);
  expect(drawImage.mock.calls[0]).toEqual([image, 0, 0, 50, 600, 0, 0, 50, 600]);
  expect(drawImage.mock.calls[1].slice(5)).toEqual([50, 0, 900, 600]);
  expect(drawImage.mock.calls[2].slice(5)).toEqual([950, 0, 50, 600]);
  pointer('pointerdown', 700, 352);
  pointer('pointerup', 700, 352);
  vi.advanceTimersByTime(40);
  expect(events()).toContainEqual({ kind: 'button', button: 0, down: true, x: 0.75, y: 0.5 });
  viewer.receive({ type: 'fit' });
  expect(bg.style.display).toBe('none');
});

it('keeps the letterbox backdrop fitted while the foreground shrinks', () => {
  const image = document.getElementById('image')!;
  Object.defineProperties(image, { naturalWidth: { value: 600 }, naturalHeight: { value: 600 } });
  viewer.receive({ type: 'init', epoch: 'lease', width: 600, height: 600 });
  vi.advanceTimersByTime(32);
  const fittedRects = drawImage.mock.calls.slice(-3).map((call) => call.slice(5));
  expect(fittedRects).toEqual([
    [0, 0, 230, 600],
    [230, 0, 540, 600],
    [770, 0, 230, 600],
  ]);
  drawImage.mockClear();
  viewer.receive({ type: 'zoom', factor: 0.8 });
  vi.advanceTimersByTime(32);
  expect(image.style.width).toBe('480px');
  expect(drawImage.mock.calls.map((call) => call.slice(5))).toEqual(fittedRects);
});

it.each([
  [995, 352, 'left', -500, -1],
  [5, 352, 'left', -500, 1],
  [500, 647, 'top', -300, -1],
  [500, 57, 'top', -300, 1],
] as const)(
  'pans continuously toward pointer at %s,%s and stops on leaving',
  (x, y, axis, initial, direction) => {
    viewer.receive({ type: 'zoom', factor: 2 });
    const image = document.getElementById('image')!;
    pointer('pointermove', x, y);
    vi.advanceTimersByTime(200);
    expect((parseFloat(image.style[axis]) - initial) * direction).toBeGreaterThan(0);
    const moved = image.style[axis];
    pointer('pointerleave', x, y);
    vi.advanceTimersByTime(200);
    expect(image.style[axis]).toBe(moved);
  },
);

it('clamps edge panning to desktop bounds and keeps the remote pointer mapped', () => {
  viewer.receive({ type: 'zoom', factor: 2 });
  pointer('pointermove', 995, 647);
  vi.advanceTimersByTime(3000);
  const image = document.getElementById('image')!;
  expect(image.style.left).toBe('-1000px');
  expect(image.style.top).toBe('-600px');
  expect(
    events()
      .filter((e) => e.kind === 'move')
      .at(-1),
  ).toEqual({ kind: 'move', x: 0.9975, y: 1195 / 1200 });
  pointer('pointermove', 500, 352);
  vi.advanceTimersByTime(100);
  expect(image.style.left).toBe('-1000px');
});

it('allows view-only edge panning but stops on focus loss and fit', () => {
  viewer.receive({ type: 'control', enabled: false });
  viewer.receive({ type: 'zoom', factor: 2 });
  messages = [];
  pointer('pointermove', 995, 352);
  vi.advanceTimersByTime(200);
  const image = document.getElementById('image')!;
  expect(parseFloat(image.style.left)).toBeLessThan(-500);
  expect(events()).toEqual([]);
  window.dispatchEvent(new Event('blur'));
  const left = image.style.left;
  vi.advanceTimersByTime(400);
  expect(image.style.left).toBe(left);
  pointer('pointermove', 995, 352);
  viewer.receive({ type: 'fit' });
  vi.advanceTimersByTime(200);
  expect(image.style.left).toBe('0px');
  pointer('pointermove', 995, 352);
  vi.advanceTimersByTime(200);
  expect(image.style.left).toBe('0px');
});

it('continues edge panning when the first browser frame predates the pointer event', () => {
  viewer.receive({ type: 'zoom', factor: 2 });
  vi.advanceTimersByTime(32);
  let firstFrame!: FrameRequestCallback;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementationOnce((callback) => {
    firstFrame = callback;
    return 123456;
  });
  pointer('pointermove', 995, 352);
  firstFrame(performance.now() - 1);
  vi.advanceTimersByTime(200);
  expect(parseFloat(document.getElementById('image')!.style.left)).toBeLessThan(-500);
});
it('still releases host input when a local view-only switch abandons an in-flight batch', () => {
  viewer.dispose();
  messages = [];
  viewer = mountRemoteDesktopViewer(document, (message) => messages.push(message), {
    desktop: true,
    net: REMOTE_DESKTOP_NETWORK,
    iceServers: [],
    keyCodes: DESKTOP_KEY_CODES,
  });
  viewer.receive({ type: 'init', epoch: 'lease', width: 1000, height: 600 });
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointermove');
  vi.advanceTimersByTime(34);
  pointer('pointerdown');
  vi.advanceTimersByTime(34);
  const before = messages.filter((m) => m.type === 'input').length;
  viewer.receive({ type: 'control', enabled: false, release: true });
  const after = messages.filter((m) => m.type === 'input');
  expect(after.length).toBe(before + 1);
  expect(after.at(-1)?.events).toEqual([{ kind: 'release' }]);
  viewer.receive({ type: 'control', enabled: true });
  pointer('pointermove', 400, 300);
  vi.advanceTimersByTime(34);
  const count = messages.filter((m) => m.type === 'input').length;
  viewer.receive({ type: 'control', enabled: false });
  expect(messages.filter((m) => m.type === 'input').length).toBe(count);
});

function finger(type: string, id: number, x: number, y: number) {
  const e = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });
  Object.defineProperty(e, 'pointerId', { value: id });
  stage.dispatchEvent(e);
}

it('sends device touches with every contact, an edge for system swipes and no local zoom', () => {
  viewer.receive({ type: 'deviceTouch', enabled: true, maxTouches: 2 });
  messages = [];
  finger('pointerdown', 7, 500, 650);
  finger('pointerdown', 8, 250, 202);
  finger('pointerdown', 9, 100, 100);
  finger('pointermove', 7, 500, 502);
  finger('pointerup', 7, 500, 502);
  finger('pointercancel', 8, 250, 202);
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    {
      kind: 'touch',
      touches: [{ id: 0, x: 0.5, y: expect.closeTo(0.997, 2), phase: 'began' }],
      edge: 'bottom',
    },
    {
      kind: 'touch',
      touches: [
        { id: 0, x: 0.5, y: expect.closeTo(0.997, 2), phase: 'stationary' },
        { id: 1, x: 0.25, y: 0.25, phase: 'began' },
      ],
    },
    {
      kind: 'touch',
      touches: [
        { id: 0, x: 0.5, y: 0.75, phase: 'moved' },
        { id: 1, x: 0.25, y: 0.25, phase: 'stationary' },
      ],
    },
    {
      kind: 'touch',
      touches: [
        { id: 0, x: 0.5, y: 0.75, phase: 'ended' },
        { id: 1, x: 0.25, y: 0.25, phase: 'stationary' },
      ],
    },
    { kind: 'touch', touches: [{ id: 1, x: 0.25, y: 0.25, phase: 'cancelled' }] },
  ]);
  expect(document.getElementById('image')!.style.width).toBe('1000px');
});

it('takes no contacts on a device without touch and returns to desktop input when turned off', () => {
  viewer.receive({ type: 'deviceTouch', enabled: true, maxTouches: 0 });
  messages = [];
  finger('pointerdown', 1, 500, 352);
  finger('pointerup', 1, 500, 352);
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([]);
  viewer.receive({ type: 'deviceTouch', enabled: false });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(40);
  expect(events()).toContainEqual({ kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 });
});

it('swaps Cmd and Ctrl when swapCmdCtrl is enabled, preserves macOS keyup release, and releases held keys on toggle', () => {
  viewer.receive({
    type: 'init',
    epoch: 'lease',
    width: 1000,
    height: 600,
    macKeyboard: true,
    swapCmdCtrl: true,
    clipboardModifier: 'control',
  });
  viewer.receive({ type: 'control', enabled: true });
  const input = document.getElementById('stage') as HTMLElement;
  input.focus();
  messages = [];

  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'MetaLeft', key: 'Meta', metaKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', key: 'c', metaKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaLeft', key: 'Meta', metaKey: false, bubbles: true }));
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'key', code: 'KeyC', down: true },
    { kind: 'key', code: 'KeyC', down: false },
    { kind: 'key', code: 'ControlLeft', down: false },
  ]);

  messages = [];
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlLeft', key: 'Control', ctrlKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyR', key: 'r', ctrlKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyR', key: 'r', ctrlKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'ControlLeft', key: 'Control', ctrlKey: false, bubbles: true }));
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'MetaLeft', down: true },
    { kind: 'key', code: 'KeyR', down: true },
    { kind: 'key', code: 'KeyR', down: false },
    { kind: 'key', code: 'MetaLeft', down: false },
  ]);

  messages = [];
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'MetaRight', key: 'Meta', metaKey: true, bubbles: true }));
  viewer.receive({ type: 'keyMapping', swapCmdCtrl: false });
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'MetaLeft', key: 'Meta', metaKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaLeft', key: 'Meta', metaKey: false, bubbles: true }));
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'release' },
    { kind: 'key', code: 'MetaLeft', down: true },
    { kind: 'key', code: 'MetaLeft', down: false },
  ]);

  viewer.receive({
    type: 'init',
    epoch: 'lease-ext',
    width: 1000,
    height: 600,
    macKeyboard: true,
    swapCmdCtrl: true,
    extendedKeys: true,
    clipboardModifier: 'control',
  });
  viewer.receive({ type: 'control', enabled: true });
  input.focus();
  messages = [];
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'MetaRight', key: 'Meta', metaKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaRight', key: 'Meta', metaKey: false, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlRight', key: 'Control', ctrlKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'ControlRight', key: 'Control', ctrlKey: false, bubbles: true }));
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'ControlRight', down: true },
    { kind: 'key', code: 'ControlRight', down: false },
    { kind: 'key', code: 'MetaRight', down: true },
    { kind: 'key', code: 'MetaRight', down: false },
  ]);
});

it('routes swapped Cmd+V and Cmd+C through clipboard sync and file clipboard intents on cross-platform sessions', () => {
  viewer.receive({
    type: 'init',
    epoch: 'lease',
    width: 1000,
    height: 600,
    macKeyboard: true,
    swapCmdCtrl: true,
    clipboardModifier: 'control',
    clipboardSync: true,
  });
  viewer.receive({ type: 'control', enabled: true });
  const input = document.getElementById('stage') as HTMLElement;
  input.focus();
  messages = [];

  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'MetaLeft', key: 'Meta', metaKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', key: 'v', metaKey: true, bubbles: true }));
  vi.advanceTimersByTime(40);
  expect(messages).toContainEqual({ type: 'clipboardIntent', action: 'paste', epoch: 'lease' });
  expect(events()).toEqual([]);

  viewer.receive({ type: 'inputGate', epoch: 'lease' });
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'key', code: 'KeyV', down: true },
  ]);

  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaLeft', key: 'Meta', metaKey: false, bubbles: true }));
  vi.advanceTimersByTime(40);

  viewer.receive({
    type: 'init',
    epoch: 'lease',
    width: 1000,
    height: 600,
    macKeyboard: true,
    swapCmdCtrl: true,
    clipboardModifier: 'control',
    clipboardSync: true,
    desktopFiles: true,
    fileClipboard: true,
  });
  viewer.receive({ type: 'control', enabled: true });
  input.focus();
  messages = [];

  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'MetaLeft', key: 'Meta', metaKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', key: 'c', metaKey: true, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaLeft', key: 'Meta', metaKey: false, bubbles: true }));
  vi.advanceTimersByTime(40);
  expect(messages).toContainEqual(
    expect.objectContaining({ type: 'fileIntent', action: 'copy', epoch: 'lease' }),
  );
});

it('forwards native systemKey chords with modifier sync and releases focus on escape', () => {
  viewer.receive({
    type: 'init',
    epoch: 'lease',
    width: 1000,
    height: 600,
    macKeyboard: true,
    swapCmdCtrl: true,
    clipboardModifier: 'control',
  });
  viewer.receive({ type: 'control', enabled: true });
  const input = document.getElementById('stage') as HTMLElement;
  input.focus();
  messages = [];

  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'Tab',
    down: true,
    ctrl: false,
    alt: false,
    shift: false,
    meta: true,
  });
  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'Tab',
    down: false,
    ctrl: false,
    alt: false,
    shift: false,
    meta: true,
  });
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'key', code: 'Tab', down: true },
    { kind: 'key', code: 'Tab', down: false },
  ]);

  messages = [];
  viewer.receive({ type: 'systemKey', kind: 'escape' });
  vi.advanceTimersByTime(40);
  expect(events()).toContainEqual({ kind: 'release' });
  expect(document.activeElement).not.toBe(input);
  expect(messages).toContainEqual({ type: 'releaseFocus', epoch: 'lease' });
});

it('releases synthesized systemKey modifiers on right-hand keyup, native snapshot change, and subsequent typing or clicks', () => {
  viewer.receive({
    type: 'init',
    epoch: 'lease',
    width: 1000,
    height: 600,
    macKeyboard: true,
    extendedKeys: true,
  });
  viewer.receive({ type: 'control', enabled: true });
  const input = document.getElementById('stage') as HTMLElement;
  input.focus();
  messages = [];

  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'ArrowLeft',
    down: true,
    ctrl: true,
    alt: false,
    shift: false,
    meta: false,
  });
  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'ArrowLeft',
    down: false,
    ctrl: true,
    alt: false,
    shift: false,
    meta: false,
  });
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'ControlRight', ctrlKey: false, bubbles: true }));
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'key', code: 'ArrowLeft', down: true },
    { kind: 'key', code: 'ArrowLeft', down: false },
    { kind: 'key', code: 'ControlLeft', down: false },
  ]);

  messages = [];
  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'ArrowRight',
    down: true,
    ctrl: true,
    alt: false,
    shift: false,
    meta: false,
  });
  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'ArrowRight',
    down: false,
    ctrl: false,
    alt: false,
    shift: false,
    meta: false,
  });
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'key', code: 'ArrowRight', down: true },
    { kind: 'key', code: 'ArrowRight', down: false },
    { kind: 'key', code: 'ControlLeft', down: false },
  ]);

  messages = [];
  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'ArrowUp',
    down: true,
    ctrl: true,
    alt: false,
    shift: false,
    meta: false,
  });
  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'ArrowUp',
    down: false,
    ctrl: true,
    alt: false,
    shift: false,
    meta: false,
  });
  input.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyA', key: 'a', ctrlKey: false, bubbles: true }));
  input.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyA', key: 'a', ctrlKey: false, bubbles: true }));
  vi.advanceTimersByTime(40);
  expect(events()).toEqual([
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'key', code: 'ArrowUp', down: true },
    { kind: 'key', code: 'ArrowUp', down: false },
    { kind: 'key', code: 'ControlLeft', down: false },
    { kind: 'key', code: 'KeyA', down: true },
    { kind: 'key', code: 'KeyA', down: false },
  ]);

  messages = [];
  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'ArrowDown',
    down: true,
    ctrl: true,
    alt: false,
    shift: false,
    meta: false,
  });
  viewer.receive({
    type: 'systemKey',
    kind: 'key',
    code: 'ArrowDown',
    down: false,
    ctrl: true,
    alt: false,
    shift: false,
    meta: false,
  });
  pointer('pointerdown');
  pointer('pointerup');
  vi.advanceTimersByTime(40);
  const keyAndButton = events().filter((e) => e.kind === 'key' || e.kind === 'button');
  expect(keyAndButton).toEqual([
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'key', code: 'ArrowDown', down: true },
    { kind: 'key', code: 'ArrowDown', down: false },
    { kind: 'key', code: 'ControlLeft', down: false },
    { kind: 'button', button: 0, down: true, x: 0.5, y: 0.5 },
    { kind: 'button', button: 0, down: false, x: 0.5, y: 0.5 },
  ]);
});

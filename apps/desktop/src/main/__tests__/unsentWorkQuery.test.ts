import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  UNSENT_WORK_SAVE_TIMEOUT_MS,
  UNSENT_WORK_WINDOW_TIMEOUT_MS,
} from '../../shared/unsentWork.js';

const state = vi.hoisted(() => ({
  windows: [] as Array<{ webContents: { id: number }; trusted: boolean }>,
  answer: (_event: unknown, _requestId: unknown, _kinds: unknown): unknown => undefined,
  ready: (_event: unknown, _value: unknown): void => undefined,
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => state.windows },
  ipcMain: {
    handle: (_channel: string, handler: typeof state.answer) => { state.answer = handler; },
    on: (_channel: string, handler: typeof state.ready) => { state.ready = handler; },
  },
}));

vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (event: { trusted?: boolean }) => {
    if (event.trusted === false) throw new Error('PERMISSION_DENIED');
  },
  guardTrustedAppRendererIpcOnEvent: (event: { trusted?: boolean }) => event.trusted !== false,
  isTrustedAppRendererWindow: (win: { trusted: boolean }) => win.trusted,
}));

import { readUnsentWork, registerUnsentWorkIpc } from '../unsentWorkQuery.js';

let nextId = 1;

function openWindow({ ready = true, trusted = true } = {}) {
  const requests: string[] = [];
  const contents = Object.assign(new EventEmitter(), {
    id: nextId++,
    send: vi.fn((_channel: string, request: { requestId: string }) => { requests.push(request.requestId); }),
  });
  state.windows.push({ webContents: contents, trusted });
  if (ready) state.ready({ sender: contents, trusted }, true);
  return {
    contents,
    requests,
    reply: (kinds: unknown, requestId: unknown = requests.at(-1)) => state.answer({ sender: contents }, requestId, kinds),
  };
}

beforeEach(() => {
  state.windows = [];
  registerUnsentWorkIpc();
});

afterEach(() => vi.useRealTimers());

it('is clear when no window holds anything', async () => {
  expect(await readUnsentWork()).toEqual([]);
  const main = openWindow();
  const side = openWindow();
  const read = readUnsentWork();
  main.reply([]);
  side.reply([]);
  expect(await read).toEqual([]);
});

it('joins what every window reports', async () => {
  const main = openWindow();
  const side = openWindow();
  const read = readUnsentWork();
  main.reply(['draft', 'question']);
  side.reply(['draft', 'attachment']);
  expect((await read).sort()).toEqual(['attachment', 'draft', 'question']);
});

it('skips windows that never loaded Cindy', async () => {
  const loading = openWindow({ ready: false });
  const page = openWindow({ trusted: false });
  expect(await readUnsentWork()).toEqual([]);
  expect(loading.contents.send).not.toHaveBeenCalled();
  expect(page.contents.send).not.toHaveBeenCalled();
});

it('gives up on a silent window after a fixed time', async () => {
  vi.useFakeTimers();
  openWindow();
  const done = vi.fn();
  void readUnsentWork().then(done);
  await vi.advanceTimersByTimeAsync(UNSENT_WORK_WINDOW_TIMEOUT_MS - 1);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toHaveBeenCalledWith(['window-not-responding']);
  expect(UNSENT_WORK_SAVE_TIMEOUT_MS).toBeLessThan(UNSENT_WORK_WINDOW_TIMEOUT_MS);
});

it.each(['render-process-gone', 'destroyed'])('does not wait for a window after %s', async (event) => {
  const main = openWindow();
  const read = readUnsentWork();
  main.contents.emit(event);
  expect(await read).toEqual(['window-not-responding']);
});

it('ignores answers it cannot trust', async () => {
  vi.useFakeTimers();
  const main = openWindow();
  const other = openWindow({ ready: false });
  const read = readUnsentWork();
  const requestId = main.requests[0];
  expect(main.reply(['something-else'])).toBe(false);
  expect(main.reply('draft')).toBe(false);
  expect(other.reply([], requestId)).toBe(false);
  expect(() => state.answer({ sender: main.contents, trusted: false }, requestId, [])).toThrow('PERMISSION_DENIED');
  await vi.advanceTimersByTimeAsync(UNSENT_WORK_WINDOW_TIMEOUT_MS);
  expect(await read).toEqual(['window-not-responding']);
});

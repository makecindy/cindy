import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  UNSENT_WORK_SAVE_TIMEOUT_MS,
  UNSENT_WORK_WINDOW_TIMEOUT_MS,
} from '../../shared/unsentWork.js';

const state = vi.hoisted(() => ({
  windows: [] as Array<{
    isDestroyed: () => boolean;
    webContents: EventEmitter & {
      id: number;
      mainFrame: { url: string };
      isDestroyed: () => boolean;
      isCrashed: () => boolean;
      send: ReturnType<typeof vi.fn>;
    };
    trusted: boolean;
    appContent: boolean;
  }>,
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

vi.mock('../windowFocusClassifier.js', () => ({
  isAppContentWindow: (win: { appContent: boolean }) => win.appContent,
}));

import { readUnsentWork, registerUnsentWorkIpc } from '../unsentWorkQuery.js';

let nextId = 1;

function openWindow({
  ready = true,
  trusted = true,
  appContent = trusted,
  url = 'file:///app/index.html',
  crashed = false,
}: {
  ready?: boolean;
  trusted?: boolean;
  appContent?: boolean;
  url?: string;
  crashed?: boolean;
} = {}) {
  const requests: string[] = [];
  let isCrashed = crashed;
  const contents = Object.assign(new EventEmitter(), {
    id: nextId++,
    mainFrame: { url },
    isDestroyed: () => false,
    isCrashed: () => isCrashed,
    send: vi.fn((_channel: string, request: { requestId: string }) => { requests.push(request.requestId); }),
  });
  state.windows.push({ isDestroyed: () => false, webContents: contents, trusted, appContent });
  if (ready) state.ready({ sender: contents, trusted }, true);
  return {
    contents,
    requests,
    setCrashed: (next: boolean) => { isCrashed = next; },
    markReady: (value: boolean) => state.ready({ sender: contents, trusted }, value),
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
  const side = openWindow({ url: 'file:///app/index.html?sidebarWindow=1' });
  const read = readUnsentWork();
  main.reply([]);
  side.reply([]);
  expect(await read).toEqual([]);
});

it('joins what every window reports', async () => {
  const main = openWindow();
  const side = openWindow({ url: 'file:///app/index.html?sidebarWindow=1' });
  const read = readUnsentWork();
  main.reply(['draft', 'question']);
  side.reply(['draft', 'attachment']);
  expect((await read).sort()).toEqual(['attachment', 'draft', 'question']);
});

it('skips auxiliary and untrusted windows', async () => {
  const resourceUsage = openWindow({ ready: false, url: 'file:///app/index.html?resourceUsageWindow=1' });
  const external = openWindow({ ready: false, trusted: false, url: 'https://example.com' });
  expect(await readUnsentWork()).toEqual([]);
  expect(resourceUsage.contents.send).not.toHaveBeenCalled();
  expect(external.contents.send).not.toHaveBeenCalled();
});

it('waits briefly for a booting content window and fails closed if it never becomes ready', async () => {
  vi.useFakeTimers();
  const booting = openWindow({ ready: false, url: 'file:///app/index.html?sidebarWindow=1' });
  const readBoot = readUnsentWork();
  await vi.advanceTimersByTimeAsync(200);
  booting.markReady(true);
  await vi.waitFor(() => expect(booting.requests).toHaveLength(1));
  booting.reply([]);
  expect(await readBoot).toEqual([]);

  const stuck = openWindow({ ready: false });
  const done = vi.fn();
  void readUnsentWork().then(done);
  await vi.advanceTimersByTimeAsync(UNSENT_WORK_WINDOW_TIMEOUT_MS - 1);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toHaveBeenCalledWith(['window-not-responding']);
  expect(stuck.contents.send).not.toHaveBeenCalled();
});

it('fails closed immediately for a crashed window even before querying', async () => {
  const crashed = openWindow({ ready: true });
  crashed.setCrashed(true);
  crashed.contents.emit('render-process-gone');
  expect(await readUnsentWork()).toEqual(['window-not-responding']);
  expect(crashed.contents.send).not.toHaveBeenCalled();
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

it('stops waiting immediately when a window reports not ready mid-query', async () => {
  const main = openWindow();
  const read = readUnsentWork();
  main.markReady(false);
  expect(await read).toEqual(['window-not-responding']);
});

it('ignores answers it cannot trust', async () => {
  vi.useFakeTimers();
  const main = openWindow();
  const other = openWindow({ ready: false, url: 'file:///app/index.html?resourceUsageWindow=1' });
  const read = readUnsentWork();
  const requestId = main.requests[0];
  expect(main.reply(['something-else'])).toBe(false);
  expect(main.reply('draft')).toBe(false);
  expect(other.reply([], requestId)).toBe(false);
  expect(() => state.answer({ sender: main.contents, trusted: false }, requestId, [])).toThrow('PERMISSION_DENIED');
  await vi.advanceTimersByTimeAsync(UNSENT_WORK_WINDOW_TIMEOUT_MS);
  expect(await read).toEqual(['window-not-responding']);
});

it('rechecks earlier windows after another window takes time to answer', async () => {
  vi.useFakeTimers();
  const main = openWindow();
  const side = openWindow({ url: 'file:///app/index.html?sidebarWindow=1' });
  const read = readUnsentWork();
  main.reply([]);
  await vi.advanceTimersByTimeAsync(200);
  side.reply([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(main.requests).toHaveLength(2);
  expect(side.requests).toHaveLength(2);
  main.reply(['file-edit']);
  side.reply([]);
  expect(await read).toEqual(['file-edit']);
});

it('enforces the total window timeout across the recheck round', async () => {
  vi.useFakeTimers();
  const main = openWindow();
  const side = openWindow({ url: 'file:///app/index.html?sidebarWindow=1' });
  const done = vi.fn();
  void readUnsentWork().then(done);
  main.reply([]);
  await vi.advanceTimersByTimeAsync(UNSENT_WORK_WINDOW_TIMEOUT_MS - 300);
  side.reply([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(main.requests).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(299);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toHaveBeenCalledWith(['window-not-responding']);
});

it('rechecks at most once for slow multi-window replies when every round returns empty', async () => {
  vi.useFakeTimers();
  const main = openWindow();
  const side = openWindow({ url: 'file:///app/index.html?sidebarWindow=1' });
  const read = readUnsentWork();
  await vi.advanceTimersByTimeAsync(200);
  main.reply([]);
  side.reply([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(main.requests).toHaveLength(2);
  expect(side.requests).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(200);
  main.reply([]);
  side.reply([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(main.requests).toHaveLength(2);
  expect(side.requests).toHaveLength(2);
  expect(await read).toEqual([]);
});

it('still queries a window opened during the second round', async () => {
  vi.useFakeTimers();
  const main = openWindow();
  const side = openWindow({ url: 'file:///app/index.html?sidebarWindow=1' });
  const read = readUnsentWork();
  await vi.advanceTimersByTimeAsync(200);
  main.reply([]);
  side.reply([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(main.requests).toHaveLength(2);
  const late = openWindow({ url: 'file:///app/index.html?sidebarWindow=1' });
  await vi.advanceTimersByTimeAsync(200);
  main.reply([]);
  side.reply([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(late.requests).toHaveLength(1);
  main.reply([]);
  side.reply([]);
  late.reply(['draft']);
  expect(await read).toEqual(['draft']);
});

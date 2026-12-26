// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { IPty } from 'node-pty';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { toast, ToastContainer } from '@/components/ui/toast';
import { routeHostTerminal } from '../../../../../../../../host/src/ipc-bindings/terminal';
import { createHostWindowTerminal } from '../../../../../../../../host/src/window-terminal';
import { createHostClient } from '../../../../../../main/host-delegation';
import { TERMINAL_INVOKE, TERMINAL_PUSH } from '../../../../../../main/maker-ipc/channels';
import { registerHostTerminalClient } from '../../../../../../main/terminal/hostTerminalClient';
import { TerminalTabBody } from '../TerminalTabBody';
import { __resetPoolForTesting, getOrCreateXterm } from '../lib/xtermPool';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const HOST_WRITE_LIMIT = 64 * 1024;
const TAB_ID = 'large-paste';
const NOTICE = 'rightSidebar.terminal.inputTooLarge';
const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
let root: string;
let hostTerminal: ReturnType<typeof createHostWindowTerminal>;
const received = vi.fn<(data: string) => void>();

function createFakePty(): IPty {
  return {
    pid: 9000,
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write: received,
    resize() {},
    kill() {},
  } as unknown as IPty;
}

async function answerAsHost(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(String(input));
  try {
    const reply = await routeHostTerminal({
      pathname, body: JSON.parse(String(init?.body)), trustedNativeClient: true, held: false, service: hostTerminal,
    });
    return Response.json(reply.body, { status: reply.status });
  } catch (error) {
    return Response.json({ error: 'internal_error', message: (error as Error).message }, { status: 500 });
  }
}

function connectWindowToHost() {
  type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
  const handlers = new Map<string, Handler>();
  const client = registerHostTerminalClient({
    client: createHostClient({ baseUrl: 'http://127.0.0.1:1', token: 'fixture', instanceId: 'fixture-host' }),
    ipcMain: {
      handle: (channel, handler) => { handlers.set(channel, handler); },
      removeHandler: channel => { handlers.delete(channel); },
    },
    owner: () => owner,
    assertTrusted: () => {},
    isTrustedWindow: () => true,
  });
  const windowEvents = new EventEmitter();
  const sender = Object.assign(new EventEmitter(), {
    send: (channel: string, payload: unknown) => { windowEvents.emit(channel, payload); }, isDestroyed: () => false,
  }) as unknown as WebContents;
  const subscribe = (channel: string) => (listener: (payload: unknown) => void) => {
    windowEvents.on(channel, listener);
    return () => { windowEvents.off(channel, listener); };
  };
  const invoke = async (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender } as IpcMainInvokeEvent, ...args);
  vi.stubGlobal('electronAPI', { terminal: {
    create: (params: unknown) => invoke(TERMINAL_INVOKE.CREATE, params),
    read: (...args: unknown[]) => invoke(TERMINAL_INVOKE.READ, ...args),
    resize: (...args: unknown[]) => invoke(TERMINAL_INVOKE.RESIZE, ...args),
    write: vi.fn(async (id: string, data: string) => {
      try {
        await invoke(TERMINAL_INVOKE.WRITE, id, data);
      } catch (error) {
        throw new Error("Error invoking remote method 'terminal:write': " + String(error));
      }
    }),
    onData: subscribe(TERMINAL_PUSH.DATA),
    onExit: subscribe(TERMINAL_PUSH.EXIT),
  } });
  return client;
}

function paste(text: string): void {
  const event = Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
    clipboardData: { getData: () => text },
  });
  getOrCreateXterm(TAB_ID).terminal.textarea!.dispatchEvent(event);
}

async function openTerminal() {
  const ctx = {
    tabId: TAB_ID, sessionId: 'session', workdir: root, remoteHostId: null, deviceLinkDeviceId: null,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
  };
  const state = { created: false, exited: null, title: '', shellId: '', shellDisplayName: '' };
  render(<><TerminalTabBody active ctx={ctx} state={state} /><ToastContainer /></>);
  await waitFor(() => expect(ctx.patchState).toHaveBeenCalledWith(expect.objectContaining({ created: true })));
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-large-paste-')));
  received.mockClear();
  let client: ReturnType<typeof connectWindowToHost> | undefined;
  hostTerminal = createHostWindowTerminal({
    currentOwner: () => owner.dataOwnerId,
    currentRevision: () => String(owner.ownerGeneration),
    held: () => false,
    defaultCwd: () => root,
    environment: {},
    prefsFile: path.join(root, 'prefs.json'),
    publish: ({ type, ownerStamp, ...payload }) => {
      client?.forward(type === 'terminal_exit' ? TERMINAL_PUSH.EXIT : TERMINAL_PUSH.DATA, payload, ownerStamp);
    },
    spawn: createFakePty,
  });
  vi.stubGlobal('fetch', vi.fn(answerAsHost));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal('matchMedia', () => ({
    matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  }));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  client = connectWindowToHost();
});

afterEach(() => {
  vi.useFakeTimers();
  act(() => {
    toast.dismissAll();
    vi.runAllTimers();
  });
  vi.useRealTimers();
  cleanup();
  __resetPoolForTesting();
  hostTerminal.service.disposeScoped();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

it.each([
  ['ASCII', 'x'.repeat(HOST_WRITE_LIMIT)],
  ['UTF-8', '中'.repeat(21844) + '😀'],
])('delivers exactly 65,536 bytes of %s intact', async (_label, text) => {
  await openTerminal();
  expect(Buffer.byteLength(text)).toBe(HOST_WRITE_LIMIT);
  paste(text);
  await waitFor(() => expect(received).toHaveBeenCalledOnce());
  expect(received).toHaveBeenCalledWith(text);
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it.each([
  ['ASCII', 'x'.repeat(HOST_WRITE_LIMIT + 1)],
  ['UTF-8', '中'.repeat(21844) + '😀x'],
])('rejects all 65,537 bytes of %s, warns once and accepts the next key', async (_label, text) => {
  await openTerminal();
  expect(Buffer.byteLength(text)).toBe(HOST_WRITE_LIMIT + 1);
  await act(async () => paste(text));
  expect(received).not.toHaveBeenCalled();
  expect(window.electronAPI.terminal.write).toHaveBeenCalledTimes(1);
  expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  getOrCreateXterm(TAB_ID).terminal.input('k');
  await waitFor(() => expect(received).toHaveBeenCalledWith('k'));
  expect(received).toHaveBeenCalledTimes(1);
});

it('shows one warning for consecutive Host rejections', async () => {
  await openTerminal();
  await act(async () => {
    paste('x'.repeat(HOST_WRITE_LIMIT + 1));
    paste('x'.repeat(HOST_WRITE_LIMIT + 2));
  });
  expect(received).not.toHaveBeenCalled();
  expect(window.electronAPI.terminal.write).toHaveBeenCalledTimes(2);
  expect(screen.getAllByText(NOTICE)).toHaveLength(1);
});

it('leaves large input intact when the desktop writer accepts it', async () => {
  await openTerminal();
  vi.mocked(window.electronAPI.terminal.write).mockImplementation(async (_id, data) => received(data));
  const text = 'x'.repeat(HOST_WRITE_LIMIT + 1);
  await act(async () => paste(text));
  expect(received).toHaveBeenCalledExactlyOnceWith(text);
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it.each(['TERMINAL_NOT_RUNNING', 'REMOTE_TERMINAL_INPUT_TOO_LARGE', 'Host unavailable'])(
  'does not blame paste size for %s', async (message) => {
    await openTerminal();
    vi.mocked(window.electronAPI.terminal.write).mockRejectedValueOnce(new Error(message));
    await act(async () => paste('x'.repeat(HOST_WRITE_LIMIT + 1)));
    expect(window.electronAPI.terminal.write).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(NOTICE)).toBeNull();
  },
);

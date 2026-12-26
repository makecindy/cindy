import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIPBOARD_CHUNK_CHARS,
  CLIPBOARD_MAX_CHARS,
  type DesktopInput,
} from '@cindy/device-link';
import {
  createLinuxX11Clipboard,
  isLinuxX11ClipboardEnv,
  XCLIP_EXECUTABLE,
  type LinuxClipboardFailure,
  type LinuxX11ClipboardOptions,
} from '../platform/linuxClipboard.js';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import { createWindowsDiagnosticLog } from '../platform/windowsDiagnostics.js';
import { RemoteDesktopService } from '../remoteDesktopService.js';

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const ONE_PIXEL_PNG = Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64');

const services: RemoteDesktopService[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const service of services.splice(0)) service.dispose();
});

function emptySelectionError(target: string): Error {
  return Object.assign(new Error(`Error: target ${target} not available`), {
    code: 1,
    stderr: Buffer.from(`Error: target ${target} not available\n`),
  });
}

function makeFakeX11State() {
  const selections: Record<'clipboard' | 'primary', Map<string, Buffer>> = {
    clipboard: new Map(),
    primary: new Map(),
  };
  const setText = (sel: 'clipboard' | 'primary', text: string) => {
    selections[sel] = new Map([['UTF8_STRING', Buffer.from(text, 'utf8')]]);
  };
  const execRead: NonNullable<LinuxX11ClipboardOptions['execRead']> = vi.fn(
    async (_file, args, opts) => {
      if (opts.signal?.aborted) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      const sel = args[1] as 'clipboard' | 'primary';
      const target = args[4];
      const map = selections[sel];
      if (target === 'TARGETS') {
        if (!map.size) throw emptySelectionError('TARGETS');
        return Buffer.from(['TARGETS', ...map.keys()].join('\n') + '\n', 'utf8');
      }
      const value = map.get(target);
      if (!value) throw emptySelectionError(target);
      return value;
    },
  );
  const spawnWrite: NonNullable<LinuxX11ClipboardOptions['spawnWrite']> = vi.fn(
    async (_file, args, payload, opts) => {
      if (opts.signal?.aborted) throw new Error('DESKTOP_LEASE_EXPIRED');
      const sel = args[1] as 'clipboard' | 'primary';
      const targetIndex = args.indexOf('-t');
      const target = targetIndex >= 0 ? args[targetIndex + 1] : 'UTF8_STRING';
      selections[sel] = new Map([[target, Buffer.from(payload)]]);
    },
  );
  return { selections, setText, execRead, spawnWrite };
}

async function createServiceFixture(overrides?: {
  control?: boolean;
  env?: NodeJS.ProcessEnv;
  xclipAvailable?: boolean;
  socketCurrent?: () => Promise<boolean>;
  session?: Awaited<ReturnType<NonNullable<LinuxX11ClipboardOptions['resolveSession']>>>;
  unlocked?: boolean;
  initialText?: string;
  reportFailure?: LinuxClipboardFailure;
  execRead?: LinuxX11ClipboardOptions['execRead'];
}) {
  const state = makeFakeX11State();
  if (overrides?.initialText !== undefined) state.setText('clipboard', overrides.initialText);
  const input = vi.fn(async (_events: DesktopInput[]) => true);
  const env = overrides?.env ?? { DISPLAY: ':99', XAUTHORITY: '/tmp/xauth' };
  const socketCurrent = overrides?.socketCurrent ?? (async () => true);
  const checkExecutable = vi.fn(async (filePath: string) =>
    filePath === XCLIP_EXECUTABLE ? (overrides?.xclipAvailable ?? true) : true,
  );
  const resolveSession = vi.fn(async () => overrides?.session ?? ({ kind: 'none' } as const));
  const isSessionUnlocked = vi.fn(async () => overrides?.unlocked ?? true);

  const clipboard = createLinuxX11Clipboard({
    platform: 'linux',
    env,
    input,
    reportFailure: overrides?.reportFailure,
    checkExecutable,
    openSocket: async (socketEnv) => ({
      current: socketCurrent,
      environment: { DISPLAY: socketEnv.DISPLAY, XAUTHORITY: socketEnv.XAUTHORITY },
    }),
    resolveSession,
    isSessionUnlocked,
    execRead: overrides?.execRead ?? state.execRead,
    spawnWrite: state.spawnWrite,
  });

  const service = new RemoteDesktopService({
    adapter: {
      platform: 'linux',
      listDisplays: async () => [{ id: 'x11:0', name: 'X11 :99', width: 1600, height: 1000 }],
      canControl: async () => true,
      injectInput: input,
      clipboard,
    },
    getSettings: () => ({
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      revokedControllers: [],
    }),
  });
  services.push(service);
  const caps = await service.handleRequest('viewer', { op: 'capabilities' });
  const { lease } = (await service.handleRequest('viewer', {
    op: 'start',
    displayId: 'x11:0',
    control: overrides?.control ?? true,
    lockOnExit: false,
  })) as { lease: string };
  const send = (op: string, options = {}, peer = 'viewer') =>
    service.handleRequest(peer, { op, lease, ...options });
  const sync = (enabled = true) => send('clipboardSync', { enabled });
  const content = (action: string, options = {}) =>
    send('clipboardContent', { action, ...options });
  return {
    caps,
    state,
    input,
    clipboard,
    send,
    sync,
    content,
    checkExecutable,
    resolveSession,
    isSessionUnlocked,
  };
}

describe('Linux X11 standby clipboard', () => {
  it('validates Linux X11 environment strictly and rejects Wayland/Hyprland/non-Linux', () => {
    expect(isLinuxX11ClipboardEnv('linux', { DISPLAY: ':99' })).toBe(true);
    expect(isLinuxX11ClipboardEnv('linux', { DISPLAY: ':0.0' })).toBe(true);
    expect(isLinuxX11ClipboardEnv('win32', { DISPLAY: ':0' })).toBe(false);
    expect(isLinuxX11ClipboardEnv('linux', {})).toBe(false);
    expect(isLinuxX11ClipboardEnv('linux', { DISPLAY: 'localhost:10.0' })).toBe(false);
    expect(isLinuxX11ClipboardEnv('linux', { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).toBe(
      false,
    );
    expect(isLinuxX11ClipboardEnv('linux', { DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' })).toBe(
      false,
    );
    expect(
      isLinuxX11ClipboardEnv('linux', { DISPLAY: ':0', HYPRLAND_INSTANCE_SIGNATURE: 'sig' }),
    ).toBe(false);
  });

  it('disables clipboard capabilities when xclip is missing and records controlled probe failure', async () => {
    const reportFailure = vi.fn<LinuxClipboardFailure>();
    const h = await createServiceFixture({ xclipAvailable: false, reportFailure });
    expect(h.caps).not.toHaveProperty('clipboardSync');
    expect(h.caps).not.toHaveProperty('clipboardText');
    expect(reportFailure).toHaveBeenCalledWith('probe', 'NOT_FOUND');
    await expect(h.sync()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
    await expect(h.send('clipboard', { action: 'copy' })).rejects.toThrow(
      'DESKTOP_CLIPBOARD_UNAVAILABLE',
    );
  });

  it('advertises clipboard capabilities and supports versioned bidirectional sync on headless Xvfb', async () => {
    const h = await createServiceFixture({ initialText: 'hello from linux' });
    expect(h.caps).toMatchObject({
      clipboardText: true,
      clipboardContent: true,
      clipboardSync: true,
      clipboardInline: true,
    });
    await h.sync();
    const { version: v1 } = (await h.send('clipboardVersion')) as { version: string };
    expect(v1).toMatch(/^\d+$/);

    const copied = (await h.content('copy', { sync: true, inline: true, version: v1 })) as {
      data: string;
      length: number;
    };
    expect(JSON.parse(copied.data)).toEqual({ text: 'hello from linux' });

    const payload = JSON.stringify({ text: 'from windows 你好', html: '<b>from windows</b>' });
    const pasted = (await h.content('paste', {
      sync: true,
      inline: true,
      version: v1,
      data: payload,
    })) as { version: string };
    expect(pasted.version).toMatch(/^\d+$/);
    expect(pasted.version).not.toBe(v1);
    expect(h.input).not.toHaveBeenCalled();
    expect(h.state.selections.clipboard.get('UTF8_STRING')?.toString('utf8')).toBe(
      'from windows 你好',
    );

    const { version: v2 } = (await h.send('clipboardVersion')) as { version: string };
    expect(v2).toBe(pasted.version);
  });

  it('syncs PNG images (including html+png from browsers), rejects mixed text+png before writing, and validates PNG headers', async () => {
    const h = await createServiceFixture({ initialText: 'keep-me' });
    await h.sync();
    const { version: initialVersion } = (await h.send('clipboardVersion')) as { version: string };

    const mixedTextAndPng = JSON.stringify({ text: 'alt text', png: ONE_PIXEL_PNG_BASE64 });
    await expect(
      h.content('paste', {
        sync: true,
        inline: true,
        version: initialVersion,
        data: mixedTextAndPng,
      }),
    ).rejects.toThrow('CLIPBOARD_UNSUPPORTED');
    expect(h.state.spawnWrite).not.toHaveBeenCalled();
    expect(h.state.selections.clipboard.get('UTF8_STRING')?.toString('utf8')).toBe('keep-me');

    const browserImageData = JSON.stringify({
      html: '<img src="https://example.com/a.png">',
      png: ONE_PIXEL_PNG_BASE64,
    });
    const written = (await h.content('paste', {
      sync: true,
      inline: true,
      version: initialVersion,
      data: browserImageData,
    })) as { version: string };
    expect(h.state.selections.clipboard.get('image/png')?.equals(ONE_PIXEL_PNG)).toBe(true);

    const readBack = (await h.content('copy', {
      sync: true,
      inline: true,
      version: written.version,
    })) as { data: string };
    expect(JSON.parse(readBack.data)).toEqual({ png: ONE_PIXEL_PNG_BASE64 });

    const invalidPng = JSON.stringify({ png: Buffer.from('not-a-png').toString('base64') });
    await expect(
      h.content('paste', {
        sync: true,
        inline: true,
        version: written.version,
        data: invalidPng,
      }),
    ).rejects.toThrow('CLIPBOARD_UNSUPPORTED');
  });

  it('rejects text, html, and rtf fields exceeding 512000 chars before modifying the clipboard', async () => {
    const h = await createServiceFixture({ initialText: 'untouched' });
    await h.sync();
    const { version } = (await h.send('clipboardVersion')) as { version: string };

    for (const oversized of [
      { text: 'x'.repeat(512_001) },
      { html: `<b>${'h'.repeat(512_000)}</b>` },
      { rtf: `{\\rtf1 ${'r'.repeat(512_000)}}` },
    ]) {
      const payload = JSON.stringify(oversized);
      const { id } = (await h.content('begin', {
        sync: true,
        version,
        length: payload.length,
      })) as { id: string };
      for (let offset = 0; offset < payload.length; offset += CLIPBOARD_CHUNK_CHARS) {
        await h.content('write', {
          sync: true,
          version,
          id,
          offset,
          data: payload.slice(offset, offset + CLIPBOARD_CHUNK_CHARS),
        });
      }
      await expect(h.content('commit', { sync: true, version, id })).rejects.toThrow(
        'CLIPBOARD_TOO_LONG',
      );
    }

    expect(h.state.spawnWrite).not.toHaveBeenCalled();
    expect(h.state.selections.clipboard.get('UTF8_STRING')?.toString('utf8')).toBe('untouched');
    await expect(h.send('clipboardVersion')).resolves.toEqual({ version });
  });

  it('uses PRIMARY selection on manual copy and injects Shift+Insert on manual paste', async () => {
    const h = await createServiceFixture({ initialText: 'existing' });
    h.state.setText('primary', 'highlighted');

    await expect(h.send('clipboard', { action: 'copy' })).resolves.toEqual({
      text: 'highlighted',
    });
    expect(h.state.selections.clipboard.get('UTF8_STRING')?.toString('utf8')).toBe('highlighted');

    await h.send('clipboard', { action: 'paste', text: 'manual paste' });
    expect(h.state.selections.clipboard.get('UTF8_STRING')?.toString('utf8')).toBe('manual paste');
    expect(h.input.mock.calls.at(-1)?.[0]).toEqual([
      { kind: 'release' },
      { kind: 'key', code: 'ShiftLeft', down: true },
      { kind: 'key', code: 'Insert', down: true },
      { kind: 'key', code: 'Insert', down: false },
      { kind: 'key', code: 'ShiftLeft', down: false },
    ]);
  });

  it('rejects locked logind sessions, socket changes, stale versions, and file-backed clipboards', async () => {
    const locked = await createServiceFixture({
      env: { DISPLAY: ':0', XAUTHORITY: '/tmp/xauth', XDG_SESSION_ID: '42' },
      session: { kind: 'session', id: '42' },
      unlocked: false,
      initialText: 'secret',
    });
    await locked.sync();
    await expect(locked.send('clipboardVersion')).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');

    let socketOk = true;
    const swapped = await createServiceFixture({
      socketCurrent: async () => socketOk,
      initialText: 'text',
    });
    await swapped.sync();
    socketOk = false;
    await expect(swapped.send('clipboardVersion')).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');

    const h = await createServiceFixture({ initialText: 'initial' });
    await h.sync();
    await expect(
      h.content('copy', { sync: true, inline: true, version: '999999' }),
    ).rejects.toThrow('DESKTOP_CLIPBOARD_CHANGED');

    h.state.selections.clipboard = new Map([
      ['text/uri-list', Buffer.from('file:///tmp/demo.txt\n', 'utf8')],
      ['UTF8_STRING', Buffer.from('/tmp/demo.txt', 'utf8')],
    ]);
    const { version } = (await h.send('clipboardVersion')) as { version: string };
    await expect(h.content('copy', { sync: true, inline: true, version })).rejects.toThrow(
      'CLIPBOARD_UNSUPPORTED',
    );
  });

  it('records throttled controlled failure diagnostics without leaking raw stderr or clipboard text', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-22T00:00:00Z'));
    const logsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-linux-clip-diag-'));
    try {
      const logFailure = createWindowsDiagnosticLog(logsDir, 'clipboard');
      const recorded: Array<[string, string]> = [];
      let lastWrite: unknown;
      const reportFailure: LinuxClipboardFailure = (stage, code) => {
        recorded.push([stage, code]);
        lastWrite = logFailure(stage, code);
      };
      const readError = vi.fn<NonNullable<LinuxX11ClipboardOptions['execRead']>>(async () => {
        throw Object.assign(new Error('Command failed: secret-token-123'), {
          code: 1,
          stderr: Buffer.from("Error: Can't open display: :99 secret-clipboard-body"),
        });
      });
      const h = await createServiceFixture({ reportFailure, execRead: readError });
      await h.sync();
      await expect(h.send('clipboardVersion')).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
      await expect(h.send('clipboardVersion')).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
      expect(recorded).toEqual([['version', 'UNEXPECTED_EXIT']]);

      readError.mockRejectedValueOnce(
        Object.assign(new Error('timed out'), { killed: true, code: 'ETIMEDOUT' }),
      );
      await expect(h.send('clipboardVersion')).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
      expect(recorded).toEqual([
        ['version', 'UNEXPECTED_EXIT'],
        ['version', 'TIMEOUT'],
      ]);

      for (let sec = 10; sec <= 60; sec += 10) {
        vi.setSystemTime(new Date(Date.UTC(2026, 11, 22, 0, 0, sec)));
        await h.send('heartbeat');
      }
      vi.setSystemTime(new Date(Date.UTC(2026, 11, 22, 0, 1, 1)));
      await expect(h.send('clipboardVersion')).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
      expect(recorded).toEqual([
        ['version', 'UNEXPECTED_EXIT'],
        ['version', 'TIMEOUT'],
        ['version', 'UNEXPECTED_EXIT'],
      ]);

      vi.useRealTimers();
      await Promise.resolve(lastWrite);
      const content = await fs.readFile(path.join(logsDir, 'clipboard.log'), 'utf8');
      expect(content).toContain('"operation":"clipboard"');
      expect(content).toContain('"stage":"version","code":"UNEXPECTED_EXIT"');
      expect(content).toContain('"stage":"version","code":"TIMEOUT"');
      expect(content).not.toContain('secret-token-123');
      expect(content).not.toContain('secret-clipboard-body');
      expect(content).not.toContain("Can't open display");
    } finally {
      await fs.rm(logsDir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('returns CLIPBOARD_EMPTY on empty clipboard without failure diagnostics and rejects oversized payloads', async () => {
    const reportFailure = vi.fn<LinuxClipboardFailure>();
    const h = await createServiceFixture({ reportFailure });
    await h.sync();
    const { version } = (await h.send('clipboardVersion')) as { version: string };
    await expect(h.content('copy', { sync: true, inline: true, version })).rejects.toThrow(
      'CLIPBOARD_EMPTY',
    );
    expect(reportFailure).not.toHaveBeenCalled();
    await expect(
      h.content('paste', {
        sync: true,
        inline: true,
        version,
        data: 'a'.repeat(CLIPBOARD_CHUNK_CHARS + 1),
      }),
    ).rejects.toThrow('INVALID_REQUEST');
    await expect(h.content('begin', { length: CLIPBOARD_MAX_CHARS + 1 })).rejects.toThrow(
      'INVALID_REQUEST',
    );
  });

  it('aborts in-flight sync read when clipboard sync is disabled or lease stops', async () => {
    const state = makeFakeX11State();
    const input = vi.fn(async (_events: DesktopInput[]) => true);
    const reportFailure = vi.fn<LinuxClipboardFailure>();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const blockingRead: NonNullable<LinuxX11ClipboardOptions['execRead']> = vi.fn(
      (_file, _args, opts) =>
        new Promise<Buffer>((_resolve, reject) => {
          opts.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true },
          );
          started();
        }),
    );
    const clipboard = createLinuxX11Clipboard({
      platform: 'linux',
      env: { DISPLAY: ':99', XAUTHORITY: '/tmp/xauth' },
      input,
      reportFailure,
      checkExecutable: async () => true,
      openSocket: async (socketEnv) => ({
        current: async () => true,
        environment: { DISPLAY: socketEnv.DISPLAY },
      }),
      resolveSession: async () => ({ kind: 'none' }),
      execRead: blockingRead,
      spawnWrite: state.spawnWrite,
    });
    const service = new RemoteDesktopService({
      adapter: {
        platform: 'linux',
        listDisplays: async () => [{ id: 'x11:0', name: 'X11 :99', width: 1600, height: 1000 }],
        canControl: async () => true,
        injectInput: input,
        clipboard,
      },
      getSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
    });
    services.push(service);
    await service.handleRequest('viewer', { op: 'capabilities' });
    const { lease } = (await service.handleRequest('viewer', {
      op: 'start',
      displayId: 'x11:0',
      control: true,
      lockOnExit: false,
    })) as { lease: string };
    await service.handleRequest('viewer', { op: 'clipboardSync', lease, enabled: true });

    const pending = expect(
      service.handleRequest('viewer', { op: 'clipboardVersion', lease }),
    ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    await ready;
    await service.handleRequest('viewer', { op: 'clipboardSync', lease, enabled: false });
    await pending;
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it('wires Linux clipboard into defaultAdapter only when native input is enabled and disables on Wayland', async () => {
    const waylandAdapter = createDefaultPlatformAdapter({
      platform: 'linux',
      env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' },
    });
    expect(waylandAdapter.clipboard).toBeDefined();
    expect(await waylandAdapter.clipboard!.supported()).toBe(false);

    const customInputAdapter = createDefaultPlatformAdapter({
      platform: 'linux',
      env: { DISPLAY: ':99' },
      onInput: () => {},
    });
    expect(customInputAdapter.clipboard).toBeUndefined();
  });
});

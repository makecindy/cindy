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
  type LinuxX11ClipboardOptions,
} from '../platform/linuxClipboard.js';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import { RemoteDesktopService } from '../remoteDesktopService.js';

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const ONE_PIXEL_PNG = Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64');

const services: RemoteDesktopService[] = [];
afterEach(() => {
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
    checkExecutable,
    openSocket: async (socketEnv) => ({
      current: socketCurrent,
      environment: { DISPLAY: socketEnv.DISPLAY, XAUTHORITY: socketEnv.XAUTHORITY },
    }),
    resolveSession,
    isSessionUnlocked,
    execRead: state.execRead,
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

  it('disables clipboard capabilities when xclip is missing', async () => {
    const h = await createServiceFixture({ xclipAvailable: false });
    expect(h.caps).not.toHaveProperty('clipboardSync');
    expect(h.caps).not.toHaveProperty('clipboardText');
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

  it('syncs PNG images and rejects invalid PNG headers', async () => {
    const h = await createServiceFixture();
    await h.sync();
    const { version: initialVersion } = (await h.send('clipboardVersion')) as { version: string };

    const pngData = JSON.stringify({ png: ONE_PIXEL_PNG_BASE64 });
    const written = (await h.content('paste', {
      sync: true,
      inline: true,
      version: initialVersion,
      data: pngData,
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

  it('returns CLIPBOARD_EMPTY on empty clipboard and rejects oversized payloads', async () => {
    const h = await createServiceFixture();
    await h.sync();
    const { version } = (await h.send('clipboardVersion')) as { version: string };
    await expect(h.content('copy', { sync: true, inline: true, version })).rejects.toThrow(
      'CLIPBOARD_EMPTY',
    );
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

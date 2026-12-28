import { expect, it, vi } from 'vitest';
import {
  ClipboardSync,
  type RemoteDesktopCapabilities,
  type RemoteDesktopRequest,
} from '@cindy/device-link';
import { DEFAULT_VIEWER_PREFERENCES } from '../../../shared/remoteDesktopViewer';
import { ViewerSafety } from '../safety';

it('silently skips CLIPBOARD_UNSUPPORTED and shows CLIPBOARD_TOO_LONG until cleared', async () => {
  const { safety, sync } = syncFixture();
  let version = '1';
  let error = 'CLIPBOARD_UNSUPPORTED';
  const json = '{"text":"remote"}';
  const options: Parameters<ViewerSafety['tick']>[0] = {
    ...sync,
    caps: { ...sync.caps, clipboardInline: true },
    clipboard: {
      version: async () => version,
      read: async () => {
        throw new Error(error);
      },
      write: vi.fn(),
    },
    request: (async (message: RemoteDesktopRequest) => {
      if (message.op === 'clipboardVersion') return { version: '1' };
      if (message.op === 'clipboardContent') return { data: json, length: json.length };
      return { enabled: true };
    }) as Parameters<ViewerSafety['tick']>[0]['request'],
  };
  expect((await safety.tick(options)).notice).toBeNull();
  version = '2';
  expect((await safety.tick(options)).notice).toBeNull();
  error = 'CLIPBOARD_TOO_LONG';
  version = '3';
  expect((await safety.tick(options)).notice).toBe('clipboardSyncTooLarge');
  const first = safety.snapshot().clipboardNoticeVersion;
  expect(first).toBeGreaterThan(0);
  expect((await safety.tick(options)).clipboardNoticeVersion).toBe(first);
  version = '4';
  const repeated = await safety.tick(options);
  expect(repeated.notice).toBe('clipboardSyncTooLarge');
  expect(repeated.clipboardNoticeVersion).toBe(first! + 1);
  expect((await safety.tick(options)).clipboardNoticeVersion).toBe(
    repeated.clipboardNoticeVersion,
  );
  version = '5';
  error = 'CLIPBOARD_EMPTY';
  expect((await safety.tick(options)).notice).toBeNull();
});

function fixture() {
  const safety = new ViewerSafety();
  const request = vi.fn(async () => ({ enabled: true })) as any;
  const options = {
    lease: 'lease',
    caps: { privacyScreen: true, hostMute: true, clipboardSync: true } as RemoteDesktopCapabilities,
    preferences: { ...DEFAULT_VIEWER_PREFERENCES, privacyScreen: true, hostMute: true },
    current: () => true,
    clipboardCurrent: () => false,
    request,
  };
  return { safety, options, request };
}
it('applies preferences once and prioritizes privacy failures over mute failures', async () => {
  const { safety, options, request } = fixture();
  request.mockRejectedValue(new Error('DESKTOP_UNAVAILABLE'));
  expect((await safety.tick(options)).notice).toBe('privacyFailed');
  const count = request.mock.calls.length;
  await safety.tick(options);
  expect(request.mock.calls.length).toBe(count);
  safety.invalidate();
  request.mockResolvedValue({ enabled: true });
  expect(await safety.tick(options)).toMatchObject({ privacyActive: true, notice: null });
});
it('distinguishes privacy accessibility permission errors from generic privacy failures', async () => {
  const { safety, options, request } = fixture();
  request.mockRejectedValue(
    Object.assign(new Error('DESKTOP_ACCESSIBILITY_REQUIRED'), { code: 'IPC_ERROR' }),
  );
  expect((await safety.tick(options)).notice).toBe('privacyPermissionRequired');
  safety.invalidate();
  request.mockRejectedValue(
    Object.assign(new Error('DESKTOP_VIDEO_UNAVAILABLE'), { code: 'IPC_ERROR' }),
  );
  expect((await safety.tick(options)).notice).toBe('privacyFailed');
});
it('does not apply opt-ins without confirmed control', async () => {
  const { safety, options, request } = fixture();
  await safety.tick({ ...options, current: () => false });
  expect(request).not.toHaveBeenCalled();
});
it('background passes preserve privacy state and do not retry failed mute settings', async () => {
  const { safety, options, request } = fixture();
  request.mockImplementation(async (message: { op: string }) => {
    if (message.op === 'hostMute') throw new Error('DESKTOP_UNAVAILABLE');
    return { enabled: true };
  });
  await safety.tick(options);
  const before = safety.snapshot();
  await safety.tick(options);
  expect(safety.snapshot()).toEqual(before);
  expect(
    request.mock.calls.filter(([message]: [{ op: string }]) => message.op === 'privacyScreen'),
  ).toHaveLength(1);
  expect(
    request.mock.calls.filter(([message]: [{ op: string }]) => message.op === 'hostMute'),
  ).toHaveLength(1);
});
it('pauses until old work settles and discards its late success', async () => {
  const { safety, options, request } = fixture();
  let finish!: (value: unknown) => void;
  request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = safety.tick(options);
  let paused = false;
  const pause = safety.pause().then(() => {
    paused = true;
  });
  await Promise.resolve();
  expect(paused).toBe(false);
  finish({ enabled: true });
  await Promise.all([pending, pause]);
  expect(safety.snapshot()).toMatchObject({ privacyActive: false, notice: null });
  expect(request).toHaveBeenCalledTimes(1);
});

it('authority invalidation keeps a stopped read from updating the notice or failure count', async () => {
  const { safety, options } = fixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(10000);
  let fail!: (error: Error) => void;
  const tick = vi
    .spyOn(ClipboardSync.prototype, 'tick')
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    )
    .mockRejectedValueOnce(new Error('DESKTOP_UNAVAILABLE'))
    .mockResolvedValue(undefined);
  const sync = {
    ...options,
    preferences: { ...options.preferences, clipboardSync: true },
    clipboardCurrent: () => true,
    clipboard: { version: async () => 'v', read: async () => '{}', write: async () => 'v' },
  };
  try {
    const stale = safety.tick(sync);
    await vi.waitFor(() => expect(tick).toHaveBeenCalledTimes(1));
    const paused = safety.pause();
    fail(new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'));
    expect((await stale).notice).toBeNull();
    await paused;
    expect(safety.snapshot().notice).toBeNull();

    expect((await safety.tick(sync)).notice).toBeNull();
    now.mockReturnValue(12000);
    await safety.tick(sync);
    expect(tick).toHaveBeenCalledTimes(3);
  } finally {
    now.mockRestore();
    tick.mockRestore();
  }
});

function syncFixture() {
  const { safety, options, request } = fixture();
  const clipboardEnables = () =>
    request.mock.calls.filter(([message]: [{ op: string }]) => message.op === 'clipboardSync');
  return {
    safety,
    request,
    clipboardEnables,
    sync: {
      ...options,
      preferences: { ...options.preferences, clipboardSync: true },
      clipboardCurrent: () => true,
      clipboard: { version: async () => 'v', read: async () => '{}', write: async () => 'v' },
    },
  };
}

it('background passes keep the computer sync enabled without reading clipboard contents', async () => {
  const { safety, sync, clipboardEnables } = syncFixture();
  const tick = vi.spyOn(ClipboardSync.prototype, 'tick').mockResolvedValue(undefined);
  try {
    await safety.tick(sync);
    await safety.tick({ ...sync, clipboardCurrent: () => false });
    expect(tick).toHaveBeenCalledOnce();
    await safety.tick(sync);
    expect(clipboardEnables()).toHaveLength(1);
    expect(tick).toHaveBeenCalledTimes(2);
  } finally {
    tick.mockRestore();
  }
});

it('a locked computer clears an earlier sync notice instead of keeping it on screen', async () => {
  const { safety, sync } = syncFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(10000);
  const tick = vi
    .spyOn(ClipboardSync.prototype, 'tick')
    .mockRejectedValueOnce(new Error('CLIPBOARD_PERMISSION_DENIED'))
    .mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'));
  try {
    expect((await safety.tick(sync)).notice).toBe('clipboardSyncPermission');
    safety.wake();
    now.mockReturnValue(20000);
    expect((await safety.tick(sync)).notice).toBeNull();
  } finally {
    now.mockRestore();
    tick.mockRestore();
  }
});

it('a locked computer waits silently at a fixed interval, never growing the backoff', async () => {
  const { safety, sync, clipboardEnables } = syncFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(10000);
  const tick = vi
    .spyOn(ClipboardSync.prototype, 'tick')
    .mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'))
    .mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'))
    .mockRejectedValueOnce(new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'))
    .mockResolvedValue(undefined);
  try {
    expect((await safety.tick(sync)).notice).toBeNull();
    for (const [at, calls] of [
      [11000, 1],
      [11500, 2],
      [12500, 2],
      [13000, 3],
      [14500, 4],
    ] as const) {
      now.mockReturnValue(at);
      await safety.tick(sync);
      expect(tick).toHaveBeenCalledTimes(calls);
    }
    expect(safety.snapshot().notice).toBeNull();
    expect(clipboardEnables()).toHaveLength(4);
  } finally {
    now.mockRestore();
    tick.mockRestore();
  }
});

it('a copy mid-read stays silent; other failures back off silently to 5s at most and wake retries at once', async () => {
  const { safety, sync } = syncFixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(10000);
  const tick = vi
    .spyOn(ClipboardSync.prototype, 'tick')
    .mockRejectedValueOnce(new Error('CLIPBOARD_CHANGED'))
    .mockRejectedValueOnce(new Error('DESKTOP_UNAVAILABLE'))
    .mockRejectedValueOnce(new Error('DESKTOP_UNAVAILABLE'))
    .mockRejectedValueOnce(new Error('DESKTOP_UNAVAILABLE'))
    .mockRejectedValueOnce(new Error('DESKTOP_UNAVAILABLE'))
    .mockResolvedValue(undefined);
  try {
    expect((await safety.tick(sync)).notice).toBeNull();
    for (const [at, calls] of [
      [11500, 2],
      [12900, 2],
      [13000, 3],
      [15900, 3],
      [16000, 4],
      [20900, 4],
    ] as const) {
      now.mockReturnValue(at);
      expect((await safety.tick(sync)).notice).toBeNull();
      expect(tick).toHaveBeenCalledTimes(calls);
    }
    safety.wake();
    expect((await safety.tick(sync)).notice).toBeNull();
    expect(tick).toHaveBeenCalledTimes(5);
    now.mockReturnValue(22400);
    expect((await safety.tick(sync)).notice).toBeNull();
    expect(tick).toHaveBeenCalledTimes(6);
  } finally {
    now.mockRestore();
    tick.mockRestore();
  }
});

it('waits after permission denial, then checks again when the user returns or copies', async () => {
  const { safety, sync } = syncFixture();
  const tick = vi
    .spyOn(ClipboardSync.prototype, 'tick')
    .mockRejectedValueOnce(new Error('CLIPBOARD_PERMISSION_DENIED'))
    .mockResolvedValue(undefined);
  try {
    expect((await safety.tick(sync)).notice).toBe('clipboardSyncPermission');
    expect((await safety.tick(sync)).notice).toBe('clipboardSyncPermission');
    expect(tick).toHaveBeenCalledOnce();
    safety.wake();
    expect((await safety.tick(sync)).notice).toBeNull();
    expect(tick).toHaveBeenCalledTimes(2);
  } finally {
    tick.mockRestore();
  }
});

it("this computer's own clipboard helper failing does not reset host opt-in", async () => {
  const { safety, sync, clipboardEnables } = syncFixture();
  const version = vi.fn(async () => {
    throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
  });
  expect((await safety.tick({ ...sync, clipboard: { ...sync.clipboard, version } })).notice).toBeNull();
  expect(version).toHaveBeenCalled();
  await safety.tick({ ...sync, clipboard: { ...sync.clipboard, version } });
  expect(clipboardEnables()).toHaveLength(1);
});

it('handles concurrent conflicts silently without nagging and recovers on next copy', async () => {
  const { safety, options } = fixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(10000);
  const tick = vi
    .spyOn(ClipboardSync.prototype, 'tick')
    .mockRejectedValueOnce(new Error('CLIPBOARD_CONFLICT'))
    .mockResolvedValue(undefined);
  const sync = {
    ...options,
    preferences: { ...options.preferences, clipboardSync: true },
    clipboardCurrent: () => true,
    clipboard: { version: async () => 'v', read: async () => '{}', write: async () => 'v' },
  };
  try {
    expect((await safety.tick(sync)).notice).toBeNull();
    now.mockReturnValue(12000);
    expect((await safety.tick(sync)).notice).toBeNull();
    expect(tick).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
    tick.mockRestore();
  }
});

it.each([
  ['none', 'local'],
  ['none', 'remote'],
  ['remote', 'local'],
  ['local', 'remote'],
] as const)(
  'after a conflict with %s unreadable, recopying identical %s content selects it silently',
  async (unreadable, chosen) => {
    const { safety, sync } = syncFixture();
    const local = {
      version: 1,
      json: JSON.stringify({ text: 'local initial' }),
      unreadable: false,
    };
    const remote = {
      version: 1,
      json: JSON.stringify({ text: 'remote initial' }),
      unreadable: false,
    };
    const write = vi.fn(async (json: string, version: string | undefined) => {
      expect(version).toBe(String(local.version));
      local.json = json;
      local.unreadable = false;
      return String(++local.version);
    });
    const paste = vi.fn((json: string) => {
      remote.json = json;
      remote.unreadable = false;
      return { version: String(++remote.version) };
    });
    const request = vi.fn(async (message: RemoteDesktopRequest): Promise<unknown> => {
      if (message.op === 'clipboardVersion') return { version: String(remote.version) };
      if (message.op === 'clipboardContent' && message.action === 'copy') {
        if (remote.unreadable) throw new Error('CLIPBOARD_UNSUPPORTED');
        return { length: remote.json.length, data: remote.json };
      }
      if (message.op === 'clipboardContent' && message.action === 'paste')
        return paste(message.data);
      return { enabled: true };
    });
    const options: Parameters<ViewerSafety['tick']>[0] = {
      ...sync,
      caps: { ...sync.caps, clipboardInline: true },
      request: request as Parameters<ViewerSafety['tick']>[0]['request'],
      clipboard: {
        version: async () => String(local.version),
        read: async () => {
          if (local.unreadable) throw new Error('CLIPBOARD_UNSUPPORTED');
          return local.json;
        },
        write,
      },
    };
    await safety.tick(options);
    local.version++;
    remote.version++;
    local.json = JSON.stringify({ text: 'local choice' });
    remote.json = JSON.stringify({ text: 'remote choice' });
    local.unreadable = unreadable === 'local';
    remote.unreadable = unreadable === 'remote';
    expect((await safety.tick(options)).notice).toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();

    const source = chosen === 'local' ? local : remote;
    const selected = source.json;
    source.version++;
    safety.wake();
    expect((await safety.tick(options)).notice).toBeNull();
    expect(local.json).toBe(selected);
    expect(remote.json).toBe(selected);
    expect(write).toHaveBeenCalledTimes(chosen === 'remote' ? 1 : 0);
    expect(paste).toHaveBeenCalledTimes(chosen === 'local' ? 1 : 0);

    source.version++;
    await safety.tick(options);
    expect(write).toHaveBeenCalledTimes(chosen === 'remote' ? 1 : 0);
    expect(paste).toHaveBeenCalledTimes(chosen === 'local' ? 1 : 0);
  },
);

it('runs an intent tick after an in-flight poll finishes instead of dropping the intent', async () => {
  const { safety, sync } = syncFixture();
  let releaseFirst!: () => void;
  const intents: Array<string | undefined> = [];
  const tick = vi
    .spyOn(ClipboardSync.prototype, 'tick')
    .mockImplementationOnce(
      async (intent) =>
        await new Promise<void>((resolve) => {
          intents.push(intent);
          releaseFirst = resolve;
        }),
    )
    .mockImplementationOnce(async (intent) => {
      intents.push(intent);
    });
  try {
    const first = safety.tick(sync);
    await vi.waitFor(() => expect(tick).toHaveBeenCalledTimes(1));
    const paste = safety.tick({ ...sync, intent: 'paste' });
    releaseFirst();
    await Promise.all([first, paste]);
    expect(intents).toEqual([undefined, 'paste']);
  } finally {
    tick.mockRestore();
  }
});

it('preserves clipboardSyncPermission notice across idle polls and remote sync until a local read succeeds', async () => {
  const { safety, sync } = syncFixture();
  const local = { version: 1, denied: true, json: '{"text":"local"}' };
  const remote = { version: 1, json: '{"text":"remote-1"}' };
  const request = vi.fn(async (message: RemoteDesktopRequest): Promise<unknown> => {
    if (message.op === 'clipboardVersion') return { version: String(remote.version) };
    if (message.op === 'clipboardContent' && message.action === 'copy')
      return { length: remote.json.length, data: remote.json };
    if (message.op === 'clipboardContent' && message.action === 'paste') {
      remote.json = message.data;
      return { version: String(++remote.version) };
    }
    return { enabled: true };
  });
  const options: Parameters<ViewerSafety['tick']>[0] = {
    ...sync,
    caps: { ...sync.caps, clipboardInline: true },
    request: request as Parameters<ViewerSafety['tick']>[0]['request'],
    clipboard: {
      version: async () => String(local.version),
      read: async () => {
        if (local.denied) throw new Error('PASTE_DENIED');
        return local.json;
      },
      write: async (json) => {
        local.json = json;
        return String(++local.version);
      },
    },
  };
  await safety.tick(options);
  local.version++;
  expect((await safety.tick(options)).notice).toBe('clipboardSyncPermission');
  expect((await safety.tick(options)).notice).toBe('clipboardSyncPermission');
  remote.version++;
  remote.json = '{"text":"remote-2"}';
  expect((await safety.tick(options)).notice).toBe('clipboardSyncPermission');
  local.denied = false;
  local.version++;
  local.json = '{"text":"local-after-grant"}';
  expect((await safety.tick(options)).notice).toBeNull();
});

it.each(['local', 'remote', 'rejected'])(
  'a late Mac viewer sends the same text again only after a confirmed clear (%s)',
  async source => {
    const { sync } = syncFixture();
    const background = new ViewerSafety();
    const first = new ViewerSafety(() => [background]);
    let local = 1, remote = 1;
    let empty = false;
    const json = '{"text":"one"}';
    const writes: string[] = [];
    const read = () => {
      if (empty) throw new Error('CLIPBOARD_EMPTY');
      return json;
    };
    const options: Parameters<ViewerSafety['tick']>[0] = {
      ...sync,
      caps: { ...sync.caps, platform: 'darwin', clipboardInline: true, clipboardClear: true, clipboardEmptyIsCleared: true },
      clipboard: {
        version: async () => String(local),
        read: async () => read(),
        emptyIsCleared: () => true,
        write: async () => { writes.push('write'); return String(++local); },
        clear: async () => { writes.push('clear'); return String(++local); },
      },
      request: (async (message: RemoteDesktopRequest) => {
        if (message.op === 'clipboardVersion') return { version: String(remote) };
        if (message.op !== 'clipboardContent') return { enabled: true };
        if (message.action === 'copy') return { data: read(), length: json.length };
        writes.push(message.action);
        if (message.action === 'clear' && source === 'rejected') throw new Error('CLIPBOARD_CHANGED');
        return { version: String(++remote) };
      }) as Parameters<ViewerSafety['tick']>[0]['request'],
    };
    await first.tick(options);
    await background.tick({ ...options, lease: 'background' });
    const changeSource = (action: 'copy' | 'clear') => {
      empty = action === 'clear';
      if (source === 'remote') remote++;
      else local++;
    };
    const write = source === 'remote' ? 'write' : 'paste';
    changeSource('copy');
    await first.tick(options);
    changeSource('clear');
    await first.tick(options);
    expect(writes).toEqual([write, 'clear']);
    const late = new ViewerSafety(() => [first, background]);
    const focused = { ...options, lease: 'late' };
    await late.tick(focused);
    changeSource('copy');
    await late.tick(focused);
    expect(writes).toEqual(source === 'rejected' ? [write, 'clear'] : [write, 'clear', write]);
  },
);

it.each([
  ['a current', true],
  ['an older', false],
])('clears the synced copy only on %s computer and sends concealed content only on paste', async (_name, supported) => {
  const { safety, sync } = syncFixture();
  let version = 1;
  let error = '';
  let remote = 1;
  const actions: string[] = [];
  const read = vi.fn(async (_current: () => boolean, includeConcealed?: boolean) => {
    if (error && !(includeConcealed && error === 'CLIPBOARD_CONCEALED')) throw new Error(error);
    return '{"text":"copied"}';
  });
  const options: Parameters<ViewerSafety['tick']>[0] = {
    ...sync,
    caps: { ...sync.caps, clipboardInline: true, ...(supported ? { clipboardClear: true } : {}) },
    clipboard: {
      version: async () => String(version),
      read,
      write: vi.fn(),
      clear: vi.fn(),
      emptyIsCleared: () => true,
    },
    request: (async (message: RemoteDesktopRequest) => {
      if (message.op === 'clipboardVersion') return { version: String(remote) };
      if (message.op !== 'clipboardContent') return { enabled: true };
      actions.push(message.action);
      return { version: String(++remote) };
    }) as Parameters<ViewerSafety['tick']>[0]['request'],
  };
  await safety.tick(options);
  version++;
  error = 'CLIPBOARD_CONCEALED';
  expect((await safety.tick(options)).notice).toBeNull();
  expect(actions).toEqual([]);
  await safety.tick({ ...options, intent: 'paste' });
  expect(actions).toEqual(['paste']);
  version++;
  error = 'CLIPBOARD_EMPTY';
  await safety.tick(options);
  expect(actions).toEqual(supported ? ['paste', 'clear'] : ['paste']);
});

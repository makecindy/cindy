import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import type { Rectangle } from 'electron';

import {
  HybridWindowsHelperTransport,
  WindowsTextInsertionClient,
  createWindowsNativeInsertionBackend,
  executeWindowsGuardedPaste,
  normalizeWindowsFocusedFrame,
  normalizeWindowsPasteContext,
  type WindowsHelperTransport,
  type WindowsInsertionKoffiBinding,
  type WindowsReadyHelperTransport,
} from '../windowsTextInsertion.js';

function createFakeTransport(
  handler: (payload: unknown, timeoutMs: number) => Promise<Record<string, unknown>>,
  options?: { aliveAfterError?: boolean },
): WindowsHelperTransport & { sendMock: ReturnType<typeof vi.fn>; stopMock: ReturnType<typeof vi.fn> } {
  let alive = true;
  const sendMock = vi.fn(async (payload, timeoutMs) => {
    try {
      return await handler(payload, timeoutMs);
    } catch (error) {
      if (options?.aliveAfterError === false) alive = false;
      throw error;
    }
  });
  const stopMock = vi.fn(() => {
    alive = false;
  });
  return {
    get isAlive() {
      return alive;
    },
    start: vi.fn(async () => {
      alive = true;
    }),
    send: sendMock,
    stop: stopMock,
    sendMock,
    stopMock,
  };
}

describe('normalizeWindowsPasteContext', () => {
  it('redacts password controls completely even if text fields are present', () => {
    const context = normalizeWindowsPasteContext({
      isPassword: true,
      selectionBefore: 'hunter2',
      selectedText: 'secret',
      selectionAfter: '!',
      focusedRole: 'ControlType.Edit',
      contextSource: 'uia-value-pattern',
    });
    expect(context).toBeNull();
  });

  it('clamps selectionBefore (tail), selectedText (head), and selectionAfter (head)', () => {
    const before = `HEAD_${'a'.repeat(550)}_TAIL`;
    const selected = `SEL_${'b'.repeat(1100)}_END`;
    const after = `AFT_${'c'.repeat(550)}_END`;
    const context = normalizeWindowsPasteContext({
      selectionBefore: before,
      selectedText: selected,
      selectionAfter: after,
      focusedRole: 'ControlType.Edit',
      contextSource: 'uia-text-pattern',
    });
    expect(context).not.toBeNull();
    expect(context?.selectionBefore.length).toBe(500);
    expect(context?.selectionBefore.endsWith('_TAIL')).toBe(true);
    expect(context?.selectedText.length).toBe(1000);
    expect(context?.selectedText.startsWith('SEL_')).toBe(true);
    expect(context?.selectionAfter.length).toBe(500);
    expect(context?.selectionAfter.startsWith('AFT_')).toBe(true);
    expect(context?.contextSource).toBe('uia-text-pattern');
  });

  it('returns null when all text fields are empty', () => {
    expect(normalizeWindowsPasteContext({
      selectionBefore: '',
      selectedText: '',
      selectionAfter: '',
    })).toBeNull();
  });
});

describe('normalizeWindowsFocusedFrame', () => {
  it('converts Win32 physical pixels into DIP via provided converter', () => {
    const dip = normalizeWindowsFocusedFrame(
      { x: 2880, y: 120, width: 1920, height: 1080 },
      (rect: Rectangle) => ({
        x: Math.round(rect.x / 1.5),
        y: Math.round(rect.y / 1.5),
        width: Math.round(rect.width / 1.5),
        height: Math.round(rect.height / 1.5),
      }),
    );
    expect(dip).toEqual({ x: 1920, y: 80, width: 1280, height: 720 });
  });

  it('rejects degenerate zero-area frames', () => {
    expect(normalizeWindowsFocusedFrame({ x: 0, y: 0, width: 0, height: 500 })).toBeNull();
  });
});

describe('WindowsTextInsertionClient', () => {
  it('captures foreground target, UIA context, and DIP window frame', async () => {
    const transport = createFakeTransport(async () => ({
      id: 1,
      ok: true,
      target: { processName: 'Code', pid: 4321, hwnd: '1314520' },
      frame: { x: 1920, y: 0, width: 1200, height: 900 },
      context: {
        selectionBefore: 'const x = ',
        selectedText: 'oldVal',
        selectionAfter: ';',
        focusedRole: 'ControlType.Document',
        contextSource: 'uia-text-pattern',
      },
    }));
    const client = new WindowsTextInsertionClient(transport);
    const captured = await client.captureTarget({
      withFocusedFrame: true,
      physicalToDip: (rect) => ({ ...rect, x: rect.x / 2, width: rect.width / 2 }),
    });
    expect(captured).toEqual({
      target: { processName: 'Code', bundleId: 'Code', pid: 4321, hwnd: '1314520' },
      context: {
        selectionBefore: 'const x = ',
        selectedText: 'oldVal',
        selectionAfter: ';',
        focusedRole: 'ControlType.Document',
        contextSource: 'uia-text-pattern',
      },
      frame: { x: 960, y: 0, width: 600, height: 900 },
    });
  });

  it('retries capture when the helper exits, but never replays an ambiguous paste', async () => {
    let calls = 0;
    const transport = createFakeTransport(async () => {
      calls += 1;
      if (calls === 1) throw new Error('helper exited');
      return {
        id: 2,
        ok: true,
        outcome: 'command_issued',
        commandIssued: true,
        currentProcessName: 'notepad',
      };
    }, { aliveAfterError: false });

    const client = new WindowsTextInsertionClient(transport);
    await expect(client.pasteVerified({ processName: 'notepad', bundleId: 'notepad', pid: 100, hwnd: '999' }))
      .rejects.toThrow('helper exited');
    expect(calls).toBe(1);
    const result = await client.captureTarget();
    expect(calls).toBe(2);
    expect(result).toBeNull();
  });
});

describe('executeWindowsGuardedPaste', () => {
  it('restores clipboard synchronously and aborts when target focus changed', async () => {
    let clipboardText = 'user-original';
    const restoreSync = vi.fn((snapshot: { text: string }, expected: string) => {
      if (clipboardText === expected) clipboardText = snapshot.text;
    });
    const scheduleRestore = vi.fn();

    const result = await executeWindowsGuardedPaste({
      text: 'dictated text',
      target: { processName: 'Code', bundleId: 'Code', pid: 123, hwnd: '555' },
      client: {
        pasteVerified: vi.fn(async () => ({
          ok: false,
          outcome: 'target_changed' as const,
          reason: 'focus_not_on_target',
          commandIssued: false,
        })),
      },
      clipboard: {
        writeText: (value) => { clipboardText = value; },
        readText: () => clipboardText,
        clear: () => { clipboardText = ''; },
      },
      captureSnapshot: () => ({ text: 'user-original' }),
      restoreSnapshotSync: restoreSync,
      scheduleSnapshotRestore: scheduleRestore,
    });

    expect(result).toMatchObject({ ok: false, code: 'unavailable', detail: 'focus_not_on_target' });
    expect(restoreSync).toHaveBeenCalledTimes(1);
    expect(scheduleRestore).not.toHaveBeenCalled();
    expect(clipboardText).toBe('user-original');
  });

  it('aborts without issuing paste when clipboard read-back does not match written text', async () => {
    const pasteVerified = vi.fn();
    let cleared = false;
    const result = await executeWindowsGuardedPaste({
      text: 'dictated text',
      target: { processName: 'Code', bundleId: 'Code', pid: 123, hwnd: '555' },
      client: { pasteVerified },
      clipboard: {
        writeText: () => undefined,
        readText: () => 'interfered-by-other-app',
        clear: () => { cleared = true; },
      },
      captureSnapshot: () => null,
      restoreSnapshotSync: vi.fn(),
      scheduleSnapshotRestore: vi.fn(),
    });

    expect(result).toMatchObject({ ok: false, code: 'unavailable', detail: 'clipboard_readback_mismatch' });
    expect(pasteVerified).not.toHaveBeenCalled();
    expect(cleared).toBe(false);
  });

  it('schedules delayed clipboard restore on verified paste success', async () => {
    let clipboardText = 'user-original';
    const scheduleRestore = vi.fn();
    const result = await executeWindowsGuardedPaste({
      text: 'dictated text',
      target: { processName: 'Code', bundleId: 'Code', pid: 123, hwnd: '555' },
      client: {
        pasteVerified: vi.fn(async () => ({
          ok: true,
          outcome: 'command_issued' as const,
          reason: 'send_input_ok',
          commandIssued: true,
          currentProcessName: 'Code',
        })),
      },
      clipboard: {
        writeText: (value) => { clipboardText = value; },
        readText: () => clipboardText,
        clear: () => { clipboardText = ''; },
      },
      captureSnapshot: () => ({ text: 'user-original' }),
      restoreSnapshotSync: vi.fn(),
      scheduleSnapshotRestore: scheduleRestore,
    });

    expect(result).toEqual({ ok: true, currentProcessName: 'Code' });
    expect(scheduleRestore).toHaveBeenCalledWith({ text: 'user-original' }, 'dictated text');
  });
});

describe('createWindowsNativeInsertionBackend', () => {
  function createFakeWin32Binding(options?: {
    pointerSize?: 4 | 8;
    foregroundSequence?: bigint[];
    windowPids?: Record<string, number>;
    windowRects?: Record<string, [number, number, number, number]>;
    validWindows?: Set<string>;
    iconicWindows?: Set<string>;
    ancestors?: Record<string, bigint>;
    imagePaths?: Record<number, string>;
    sendInputReturn?: number;
  }) {
    const pointerSize = options?.pointerSize ?? 8;
    const fgSeq = [...(options?.foregroundSequence ?? [1000n])];
    let fgIndex = 0;
    const windowPids = options?.windowPids ?? { '1000': 4321 };
    const windowRects = options?.windowRects ?? { '1000': [100, 200, 1300, 1100] };
    const validWindows = options?.validWindows ?? new Set(['1000']);
    const iconicWindows = options?.iconicWindows ?? new Set<string>();
    const ancestors = options?.ancestors ?? {};
    const imagePaths = options?.imagePaths ?? { 4321: 'C:\\Program Files\\Microsoft VS Code\\Code.exe' };
    const showWindowCalls: Array<{ hwnd: bigint; cmd: number }> = [];
    const setForegroundCalls: bigint[] = [];
    const sendInputCalls: Array<{ count: number; buffer: Buffer; structSize: number }> = [];
    const closedHandles: Array<number | bigint> = [];
    const handleToPid = new Map<number, number>();
    let nextHandle = 700;

    const funcs: Record<string, (...args: unknown[]) => number | bigint> = {
      'intptr_t GetForegroundWindow()': () => {
        const value = fgSeq[Math.min(fgIndex, fgSeq.length - 1)] ?? 0n;
        fgIndex += 1;
        return value;
      },
      'uint32_t GetWindowThreadProcessId(intptr_t, void *)': (hwnd, outBuf) => {
        const pid = windowPids[String(hwnd)] ?? 0;
        (outBuf as Buffer).writeUInt32LE(pid, 0);
        return 1;
      },
      'int GetWindowRect(intptr_t, void *)': (hwnd, rectBuf) => {
        const rect = windowRects[String(hwnd)];
        if (!rect) return 0;
        const buf = rectBuf as Buffer;
        buf.writeInt32LE(rect[0], 0);
        buf.writeInt32LE(rect[1], 4);
        buf.writeInt32LE(rect[2], 8);
        buf.writeInt32LE(rect[3], 12);
        return 1;
      },
      'int IsWindow(intptr_t)': (hwnd) => (validWindows.has(String(hwnd)) ? 1 : 0),
      'int IsIconic(intptr_t)': (hwnd) => (iconicWindows.has(String(hwnd)) ? 1 : 0),
      'int ShowWindow(intptr_t, int)': (hwnd, cmd) => {
        showWindowCalls.push({ hwnd: BigInt(hwnd as number | bigint), cmd: Number(cmd) });
        return 1;
      },
      'int SetForegroundWindow(intptr_t)': (hwnd) => {
        setForegroundCalls.push(BigInt(hwnd as number | bigint));
        return 1;
      },
      'intptr_t GetAncestor(intptr_t, uint32_t)': (hwnd) => ancestors[String(hwnd)] ?? BigInt(hwnd as number | bigint),
      'uint32_t SendInput(uint32_t, void *, int)': (count, buf, structSize) => {
        sendInputCalls.push({
          count: Number(count),
          buffer: Buffer.from(buf as Buffer),
          structSize: Number(structSize),
        });
        return options?.sendInputReturn ?? Number(count);
      },
      'intptr_t OpenProcess(uint32_t, int, uint32_t)': (_access, _inherit, pid) => {
        if (!imagePaths[Number(pid)]) return 0;
        const handle = nextHandle++;
        handleToPid.set(handle, Number(pid));
        return handle;
      },
      'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)': (
        handle,
        _flags,
        buf,
        lenBuf,
      ) => {
        const pid = handleToPid.get(Number(handle));
        const img = pid === undefined ? undefined : imagePaths[pid];
        if (!img) return 0;
        (buf as Buffer).write(img, 0, 'utf16le');
        (lenBuf as Buffer).writeUInt32LE(img.length, 0);
        return 1;
      },
      'uint32_t GetLastError()': () => 0,
      'int CloseHandle(intptr_t)': (handle) => {
        closedHandles.push(handle as number | bigint);
        return 1;
      },
    };

    const lib = {
      func: (sig: string) => {
        const fn = funcs[sig];
        if (!fn) throw new Error(`Unexpected Win32 signature: ${sig}`);
        return fn;
      },
    };

    return {
      binding: {
        load: () => lib,
        sizeof: () => pointerSize,
      } satisfies WindowsInsertionKoffiBinding,
      showWindowCalls,
      setForegroundCalls,
      sendInputCalls,
      closedHandles,
    };
  }

  it('captures foreground target, strips .exe from processName, and reads physical window frame', () => {
    const fake = createFakeWin32Binding();
    const backend = createWindowsNativeInsertionBackend(fake.binding, { sleep: async () => {} });
    const captured = backend.captureTarget(true);

    expect(captured).toEqual({
      ok: true,
      target: { processName: 'Code', pid: 4321, hwnd: '1000' },
      frame: { x: 100, y: 200, width: 1200, height: 900 },
    });
    expect(fake.closedHandles).toEqual([700]);
  });

  it('encodes 64-bit Ctrl+V SendInput events accurately and reports incomplete sends', async () => {
    const fake = createFakeWin32Binding({ pointerSize: 8 });
    const backend = createWindowsNativeInsertionBackend(fake.binding, { sleep: async () => {} });

    const res = await backend.pasteVerified('1000', 4321);
    expect(res).toEqual({
      ok: true,
      outcome: 'command_issued',
      reason: 'send_input_ok',
      commandIssued: true,
      currentHwnd: '1000',
      currentPid: 4321,
      currentProcessName: 'Code',
    });
    expect(fake.sendInputCalls).toHaveLength(1);
    const call = fake.sendInputCalls[0]!;
    expect(call.count).toBe(4);
    expect(call.structSize).toBe(40);
    expect(call.buffer.length).toBe(160);
    expect(call.buffer.readUInt32LE(0)).toBe(1);
    expect(call.buffer.readUInt16LE(8)).toBe(0x11);
    expect(call.buffer.readUInt32LE(12)).toBe(0);
    expect(call.buffer.readUInt16LE(48)).toBe(0x56);
    expect(call.buffer.readUInt32LE(52)).toBe(0);
    expect(call.buffer.readUInt16LE(88)).toBe(0x56);
    expect(call.buffer.readUInt32LE(92)).toBe(0x0002);
    expect(call.buffer.readUInt16LE(128)).toBe(0x11);
    expect(call.buffer.readUInt32LE(132)).toBe(0x0002);

    const partialFake = createFakeWin32Binding({ pointerSize: 4, sendInputReturn: 2 });
    const partialBackend = createWindowsNativeInsertionBackend(partialFake.binding, {
      sleep: async () => {},
    });
    const failed = await partialBackend.pasteVerified('1000', 4321);
    expect(failed).toMatchObject({
      ok: false,
      outcome: 'failed',
      reason: 'send_input_incomplete',
      commandIssued: false,
    });
    expect(partialFake.sendInputCalls[0]?.structSize).toBe(28);
  });

  it('restores iconic target window and polls until foreground focus settles', async () => {
    const fake = createFakeWin32Binding({
      foregroundSequence: [2000n, 2000n, 1000n],
      windowPids: { '2000': 9999, '1000': 4321 },
      validWindows: new Set(['1000', '2000']),
      iconicWindows: new Set(['1000']),
    });
    const sleep = vi.fn(async () => {});
    const backend = createWindowsNativeInsertionBackend(fake.binding, { sleep });

    const restored = await backend.restoreFocus('1000', 4321);
    expect(restored).toEqual({
      ok: true,
      reason: 'focus_restored',
      currentHwnd: '1000',
      currentPid: 4321,
    });
    expect(fake.showWindowCalls).toEqual([{ hwnd: 1000n, cmd: 9 }]);
    expect(fake.setForegroundCalls).toEqual([1000n]);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('aborts paste with target_window_closed when target HWND is no longer valid', async () => {
    const fake = createFakeWin32Binding({
      foregroundSequence: [2000n],
      windowPids: { '2000': 9999 },
      validWindows: new Set(['2000']),
      imagePaths: { 9999: 'C:\\Windows\\notepad.exe' },
    });
    const backend = createWindowsNativeInsertionBackend(fake.binding, { sleep: async () => {} });

    const res = await backend.pasteVerified('1000', 4321);
    expect(res).toEqual({
      ok: false,
      outcome: 'target_changed',
      reason: 'target_window_closed',
      commandIssued: false,
      currentHwnd: '2000',
      currentPid: 9999,
      currentProcessName: 'notepad',
    });
    expect(fake.sendInputCalls).toHaveLength(0);
  });
});

describe('HybridWindowsHelperTransport', () => {
  function createFakeReadyTransport(options?: {
    ready?: boolean;
    context?: Record<string, unknown> | null;
    sendError?: Error;
  }): WindowsReadyHelperTransport & {
    startMock: ReturnType<typeof vi.fn>;
    sendMock: ReturnType<typeof vi.fn>;
    stopMock: ReturnType<typeof vi.fn>;
  } {
    let ready = options?.ready ?? false;
    const startMock = vi.fn(async () => {
      ready = true;
    });
    const sendMock = vi.fn(async (payload: { id: number }) => {
      if (options?.sendError) throw options.sendError;
      return { id: payload.id, ok: true, context: options?.context ?? null };
    });
    const stopMock = vi.fn(() => {
      ready = false;
    });
    return {
      get isAlive() {
        return ready;
      },
      get isReady() {
        return ready;
      },
      start: startMock,
      send: sendMock,
      stop: stopMock,
      startMock,
      sendMock,
      stopMock,
    };
  }

  it('serves paste-verified and restore-focus natively without touching PowerShell transports', async () => {
    const nativeBackend = {
      captureTarget: vi.fn(() => ({
        ok: true,
        target: { processName: 'Code', pid: 10, hwnd: '100' },
        frame: { x: 0, y: 0, width: 800, height: 600 },
      })),
      restoreFocus: vi.fn(async () => ({
        ok: true,
        reason: 'already_focused',
        currentHwnd: '100',
        currentPid: 10,
      })),
      pasteVerified: vi.fn(async () => ({
        ok: true,
        outcome: 'command_issued',
        reason: 'send_input_ok',
        commandIssued: true,
        currentHwnd: '100',
        currentPid: 10,
        currentProcessName: 'Code',
      })),
    };
    const uia = createFakeReadyTransport({ ready: false });
    const fallback = createFakeTransport(async () => ({ ok: false }));
    const transport = new HybridWindowsHelperTransport({
      nativeBackend,
      uiaTransport: uia,
      fallbackTransport: fallback,
    });
    const client = new WindowsTextInsertionClient(transport);

    const paste = await client.pasteVerified({ processName: 'Code', bundleId: 'Code', pid: 10, hwnd: '100' });
    const restore = await client.restoreFocus({ processName: 'Code', bundleId: 'Code', pid: 10, hwnd: '100' });

    expect(paste.ok).toBe(true);
    expect(restore.ok).toBe(true);
    expect(uia.startMock).not.toHaveBeenCalled();
    expect(uia.sendMock).not.toHaveBeenCalled();
    expect(fallback.sendMock).not.toHaveBeenCalled();
  });

  it('returns native target immediately when UIA helper is cold and enriches context once warm', async () => {
    const nativeBackend = {
      captureTarget: vi.fn(() => ({
        ok: true,
        target: { processName: 'Code', pid: 10, hwnd: '100' },
        frame: { x: 10, y: 20, width: 800, height: 600 },
      })),
      restoreFocus: vi.fn(async () => ({ ok: true })),
      pasteVerified: vi.fn(async () => ({ ok: true, outcome: 'command_issued', commandIssued: true })),
    };
    const uia = createFakeReadyTransport({
      ready: false,
      context: {
        selectionBefore: 'hello ',
        selectedText: 'world',
        selectionAfter: '!',
        focusedRole: 'ControlType.Document',
        contextSource: 'uia-text-pattern',
      },
    });
    const transport = new HybridWindowsHelperTransport({
      nativeBackend,
      uiaTransport: uia,
      fallbackTransport: createFakeTransport(async () => ({ ok: false })),
    });
    const client = new WindowsTextInsertionClient(transport);

    const coldCapture = await client.captureTarget({ withFocusedFrame: true });
    expect(coldCapture).toEqual({
      target: { processName: 'Code', bundleId: 'Code', pid: 10, hwnd: '100' },
      frame: { x: 10, y: 20, width: 800, height: 600 },
      context: null,
    });
    expect(uia.startMock).toHaveBeenCalledTimes(1);
    expect(uia.sendMock).not.toHaveBeenCalled();

    const warmCapture = await client.captureTarget({ withFocusedFrame: true });
    expect(warmCapture?.context).toEqual({
      selectionBefore: 'hello ',
      selectedText: 'world',
      selectionAfter: '!',
      focusedRole: 'ControlType.Document',
      contextSource: 'uia-text-pattern',
    });
    expect(uia.sendMock).toHaveBeenCalledTimes(1);
  });

  it('keeps native target and frame when warm UIA helper fails or times out', async () => {
    const nativeBackend = {
      captureTarget: vi.fn(() => ({
        ok: true,
        target: { processName: 'notepad', pid: 22, hwnd: '222' },
        frame: { x: 0, y: 0, width: 640, height: 480 },
      })),
      restoreFocus: vi.fn(async () => ({ ok: true })),
      pasteVerified: vi.fn(async () => ({ ok: true, outcome: 'command_issued', commandIssued: true })),
    };
    const uia = createFakeReadyTransport({ ready: true, sendError: new Error('uia timed out') });
    const transport = new HybridWindowsHelperTransport({
      nativeBackend,
      uiaTransport: uia,
      fallbackTransport: createFakeTransport(async () => ({ ok: false })),
    });
    const client = new WindowsTextInsertionClient(transport);

    const captured = await client.captureTarget({ withFocusedFrame: true });
    expect(captured).toEqual({
      target: { processName: 'notepad', bundleId: 'notepad', pid: 22, hwnd: '222' },
      frame: { x: 0, y: 0, width: 640, height: 480 },
      context: null,
    });
  });

  it('delegates to PowerShell fallback when native koffi backend is unavailable', async () => {
    const fallback = createFakeTransport(async () => ({
      id: 1,
      ok: true,
      outcome: 'command_issued',
      commandIssued: true,
      currentProcessName: 'notepad',
    }));
    const transport = new HybridWindowsHelperTransport({
      nativeBackend: null,
      uiaTransport: createFakeReadyTransport(),
      fallbackTransport: fallback,
    });
    const client = new WindowsTextInsertionClient(transport);

    const res = await client.pasteVerified({ processName: 'notepad', bundleId: 'notepad', pid: 1, hwnd: '2' });
    expect(res.ok).toBe(true);
    expect(fallback.sendMock).toHaveBeenCalledTimes(1);
  });

  if (process.platform === 'win32') {
    it('captures live Windows foreground metadata via real koffi without spawning PowerShell', () => {
      const binding = createRequire(import.meta.url)('koffi') as WindowsInsertionKoffiBinding;
      const backend = createWindowsNativeInsertionBackend(binding);
      const result = backend.captureTarget(true);
      expect(typeof result.ok).toBe('boolean');
      if (result.ok) {
        expect(result.target?.hwnd).toBeTruthy();
        expect(typeof result.target?.pid).toBe('number');
      }
    });
  }
});

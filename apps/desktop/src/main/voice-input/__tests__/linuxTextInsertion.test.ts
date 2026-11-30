/**
 * Production entry: LinuxTextInsertionClient, executeLinuxX11GuardedInsertion,
 * normalizeLinuxFocusedFrame, and resolveLinuxTextInsertionHelperPath in
 * main/voice-input/linuxTextInsertion.ts.
 *
 * Basis: Linux X11 global voice input parity — verifies X11 active window/PID
 * capture, DIP frame conversion, zero-clipboard UTF-8 insertion, fail-closed
 * refusal for password fields / unverified AT-SPI2 focus / focus drift / held
 * modifiers, and non-replaying failure handling on insert-verified.
 *
 * Gap: Linux previously had no verified text insertion client and fell back to
 * clipboard mutation + xdotool.
 *
 * Minimal failing input: insert-verified returning password_field / unverified_focus
 * / target_changed / modifiers_held, or helper exiting mid-insert.
 *
 * Tier: unit (< 100ms, injected transport, zero Python/X11 spawn).
 */
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Rectangle } from 'electron';

import {
  LinuxTextInsertionClient,
  executeLinuxX11GuardedInsertion,
  normalizeLinuxFocusedFrame,
  resolveLinuxTextInsertionHelperPath,
  type LinuxX11HelperTransport,
} from '../linuxTextInsertion.js';

function createFakeTransport(
  handler: (payload: unknown, timeoutMs: number) => Promise<Record<string, unknown>>,
  options?: { aliveAfterError?: boolean },
): LinuxX11HelperTransport & { sendMock: ReturnType<typeof vi.fn>; stopMock: ReturnType<typeof vi.fn> } {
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

describe('resolveLinuxTextInsertionHelperPath', () => {
  it('resolves unpackaged native helper and packaged resource helper paths', () => {
    expect(
      resolveLinuxTextInsertionHelperPath({ isPackaged: false, appPath: '/app' }),
    ).toBe(path.join('/app', 'native', 'voice-input', 'linux-x11-text-insertion.py'));
    expect(
      resolveLinuxTextInsertionHelperPath({ isPackaged: true, resourcesPath: '/opt/cindy/resources' }),
    ).toBe(path.join('/opt/cindy/resources', 'tools', 'voice-input', 'linux-x11-text-insertion.py'));
  });
});

describe('normalizeLinuxFocusedFrame', () => {
  it('converts X11 physical pixels into DIP and rejects degenerate frames', () => {
    const dip = normalizeLinuxFocusedFrame(
      { x: 1920, y: 200, width: 1600, height: 1000 },
      (rect: Rectangle) => ({
        x: Math.round(rect.x / 2),
        y: Math.round(rect.y / 2),
        width: Math.round(rect.width / 2),
        height: Math.round(rect.height / 2),
      }),
    );
    expect(dip).toEqual({ x: 960, y: 100, width: 800, height: 500 });
    expect(normalizeLinuxFocusedFrame({ x: 0, y: 0, width: 0, height: 500 })).toBeNull();
  });
});

describe('LinuxTextInsertionClient', () => {
  it('captures active X11 target, AT-SPI2 summary, and DIP window frame', async () => {
    const transport = createFakeTransport(async () => ({
      id: 1,
      ok: true,
      target: { processName: 'code', pid: 4321, xid: '41943045' },
      a11y: { verified: true, isPassword: false, roleName: 'text' },
      frame: { x: 1920, y: 0, width: 1200, height: 900 },
    }));
    const client = new LinuxTextInsertionClient(transport);
    const captured = await client.captureTarget({
      withFocusedFrame: true,
      physicalToDip: (rect) => ({ ...rect, x: rect.x / 2, width: rect.width / 2 }),
    });
    expect(captured).toEqual({
      target: { processName: 'code', bundleId: 'code', pid: 4321, xid: '41943045' },
      a11y: { verified: true, isPassword: false, roleName: 'text', reason: undefined },
      frame: { x: 960, y: 0, width: 600, height: 900 },
    });
  });

  it('retries capture after helper exit, but never replays an ambiguous insert-verified', async () => {
    let calls = 0;
    const transport = createFakeTransport(async () => {
      calls += 1;
      if (calls === 1) throw new Error('helper exited');
      return { id: 2, ok: false, reason: 'no_active_window' };
    }, { aliveAfterError: false });

    const client = new LinuxTextInsertionClient(transport);
    await expect(
      client.insertVerified({ processName: 'gedit', bundleId: 'gedit', pid: 100, xid: '12345' }, 'hello'),
    ).rejects.toThrow('helper exited');
    expect(calls).toBe(1);

    const captured = await client.captureTarget();
    expect(calls).toBe(2);
    expect(captured).toBeNull();
  });

  it('restores focus only when target XID or PID is present', async () => {
    const transport = createFakeTransport(async () => ({
      id: 1,
      ok: true,
      currentXid: '12345',
      currentPid: 100,
    }));
    const client = new LinuxTextInsertionClient(transport);
    expect(await client.restoreFocus(null)).toEqual({ ok: false, reason: 'missing_target' });
    expect(transport.sendMock).not.toHaveBeenCalled();

    const restored = await client.restoreFocus({
      processName: 'gedit',
      bundleId: 'gedit',
      pid: 100,
      xid: '12345',
    });
    expect(restored).toEqual({ ok: true, reason: undefined, currentXid: '12345', currentPid: 100 });
  });
});

describe('executeLinuxX11GuardedInsertion', () => {
  const target = { processName: 'code', bundleId: 'code', pid: 123, xid: '41943045' };

  it('inserts verified UTF-8 text without touching clipboard', async () => {
    const insertVerified = vi.fn(async () => ({
      ok: true,
      outcome: 'inserted' as const,
      currentProcessName: 'code',
    }));
    const result = await executeLinuxX11GuardedInsertion({
      text: 'Hello 世界!',
      target,
      client: { insertVerified },
    });
    expect(result).toEqual({ ok: true, currentProcessName: 'code' });
    expect(insertVerified).toHaveBeenCalledWith(target, 'Hello 世界!');
  });

  it.each([
    {
      label: 'password field focused',
      outcome: 'password_field' as const,
      reason: 'password_field_focused',
      expectedCode: 'unavailable' as const,
    },
    {
      label: 'AT-SPI2 focus unverified (fail closed)',
      outcome: 'unverified_focus' as const,
      reason: 'atspi_bus_unavailable',
      expectedCode: 'unavailable' as const,
    },
    {
      label: 'active window drifted before insertion',
      outcome: 'target_changed' as const,
      reason: 'active_window_changed',
      expectedCode: 'unavailable' as const,
    },
    {
      label: 'physical modifiers held down',
      outcome: 'modifiers_held' as const,
      reason: 'physical_modifiers_held',
      expectedCode: 'unavailable' as const,
    },
    {
      label: 'X11 helper internal failure',
      outcome: 'failed' as const,
      reason: 'x11_error',
      expectedCode: 'failed' as const,
    },
  ])('fails closed when $label', async ({ outcome, reason, expectedCode }) => {
    const result = await executeLinuxX11GuardedInsertion({
      text: 'secret-free text',
      target,
      client: {
        insertVerified: vi.fn(async () => ({ ok: false, outcome, reason })),
      },
    });
    expect(result).toMatchObject({ ok: false, code: expectedCode, detail: reason });
  });

  it('fails closed without invoking helper when target is missing', async () => {
    const insertVerified = vi.fn();
    const result = await executeLinuxX11GuardedInsertion({
      text: 'hello',
      target: null,
      client: { insertVerified },
    });
    expect(result).toMatchObject({ ok: false, code: 'unavailable', detail: 'missing_target' });
    expect(insertVerified).not.toHaveBeenCalled();
  });
});

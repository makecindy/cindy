/**
 * Production entry: resolveGnomeDisplayScript, parseGnomeModeEntries,
 * readGnomeDisplayModes, setGnomeDisplayMode, and waitForGnomeDisplay in
 * main/remote-desktop/gnomeDesktop.ts.
 *
 * Basis: GNOME Wayland remote desktop parity — exposes Mutter DisplayConfig
 * modes with deterministic numeric IDs, guards mode writes against forged IDs
 * and expired leases, and waits for geometry settle after resolution switches.
 *
 * Gap: GNOME Wayland previously only listed monitors via gnome.c and had no
 * display mode enumeration, switching, or post-switch settle polling.
 *
 * Minimal failing input: readGnomeDisplayModes('gnome:eDP-1') and
 * setGnomeDisplayMode('gnome:eDP-1', modeId, beforeChange).
 *
 * Tier: unit (< 100ms, mocked execFile, zero D-Bus/Mutter spawn).
 */
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:util', () => ({ promisify: () => h.exec }));
vi.mock('../linuxCapture', () => ({
  resolveLinuxCaptureBinary: async () => '/fake/cindy-linux-desktop-capture',
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app' },
}));

import {
  parseGnomeModeEntries,
  readGnomeDisplayModes,
  resolveGnomeDisplayScript,
  setGnomeDisplayMode,
  waitForGnomeDisplay,
} from '../gnomeDesktop';

const sampleModesJson = JSON.stringify([
  { modeId: '2560x1600@60.000', width: 1280, height: 800, refreshRate: 60, current: true, native: true },
  { modeId: '1920x1200@60.000', width: 1920, height: 1200, refreshRate: 60, current: false, native: false },
]);

beforeEach(() => {
  h.exec.mockReset();
});

describe('GNOME Wayland DisplayConfig modes', () => {
  it('resolves unpackaged and packaged helper script paths', () => {
    expect(resolveGnomeDisplayScript({ isPackaged: false, appPath: '/app' })).toBe(
      path.join('/app', 'native', 'remote-desktop', 'linux-gnome-display.py'),
    );
    expect(resolveGnomeDisplayScript({ isPackaged: true, resourcesPath: '/opt/cindy/resources' })).toBe(
      path.join('/opt/cindy/resources', 'tools', 'remote-desktop', 'linux-gnome-display.py'),
    );
  });

  it('parses Mutter modes with stable numeric IDs and rejects invalid payloads', () => {
    const entries = parseGnomeModeEntries('eDP-1', sampleModesJson);
    expect(entries).toHaveLength(2);
    expect(entries.every((entry) => /^\d{1,10}$/.test(entry.id))).toBe(true);
    expect(entries.map(({ width, height, current, native }) => ({ width, height, current, native }))).toEqual([
      { width: 1280, height: 800, current: true, native: true },
      { width: 1920, height: 1200, current: false, native: false },
    ]);
    // Order-independent deterministic IDs for the same connector + Mutter modeId.
    const reversed = parseGnomeModeEntries(
      'eDP-1',
      JSON.stringify(JSON.parse(sampleModesJson).reverse()),
    );
    expect(reversed[0].id).toBe(entries[1].id);
    expect(() => parseGnomeModeEntries('eDP-1', '{"bad":true}')).toThrow('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  });

  it('reads modes for a validated gnome:<connector> and refuses invalid display IDs', async () => {
    await expect(readGnomeDisplayModes('hyprland:eDP-1')).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
    expect(h.exec).not.toHaveBeenCalled();

    h.exec.mockResolvedValueOnce({ stdout: sampleModesJson });
    const modes = await readGnomeDisplayModes('gnome:eDP-1');
    expect(modes).toHaveLength(2);
    expect(h.exec).toHaveBeenCalledWith(
      '/usr/bin/python3',
      ['-I', '-u', path.join('/app', 'native', 'remote-desktop', 'linux-gnome-display.py'), '--modes', 'eDP-1'],
      expect.objectContaining({ timeout: 3000 }),
    );
  });

  it('refuses forged mode IDs before beforeChange and checks lease expiry before applying', async () => {
    h.exec.mockResolvedValueOnce({ stdout: sampleModesJson });
    const beforeChange = vi.fn();
    await expect(setGnomeDisplayMode('gnome:eDP-1', '99999999', beforeChange)).rejects.toThrow(
      'DESKTOP_DISPLAY_MODE_MISSING',
    );
    expect(beforeChange).not.toHaveBeenCalled();
    expect(h.exec).toHaveBeenCalledTimes(1);

    const target = parseGnomeModeEntries('eDP-1', sampleModesJson)[1];
    h.exec.mockResolvedValueOnce({ stdout: sampleModesJson });
    await expect(
      setGnomeDisplayMode('gnome:eDP-1', target.id, () => {
        throw new Error('DESKTOP_LEASE_EXPIRED');
      }),
    ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
    expect(h.exec).toHaveBeenCalledTimes(2);

    h.exec
      .mockResolvedValueOnce({ stdout: sampleModesJson })
      .mockResolvedValueOnce({ stdout: 'ok\n' });
    await setGnomeDisplayMode('gnome:eDP-1', target.id, () => {});
    expect(h.exec).toHaveBeenLastCalledWith(
      '/usr/bin/python3',
      [
        '-I',
        '-u',
        path.join('/app', 'native', 'remote-desktop', 'linux-gnome-display.py'),
        '--set-mode',
        'eDP-1',
        '1920x1200@60.000',
      ],
      expect.objectContaining({ timeout: 5000 }),
    );
  });

  it('polls GNOME monitor geometry until the requested size settles', async () => {
    vi.useFakeTimers();
    try {
      h.exec
        .mockResolvedValueOnce({
          stdout: JSON.stringify([
            { id: 'eDP-1', name: 'Built-in', x: 0, y: 0, width: 1280, height: 800, scale: 2, primary: true },
          ]),
        })
        .mockResolvedValueOnce({
          stdout: JSON.stringify([
            { id: 'eDP-1', name: 'Built-in', x: 0, y: 0, width: 1920, height: 1200, scale: 1, primary: true },
          ]),
        });
      const waiting = waitForGnomeDisplay('gnome:eDP-1', { width: 1920, height: 1200 }, () => {});
      await vi.advanceTimersByTimeAsync(100);
      await expect(waiting).resolves.toBeUndefined();
      expect(h.exec).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Production entry: setGnomeDisplayMode temporary switch + restore round-trip.
  // Basis: switching from a 2x scaled mode (2560x1600@2x) to a 1x-only mode (1920x1200@1x)
  // and restoring back to 2560x1600 must pass the saved original scale & monitor positions
  // so Mutter restores 2x scaling and original staggered coordinates instead of staying at 1x.
  // Gap: setGnomeDisplayMode previously discarded original scale and monitor positions.
  // Minimal failing input: temporary switch 2560x1600@2x -> 1920x1200@1x, then restore 2560x1600.
  // Tier: unit (< 100ms, mocked execFile, zero D-Bus/Mutter spawn).
  it('saves original scale and layout on first temporary switch and passes --restore-layout on restore', async () => {
    const initialModes = JSON.stringify([
      {
        modeId: '2560x1600@60.000',
        width: 1280,
        height: 800,
        refreshRate: 60,
        current: true,
        native: true,
        scale: 2,
        layout: [
          { connector: 'eDP-1', x: 0, y: 0, scale: 2 },
          { connector: 'HDMI-1', x: 1280, y: 500, scale: 2 },
        ],
      },
      { modeId: '1920x1200@60.000', width: 1920, height: 1200, refreshRate: 60, current: false, native: false },
      { modeId: '1280x800@60.000', width: 1280, height: 800, refreshRate: 60, current: false, native: false },
    ]);
    const afterFirstSwitchModes = JSON.stringify([
      { modeId: '2560x1600@60.000', width: 2560, height: 1600, refreshRate: 60, current: false, native: true },
      {
        modeId: '1920x1200@60.000',
        width: 1920,
        height: 1200,
        refreshRate: 60,
        current: true,
        native: false,
        scale: 1,
        layout: [
          { connector: 'eDP-1', x: 0, y: 0, scale: 1 },
          { connector: 'HDMI-1', x: 1920, y: 500, scale: 2 },
        ],
      },
      { modeId: '1280x800@60.000', width: 1280, height: 800, refreshRate: 60, current: false, native: false },
    ]);
    const parsed = parseGnomeModeEntries('eDP-1', initialModes);
    const [orig, mid, third] = parsed;

    // 1st temporary switch: orig -> mid (captures orig's scale=2 and layout)
    h.exec.mockResolvedValueOnce({ stdout: initialModes }).mockResolvedValueOnce({ stdout: 'ok\n' });
    await setGnomeDisplayMode('gnome:eDP-1', mid.id, () => {}, { temporary: true });
    // 2nd temporary switch: mid -> third (must NOT overwrite orig's saved layout)
    h.exec.mockResolvedValueOnce({ stdout: afterFirstSwitchModes }).mockResolvedValueOnce({ stdout: 'ok\n' });
    await setGnomeDisplayMode('gnome:eDP-1', third.id, () => {}, { temporary: true });
    // Restore: third -> orig (must pass --restore-layout with orig's scale=2 & positions)
    h.exec.mockResolvedValueOnce({ stdout: afterFirstSwitchModes }).mockResolvedValueOnce({ stdout: 'ok\n' });
    await setGnomeDisplayMode('gnome:eDP-1', orig.id, () => {}, { restoringOriginal: true });

    const lastArgs = h.exec.mock.calls.at(-1)?.[1] as string[];
    expect(lastArgs.slice(0, 6)).toEqual([
      '-I',
      '-u',
      path.join('/app', 'native', 'remote-desktop', 'linux-gnome-display.py'),
      '--set-mode',
      'eDP-1',
      '2560x1600@60.000',
    ]);
    expect(lastArgs[6]).toBe('--restore-layout');
    expect(JSON.parse(lastArgs[7])).toEqual({
      scale: 2,
      positions: {
        'eDP-1': [0, 0],
        'HDMI-1': [1280, 500],
      },
    });
  });
});

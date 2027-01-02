import './nodeHelperFixtures.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalVideoSink } from '../remoteDesktopService.js';
import { createDefaultPlatformAdapter } from '../platform/defaultAdapter.js';
import { KDE_PORTAL_APP_ID, parseKdeOutputs } from '../platform/linuxKde.js';
import { buildLinuxInputServeArgs, detectLinuxSessionKind, probeLinuxDisplays } from '../platform/linuxPlatform.js';

const output = (name: string, priority: number, x: number, width: number, height: number, scale = 1) => ({
  name, enabled: true, priority, scale, pos: { x, y: 0 }, size: { width, height },
});
const OUTPUTS = JSON.stringify({
  outputs: [
    output('DP-1', 2, 1920, 2880, 1620, 1.5),
    output('HDMI-A-1', 1, 3840, 1080, 1920),
    { ...output('DP-3', 0, 0, 1920, 1080), enabled: false },
  ],
});
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString('base64');

describe('KDE Plasma Wayland host', () => {
  let root = '';
  let env: NodeJS.ProcessEnv;
  let approval = '';
  let log = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-kde-daemon-'));
    approval = path.join(root, 'kde-approval');
    log = path.join(root, 'args.log');
    const script = (name: string, body: string) =>
      fs.writeFile(path.join(root, name), `#!${process.execPath}\n${body}`, { mode: 0o755 });
    await script('kscreen-doctor', `process.stdout.write(${JSON.stringify(OUTPUTS)});`);
    await script('input', '');
    await script('capture', `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[0] === '--approve-portal') {
  const answered = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(path.join(root, 'answer'))})) return;
    clearInterval(answered);
    if (process.env.KDE_DENY) process.exit(1);
    fs.writeFileSync(args[2], 'token');
  }, 5);
} else if (args[0] === 'video') {
  process.stdin.once('data', () => {
    if (process.env.KDE_EXIT === '3') process.exit(3);
    process.stdout.write(${JSON.stringify(JPEG)} + '\\n');
    setTimeout(() => process.exit(Number(process.env.KDE_EXIT)), 30);
  });
}
`);
    env = {
      PATH: root,
      HOME: root,
      WAYLAND_DISPLAY: 'wayland-0',
      XDG_CURRENT_DESKTOP: 'KDE',
    };
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const adapter = (extra: NodeJS.ProcessEnv = {}) =>
    createDefaultPlatformAdapter({
      platform: 'linux',
      env: { ...env, ...extra },
      stateDir: root,
      inputBinaryPath: path.join(root, 'input'),
      linuxGnomeCaptureBinaryPath: path.join(root, 'capture'),
    });
  const lease = { lease: 'lease-1', display: { id: 'kde:DP-1', name: 'DP-1', width: 1920, height: 1080 }, controlling: true };
  const calls = async () => (await fs.readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);

  it('lists enabled outputs in priority order and shifts the layout to the origin', async () => {
    expect(parseKdeOutputs(OUTPUTS)).toEqual([
      { name: 'HDMI-A-1', x: 1920, y: 0, width: 1080, height: 1920 },
      { name: 'DP-1', x: 0, y: 0, width: 1920, height: 1080 },
    ]);
    expect(detectLinuxSessionKind(env)).toBe('kde-wayland');
    const displays = await probeLinuxDisplays(env, approval);
    expect(displays.map((display) => display.id)).toEqual(['kde:HDMI-A-1', 'kde:DP-1']);
    expect(buildLinuxInputServeArgs(displays[0])).toEqual(['--portal', KDE_PORTAL_APP_ID, approval, '1920,0']);
  });

  it('reports ready only when the portal check passes and installs its desktop entry once', async () => {
    const host = adapter();
    await expect(host.canCapture!()).resolves.toBe(true);
    await expect(host.canControl()).resolves.toBe(true);
    await expect(host.canControl()).resolves.toBe(true);
    expect(await calls()).toEqual([['--check-portal', KDE_PORTAL_APP_ID]]);
    await expect(
      fs.readFile(path.join(root, '.local/share/applications', `${KDE_PORTAL_APP_ID}.desktop`), 'utf8'),
    ).resolves.toContain('NoDisplay=true');
  });

  it.each([
    ['approval', {}, false],
    ['denial', { KDE_DENY: '1' }, true],
  ] as const)('asks once and ends the waiting lease after %s', async (_name, extra, userStopped) => {
    const host = adapter(extra);
    const stopLease = vi.fn();
    await expect(host.resolveVideoSource!(lease, undefined, { stopLease })).rejects.toThrow('DESKTOP_CAPTURE_PENDING');
    await expect(host.resolveVideoSource!(lease, undefined, { stopLease })).rejects.toThrow('DESKTOP_CAPTURE_PENDING');
    await fs.writeFile(path.join(root, 'answer'), '');
    await vi.waitFor(() => expect(stopLease).toHaveBeenCalledExactlyOnceWith(userStopped));
    expect(await calls()).toEqual([['--approve-portal', KDE_PORTAL_APP_ID, approval, '0,0']]);
    if (!userStopped) {
      await expect(host.resolveVideoSource!(lease, undefined, { stopLease })).resolves.toEqual({ kind: 'external' });
    }
  });

  it.each([
    ['6', true],
    ['3', true],
    ['1', false],
  ])('ends the lease when a capture helper exits with code %s', async (code, userStopped) => {
    await fs.writeFile(approval, 'token');
    const host = adapter({ KDE_EXIT: code });
    const stopLease = vi.fn();
    const context = { cursorOverlay: true, stopLease };
    await host.resolveVideoSource!(lease, undefined, context);
    const pushJpegFrame = vi.fn(() => true);
    const sink = { pushJpegFrame, pushH264Frame: vi.fn(), updateCursor: vi.fn(() => true) } as ExternalVideoSink;
    host.startVideoPump!(lease, sink, undefined, context);
    await vi.waitFor(() => expect(stopLease).toHaveBeenCalledWith(userStopped));
    host.stopVideoPump!();
    expect(pushJpegFrame.mock.calls.length > 0).toBe(code !== '3');
    expect((await calls())[0]).toEqual(['video', '1', '70', 'portal', KDE_PORTAL_APP_ID, approval, '0,0']);
  });
});

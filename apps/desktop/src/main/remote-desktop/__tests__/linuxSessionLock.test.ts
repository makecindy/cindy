import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('node:util', () => ({ promisify: () => h.exec }));
import {
  isLinuxDesktopUnlocked,
  isLogindSessionUnlocked,
  resolveLinuxGraphicalSession,
} from '../linuxSessionLock';
beforeEach(() => h.exec.mockReset());
afterEach(() => vi.unstubAllGlobals());
it.each([
  [[{ solitaryBlockedBy: [] }], true],
  [[{ solitaryBlockedBy: ['LOCK'] }], false],
  [[{ solitaryBlockedBy: [] }, { solitaryBlockedBy: ['LOCK'] }], false],
  [[{ solitaryBlockedBy: ['WORKSPACE'] }], false],
  [[{}], false],
  [[{ solitaryBlockedBy: [1] }], false],
  [[], false],
  [null, false],
])('uses actual compositor lock evidence: %j', async (monitors, expected) => {
  h.exec.mockResolvedValue({ stdout: JSON.stringify(monitors) });
  expect(await isLinuxDesktopUnlocked()).toBe(expected);
  expect(h.exec).toHaveBeenCalledWith('/usr/bin/hyprctl', ['-j', 'monitors'], expect.any(Object));
});
it('refuses unreadable or malformed compositor state', async () => {
  h.exec.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ stdout: 'bad json' });
  expect(await isLinuxDesktopUnlocked()).toBe(false);
  expect(await isLinuxDesktopUnlocked()).toBe(false);
});

// Production entry: isLogindSessionUnlocked gates X11 and GNOME remote clipboard
// on local desktop sessions with systemd-logind, failing closed when locked,
// switched away on a physical seat, owned by another user, or malformed.
it.each([
  ['unlocked seated session', 'User=1000\nSeat=seat0\nActive=yes\nLockedHint=no\n', true],
  ['unlocked seatless session', 'User=1000\nSeat=\nActive=no\nLockedHint=no\n', true],
  ['locked session', 'User=1000\nSeat=seat0\nActive=yes\nLockedHint=yes\n', false],
  ['inactive seated VT locker', 'User=1000\nSeat=seat0\nActive=no\nLockedHint=no\n', false],
  ['wrong user session', 'User=1001\nSeat=seat0\nActive=yes\nLockedHint=no\n', false],
  ['missing LockedHint', 'User=1000\nSeat=seat0\nActive=yes\n', false],
])('checks logind session lock state: %s', async (_name, stdout, expected) => {
  vi.stubGlobal('process', { ...process, getuid: () => 1000 });
  h.exec.mockResolvedValue({ stdout });
  expect(await isLogindSessionUnlocked({ XDG_SESSION_ID: '2' })).toBe(expected);
  expect(h.exec).toHaveBeenCalledWith(
    '/usr/bin/loginctl',
    ['show-session', '2', '-p', 'User', '-p', 'Seat', '-p', 'Active', '-p', 'LockedHint'],
    expect.any(Object),
  );
});

it('rejects missing, malformed or failing logind session probes without leaking', async () => {
  expect(await isLogindSessionUnlocked({})).toBe(false);
  expect(await isLogindSessionUnlocked({ XDG_SESSION_ID: '--bad' })).toBe(false);
  expect(h.exec).not.toHaveBeenCalled();
  h.exec.mockRejectedValueOnce(new Error('loginctl failed'));
  expect(await isLogindSessionUnlocked({ XDG_SESSION_ID: '2' })).toBe(false);
});

it.each([
  [':0', 'yes', 'no', { kind: 'session', id: '2' }],
  [':143', 'yes', 'no', { kind: 'none' }],
  [':0', 'no', 'no', { kind: 'unavailable' }],
  [':0', 'yes', 'yes', { kind: 'none' }],
])(
  'discovers only the matching local GNOME X11 session: %s %s %s',
  async (display, active, remote, expected) => {
    vi.stubGlobal('process', { ...process, getuid: () => 1000 });
    h.exec
      .mockResolvedValueOnce({ stdout: 'Display=2\nSessions=2 4\n' })
      .mockResolvedValueOnce({
        stdout: `User=1000\nType=x11\nActive=${active}\nRemote=${remote}\nDisplay=\n`,
      })
      .mockResolvedValueOnce({ stdout: 'User=1000\nType=tty\nRemote=no\n' })
      .mockResolvedValueOnce({ stdout: 'DISPLAY=:0\nXDG_SESSION_TYPE=x11\n' });
    expect(await resolveLinuxGraphicalSession({ DISPLAY: display })).toEqual(expected);
  },
);

it('refuses an ambiguous display when logind cannot bind it to one session', async () => {
  vi.stubGlobal('process', { ...process, getuid: () => 1000 });
  h.exec
    .mockResolvedValueOnce({ stdout: 'Display=2\nSessions=2 4\n' })
    .mockResolvedValue({ stdout: 'User=1000\nType=x11\nActive=yes\nRemote=no\nDisplay=:0\n' });
  expect(await resolveLinuxGraphicalSession({ DISPLAY: ':0' })).toEqual({ kind: 'unavailable' });
});

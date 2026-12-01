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

// Regression: a headless XFCE/Xvfb desktop started by xvfb-run has no logind
// session, so `loginctl show-user` fails. Treating that as "unknown" made the
// X11 clipboard refuse every transfer while still advertising sync.
it.each([
  ['no logind session for this user', '    7 1001 other seat0 tty3 active no -\n', { kind: 'none' }],
  ['no sessions at all', '', { kind: 'none' }],
  ['a session exists but show-user failed', '    2 1000 me seat0 tty2 active no -\n', { kind: 'unavailable' }],
])('classifies a failed show-user when there is %s', async (_name, listing, expected) => {
  vi.stubGlobal('process', { ...process, getuid: () => 1000 });
  h.exec
    .mockRejectedValueOnce(new Error('User ID 1000 is not logged in or lingering'))
    .mockResolvedValueOnce({ stdout: listing });
  expect(await resolveLinuxGraphicalSession({ DISPLAY: ':99.0' })).toEqual(expected);
  expect(h.exec).toHaveBeenLastCalledWith(
    expect.stringMatching(/loginctl$/),
    ['list-sessions', '--no-legend'],
    expect.any(Object),
  );
});

it('treats a system without loginctl as having no login session, but not other failures', async () => {
  vi.stubGlobal('process', { ...process, getuid: () => 1000 });
  h.exec.mockRejectedValueOnce(Object.assign(new Error('spawn loginctl ENOENT'), { code: 'ENOENT' }));
  expect(await resolveLinuxGraphicalSession({ DISPLAY: ':99' })).toEqual({ kind: 'none' });
  h.exec.mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error('timeout'));
  expect(await resolveLinuxGraphicalSession({ DISPLAY: ':99' })).toEqual({ kind: 'unavailable' });
});

// GNOME Wayland sets both WAYLAND_DISPLAY and XWayland DISPLAY; discovery must bind
// only to the active local Type=wayland logind session verified against systemd user env.
it.each([
  ['wayland-0', 'yes', 'no', 'wayland', { kind: 'session', id: '2' }],
  ['wayland-1', 'yes', 'no', 'wayland', { kind: 'none' }],
  ['wayland-0', 'no', 'no', 'wayland', { kind: 'unavailable' }],
  ['wayland-0', 'yes', 'yes', 'wayland', { kind: 'none' }],
  ['wayland-0', 'yes', 'no', 'x11', { kind: 'unavailable' }],
])(
  'discovers only the matching local GNOME Wayland session: %s active=%s remote=%s envType=%s',
  async (waylandDisplay, active, remote, envType, expected) => {
    vi.stubGlobal('process', { ...process, getuid: () => 1000 });
    h.exec
      .mockResolvedValueOnce({ stdout: 'Display=2\nSessions=2 4\n' })
      .mockResolvedValueOnce({
        stdout: `User=1000\nType=wayland\nActive=${active}\nRemote=${remote}\nDisplay=\n`,
      })
      .mockResolvedValueOnce({ stdout: 'User=1000\nType=tty\nRemote=no\n' })
      .mockResolvedValueOnce({
        stdout: `WAYLAND_DISPLAY=wayland-0\nDISPLAY=:0\nXDG_SESSION_TYPE=${envType}\n`,
      });
    expect(
      await resolveLinuxGraphicalSession({ WAYLAND_DISPLAY: waylandDisplay, DISPLAY: ':0' }),
    ).toEqual(expected);
    expect(h.exec).toHaveBeenCalledWith(
      '/usr/bin/loginctl',
      ['show-user', '1000', '-p', 'Display', '-p', 'Sessions'],
      expect.any(Object),
    );
    if (remote === 'no') {
      expect(h.exec).toHaveBeenCalledWith(
        '/usr/bin/systemctl',
        ['--user', 'show-environment'],
        expect.any(Object),
      );
    }
  },
);

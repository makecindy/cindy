import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** Read compositor lock ownership, not logind's advisory LockedHint. Mirrors the
 * credential helper's session probe without requiring an unlock-capable locker. */
export async function isLinuxDesktopUnlocked(): Promise<boolean> {
  try {
    const { stdout } = await exec('/usr/bin/hyprctl', ['-j', 'monitors'], {
      timeout: 1000,
      maxBuffer: 128000,
    });
    const monitors: unknown = JSON.parse(stdout);
    if (!Array.isArray(monitors) || !monitors.length || monitors.length > 32) return false;
    const blockers = monitors.map((monitor) => monitor?.solitaryBlockedBy);
    return (
      blockers.every(
        (items) => Array.isArray(items) && items.every((item) => typeof item === 'string'),
      ) &&
      !blockers.some((items) => items.includes('LOCK')) &&
      blockers.some((items) => !items.includes('WORKSPACE'))
    );
  } catch {
    return false;
  }
}

/** Verify a systemd-logind graphical session is owned by this user and unlocked.
 * Seated sessions also require Active=yes to catch VT-switching lockers such as
 * light-locker. Fails closed on missing, invalid or unreadable session state. */
export async function isLogindSessionUnlocked(
  env: NodeJS.ProcessEnv = process.env,
  requireActive = false,
): Promise<boolean> {
  const session = env.XDG_SESSION_ID ?? '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(session)) return false;
  try {
    const { stdout } = await exec(
      '/usr/bin/loginctl',
      ['show-session', session, '-p', 'User', '-p', 'Seat', '-p', 'Active', '-p', 'LockedHint'],
      { timeout: 1000, maxBuffer: 4096 },
    );
    const props = new Map<string, string>();
    for (const line of stdout.split(/\r?\n/)) {
      const separator = line.indexOf('=');
      if (separator > 0) props.set(line.slice(0, separator), line.slice(separator + 1));
    }
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : null;
    if (uid !== null && props.get('User') !== uid) return false;
    if (props.get('LockedHint') !== 'no') return false;
    if ((requireActive || props.get('Seat')) && props.get('Active') !== 'yes') return false;
    return true;
  } catch {
    return false;
  }
}

const LOGINCTL = '/usr/bin/loginctl';

/** True only when logind positively has no session for this user, or the
 * system has no logind tooling at all (containers). Any other failure is
 * unknown and keeps callers failing closed. */
async function hasNoLogindSession(
  uid: number,
  error: unknown,
  opts: { timeout: number; maxBuffer: number },
): Promise<boolean> {
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return true;
  try {
    const { stdout } = await exec(LOGINCTL, ['list-sessions', '--no-legend'], opts);
    // Columns start with SESSION UID on every systemd version.
    return !stdout
      .split(/\r?\n/)
      .some((line) => line.trim().split(/\s+/)[1] === String(uid));
  } catch {
    return false;
  }
}

type GraphicalSession =
  { kind: 'session'; id: string } | { kind: 'none' } | { kind: 'unavailable' };

function properties(stdout: string): Map<string, string> {
  return new Map(
    stdout
      .trimEnd()
      .split(/\r?\n/)
      .flatMap((line) => {
        const separator = line.indexOf('=');
        return separator > 0 ? [[line.slice(0, separator), line.slice(separator + 1)]] : [];
      }),
  );
}

const sessionId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const x11Display = (value: string | undefined) => /^(:\d+)(?:\.\d+)?$/.exec(value ?? '')?.[1];

/** Resolve the local graphical session even when an autostart or updater lost
 * XDG_SESSION_ID. A definitely unrelated display is distinct from failed discovery. */
export async function resolveLinuxGraphicalSession(
  env: NodeJS.ProcessEnv = process.env,
): Promise<GraphicalSession> {
  if (env.XDG_SESSION_ID)
    return sessionId.test(env.XDG_SESSION_ID)
      ? { kind: 'session', id: env.XDG_SESSION_ID }
      : { kind: 'unavailable' };
  const wayland = env.WAYLAND_DISPLAY;
  const display = wayland || x11Display(env.DISPLAY);
  const uid = process.getuid?.();
  if (!display || uid === undefined) return { kind: 'unavailable' };

  const opts = { timeout: 1000, maxBuffer: 16_384 };
  try {
    let userOutput: string;
    try {
      userOutput = (
        await exec(LOGINCTL, ['show-user', String(uid), '-p', 'Display', '-p', 'Sessions'], opts)
      ).stdout;
    } catch (error) {
      // logind refuses show-user for a user with no login session (headless Xvfb
      // desktops, xvfb-run). That is "no session", as before discovery existed.
      return (await hasNoLogindSession(uid, error, opts)) ? { kind: 'none' } : { kind: 'unavailable' };
    }
    const user = properties(userOutput);
    const primary = user.get('Display');
    const sessions = user.get('Sessions')?.split(/\s+/).filter(Boolean);
    if (
      primary === undefined ||
      !sessions ||
      sessions.length > 32 ||
      new Set(sessions).size !== sessions.length ||
      !sessions.every((id) => sessionId.test(id))
    )
      return { kind: 'unavailable' };
    if (!sessions.length && !primary) return { kind: 'none' };
    if (primary && !sessions.includes(primary)) return { kind: 'unavailable' };

    const candidates = (
      await Promise.all(
        sessions.map(async (id) => ({
          id,
          props: properties(
            (
              await exec(
                LOGINCTL,
                [
                  'show-session',
                  id,
                  '-p',
                  'User',
                  '-p',
                  'Type',
                  '-p',
                  'Active',
                  '-p',
                  'Remote',
                  '-p',
                  'Display',
                ],
                opts,
              )
            ).stdout,
          ),
        })),
      )
    ).filter(({ props }) => {
      if (!props.has('User') || !props.has('Type') || !props.has('Remote'))
        throw new Error('Invalid logind session');
      return (
        props.get('User') === String(uid) &&
        props.get('Remote') === 'no' &&
        props.get('Type') === (wayland ? 'wayland' : 'x11')
      );
    });
    if (!candidates.length) return { kind: 'none' };
    // GDM + GNOME can leave logind's Display blank. The user's systemd
    // graphical environment can disambiguate only a single local session.
    let matches = wayland
      ? []
      : candidates.filter(({ props }) => x11Display(props.get('Display')) === display);
    if (
      !matches.length &&
      candidates.length === 1 &&
      candidates[0].id === primary &&
      (wayland || !candidates[0].props.get('Display'))
    ) {
      const { stdout } = await exec('/usr/bin/systemctl', ['--user', 'show-environment'], opts);
      const manager = properties(stdout);
      const reported = wayland
        ? manager.get('WAYLAND_DISPLAY')
        : x11Display(manager.get('DISPLAY'));
      if (!reported || manager.get('XDG_SESSION_TYPE') !== (wayland ? 'wayland' : 'x11'))
        return { kind: 'unavailable' };
      if (reported === display) matches = candidates;
      else return { kind: 'none' };
    }
    if (
      !matches.length &&
      !wayland &&
      candidates.every(({ props }) => x11Display(props.get('Display')))
    )
      return { kind: 'none' };
    if (
      matches.length !== 1 ||
      matches[0].id !== primary ||
      matches[0].props.get('Active') !== 'yes'
    )
      return { kind: 'unavailable' };
    return { kind: 'session', id: matches[0].id };
  } catch {
    return { kind: 'unavailable' };
  }
}

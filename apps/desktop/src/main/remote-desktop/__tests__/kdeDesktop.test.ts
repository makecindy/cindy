import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const posixModes = process.platform !== 'win32';
const h = vi.hoisted(() => ({
  exec: vi.fn(),
  spawn: vi.fn(),
  userData: '',
  appId: 'com.cindy.test',
  warn: vi.fn(),
  binary: vi.fn(),
}));
vi.mock('node:child_process', () => ({ execFile: vi.fn(), spawn: h.spawn }));
vi.mock('node:util', async (load) => ({
  ...(await load<typeof import('node:util')>()),
  promisify: () => h.exec,
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => h.userData } }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: h.warn, info: vi.fn() }) }));
vi.mock('../../linux-wayland-shortcuts/WaylandGlobalShortcutsService', () => ({
  resolveLinuxPortalAppId: () => h.appId,
}));
vi.mock('../gnomeDesktop', () => ({ resolveGnomeCaptureBinary: async () => '/capture' }));
vi.mock('../linuxInput', () => ({ resolveLinuxInputBinary: h.binary }));

const monitors = [
  { id: 'HDMI-A-1', name: 'Side', x: 2560, y: 0, width: 1920, height: 1080 },
  { id: 'DP-1', name: 'Main', x: 0, y: 0, width: 3840, height: 2160 },
];
const streams = [
  { node: 40, serial: '51', x: 0, y: 0, width: 2560, height: 1440 },
  { node: 41, serial: '52', x: 2560, y: 0, width: 1920, height: 1080 },
];

function helper(answer: (line: string) => string | number | null) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    lines: [] as string[],
    kill: vi.fn(),
    exit(code: number | null) {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.emit('exit', code);
    },
  });
  child.stdin.on('data', (data: Buffer) => {
    for (const line of data.toString().split('\n').filter(Boolean)) {
      child.lines.push(line);
      const reply = answer(line);
      if (typeof reply === 'number') child.exit(reply);
      else if (reply !== null) child.stdout.write(reply + '\n');
    }
  });
  child.stdin.on('end', () => child.exit(0));
  return child;
}
const approving = (token = 'token-1', at = streams) =>
  helper((line) => (line.startsWith('{') ? JSON.stringify({ token, streams: at }) : 'ok'));
const approvalFile = () => path.join(h.userData, 'remote-desktop', 'kde-portal.json');
const approve = (app = h.appId, token = 'token-1') => {
  fs.mkdirSync(path.dirname(approvalFile()), { recursive: true });
  fs.writeFileSync(approvalFile(), JSON.stringify({ app, token }));
};
let running: typeof import('../kdeDesktop') | null = null;
const startCindy = async () => {
  // reset-modules: portal session, approval cache and probe result only clear when the main process restarts
  vi.resetModules();
  running = await import('../kdeDesktop');
  return running;
};

beforeEach(() => {
  vi.stubGlobal('process', { ...process, platform: 'linux' });
  vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
  vi.stubEnv('XDG_CURRENT_DESKTOP', 'KDE');
  vi.stubEnv('HYPRLAND_INSTANCE_SIGNATURE', undefined);
  h.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-kde-'));
  h.spawn.mockReset();
  h.warn.mockReset();
  h.binary.mockReset().mockResolvedValue('/input');
  h.exec.mockReset().mockImplementation(async (_binary: string, args: string[]) => ({
    stdout: args[0] === '--portal-monitors' ? JSON.stringify(monitors) : 'ready\n',
  }));
});
afterEach(() => {
  running?.resetKdeSession();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(h.userData, { recursive: true, force: true });
});

describe('KDE session detection', () => {
  it('claims only Plasma Wayland and only when both helpers can serve it', async () => {
    const kde = await startCindy();
    expect(kde.isKdeWaylandSession()).toBe(true);
    for (const env of [
      { XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'KDE' },
      { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'GNOME' },
      { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE', HYPRLAND_INSTANCE_SIGNATURE: '1' },
    ])
      expect(kde.isKdeWaylandSession(env)).toBe(false);
    h.exec.mockRejectedValueOnce(new Error('no portal'));
    expect(await kde.readKdeDesktopSupport()).toBe(false);
    expect(kde.kdeDesktopReady()).toBe(false);
    expect(await kde.readKdeDesktopSupport()).toBe(true);
    expect(kde.kdeDesktopReady()).toBe(true);
    expect(h.exec).toHaveBeenCalledWith(
      '/input',
      ['--portal-check', 'com.cindy.test'],
      expect.anything(),
    );
  });

  it('lists monitors by position and refuses unknown displays', async () => {
    const kde = await startCindy();
    expect((await kde.kdeMonitors()).map(kde.kdeDisplay)).toEqual([
      { id: 'kde:DP-1', name: 'Main', width: 3840, height: 2160 },
      { id: 'kde:HDMI-A-1', name: 'Side', width: 1920, height: 1080 },
    ]);
    await expect(kde.kdeMonitor('kde:DP-9')).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
    await expect(kde.kdeMonitor('gnome:DP-1')).rejects.toThrow('DESKTOP_DISPLAY_MISSING');
  });
});

describe('KDE remote control approval', () => {
  it('asks once, keeps the approval private to this user, and survives a restart', async () => {
    let kde = await startCindy();
    expect(kde.kdeDesktopAuthorized()).toBe(false);
    const child = approving();
    h.spawn.mockReturnValue(child);
    expect(await kde.authorizeKdeDesktop()).toBe(true);
    expect(h.spawn).toHaveBeenCalledWith('/input', ['--portal', 'com.cindy.test'], {
      stdio: 'pipe',
    });
    expect(JSON.parse(child.lines[0])).toEqual({ token: '', interactive: true });
    if (posixModes) expect(fs.statSync(approvalFile()).mode & 0o777).toBe(0o600);

    kde = await startCindy();
    expect(kde.kdeDesktopAuthorized()).toBe(true);
    const restored = approving();
    h.spawn.mockReset().mockReturnValue(restored);
    await kde.openKdeStream('kde:DP-1');
    expect(JSON.parse(restored.lines[0])).toEqual({ token: 'token-1', interactive: false });
  });

  it('does not reuse an approval given to another installation', async () => {
    approve('com.cindy.other');
    expect((await startCindy()).kdeDesktopAuthorized()).toBe(false);
  });

  it('explains an unreadable approval once without leaking it, and stays quiet when none exists', async () => {
    let kde = await startCindy();
    expect(kde.kdeDesktopAuthorized()).toBe(false);
    expect(h.warn).not.toHaveBeenCalled();

    fs.mkdirSync(path.dirname(approvalFile()), { recursive: true });
    fs.writeFileSync(approvalFile(), '{"app":"com.cindy.test","token":"secret-token"');
    kde = await startCindy();
    expect([kde.kdeDesktopAuthorized(), kde.kdeDesktopAuthorized()]).toEqual([false, false]);
    expect(h.warn.mock.calls).toEqual([
      [expect.any(String), { stage: 'parse', code: 'INVALID_JSON' }],
    ]);

    fs.rmSync(approvalFile());
    fs.mkdirSync(approvalFile());
    h.warn.mockReset();
    kde = await startCindy();
    expect(kde.kdeDesktopAuthorized()).toBe(false);
    expect(h.warn.mock.calls).toEqual([[expect.any(String), { stage: 'read', code: 'EISDIR' }]]);
  });

  it('keeps trying to store an approval that could not be written', async () => {
    const kde = await startCindy();
    h.spawn.mockImplementation(() => approving());
    const blocked = path.dirname(approvalFile());
    fs.writeFileSync(blocked, '');
    expect(await kde.authorizeKdeDesktop()).toBe(true);
    expect(h.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ stage: 'write' }),
    );
    fs.rmSync(blocked);
    (await kde.openKdeStream('kde:DP-1')).release();
    expect(JSON.parse(fs.readFileSync(approvalFile(), 'utf8')).token).toBe('token-1');

    fs.rmSync(blocked, { recursive: true });
    fs.writeFileSync(blocked, '');
    const again = await startCindy();
    expect(await again.authorizeKdeDesktop()).toBe(true);
    fs.rmSync(blocked);
    h.spawn.mockClear();
    expect(await again.authorizeKdeDesktop()).toBe(true);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(approvalFile())).toBe(true);
  });

  it('picks an approval up again once a failing disk recovers, and logs each cause once', async () => {
    const warned = () => h.warn.mock.calls.map(([, detail]) => detail);
    fs.mkdirSync(approvalFile(), { recursive: true });
    const kde = await startCindy();
    expect([kde.kdeDesktopAuthorized(), kde.kdeDesktopAuthorized()]).toEqual([false, false]);
    expect(warned()).toEqual([{ stage: 'read', code: 'EISDIR' }]);
    fs.rmSync(approvalFile(), { recursive: true });
    approve();
    expect(kde.kdeDesktopAuthorized()).toBe(true);

    h.warn.mockReset();
    h.spawn.mockImplementation(() => approving('token-2'));
    const folder = path.dirname(approvalFile());
    const breakDisk = () => {
      fs.rmSync(folder, { recursive: true });
      fs.writeFileSync(folder, '');
    };
    breakDisk();
    (await kde.openKdeStream('kde:DP-1')).release();
    for (let i = 0; i < 3; i++) expect(await kde.authorizeKdeDesktop()).toBe(true);
    expect(warned()).toEqual([{ stage: 'write', code: 'EEXIST' }]);
    fs.rmSync(folder);
    expect(await kde.authorizeKdeDesktop()).toBe(true);
    expect(JSON.parse(fs.readFileSync(approvalFile(), 'utf8')).token).toBe('token-2');

    breakDisk();
    kde.resetKdeSession();
    h.spawn.mockImplementation(() => approving('token-3'));
    (await kde.openKdeStream('kde:DP-1')).release();
    expect(warned()).toHaveLength(2);
  });

  it('never opens a dialog for a remote viewer without an approval', async () => {
    const kde = await startCindy();
    await expect(kde.openKdeStream('kde:DP-1')).rejects.toThrow(
      'DESKTOP_SCREEN_PERMISSION_REQUIRED',
    );
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('returns to missing when the approval was revoked, but not on a passing failure', async () => {
    approve();
    const kde = await startCindy();
    h.spawn.mockReturnValueOnce(helper(() => 2));
    await expect(kde.openKdeStream('kde:DP-1')).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
    expect(kde.kdeDesktopAuthorized()).toBe(true);
    h.spawn.mockReturnValueOnce(helper(() => 5));
    await expect(kde.openKdeStream('kde:DP-1')).rejects.toThrow(
      'DESKTOP_SCREEN_PERMISSION_REQUIRED',
    );
    expect(kde.kdeDesktopAuthorized()).toBe(false);
  });

  it.each([
    ['refused', () => helper(() => 4)],
    ['allowed without remembering', () => approving('')],
  ])('stays missing when the request was %s', async (_case, child) => {
    const kde = await startCindy();
    h.spawn.mockReturnValue(child());
    expect(await kde.authorizeKdeDesktop()).toBe(false);
    expect(kde.kdeDesktopAuthorized()).toBe(false);
  });

  it('withdraws the dialog when the guide is dismissed', async () => {
    const kde = await startCindy();
    const child = helper(() => null);
    h.spawn.mockReturnValue(child);
    const abort = new AbortController();
    const pending = kde.authorizeKdeDesktop(abort.signal);
    await vi.waitFor(() => expect(child.lines).toHaveLength(1));
    abort.abort();
    expect(await pending).toBe(false);
    expect(child.exitCode).toBe(0);
  });
});

describe('KDE portal session', () => {
  beforeEach(() => approve());

  it('serves both monitors and input from one session, then closes it when idle', async () => {
    const kde = await startCindy();
    const child = approving();
    h.spawn.mockReturnValue(child);
    const [main, side] = await Promise.all([
      kde.openKdeStream('kde:DP-1'),
      kde.openKdeStream('kde:HDMI-A-1'),
    ]);
    expect(main).toMatchObject({ source: 'portal:40:51', scale: 1.5 });
    expect(side).toMatchObject({ source: 'portal:41:52', scale: 1 });
    expect(h.spawn).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    main.release();
    await vi.advanceTimersByTimeAsync(5000);
    expect(child.exitCode).toBeNull();
    side.release();
    await vi.advanceTimersByTimeAsync(5000);
    expect(child.exitCode).toBe(0);
  });

  it('records why the helper failed once per cause, without the raw error', async () => {
    const kde = await startCindy();
    const broken = () => {
      const child = helper(() => null);
      setImmediate(() =>
        child.emit('error', Object.assign(new Error('token-1 leaked'), { code: 'EACCES' })),
      );
      return child;
    };
    for (const child of [broken, broken, () => helper(() => 2), () => helper(() => 5)]) {
      h.spawn.mockReturnValueOnce(child());
      await expect(kde.openKdeStream('kde:DP-1')).rejects.toThrow(/^DESKTOP_/);
    }
    expect(h.warn.mock.calls).toEqual([
      [expect.any(String), { stage: 'spawn', code: 'EACCES' }],
      [expect.any(String), { stage: 'exit', code: 2 }],
    ]);
  });

  it.each([
    ['report', 'INVALID_OUTPUT', () => helper(() => '{"token":"secret-token"')],
    ['report', 'INVALID_OUTPUT', () => helper(() => 'null')],
    ['report', 'INVALID_OUTPUT', () => helper(() => '{"token":"secret-token"}')],
    [
      'spawn',
      'EINVAL',
      () => {
        throw Object.assign(new Error('secret-token'), { code: 'EINVAL' });
      },
    ],
  ])('turns a failed start (%s %s) into one controlled error', async (stage, code, start) => {
    fs.rmSync(approvalFile());
    const kde = await startCindy();
    h.spawn.mockImplementation(start);
    expect(await kde.authorizeKdeDesktop()).toBe(false);
    approve();
    const fresh = await startCindy();
    h.warn.mockReset();
    for (let i = 0; i < 2; i++)
      await expect(fresh.openKdeStream('kde:DP-1')).rejects.toThrow(/^DESKTOP_VIDEO_UNAVAILABLE$/);
    expect(h.warn.mock.calls).toEqual([[expect.any(String), { stage, code }]]);
  });

  it('hides why the helper or the monitor list is missing from the viewer', async () => {
    const kde = await startCindy();
    approve();
    const missing = () => Object.assign(new Error('/home/someone/input'), { code: 'ENOENT' });
    h.binary.mockResolvedValueOnce('/input').mockRejectedValueOnce(missing());
    await expect(kde.openKdeStream('kde:DP-1')).rejects.toThrow(/^DESKTOP_VIDEO_UNAVAILABLE$/);
    h.exec.mockRejectedValueOnce(missing());
    await expect(kde.openKdeStream('kde:DP-1')).rejects.toThrow(/^DESKTOP_VIDEO_UNAVAILABLE$/);
    expect(h.warn.mock.calls.map(([, detail]) => detail)).toEqual([
      { stage: 'build', code: 'ENOENT' },
      { stage: 'monitors', code: 'ENOENT' },
    ]);
  });

  it('records a helper that never starts or never closes, but not a dismissed dialog', async () => {
    fs.rmSync(approvalFile());
    const kde = await startCindy();
    vi.useFakeTimers();
    const silent = () => {
      const child = helper(() => null);
      child.stdin.removeAllListeners('end');
      child.kill.mockImplementation(() => child.exit(null));
      h.spawn.mockReturnValueOnce(child);
      return child;
    };
    const guide = new AbortController();
    const dismissed = helper(() => null);
    h.spawn.mockReturnValueOnce(dismissed);
    const asked = kde.authorizeKdeDesktop(guide.signal);
    await vi.advanceTimersByTimeAsync(20_000);
    guide.abort();
    expect(await asked).toBe(false);
    expect(h.warn).not.toHaveBeenCalled();

    approve();
    const fresh = await startCindy();
    const child = silent();
    const refused = expect(fresh.openKdeStream('kde:DP-1')).rejects.toThrow(/^DESKTOP_/);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(8_000);
    await refused;
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(h.warn.mock.calls.map(([, detail]) => detail)).toEqual([
      { stage: 'start', code: 'TIMEOUT' },
      { stage: 'close', code: 'TIMEOUT' },
    ]);
  });

  it('waits for the old session before spending the approval again', async () => {
    const kde = await startCindy();
    const first = approving();
    first.stdin.removeAllListeners('end');
    h.spawn.mockReturnValueOnce(first);
    await kde.openKdeStream('kde:DP-1');
    kde.resetKdeSession();
    const second = approving();
    h.spawn.mockReturnValueOnce(second);
    const reopened = kde.openKdeStream('kde:DP-1');
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.spawn).toHaveBeenCalledOnce();
    first.exit(0);
    await reopened;
    expect(h.spawn).toHaveBeenCalledTimes(2);
  });

  it('reopens once for a monitor the running session does not carry', async () => {
    const kde = await startCindy();
    h.spawn.mockReturnValueOnce(approving('token-1', [streams[0]]));
    await kde.openKdeStream('kde:DP-1');
    h.spawn.mockReturnValueOnce(approving());
    await expect(kde.openKdeStream('kde:HDMI-A-1')).resolves.toMatchObject({
      source: 'portal:41:52',
    });
    expect(h.spawn).toHaveBeenCalledTimes(2);
  });

  it('does not mistake a failed or finished session for a user stop', async () => {
    const kde = await startCindy();
    const stopped = vi.fn();
    kde.onKdeUserStopped(stopped);
    for (const code of [0, 2, null]) {
      const child = approving();
      h.spawn.mockReturnValueOnce(child);
      await kde.openKdeStream('kde:DP-1');
      child.exit(code);
    }
    expect(stopped).not.toHaveBeenCalled();
  });

  it.each([
    ['while a picture is shown', () => undefined],
    ['before the next picture took over', (stream: { release(): void }) => stream.release()],
  ])('reports the user stop once %s', async (_when, before) => {
    const kde = await startCindy();
    const stopped = vi.fn();
    kde.onKdeUserStopped(stopped);
    const child = approving();
    h.spawn.mockReturnValue(child);
    before(await kde.openKdeStream('kde:DP-1'));
    child.exit(6);
    expect(stopped).toHaveBeenCalledOnce();
  });

  it('reports the user stop while the session starts or is being replaced', async () => {
    const kde = await startCindy();
    const stopped = vi.fn();
    kde.onKdeUserStopped(stopped);
    h.spawn.mockReturnValueOnce(helper(() => 6));
    await expect(kde.openKdeStream('kde:DP-1')).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
    expect(stopped).toHaveBeenCalledOnce();

    const child = approving();
    child.stdin.removeAllListeners('end');
    h.spawn.mockReturnValueOnce(child);
    await kde.openKdeStream('kde:DP-1');
    kde.resetKdeSession();
    child.exit(6);
    expect(stopped).toHaveBeenCalledTimes(2);
  });

  it('aims input at the chosen monitor and passes replies through in order', async () => {
    const kde = await startCindy();
    const child = helper((line) =>
      line.startsWith('{')
        ? JSON.stringify({ token: 'token-1', streams })
        : line.includes('bad')
          ? 'failed'
          : 'ok',
    );
    h.spawn.mockReturnValue(child);
    const input = kde.openKdeInput('kde:HDMI-A-1');
    const replies: string[] = [];
    input.stdout.on('data', (data: Buffer) => replies.push(...data.toString().trim().split('\n')));
    const exited = vi.fn();
    input.once('exit', exited);
    await vi.waitFor(() => expect(replies).toEqual(['ready']));
    expect(JSON.parse(child.lines[1])).toEqual([
      { kind: 'release' },
      { kind: 'stream', node: 41 },
    ]);
    input.stdin.write('[{"kind":"release"}]\n');
    input.stdin.write('[{"kind":"bad"}]\n');
    await vi.waitFor(() => expect(replies).toEqual(['ready', 'ok', 'failed']));
    input.stdin.end('[{"kind":"release"}]\n');
    await vi.waitFor(() => expect(exited).toHaveBeenCalledOnce());
    expect(child.lines.at(-1)).toBe('[{"kind":"release"}]');
    expect(child.exitCode).toBeNull();
  });

  it('lets only the newest input choose the monitor when an older start finishes late', async () => {
    const kde = await startCindy();
    approve();
    const child = approving();
    h.spawn.mockReturnValue(child);
    const keepOpen = await kde.openKdeStream('kde:DP-1');
    let finishListing!: (listed: { stdout: string }) => void;
    h.exec.mockReturnValueOnce(new Promise((resolve) => (finishListing = resolve)));
    const late = kde.openKdeInput('kde:DP-9');
    const lateExit = vi.fn();
    late.once('exit', lateExit);
    late.stdin.end('[{"kind":"release"}]\n');
    const input = kde.openKdeInput('kde:HDMI-A-1');
    await vi.waitFor(() => expect(child.lines.join()).toContain('"node":41'));
    finishListing({
      stdout: JSON.stringify([{ ...monitors[1], id: 'DP-9', x: 9000 }, ...monitors]),
    });
    await vi.waitFor(() => expect(lateExit).toHaveBeenCalledOnce());
    expect(child.lines.filter((line) => line.includes('"stream"'))).toHaveLength(1);
    expect([child.exitCode, input.exitCode]).toEqual([null, null]);
    input.kill();
    keepOpen.release();
  });

  it('drops what an older input still had queued once a newer one took over', async () => {
    const kde = await startCindy();
    approve();
    const child = helper((line) => {
      if (line.startsWith('{')) return JSON.stringify({ token: 'token-1', streams });
      return line.includes('"text"') ? null : 'ok';
    });
    h.spawn.mockReturnValue(child);
    const old = kde.openKdeInput('kde:DP-1');
    old.stdin.write('[{"kind":"text","text":"slow"}]\n');
    old.stdin.write('[{"kind":"move","x":0.1,"y":0.1}]\n');
    await vi.waitFor(() => expect(child.lines.join()).toContain('slow'));
    const input = kde.openKdeInput('kde:HDMI-A-1');
    await vi.waitFor(() => expect(child.lines.join()).toContain('"node":41'));
    child.stdout.write('ok\n');
    await vi.waitFor(() => expect(old.exitCode).toBe(0));
    expect(child.lines.join()).not.toContain('"move"');
    input.kill();
  });

  it.each([
    ['ends', (old: { stdin: { end(): void } }) => old.stdin.end()],
    ['is killed', (old: { kill(): void }) => old.kill()],
  ])('releases held keys itself when an input %s and its replacement never starts', async (_how, leave) => {
    const kde = await startCindy();
    approve();
    const child = helper((line) => {
      if (line.startsWith('{')) return JSON.stringify({ token: 'token-1', streams });
      return line.includes('"move"') ? null : 'ok';
    });
    h.spawn.mockReturnValue(child);
    const picture = await kde.openKdeStream('kde:DP-1');
    const old = kde.openKdeInput('kde:DP-1');
    old.stdin.write('[{"kind":"key","code":"ControlLeft","down":true}]\n');
    old.stdin.write('[{"kind":"move","x":0.1,"y":0.1}]\n');
    old.stdin.write('[{"kind":"key","code":"ShiftLeft","down":true}]\n');
    await vi.waitFor(() => expect(child.lines.join()).toContain('"move"'));
    const replacement = kde.openKdeInput('kde:HDMI-A-1');
    replacement.kill();
    leave(old);
    child.stdout.write('ok\n');
    await vi.waitFor(() => expect(old.exitCode).toBe(0));
    await new Promise((resolve) => setImmediate(resolve));
    const sent = child.lines.filter((line) => line !== '[]');
    expect(sent.at(-1)).toBe('[{"kind":"release"}]');
    expect(sent.join()).not.toContain('ShiftLeft');
    expect(child.exitCode).toBeNull();
    picture.release();
  });

  it('leaves the keys of a newer input alone when an older one ends late', async () => {
    const kde = await startCindy();
    approve();
    const child = approving();
    h.spawn.mockReturnValue(child);
    const old = kde.openKdeInput('kde:DP-1');
    await vi.waitFor(() => expect(child.lines.join()).toContain('"node":40'));
    const input = kde.openKdeInput('kde:HDMI-A-1');
    await vi.waitFor(() => expect(child.lines.join()).toContain('"node":41'));
    const before = child.lines.length;
    old.kill();
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.lines.slice(before).join()).not.toContain('release');
    input.kill();
  });

  it('tells the input host about a missing approval and a lost session', async () => {
    const kde = await startCindy();
    const child = approving();
    h.spawn.mockReturnValueOnce(child);
    const input = kde.openKdeInput('kde:DP-1');
    await new Promise((resolve) => input.stdout.once('data', resolve));
    const exited = vi.fn();
    input.once('exit', exited);
    child.exit(6);
    expect(exited).toHaveBeenCalledOnce();

    h.spawn.mockReturnValueOnce(helper(() => 5));
    const refused = kde.openKdeInput('kde:DP-1');
    const line = await new Promise((resolve) => refused.stdout.once('data', resolve));
    expect(String(line)).toBe('permission\n');
  });
});

describe('matching a monitor to its portal stream', () => {
  const uhd = { id: 'DP-1', name: 'Main', x: 0, y: 0, width: 3840, height: 2160 };
  const wide = { id: 'HDMI-A-1', name: 'Side', x: 0, y: 0, width: 1920, height: 1200 };
  const view = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

  it.each([
    ['a position rounded by fractional scaling', { ...uhd, x: 2194 }, [view(2195, 0, 2194, 1234)], 0],
    ['another monitor only', { ...uhd, x: 2560 }, [view(0, 0, 2560, 1440)], undefined],
  ])('handles %s', async (_case, monitor, streams, index) => {
    const { matchKdeStream } = await startCindy();
    expect(matchKdeStream(monitor, [monitor], streams)).toBe(
      index === undefined ? undefined : streams[index],
    );
  });

  it('records why monitors could not be listed, once per cause until it recovers', async () => {
    const kde = await startCindy();
    const denied = Object.assign(new Error('/home/someone/input denied'), { code: 'EACCES' });
    const timedOut = Object.assign(new Error('timeout'), { code: null, signal: 'SIGTERM' });
    for (const failure of [denied, denied, timedOut]) {
      h.exec.mockRejectedValueOnce(failure);
      await expect(kde.kdeMonitors()).rejects.toThrow();
    }
    h.exec.mockResolvedValueOnce({ stdout: '[{"id":' });
    await expect(kde.kdeMonitors()).rejects.toThrow();
    expect(await kde.kdeMonitors()).toHaveLength(2);
    h.exec.mockResolvedValueOnce({ stdout: '[{"id":' });
    await expect(kde.kdeMonitors()).rejects.toThrow();
    expect(h.warn.mock.calls.map(([, details]) => details)).toEqual([
      { stage: 'monitors', code: 'EACCES' },
      { stage: 'monitors', code: 'SIGTERM' },
      { stage: 'monitors', code: 'INVALID_OUTPUT' },
      { stage: 'monitors', code: 'INVALID_OUTPUT' },
    ]);
  });

  it('tells mirrored monitors apart by shape and refuses to guess', async () => {
    const { matchKdeStream } = await startCindy();
    const mirrored = [view(0, 0, 2560, 1440), view(0, 0, 1920, 1200)];
    expect(matchKdeStream(uhd, [uhd, wide], mirrored)).toBe(mirrored[0]);
    expect(matchKdeStream(wide, [uhd, wide], mirrored)).toBe(mirrored[1]);
    expect(matchKdeStream(wide, [uhd, wide], [mirrored[0]])).toBeUndefined();
    const alike = { ...uhd, id: 'DP-2', width: 1920, height: 1080 };
    const ambiguous = [view(0, 0, 2560, 1440), view(0, 0, 1920, 1080)];
    expect(matchKdeStream(uhd, [uhd, alike], ambiguous)).toBeUndefined();
    const same = [view(0, 0, 1920, 1080), view(0, 0, 1920, 1080)];
    expect(matchKdeStream(uhd, [uhd, alike], same)).toBe(same[0]);
  });
});

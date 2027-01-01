import { app } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { resolveLinuxPortalAppId } from '../linux-wayland-shortcuts/WaylandGlobalShortcutsService';
import { createLogger } from '../logger';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile';
import { resolveGnomeCaptureBinary } from './gnomeDesktop';
import { resolveLinuxInputBinary } from './linuxInput';
import { isWaylandDesktop } from './waylandCapture';

const exec = promisify(execFile);
const log = createLogger('remote-desktop:kde');
export const KDE_DISPLAY = /^kde:[A-Za-z0-9_.-]{1,80}$/;
const HEARTBEAT_MS = 2_000;
const IDLE_CLOSE_MS = 3_000;
const START_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 8_000;
const POSITION_ROUNDING = 2;
const EXIT_DENIED = 4;
const EXIT_UNAUTHORIZED = 5;
const EXIT_USER_STOPPED = 6;
const EXPECTED_EXITS: unknown[] = [0, EXIT_DENIED, EXIT_UNAUTHORIZED, EXIT_USER_STOPPED];

const errorCode = (error: unknown) => {
  const { code, signal } = (error ?? {}) as { code?: unknown; signal?: unknown };
  return code ?? signal ?? 'UNKNOWN';
};
const lastFailure = new Map<string, unknown>();
function reportHelperFailure(
  stage: 'probe' | 'build' | 'spawn' | 'start' | 'report' | 'exit' | 'close' | 'monitors',
  code: unknown,
): void {
  if (lastFailure.get(stage) === code) return;
  lastFailure.set(stage, code);
  log.warn('KDE remote control helper failed', { stage, code });
}
const lastApprovalFailure = new Map<string, unknown>();
function reportApprovalFailure(stage: 'read' | 'parse' | 'write', code: unknown): void {
  if (lastApprovalFailure.get(stage) === code) return;
  lastApprovalFailure.set(stage, code);
  log.warn('KDE approval could not be loaded or saved', { stage, code });
}

export interface KdeMonitor {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export function isKdeWaylandSession(env: Record<string, string | undefined> = process.env) {
  return (
    isWaylandDesktop(process.platform, env) &&
    !env.HYPRLAND_INSTANCE_SIGNATURE &&
    (env.XDG_CURRENT_DESKTOP ?? '').split(':').some((name) => name.toUpperCase() === 'KDE')
  );
}

let ready = false;
let probing: Promise<boolean> | null = null;
export function kdeDesktopReady(): boolean {
  return ready && isKdeWaylandSession();
}
export function readKdeDesktopSupport(): Promise<boolean> {
  if (!isKdeWaylandSession()) return Promise.resolve(false);
  if (ready) return Promise.resolve(true);
  probing ??= (async () => {
    const options = { timeout: 3000, maxBuffer: 1024 };
    try {
      const answers = await Promise.all([
        resolveLinuxInputBinary().then((binary) =>
          exec(binary, ['--portal-check', resolveLinuxPortalAppId()], options),
        ),
        resolveGnomeCaptureBinary().then((binary) => exec(binary, ['--check-portal'], options)),
      ]);
      ready = answers.every(({ stdout }) => stdout.trim() === 'ready');
    } catch (error) {
      ready = false;
      reportHelperFailure('probe', errorCode(error));
    }
    return ready;
  })().finally(() => {
    probing = null;
  });
  return probing;
}

const integers = (...values: unknown[]) => values.every(Number.isSafeInteger);
const sized = (value: { width: number; height: number }) =>
  integers(value.width, value.height) &&
  value.width > 0 &&
  value.height > 0 &&
  value.width <= 16384 &&
  value.height <= 16384;

export function parseKdeMonitors(text: string): KdeMonitor[] {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value) || value.length > 32) throw new Error('DESKTOP_DISPLAY_MISSING');
  return value
    .filter(
      (m): m is KdeMonitor =>
        !!m &&
        typeof m.id === 'string' &&
        KDE_DISPLAY.test(`kde:${m.id}`) &&
        typeof m.name === 'string' &&
        m.name.length <= 256 &&
        integers(m.x, m.y) &&
        sized(m),
    )
    .sort((a, b) => a.x - b.x || a.y - b.y);
}

export async function kdeMonitors(): Promise<KdeMonitor[]> {
  let output: string | undefined;
  try {
    const binary = await resolveLinuxInputBinary();
    const options = { timeout: 3000, maxBuffer: 64000 };
    output = (await exec(binary, ['--portal-monitors'], options)).stdout;
    const monitors = parseKdeMonitors(output);
    lastFailure.delete('monitors');
    return monitors;
  } catch (error) {
    reportHelperFailure('monitors', output === undefined ? errorCode(error) : 'INVALID_OUTPUT');
    throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  }
}

export function kdeDisplay(m: KdeMonitor) {
  return { id: `kde:${m.id}`, name: m.name || m.id, width: m.width, height: m.height };
}

export async function kdeMonitor(displayId: string): Promise<KdeMonitor> {
  const monitor = KDE_DISPLAY.test(displayId)
    ? (await kdeMonitors()).find((m) => kdeDisplay(m).id === displayId)
    : undefined;
  if (!monitor) throw new Error('DESKTOP_DISPLAY_MISSING');
  return monitor;
}

const approvalFile = () => path.join(app.getPath('userData'), 'remote-desktop', 'kde-portal.json');
let approval: string | null | undefined;
let unsaved = false;
function approvedToken(): string | null {
  if (approval !== undefined) return approval;
  let text: string;
  try {
    text = fs.readFileSync(approvalFile(), 'utf8');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') approval = null;
    else reportApprovalFailure('read', code);
    return null;
  }
  lastApprovalFailure.delete('read');
  approval = null;
  try {
    const saved: unknown = JSON.parse(text);
    const { app: appId, token } = (saved ?? {}) as { app?: unknown; token?: unknown };
    approval =
      appId === resolveLinuxPortalAppId() && typeof token === 'string' && token ? token : null;
  } catch {
    reportApprovalFailure('parse', 'INVALID_JSON');
  }
  return approval;
}
function saveToken(token: string | null): void {
  if (token === approval && !unsaved) return;
  approval = token;
  unsaved = true;
  try {
    fs.mkdirSync(path.dirname(approvalFile()), { recursive: true });
    const saved = JSON.stringify({ app: resolveLinuxPortalAppId(), token });
    renameSyncWithRetry(stageExclusiveFileSync(approvalFile(), saved, 0o600), approvalFile());
    unsaved = false;
    lastApprovalFailure.delete('write');
  } catch (error) {
    reportApprovalFailure('write', errorCode(error));
  }
}
export function kdeDesktopAuthorized(): boolean {
  return approvedToken() !== null;
}

interface PortalStream {
  node: number;
  serial: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
interface SessionUser {
  ended?(): void;
}

function parsePortalReport(line: string): { token: string; streams: PortalStream[] } {
  let value: { token?: unknown; streams?: unknown } | null = null;
  try {
    value = JSON.parse(line) as { token?: unknown; streams?: unknown } | null;
  } catch {
    value = null;
  }
  if (typeof value?.token !== 'string' || !Array.isArray(value.streams)) {
    reportHelperFailure('report', 'INVALID_OUTPUT');
    throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  }
  const streams = value.streams.filter(
    (s): s is PortalStream =>
      !!s && integers(s.node, s.x, s.y) && s.node >= 0 && /^\d{1,20}$/.test(s.serial) && sized(s),
  );
  return { token: value.token, streams };
}

class PortalSession {
  readonly users = new Set<SessionUser>();
  readonly exited: Promise<void>;
  streams: PortalStream[] = [];
  private closed = false;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private readonly replies: {
    resolve(line: string): void;
    reject(error: Error): void;
  }[] = [];

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    let output = '';
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.stdout.on('data', (data: Buffer) => {
      output += data.toString();
      for (let end = output.indexOf('\n'); end >= 0; end = output.indexOf('\n')) {
        this.replies.shift()?.resolve(output.slice(0, end).trim());
        output = output.slice(end + 1);
      }
    });
    this.exited = new Promise((resolve) => {
      const finish = (code: number | null) => {
        if (this.heartbeat) clearInterval(this.heartbeat);
        if (this.idle) clearTimeout(this.idle);
        const denied = code === EXIT_DENIED || code === EXIT_UNAUTHORIZED;
        for (const reply of this.replies.splice(0))
          reply.reject(
            new Error(denied ? 'DESKTOP_SCREEN_PERMISSION_REQUIRED' : 'DESKTOP_VIDEO_UNAVAILABLE'),
          );
        if (current === this) current = null;
        for (const user of [...this.users]) user.ended?.();
        if (code === EXIT_USER_STOPPED) userStopped?.();
        this.users.clear();
        resolve();
      };
      child.once('error', (error) => {
        reportHelperFailure('spawn', errorCode(error));
        finish(null);
      });
      child.once('exit', (code, signal) => {
        if (!this.closed && !EXPECTED_EXITS.includes(code))
          reportHelperFailure('exit', code ?? signal);
        finish(code);
      });
    });
  }

  send(line: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.closed || this.child.exitCode !== null) {
        reject(new Error('DESKTOP_VIDEO_UNAVAILABLE'));
        return;
      }
      this.replies.push({ resolve, reject });
      this.child.stdin.write(line);
    });
  }

  opened(streams: PortalStream[]): void {
    this.streams = streams;
    lastFailure.clear();
    this.heartbeat = setInterval(() => void this.send('[]\n').catch(() => undefined), HEARTBEAT_MS);
    this.heartbeat.unref();
    this.scheduleIdleClose();
  }

  add(user: SessionUser): void {
    this.users.add(user);
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
  }

  remove(user: SessionUser): void {
    if (this.users.delete(user) && !this.users.size) this.scheduleIdleClose();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (current === this) current = null;
    closing = this.exited;
    this.child.stdin.end();
    const timer = setTimeout(() => {
      reportHelperFailure('close', 'TIMEOUT');
      this.child.kill('SIGKILL');
    }, CLOSE_TIMEOUT_MS);
    void this.exited.then(() => clearTimeout(timer));
  }

  private scheduleIdleClose(): void {
    this.idle = setTimeout(() => this.close(), IDLE_CLOSE_MS);
    this.idle.unref();
  }
}

let userStopped: (() => void) | null = null;
export function onKdeUserStopped(notify: () => void): void {
  userStopped = notify;
}

let current: PortalSession | null = null;
let opening: Promise<void> | null = null;
let closing: Promise<void> = Promise.resolve();
let layoutVersion = 0;

function startHelper(binary: string): PortalSession {
  try {
    return new PortalSession(
      spawn(binary, ['--portal', resolveLinuxPortalAppId()], { stdio: 'pipe' }),
    );
  } catch (error) {
    reportHelperFailure('spawn', errorCode(error));
    throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  }
}

async function launch(token: string | null, signal?: AbortSignal): Promise<PortalSession> {
  await closing;
  const binary = await resolveLinuxInputBinary().catch((error) => {
    reportHelperFailure('build', errorCode(error));
    throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  });
  if (signal?.aborted) throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
  const session = startHelper(binary);
  const interactive = token === null;
  const abandon = () => session.close();
  const expire = () => {
    reportHelperFailure('start', 'TIMEOUT');
    session.close();
  };
  const timer = interactive ? undefined : setTimeout(expire, START_TIMEOUT_MS);
  signal?.addEventListener('abort', abandon, { once: true });
  try {
    const line = await session.send(JSON.stringify({ token: token ?? '', interactive }) + '\n');
    const report = parsePortalReport(line);
    saveToken(report.token || null);
    session.opened(report.streams);
    return session;
  } catch (error) {
    session.close();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abandon);
  }
}

async function open(): Promise<void> {
  for (;;) {
    const layout = layoutVersion;
    const token = approvedToken();
    if (!token) throw new Error('DESKTOP_SCREEN_PERMISSION_REQUIRED');
    let session: PortalSession;
    try {
      session = await launch(token);
    } catch (error) {
      if (error instanceof Error && error.message === 'DESKTOP_SCREEN_PERMISSION_REQUIRED')
        saveToken(null);
      throw error;
    }
    if (layout === layoutVersion) {
      current = session;
      return;
    }
    session.close();
  }
}

async function join(user: SessionUser): Promise<PortalSession> {
  while (!current) {
    opening ??= open().finally(() => {
      opening = null;
    });
    await opening;
  }
  current.add(user);
  return current;
}

export function resetKdeSession(): void {
  layoutVersion++;
  current?.close();
}

export async function authorizeKdeDesktop(signal?: AbortSignal): Promise<boolean> {
  if (kdeDesktopAuthorized()) {
    saveToken(approvedToken());
    return true;
  }
  try {
    (await launch(null, signal)).close();
  } catch {
    return false;
  }
  return kdeDesktopAuthorized();
}

export function matchKdeStream<T extends Omit<PortalStream, 'node' | 'serial'>>(
  monitor: KdeMonitor,
  monitors: KdeMonitor[],
  streams: T[],
): T | undefined {
  const here = (at: { x: number; y: number }) =>
    Math.abs(at.x - monitor.x) <= POSITION_ROUNDING &&
    Math.abs(at.y - monitor.y) <= POSITION_ROUNDING;
  const sameShape = (s: T) =>
    Math.abs(monitor.width * s.height - monitor.height * s.width) <=
    monitor.width + monitor.height;
  const views = streams
    .filter(here)
    .filter(
      (s, index, all) =>
        all.findIndex((o) => o.width === s.width && o.height === s.height) === index,
    );
  const mirrored = views.length > 1 || monitors.filter(here).length > 1;
  const matches = mirrored ? views.filter(sameShape) : views;
  return matches.length === 1 ? matches[0] : undefined;
}

async function joinStream(
  displayId: string,
  user: SessionUser,
  expired = () => false,
): Promise<{ session: PortalSession; stream: PortalStream; monitor: KdeMonitor }> {
  for (let attempt = 0; ; attempt++) {
    const monitors = await kdeMonitors();
    const monitor = monitors.find((m) => kdeDisplay(m).id === displayId);
    if (!monitor) throw new Error('DESKTOP_DISPLAY_MISSING');
    const session = await join(user);
    if (expired()) {
      session.remove(user);
      throw new Error('DESKTOP_LEASE_EXPIRED');
    }
    const stream = matchKdeStream(monitor, monitors, session.streams);
    if (stream) return { session, stream, monitor };
    session.remove(user);
    if (attempt) throw new Error('DESKTOP_DISPLAY_MISSING');
    resetKdeSession();
  }
}

export interface KdeStream {
  source: string;
  scale: number;
  release(): void;
}
export async function openKdeStream(displayId: string): Promise<KdeStream> {
  const user: SessionUser = {};
  const { session, stream, monitor } = await joinStream(displayId, user);
  return {
    source: `portal:${stream.node}:${stream.serial}`,
    scale: Math.min(8, Math.max(0.25, monitor.width / stream.width)),
    release: () => session.remove(user),
  };
}

let newestInput: EventEmitter | null = null;
let pressingInput: EventEmitter | null = null;
const RELEASE = { kind: 'release' };
export function openKdeInput(displayId: string): ChildProcessWithoutNullStreams {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
  });
  newestInput = child;
  const expired = () =>
    newestInput !== child || child.exitCode !== null || stdin.writableEnded;
  let session: PortalSession | null = null;
  const exit = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    if (pressingInput === child) {
      pressingInput = null;
      session?.send(JSON.stringify([RELEASE]) + '\n').catch(() => undefined);
    }
    session?.remove(user);
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  };
  const user: SessionUser = { ended: exit };
  const joined = (async () => {
    const target = await joinStream(displayId, user, expired);
    session = target.session;
    if (expired()) {
      session.remove(user);
      throw new Error('DESKTOP_LEASE_EXPIRED');
    }
    const select = [RELEASE, { kind: 'stream', node: target.stream.node }];
    pressingInput = child;
    if ((await session.send(JSON.stringify(select) + '\n')) !== 'ok')
      throw new Error('DESKTOP_INPUT_UNAVAILABLE');
    stdout.write('ready\n');
    return session;
  })();
  joined.catch((error: Error) => {
    if (error.message === 'DESKTOP_SCREEN_PERMISSION_REQUIRED') stdout.write('permission\n');
    else exit();
  });
  const stdin = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      joined
        .then((active) => {
          if (newestInput !== child || child.exitCode !== null)
            throw new Error('DESKTOP_LEASE_EXPIRED');
          return active.send(chunk.toString());
        })
        .then((reply) => stdout.write(reply + '\n'), exit)
        .finally(() => done());
    },
    final: (done) => {
      done();
      exit();
    },
  });
  return Object.assign(child, {
    stdin,
    kill: () => {
      exit();
      return true;
    },
  }) as unknown as ChildProcessWithoutNullStreams;
}

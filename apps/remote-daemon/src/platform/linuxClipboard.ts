import { execFile, spawn, type ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  CLIPBOARD_MAX_CHARS,
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
  parseClipboardContent,
  type DesktopInput,
  type RemoteClipboardContent,
} from '@cindy/device-link';
import {
  CLIPBOARD_IMAGE_BYTES,
  CLIPBOARD_IMAGE_PIXELS,
} from '../../../desktop/src/main/remote-desktop/clipboardLimits.js';
import { hasFileClipboardFormat } from '../../../desktop/src/main/remote-desktop/fileClipboardCore.js';
import {
  linuxDisplaySocket,
  openLinuxX11Socket,
} from '../../../desktop/src/main/remote-desktop/linuxDisplay.js';
import {
  isLogindSessionUnlocked,
  resolveLinuxGraphicalSession,
} from '../../../desktop/src/main/remote-desktop/linuxSessionLock.js';
import { isWaylandEnv } from './linuxPlatform.js';
import type { StandbyClipboard, WindowsClipboardFailure } from './windowsClipboard.js';

const execFileAsync = promisify(execFile);

export const XCLIP_EXECUTABLE = '/usr/bin/xclip';
export const LOGINCTL_EXECUTABLE = '/usr/bin/loginctl';

export type LinuxClipboardFailure = WindowsClipboardFailure;
type FailureStage = Parameters<LinuxClipboardFailure>[0];
type FailureCode = Parameters<LinuxClipboardFailure>[1];

const UNAVAILABLE = 'DESKTOP_CLIPBOARD_UNAVAILABLE';
const EXPIRED = 'DESKTOP_LEASE_EXPIRED';
const WRITE_FAILED = 'DESKTOP_CLIPBOARD_WRITE_FAILED';
const REPORT_INTERVAL_MS = 60_000;
const TARGETS_TIMEOUT_MS = 2_000;
const TEXT_READ_TIMEOUT_MS = 2_000;
const IMAGE_READ_TIMEOUT_MS = 4_000;
const WRITE_TIMEOUT_MS = 4_000;
const TARGETS_MAX_BYTES = 16 * 1024;
const TEXT_READ_MAX_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_FIELD_CHARS = 512_000;
const MAX_PRIMARY_SELECTION_CHARS = 16_384;
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const PNG_IHDR_PREFIX = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
]);

type GraphicalSession = Awaited<ReturnType<typeof resolveLinuxGraphicalSession>>;
type X11SocketHandle = {
  current: () => Promise<boolean>;
  environment: NodeJS.ProcessEnv;
};
type X11Snapshot = { formats: string[]; content: RemoteClipboardContent };

export interface LinuxX11ClipboardOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  input: (events: DesktopInput[]) => void | Promise<boolean>;
  reportFailure?: LinuxClipboardFailure;
  xclipPath?: string;
  loginctlPath?: string;
  checkExecutable?: (filePath: string) => Promise<boolean>;
  openSocket?: (env: NodeJS.ProcessEnv) => Promise<X11SocketHandle>;
  resolveSession?: (env: NodeJS.ProcessEnv) => Promise<GraphicalSession>;
  isSessionUnlocked?: (env: NodeJS.ProcessEnv) => Promise<boolean>;
  execRead?: (
    file: string,
    args: string[],
    options: {
      env: NodeJS.ProcessEnv;
      timeout: number;
      maxBuffer: number;
      signal?: AbortSignal;
    },
  ) => Promise<Buffer>;
  spawnWrite?: (
    file: string,
    args: string[],
    payload: Buffer,
    options: {
      env: NodeJS.ProcessEnv;
      timeout: number;
      signal?: AbortSignal;
    },
  ) => Promise<void>;
}

export function isLinuxX11ClipboardEnv(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    platform === 'linux' &&
    !isWaylandEnv(env) &&
    !env.HYPRLAND_INSTANCE_SIGNATURE?.trim() &&
    Boolean(linuxDisplaySocket(env))
  );
}

function hasLoginSession(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.XDG_SESSION_ID?.length);
}

function launchFailureCode(error: unknown): FailureCode {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'NOT_FOUND';
  return code === 'EACCES' || code === 'EPERM' ? 'ACCESS_DENIED' : 'START_FAILED';
}

function execFailureCode(error: unknown): FailureCode {
  const failure = error as ExecFileException | undefined;
  if (failure?.killed || String(failure?.code) === 'ETIMEDOUT') return 'TIMEOUT';
  if (typeof failure?.code === 'number' || failure?.signal) return 'UNEXPECTED_EXIT';
  return launchFailureCode(error);
}

async function defaultCheckExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultExecRead(
  file: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer: number;
    signal?: AbortSignal;
  },
): Promise<Buffer> {
  const { stdout } = await execFileAsync(file, args, {
    env: options.env,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    signal: options.signal,
    encoding: 'buffer',
  });
  return stdout;
}

function defaultSpawnWrite(
  file: string,
  args: string[],
  payload: Buffer,
  options: {
    env: NodeJS.ProcessEnv;
    timeout: number;
    signal?: AbortSignal;
  },
  report: LinuxClipboardFailure = () => {},
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(EXPIRED));
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, {
        env: options.env,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } catch (error) {
      report('launch', launchFailureCode(error));
      reject(new Error(UNAVAILABLE));
      return;
    }
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      child.off('error', onError);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve();
    };
    const killChild = () => {
      try {
        child.stdin?.destroy();
      } catch {
      }
      try {
        child.kill('SIGKILL');
      } catch {
      }
    };
    const onAbort = () => {
      killChild();
      finish(new Error(EXPIRED));
    };
    const onError = (error: unknown) => {
      report('launch', launchFailureCode(error));
      finish(new Error(UNAVAILABLE));
    };
    const onExit = (code: number | null) => {
      if (code === 0) {
        finish();
      } else {
        report('transfer', 'UNEXPECTED_EXIT');
        finish(new Error(WRITE_FAILED));
      }
    };
    const timer = setTimeout(() => {
      killChild();
      report('transfer', 'TIMEOUT');
      finish(new Error(WRITE_FAILED));
    }, options.timeout);
    timer.unref?.();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdin?.on('error', () => {});
    child.once('error', onError);
    child.once('exit', onExit);
    child.stdin?.end(payload);
  });
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      error.message === EXPIRED ||
      (error as NodeJS.ErrnoException).code === 'ABORT_ERR')
  );
}

function isMaxBufferError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  );
}

function isEmptySelectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; stderr?: unknown };
  const stderr = Buffer.isBuffer(err.stderr)
    ? err.stderr.toString('utf8')
    : typeof err.stderr === 'string'
      ? err.stderr
      : '';
  return (
    err.code === 1 &&
    /target .+ not available|selection .+ is empty|nothing is copied|no selection/i.test(stderr)
  );
}

function checkImageSize(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > CLIPBOARD_IMAGE_PIXELS / height
  ) {
    throw new Error('CLIPBOARD_TOO_LONG');
  }
}

function validatePngBuffer(bytes: Buffer): Buffer {
  if (bytes.length > CLIPBOARD_IMAGE_BYTES) throw new Error('CLIPBOARD_TOO_LONG');
  if (bytes.length < 33 || !bytes.subarray(0, 16).equals(PNG_IHDR_PREFIX)) {
    throw new Error('CLIPBOARD_UNSUPPORTED');
  }
  checkImageSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  return bytes;
}

function decodeIncomingPng(encoded: string): Buffer {
  if (encoded.length > Math.ceil(CLIPBOARD_IMAGE_BYTES / 3) * 4) {
    throw new Error('CLIPBOARD_TOO_LONG');
  }
  return validatePngBuffer(Buffer.from(encoded, 'base64'));
}

function snapshotVersion(snapshot: X11Snapshot): string {
  const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  return BigInt(`0x${digest}`).toString(10);
}

function x11PasteShortcut(): DesktopInput[] {
  return [
    { kind: 'release' },
    { kind: 'key', code: 'ShiftLeft', down: true },
    { kind: 'key', code: 'Insert', down: true },
    { kind: 'key', code: 'Insert', down: false },
    { kind: 'key', code: 'ShiftLeft', down: false },
  ];
}

function validateIncomingTextLimits(content: RemoteClipboardContent): void {
  for (const field of [content.text, content.url, content.html, content.rtf]) {
    if (field && field.length > MAX_TEXT_FIELD_CHARS) {
      throw new Error('CLIPBOARD_TOO_LONG');
    }
  }
}

function resolveWriteSpec(content: RemoteClipboardContent): {
  args: string[];
  payload: Buffer;
  verify: (actual: RemoteClipboardContent) => boolean;
} {
  validateIncomingTextLimits(content);
  const text = content.text || content.url;
  if (text && content.png) {
    throw new Error('CLIPBOARD_UNSUPPORTED');
  }
  if (content.png) {
    const pngBytes = decodeIncomingPng(content.png);
    return {
      args: ['-selection', 'clipboard', '-i', '-t', 'image/png'],
      payload: pngBytes,
      verify: (actual) => actual.png === content.png,
    };
  }
  if (text) {
    return {
      args: ['-selection', 'clipboard', '-i'],
      payload: Buffer.from(text, 'utf8'),
      verify: (actual) => actual.text === text,
    };
  }
  if (content.html) {
    return {
      args: ['-selection', 'clipboard', '-i', '-t', 'text/html'],
      payload: Buffer.from(content.html, 'utf8'),
      verify: (actual) => actual.html === content.html,
    };
  }
  if (content.rtf) {
    return {
      args: ['-selection', 'clipboard', '-i', '-t', 'text/rtf'],
      payload: Buffer.from(content.rtf, 'utf8'),
      verify: (actual) => actual.rtf === content.rtf,
    };
  }
  throw new Error('CLIPBOARD_EMPTY');
}

export function createLinuxX11Clipboard(options: LinuxX11ClipboardOptions): StandbyClipboard {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const xclipPath = options.xclipPath ?? XCLIP_EXECUTABLE;
  const loginctlPath = options.loginctlPath ?? LOGINCTL_EXECUTABLE;
  const checkExecutable = options.checkExecutable ?? defaultCheckExecutable;
  const openSocket = options.openSocket ?? openLinuxX11Socket;
  const resolveSession = options.resolveSession ?? resolveLinuxGraphicalSession;
  const isSessionUnlocked = options.isSessionUnlocked ?? isLogindSessionUnlocked;
  const execRead = options.execRead ?? defaultExecRead;
  const report = options.reportFailure ?? (() => {});
  const reportedAt = new Map<string, number>();
  const reportOnce: LinuxClipboardFailure = (stage, code) => {
    const key = `${stage}:${code}`;
    const now = Date.now();
    if (now - (reportedAt.get(key) ?? -Infinity) < REPORT_INTERVAL_MS) return;
    reportedAt.set(key, now);
    report(stage, code);
  };
  const spawnWrite =
    options.spawnWrite ??
    ((file, args, payload, writeOptions) =>
      defaultSpawnWrite(file, args, payload, writeOptions, reportOnce));
  const input = options.input;

  let pending: { sync: boolean; controller: AbortController } | undefined;

  async function openGuard(checkLock: boolean, stage: FailureStage) {
    if (!isLinuxX11ClipboardEnv(platform, env)) throw new Error(UNAVAILABLE);
    if (!(await checkExecutable(xclipPath))) {
      reportOnce(stage, 'NOT_FOUND');
      throw new Error(UNAVAILABLE);
    }
    const loginSession = hasLoginSession(env);
    if (
      loginSession &&
      (!SESSION_ID_PATTERN.test(env.XDG_SESSION_ID ?? '') || !(await checkExecutable(loginctlPath)))
    ) {
      reportOnce(stage, 'NATIVE_FAILURE');
      throw new Error(UNAVAILABLE);
    }
    try {
      const display = await openSocket(env);
      const original = checkLock ? await resolveSession(env) : null;
      const check = async () => {
        if (!isLinuxX11ClipboardEnv(platform, env) || !(await display.current())) {
          reportOnce(stage, 'NATIVE_FAILURE');
          throw new Error(UNAVAILABLE);
        }
        if (!checkLock) return;
        if (hasLoginSession(env) !== loginSession) {
          reportOnce(stage, 'NATIVE_FAILURE');
          throw new Error(UNAVAILABLE);
        }
        const resolved = await resolveSession(env);
        if (
          resolved.kind === 'unavailable' ||
          original?.kind !== resolved.kind ||
          (original.kind === 'session' &&
            resolved.kind === 'session' &&
            original.id !== resolved.id) ||
          (resolved.kind === 'session' &&
            !(await isSessionUnlocked({ XDG_SESSION_ID: resolved.id })))
        ) {
          reportOnce(stage, 'NATIVE_FAILURE');
          throw new Error(UNAVAILABLE);
        }
      };
      return { environment: display.environment, check };
    } catch (error) {
      reportOnce(stage, launchFailureCode(error) === 'ACCESS_DENIED' ? 'ACCESS_DENIED' : 'NATIVE_FAILURE');
      throw new Error(UNAVAILABLE);
    }
  }

  async function readTarget(
    selection: 'clipboard' | 'primary',
    target: string,
    environment: NodeJS.ProcessEnv,
    timeout: number,
    maxBuffer: number,
    signal: AbortSignal,
    maxBufferError: 'CLIPBOARD_TOO_LONG' | 'CLIPBOARD_UNSUPPORTED',
    stage: FailureStage,
  ): Promise<Buffer | null> {
    try {
      return await execRead(xclipPath, ['-selection', selection, '-o', '-t', target], {
        env: environment,
        timeout,
        maxBuffer,
        signal,
      });
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw new Error(EXPIRED);
      if (isMaxBufferError(error)) throw new Error(maxBufferError);
      if (isEmptySelectionError(error)) return null;
      reportOnce(stage, execFailureCode(error));
      throw new Error(UNAVAILABLE);
    }
  }

  async function readSnapshot(
    primary: boolean,
    checkLock: boolean,
    signal: AbortSignal,
    stage: FailureStage,
  ): Promise<X11Snapshot> {
    const guard = await openGuard(checkLock, stage);
    await guard.check();
    if (signal.aborted) throw new Error(EXPIRED);
    const selection = primary ? 'primary' : 'clipboard';
    const rawTargets = await readTarget(
      selection,
      'TARGETS',
      guard.environment,
      TARGETS_TIMEOUT_MS,
      TARGETS_MAX_BYTES,
      signal,
      'CLIPBOARD_UNSUPPORTED',
      stage,
    );
    const content: RemoteClipboardContent = {};
    if (!rawTargets) {
      await guard.check();
      return { formats: [], content };
    }
    const formats = Array.from(
      new Set(
        rawTargets
          .toString('utf8')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      ),
    ).sort();
    if (formats.length > 64 || formats.some((format) => format.length > 256)) {
      throw new Error('CLIPBOARD_UNSUPPORTED');
    }
    if (!formats.length) {
      await guard.check();
      return { formats, content };
    }
    const fileBacked = hasFileClipboardFormat(formats);
    if (!fileBacked) {
      const textTargets: readonly [
        'text' | 'html' | 'rtf',
        readonly string[],
      ][] = [
        ['text', ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING']],
        ['html', ['text/html']],
        ['rtf', ['text/rtf', 'application/rtf']],
      ];
      for (const [key, candidates] of textTargets) {
        if (primary && key !== 'text') continue;
        const mime = candidates.find((candidate) => formats.includes(candidate));
        if (!mime) continue;
        const raw = await readTarget(
          selection,
          mime,
          guard.environment,
          TEXT_READ_TIMEOUT_MS,
          TEXT_READ_MAX_BYTES,
          signal,
          'CLIPBOARD_TOO_LONG',
          stage,
        );
        if (!raw) continue;
        const value = raw.toString('utf8');
        if (value.length > MAX_TEXT_FIELD_CHARS) throw new Error('CLIPBOARD_TOO_LONG');
        if (value) content[key] = value;
      }
    }
    if (!primary && formats.includes('image/png')) {
      const rawPng = await readTarget(
        selection,
        'image/png',
        guard.environment,
        IMAGE_READ_TIMEOUT_MS,
        CLIPBOARD_IMAGE_BYTES + 1,
        signal,
        'CLIPBOARD_TOO_LONG',
        stage,
      );
      if (rawPng && rawPng.length > 0) {
        validatePngBuffer(rawPng);
        content.png = rawPng.toString('base64');
      }
    }
    await guard.check();
    if (signal.aborted) throw new Error(EXPIRED);
    return { formats, content };
  }

  async function writeContent(
    content: RemoteClipboardContent,
    isCurrent: () => boolean,
    signal: AbortSignal,
  ): Promise<{ version: string }> {
    if (!content) throw new Error('CLIPBOARD_EMPTY');
    if (Object.values(content).some((field) => typeof field === 'string' && field.includes('\0'))) {
      throw new Error('CLIPBOARD_UNSUPPORTED');
    }
    const parsed = parseClipboardContent(JSON.stringify(content));
    const spec = resolveWriteSpec(parsed);
    const guard = await openGuard(true, 'transfer');
    await guard.check();
    if (!isCurrent() || signal.aborted) throw new Error(EXPIRED);
    try {
      await spawnWrite(xclipPath, spec.args, spec.payload, {
        env: guard.environment,
        timeout: WRITE_TIMEOUT_MS,
        signal,
      });
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw new Error(EXPIRED);
      if (error instanceof Error && (error.message === UNAVAILABLE || error.message === WRITE_FAILED)) {
        throw error;
      }
      reportOnce('transfer', execFailureCode(error));
      throw new Error(WRITE_FAILED);
    }
    await guard.check();
    if (!isCurrent() || signal.aborted) throw new Error(EXPIRED);
    const actual = await readSnapshot(false, true, signal, 'transfer');
    if (!isCurrent() || signal.aborted) throw new Error(EXPIRED);
    if (!spec.verify(actual.content)) {
      reportOnce('transfer', 'NATIVE_FAILURE');
      throw new Error(WRITE_FAILED);
    }
    const version = snapshotVersion(actual);
    const after = await readSnapshot(false, true, signal, 'transfer');
    if (!isCurrent() || signal.aborted) throw new Error(EXPIRED);
    if (snapshotVersion(after) !== version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
    return { version };
  }

  async function runTracked<T>(sync: boolean, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const entry = { sync, controller: abort };
    pending = entry;
    try {
      return await work(abort.signal);
    } finally {
      if (pending === entry) pending = undefined;
    }
  }

  async function tryReadSelection(signal: AbortSignal): Promise<string> {
    try {
      const selected = await readSnapshot(true, true, signal, 'transfer');
      const text = selected.content.text ?? '';
      if (text.length > MAX_PRIMARY_SELECTION_CHARS) throw new Error('CLIPBOARD_TOO_LONG');
      return text;
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'CLIPBOARD_TOO_LONG' || error.message === EXPIRED)
      ) {
        throw error;
      }
      return '';
    }
  }

  const supported = async (): Promise<boolean> => {
    try {
      const guard = await openGuard(false, 'probe');
      await guard.check();
      return true;
    } catch {
      return false;
    }
  };

  return {
    supported,
    stop() {
      pending?.controller.abort();
    },
    ports: {
      clipboardVersion: () =>
        runTracked(true, async (signal) =>
          snapshotVersion(await readSnapshot(false, true, signal, 'version')),
        ),
      stopClipboardVersion: () => {
        if (pending?.sync) pending.controller.abort();
      },
      async clipboard(action, text, isCurrent, options) {
        if (options?.transient) throw new Error(UNAVAILABLE);
        if (!isCurrent()) throw new Error(EXPIRED);
        return runTracked(false, async (signal) => {
          const released = input([{ kind: 'release' }]);
          if (action === 'copy') {
            const selected = await tryReadSelection(signal);
            if (!isCurrent()) throw new Error(EXPIRED);
            if (selected) {
              if (selected.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS) {
                throw new Error('CLIPBOARD_TOO_LONG');
              }
              await writeContent({ text: selected }, isCurrent, signal);
              return selected;
            }
            const first = await readSnapshot(false, true, signal, 'transfer');
            if (!isCurrent()) throw new Error(EXPIRED);
            const existing = first.content.text;
            if (!existing || existing.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS) {
              throw new Error('DESKTOP_CLIPBOARD_INVALID');
            }
            const second = await readSnapshot(false, true, signal, 'transfer');
            if (!isCurrent()) throw new Error(EXPIRED);
            if (snapshotVersion(first) !== snapshotVersion(second)) {
              throw new Error('DESKTOP_CLIPBOARD_CHANGED');
            }
            return existing;
          }
          if ((await released) !== true) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
          if (!isCurrent()) throw new Error(EXPIRED);
          if (
            !text ||
            text.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS ||
            text.includes('\0')
          ) {
            throw new Error('DESKTOP_CLIPBOARD_INVALID');
          }
          await writeContent({ text }, isCurrent, signal);
          if (!isCurrent()) throw new Error(EXPIRED);
          if ((await input(x11PasteShortcut())) !== true) {
            throw new Error(WRITE_FAILED);
          }
        });
      },
      async clipboardContent(action, content, isCurrent, options) {
        const sync = Boolean(options?.sync);
        if (!isCurrent()) throw new Error(EXPIRED);
        return runTracked(sync, async (signal) => {
          if (!sync) {
            const released = input([{ kind: 'release' }]);
            if (action === 'paste' && (await released) !== true) {
              throw new Error('DESKTOP_INPUT_UNAVAILABLE');
            }
            if (!isCurrent()) throw new Error(EXPIRED);
          }
          if (action === 'copy') {
            if (!sync) {
              const selected = await tryReadSelection(signal);
              if (!isCurrent()) throw new Error(EXPIRED);
              if (selected) return { text: selected };
            }
            const first = await readSnapshot(false, true, signal, 'transfer');
            if (!isCurrent()) throw new Error(EXPIRED);
            const before = snapshotVersion(first);
            if (options?.version && before !== options.version) {
              throw new Error('DESKTOP_CLIPBOARD_CHANGED');
            }
            const fileBacked = hasFileClipboardFormat(first.formats);
            if (fileBacked && !first.content.png) {
              throw new Error('CLIPBOARD_UNSUPPORTED');
            }
            if (!Object.keys(first.content).length) {
              throw new Error(first.formats.length ? 'CLIPBOARD_UNSUPPORTED' : 'CLIPBOARD_EMPTY');
            }
            const second = await readSnapshot(false, true, signal, 'transfer');
            if (!isCurrent()) throw new Error(EXPIRED);
            if (snapshotVersion(second) !== before) {
              throw new Error('DESKTOP_CLIPBOARD_CHANGED');
            }
            const json = JSON.stringify(first.content);
            if (json.length > CLIPBOARD_MAX_CHARS) throw new Error('CLIPBOARD_TOO_LONG');
            return parseClipboardContent(json);
          }
          if (!content) throw new Error('CLIPBOARD_EMPTY');
          if (options?.version) {
            const current = await readSnapshot(false, true, signal, 'transfer');
            if (!isCurrent()) throw new Error(EXPIRED);
            if (snapshotVersion(current) !== options.version) {
              throw new Error('DESKTOP_CLIPBOARD_CHANGED');
            }
          }
          const written = await writeContent(content, isCurrent, signal);
          if (sync) return written;
          if (!isCurrent()) throw new Error(EXPIRED);
          if ((await input(x11PasteShortcut())) !== true) {
            throw new Error(WRITE_FAILED);
          }
        });
      },
    },
  };
}

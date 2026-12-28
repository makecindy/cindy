import { execFile, spawn, type ExecFileException } from 'node:child_process';
import { promisify } from 'node:util';
import {
  CLIPBOARD_MAX_CHARS,
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
  clipboardPlainText,
  parseClipboardContent,
  type DesktopInput,
  type RemoteClipboardContent,
} from '@cindy/device-link';
import type { DesktopControllerDeps } from '../../../desktop/src/main/remote-desktop/controller.js';
import { NativeClipboardCounter } from '../../../desktop/src/main/remote-desktop/nativeClipboardCounter.js';

const unavailable = 'DESKTOP_CLIPBOARD_UNAVAILABLE';
const expired = 'DESKTOP_LEASE_EXPIRED';
const failed = 'DESKTOP_CLIPBOARD_WRITE_FAILED';
const errors = new Set([
  unavailable,
  failed,
  'DESKTOP_CLIPBOARD_CHANGED',
  'DESKTOP_CLIPBOARD_COPY_FAILED',
  'CLIPBOARD_TOO_LONG',
  'CLIPBOARD_UNSUPPORTED',
  'CLIPBOARD_EMPTY',
]);
type Transfer = {
  textOnly: boolean;
  selection: boolean;
  version?: string;
  content?: RemoteClipboardContent;
  sync?: true;
  clear?: true;
};
type ClipboardPorts = Required<
  Pick<DesktopControllerDeps, 'clipboard' | 'clipboardContent' | 'clipboardVersion' | 'stopClipboardVersion'>
>;

export interface StandbyClipboard {
  supported(): Promise<boolean>;
  ports: ClipboardPorts;
  stop(): void;
}

export type WindowsClipboardFailure = (
  stage: 'probe' | 'launch' | 'transfer' | 'reply' | 'version',
  code: 'NOT_FOUND' | 'ACCESS_DENIED' | 'START_FAILED' | 'TIMEOUT'
    | 'STDIO_FAILED' | 'UNEXPECTED_EXIT' | 'NATIVE_FAILURE' | 'INVALID_REPLY',
) => void;
type Failure = Parameters<WindowsClipboardFailure>;

const REPORT_INTERVAL_MS = 60_000;
const PROBE_RETRY_MS = 5_000;

function launchCode(error: unknown): Failure[1] {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 'NOT_FOUND';
  return code === 'EACCES' || code === 'EPERM' ? 'ACCESS_DENIED' : 'START_FAILED';
}

function probeCode(error: unknown): Failure[1] {
  const failure = error as ExecFileException | undefined;
  if (failure?.killed || String(failure?.code) === 'ETIMEDOUT') return 'TIMEOUT';
  if (typeof failure?.code === 'number' || failure?.signal) return 'UNEXPECTED_EXIT';
  return launchCode(error);
}

export function exchange(
  binary: string,
  request: Transfer,
  isCurrent: () => boolean,
  signal: AbortSignal,
  report: WindowsClipboardFailure = () => {},
  launch = (file: string) => spawn(file, ['--clipboard-transfer'], { windowsHide: true, stdio: 'pipe' }),
): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof launch>;
    try {
      child = launch(binary);
    } catch (error) {
      report('launch', launchCode(error));
      reject(new Error(unavailable));
      return;
    }
    let state: 'start' | 'transfer' | 'commit' = 'start';
    let output = '';
    let finished = false;
    const timer = setTimeout(() => fail(unavailable, ['transfer', 'TIMEOUT']), 12_000);
    function fail(code: string, failure?: Failure) {
      if (finished) return;
      finished = true;
      if (failure) report(...failure);
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill();
      reject(new Error(code));
    }
    signal.addEventListener('abort', () => fail(expired), { once: true });
    child.stderr.resume();
    child.on('error', (error) => fail(unavailable, ['launch', launchCode(error)]));
    for (const stream of [child.stdin, child.stdout, child.stderr])
      stream.on('error', () => fail(unavailable, ['transfer', 'STDIO_FAILED']));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (finished) return;
      if (!isCurrent()) return fail(expired);
      output += chunk;
      if (output.length > CLIPBOARD_MAX_CHARS + 1) return fail('CLIPBOARD_TOO_LONG');
      if (!chunk.endsWith('\n')) return;
      if (state === 'start') {
        if (output !== 'clipboard-v1\n') return fail(unavailable, ['reply', 'INVALID_REPLY']);
        output = '';
        state = 'transfer';
        child.stdin.write(JSON.stringify(request) + '\n');
      } else if (state === 'transfer' && output === 'commit\n') {
        if (!request.content && !request.clear && !(request.textOnly && request.selection))
          return fail(unavailable, ['reply', 'INVALID_REPLY']);
        output = '';
        state = 'commit';
        child.stdin.end('ok\n');
      }
    });
    child.once('close', (code) => {
      if (finished) return;
      if (!isCurrent()) return fail(expired);
      if (code !== 0 || state === 'start' || !output.endsWith('\n'))
        return fail(unavailable, ['transfer', 'UNEXPECTED_EXIT']);
      finished = true;
      clearTimeout(timer);
      resolve(output.slice(0, -1));
    });
  });
}

export function createStandbyClipboard(
  platform: 'win32' | 'darwin',
  binary: string,
  input: (events: DesktopInput[]) => Promise<boolean>,
  transfer = exchange,
  counter: Pick<NativeClipboardCounter, 'read' | 'stop'> = new NativeClipboardCounter(async () => binary),
  probe = async () => {
    const result = await promisify(execFile)(binary, ['--clipboard-probe'], {
      windowsHide: true,
      maxBuffer: 256,
      timeout: 2000,
    });
    return result.stdout.trim() === 'clipboard-v1';
  },
  report?: WindowsClipboardFailure,
  now = () => performance.now(),
): StandbyClipboard {
  const reported = new Map<string, number>();
  const reportOnce: WindowsClipboardFailure = (stage, code) => {
    const key = `${stage}:${code}`;
    const time = now();
    const last = reported.get(key);
    if (last !== undefined && time - last < REPORT_INTERVAL_MS) return;
    reported.set(key, time);
    report?.(stage, code);
  };
  let stops = 0;
  const stopCounter = () => {
    stops++;
    counter.stop();
  };
  const readVersion = async () => {
    const started = stops;
    try {
      return await counter.read();
    } catch (error) {
      if (started === stops && error instanceof Error && error.message === unavailable)
        reportOnce('version', 'NATIVE_FAILURE');
      throw error;
    }
  };
  let ready: Promise<boolean> | undefined;
  let pending: { sync: boolean; controller: AbortController } | undefined;
  let retryAfter = 0;
  const probeFailed = (code: Failure[1]) => {
    ready = undefined;
    retryAfter = now() + PROBE_RETRY_MS;
    reportOnce('probe', code);
    return false;
  };
  const supported = () => {
    if (ready) return ready;
    if (now() < retryAfter) return Promise.resolve(false);
    ready = probe().then(
      (available) => available || probeFailed('INVALID_REPLY'),
      (error: unknown) => probeFailed(probeCode(error)),
    );
    return ready;
  };
  async function run(request: Transfer, isCurrent: () => boolean, sync: boolean) {
    if (!(await supported())) throw new Error(unavailable);
    if (!isCurrent()) throw new Error(expired);
    if (!sync && !(await input([{ kind: 'release' }]))) throw new Error(unavailable);
    if (!isCurrent()) throw new Error(expired);
    const abort = new AbortController();
    pending = { sync, controller: abort };
    let reply: string;
    try {
      reply = await transfer(binary, request, isCurrent, abort.signal, reportOnce);
    } finally {
      pending = undefined;
    }
    if (!isCurrent()) throw new Error(expired);
    let value: unknown;
    try {
      value = JSON.parse(reply);
    } catch {
      value = undefined;
    }
    if (!value || typeof value !== 'object') {
      reportOnce('reply', 'INVALID_REPLY');
      throw new Error(unavailable);
    }
    if ('error' in value) {
      const known = typeof value.error === 'string' && errors.has(value.error);
      if (!known) reportOnce('reply', 'INVALID_REPLY');
      else if (value.error === unavailable || value.error === failed) reportOnce('transfer', 'NATIVE_FAILURE');
      throw new Error(known ? String(value.error) : unavailable);
    }
    if (!request.content && !request.clear) return parseClipboardContent(reply);
    if (!('version' in value) || typeof value.version !== 'string' || !/^\d{1,10}$/.test(value.version)) {
      reportOnce('reply', 'INVALID_REPLY');
      throw new Error(failed);
    }
    if (sync) return { version: value.version };
    if ((await readVersion()) !== value.version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
    if (!isCurrent()) throw new Error(expired);
    const modifier = platform === 'darwin' ? 'MetaLeft' : 'ControlLeft';
    if (
      !(await input([
        { kind: 'release' },
        { kind: 'key', code: modifier, down: true },
        { kind: 'key', code: 'KeyV', down: true },
        { kind: 'key', code: 'KeyV', down: false },
        { kind: 'key', code: modifier, down: false },
      ]))
    )
      throw new Error(failed);
  }
  return {
    supported,
    stop() {
      pending?.controller.abort();
      stopCounter();
    },
    ports: {
      clipboardVersion: readVersion,
      stopClipboardVersion: () => {
        if (pending?.sync) pending.controller.abort();
        stopCounter();
      },
      async clipboard(action, text, isCurrent, options) {
        if (options?.transient) throw new Error(unavailable);
        if (
          action === 'paste' &&
          (!text || text.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS || text.includes('\0'))
        )
          throw new Error('DESKTOP_CLIPBOARD_INVALID');
        const result = await run(
          {
            textOnly: true,
            selection: action === 'copy',
            ...(action === 'paste' ? { content: { text } } : {}),
          },
          isCurrent,
          false,
        );
        if (action === 'copy') {
          if (
            !result ||
            !('text' in result) ||
            !result.text ||
            result.text.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS
          )
            throw new Error('DESKTOP_CLIPBOARD_INVALID');
          return result.text;
        }
      },
      async clipboardContent(action, content, isCurrent, options) {
        if (platform === 'darwin' && action === 'clear') throw new Error('CLIPBOARD_UNSUPPORTED');
        if (action === 'paste' && !content) throw new Error('CLIPBOARD_EMPTY');
        if (content && Object.values(content).some((field) => field.includes('\0')))
          throw new Error('CLIPBOARD_UNSUPPORTED');
        if (platform === 'darwin' && content) {
          const text = clipboardPlainText(content);
          if (!text) throw new Error('CLIPBOARD_UNSUPPORTED');
          content = { text };
        }
        return run(
          {
            textOnly: false,
            selection: action === 'copy' && !options?.sync,
            content,
            version: options?.version,
            ...(options?.sync ? { sync: true as const } : {}),
            ...(action === 'clear' ? { clear: true as const } : {}),
          },
          isCurrent,
          !!options?.sync,
        );
      },
    },
  };
}

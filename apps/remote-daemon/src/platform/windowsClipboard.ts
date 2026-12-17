import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  CLIPBOARD_MAX_CHARS,
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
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
};
type ClipboardPorts = Required<
  Pick<DesktopControllerDeps, 'clipboard' | 'clipboardContent' | 'clipboardVersion' | 'stopClipboardVersion'>
>;

export interface StandbyClipboard {
  supported(): Promise<boolean>;
  ports: ClipboardPorts;
  stop(): void;
}

function exchange(
  binary: string,
  request: Transfer,
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['--clipboard-transfer'], {
      windowsHide: true,
      stdio: 'pipe',
    });
    let state: 'start' | 'transfer' | 'commit' = 'start';
    let output = '';
    let finished = false;
    const timer = setTimeout(() => fail(), 12_000);
    function fail(code = unavailable) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill();
      reject(new Error(code));
    }
    signal.addEventListener('abort', () => fail(expired), { once: true });
    child.stderr.resume();
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', () => fail());
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (finished) return;
      if (!isCurrent()) return fail(expired);
      output += chunk;
      if (output.length > CLIPBOARD_MAX_CHARS + 1) return fail('CLIPBOARD_TOO_LONG');
      if (!chunk.endsWith('\n')) return;
      if (state === 'start') {
        if (output !== 'clipboard-v1\n') return fail();
        output = '';
        state = 'transfer';
        child.stdin.write(JSON.stringify(request) + '\n');
      } else if (state === 'transfer' && output === 'commit\n') {
        if (!request.content && !(request.textOnly && request.selection)) return fail();
        output = '';
        state = 'commit';
        child.stdin.end('ok\n');
      }
    });
    child.once('close', (code) => {
      if (finished) return;
      if (!isCurrent()) return fail(expired);
      if (code !== 0 || state === 'start' || !output.endsWith('\n')) return fail();
      finished = true;
      clearTimeout(timer);
      resolve(output.slice(0, -1));
    });
  });
}

export function createWindowsClipboard(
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
): StandbyClipboard {
  let ready: Promise<boolean> | undefined;
  let pending: { sync: boolean; controller: AbortController } | undefined;
  const supported = () => (ready ??= probe().catch(() => false));
  async function run(request: Transfer, isCurrent: () => boolean, sync: boolean) {
    if (!(await supported())) throw new Error(unavailable);
    if (!isCurrent()) throw new Error(expired);
    if (!sync && !(await input([{ kind: 'release' }]))) throw new Error(unavailable);
    if (!isCurrent()) throw new Error(expired);
    const abort = new AbortController();
    pending = { sync, controller: abort };
    let reply: string;
    try {
      reply = await transfer(binary, request, isCurrent, abort.signal);
    } finally {
      pending = undefined;
    }
    if (!isCurrent()) throw new Error(expired);
    let value: unknown;
    try {
      value = JSON.parse(reply);
    } catch {
      throw new Error(unavailable);
    }
    if (!value || typeof value !== 'object') throw new Error(unavailable);
    if ('error' in value) {
      throw new Error(typeof value.error === 'string' && errors.has(value.error) ? value.error : unavailable);
    }
    if (!request.content) return parseClipboardContent(reply);
    if (!('version' in value) || typeof value.version !== 'string' || !/^\d{1,10}$/.test(value.version))
      throw new Error(failed);
    if (sync) return { version: value.version };
    if ((await counter.read()) !== value.version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
    if (!isCurrent()) throw new Error(expired);
    if (
      !(await input([
        { kind: 'release' },
        { kind: 'key', code: 'ControlLeft', down: true },
        { kind: 'key', code: 'KeyV', down: true },
        { kind: 'key', code: 'KeyV', down: false },
        { kind: 'key', code: 'ControlLeft', down: false },
      ]))
    )
      throw new Error(failed);
  }
  return {
    supported,
    stop() {
      pending?.controller.abort();
      counter.stop();
    },
    ports: {
      clipboardVersion: () => counter.read(),
      stopClipboardVersion: () => {
        if (pending?.sync) pending.controller.abort();
        counter.stop();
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
        if (action === 'paste' && !content) throw new Error('CLIPBOARD_EMPTY');
        if (content && Object.values(content).some((field) => field.includes('\0')))
          throw new Error('CLIPBOARD_UNSUPPORTED');
        return run(
          {
            textOnly: false,
            selection: action === 'copy' && !options?.sync,
            content,
            version: options?.version,
          },
          isCurrent,
          !!options?.sync,
        );
      },
    },
  };
}

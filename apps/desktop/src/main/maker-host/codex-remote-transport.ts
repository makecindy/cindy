import { randomBytes, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { RemoteHost, ExecStreamHandle } from '@cindy/maker-remote-ssh';
import { REMOTE_INSTALL_ROOT } from '@cindy/maker-remote-ssh';
import { createIpcError } from '../../shared/ipc-errors.js';

const wsRequire = createRequire(import.meta.url);
const WS_PACKAGE_DIR = path.dirname(wsRequire.resolve('ws'));
type WsMessageHandler = (data: Buffer | string, isBinary: boolean) => void;
type WsErrorHandler = (err: Error) => void;
type WsConcludeHandler = (code: number, reason: Buffer) => void;
interface WsReceiver {
  write(chunk: Buffer): boolean;
  on(event: 'message', cb: WsMessageHandler): this;
  on(event: 'error', cb: WsErrorHandler): this;
  on(event: 'conclude', cb: WsConcludeHandler): this;
}
interface WsSenderOptions {
  binary: boolean;
  fin: boolean;
  mask: boolean;
  compress: boolean;
}
interface WsSender {
  send(
    data: string | Buffer,
    options: WsSenderOptions,
    cb?: (err?: Error) => void,
  ): void;
  close(code: number, reason: string, mask: boolean, cb?: () => void): void;
}
type WsReceiverCtor = new (opts: { isServer: boolean; binaryType?: string; maxPayload?: number }) => WsReceiver;
interface WsSenderSink {
  write(chunk: Buffer, cb?: (err?: Error) => void): void;
  cork(): void;
  uncork(): void;
}
type WsSenderCtor = new (sink: WsSenderSink) => WsSender;
const Receiver: WsReceiverCtor = wsRequire(path.join(WS_PACKAGE_DIR, 'lib/receiver.js')) as WsReceiverCtor;
const Sender: WsSenderCtor = wsRequire(path.join(WS_PACKAGE_DIR, 'lib/sender.js')) as WsSenderCtor;

import type {
  CodexAppServerCloseHandler as CloseHandler,
  CodexAppServerLineHandler as LineHandler,
  CodexAppServerStderrHandler as StderrHandler,
  CodexAppServerTransport as Transport,
  CodexAppServerCloseInfo as TransportCloseInfo,
} from '@cindy/maker-core';

interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export interface SshDaemonTransportOptions {
  remoteHost: RemoteHost;
  installRoot?: string;
  socketPath?: string;
  logger: Logger;
  autoStartDaemon?: boolean;
  handshakeTimeoutMs?: number;
  beforeDaemonProbe?: () => Promise<void>;
  assertCurrent?: () => void;
  sourceAgentProxy?: boolean;
  redactRemoteDiagnostics?: boolean;
}

function codexCommand(installRoot: string, subArgs: string[], sourceAgentProxy: boolean): string {
  const wrapper = `
INSTALL_ROOT="${installRoot}"
export CODEX_HOME="$INSTALL_ROOT/codex-home"
CODEX="$CODEX_HOME/packages/standalone/current/codex"
if [ ! -x "$CODEX" ]; then
  printf 'codex not installed at %s — run P1 install flow first\\n' "$CODEX" >&2
  exit 127
fi
${sourceAgentProxy ? 'if [ -f "$INSTALL_ROOT/agent-proxy.env" ]; then . "$INSTALL_ROOT/agent-proxy.env"; fi' : ''}
exec "$CODEX" "$@"
`.trim();
  const quotedArgs = subArgs.map(shellQuote).join(' ');
  return `bash -c ${shellQuote(wrapper)} _ ${quotedArgs}`;
}

function readDaemonSocket(raw: string): string | undefined {
  const parsed = JSON.parse(raw) as DaemonVersionOutput | null;
  const socket = parsed?.socketPath ?? parsed?.socket_path;
  return typeof socket === 'string' && socket.length > 0 ? socket : undefined;
}

export async function probeSshCodexDaemon(remoteHost: RemoteHost, assertCurrent: () => void): Promise<string> {
  const run = (args: string[]) => {
    assertCurrent();
    return remoteHost.exec(codexCommand(REMOTE_INSTALL_ROOT, args, false), {
      timeoutMs: 5_000, maxOutputBytes: 16 * 1024, label: 'codex-daemon-readiness',
    });
  };
  const help = await run(['app-server', 'daemon', 'version', '--help']);
  assertCurrent();
  if (help.exitCode === 127) throw createIpcError('REMOTE_CODEX_NOT_INSTALLED', 'Codex is not installed on the SSH host');
  if (help.exitCode !== 0 || help.truncated) {
    throw createIpcError('REMOTE_CODEX_INCOMPATIBLE', 'The SSH Codex version does not support daemon status');
  }
  const version = await run(['app-server', 'daemon', 'version']);
  assertCurrent();
  if (version.exitCode === 0 && !version.truncated) {
    try {
      const socket = readDaemonSocket(version.stdout);
      if (socket?.startsWith('/') && !/[\x00-\x1f\x7f]/.test(socket)) return socket;
    } catch { }
    throw createIpcError('REMOTE_CODEX_INCOMPATIBLE', 'The SSH Codex daemon returned an incompatible status');
  }
  throw createIpcError('REMOTE_CODEX_DAEMON_UNAVAILABLE', 'The SSH Codex daemon is not ready');
}

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;

export function computeWsAccept(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

interface DaemonVersionOutput {
  socketPath?: string;
  socket_path?: string;
  [k: string]: unknown;
}

type State = 'connecting' | 'open' | 'closed';

export function createSshDaemonTransport(opts: SshDaemonTransportOptions): Transport {
  const logger = opts.logger.child('codex-ssh-daemon-transport');
  const installRoot = opts.installRoot ?? REMOTE_INSTALL_ROOT;
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const autoStartDaemon = opts.autoStartDaemon !== false;

  const codexCmd = (args: string[]) => codexCommand(installRoot, args, opts.sourceAgentProxy !== false);

  const lineHandlers = new Set<LineHandler>();
  const stderrHandlers = new Set<StderrHandler>();
  const closeHandlers = new Set<CloseHandler>();
  const lineBuffer: string[] = [];
  let lineHandlerArmed = false;
  const pendingWrites: Array<{ line: string; resolve: () => void; reject: (e: Error) => void }> = [];

  let state: State = 'connecting';
  let attachedSocketPath: string | undefined;
  let sshReadyAt: number | undefined;
  let channel: ExecStreamHandle | null = null;
  let receiver: WsReceiver | null = null;
  let sender: WsSender | null = null;
  let handshakeBuf = Buffer.alloc(0);
  let expectedAccept = '';
  let handshakeDone = false;
  let handshakeTimer: NodeJS.Timeout | null = null;

  const fireClose = (reason: string, reconnectable = false): void => {
    if (state === 'closed') return;
    state = 'closed';
    if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
    const err = new Error(`SshDaemonTransport closed: ${reason}`);
    for (const w of pendingWrites.splice(0)) w.reject(err);
    try { channel?.kill(); } catch { }
    channel = null;
    receiver = null;
    sender = null;
    const info: TransportCloseInfo = reconnectable ? { reason, reconnectable } : { reason };
    for (const cb of closeHandlers) {
      try { cb(info); } catch { }
    }
  };

  const fireLine = (line: string): void => {
    if (!lineHandlerArmed) {
      lineBuffer.push(line);
      return;
    }
    for (const cb of lineHandlers) cb(line);
  };

  const fireStderr = (line: string): void => {
    for (const cb of stderrHandlers) cb(line);
  };

  const installFrameMode = (): void => {
    if (!channel || !receiver || !sender) return;
    state = 'open';
    if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }

    receiver.on('message', (data: Buffer | string, isBinary: boolean) => {
      const line = typeof data === 'string' ? data : data.toString('utf8');
      if (line.includes('\n')) {
        for (const part of line.split('\n')) {
          if (part) fireLine(part);
        }
      } else if (line) {
        fireLine(line);
      }
      void isBinary;
    });
    receiver.on('error', (err: Error) => {
      logger.error('ws receiver error', { message: err.message });
      fireClose(`ws receiver error: ${err.message}`);
    });
    receiver.on('conclude', (code: number) => {
      logger.info('ws closed by peer', { code });
      fireClose(`peer closed ws (code=${code})`);
    });

    const drained = pendingWrites.splice(0);
    for (const w of drained) {
      sendTextFrame(w.line).then(w.resolve, w.reject);
    }

    logger.info('ws handshake complete; transport open');
  };

  const sendTextFrame = (line: string): Promise<void> => {
    try { opts.assertCurrent?.(); } catch (error) { return Promise.reject(error); }
    if (!sender || !channel || state !== 'open') {
      return Promise.reject(new Error(`SshDaemonTransport.writeLine: state=${state}`));
    }
    return new Promise<void>((resolve, reject) => {
      sender!.send(line, { binary: false, fin: true, mask: true, compress: false }, (err?: Error) => {
        if (err) reject(err);
        else resolve();
      });
    });
  };

  const processHandshakeBytes = (chunk: Buffer): void => {
    handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
    const headerEnd = handshakeBuf.indexOf('\r\n\r\n');
    if (headerEnd < 0) {
      if (handshakeBuf.length > 64 * 1024) {
        fireClose('handshake response exceeds 64KB without terminator');
      }
      return;
    }
    const headerBytes = handshakeBuf.slice(0, headerEnd);
    const rest = handshakeBuf.slice(headerEnd + 4);
    handshakeBuf = Buffer.alloc(0);
    handshakeDone = true;

    const headerText = headerBytes.toString('utf8');
    const lines = headerText.split('\r\n');
    const statusLine = lines[0] ?? '';
    const statusMatch = /^HTTP\/1\.1\s+(\d+)/.exec(statusLine);
    if (!statusMatch || statusMatch[1] !== '101') {
      fireClose(`unexpected HTTP status from proxy: "${statusLine}"`);
      return;
    }
    let acceptHeader: string | null = null;
    for (const headerLine of lines.slice(1)) {
      const idx = headerLine.indexOf(':');
      if (idx < 0) continue;
      const name = headerLine.slice(0, idx).trim().toLowerCase();
      if (name === 'sec-websocket-accept') {
        acceptHeader = headerLine.slice(idx + 1).trim();
        break;
      }
    }
    if (acceptHeader !== expectedAccept) {
      fireClose(`Sec-WebSocket-Accept mismatch (expected ${expectedAccept}, got ${acceptHeader ?? 'null'})`);
      return;
    }

    installFrameMode();
    if (rest.length > 0 && receiver) {
      receiver.write(rest);
    }
  };

  const assertOpen = () => {
    opts.assertCurrent?.();
    if (state === 'closed') throw new Error('SshDaemonTransport closed');
  };
  const bootstrap = async (): Promise<void> => {
    assertOpen();
    if (opts.beforeDaemonProbe) {
      await opts.beforeDaemonProbe();
      assertOpen();
    }

    let socketPath = opts.socketPath ?? '';
    if (!socketPath) {
      try {
        socketPath = await discoverSocketPath();
      } catch (err) {
        if (!autoStartDaemon) {
          throw new Error(`daemon not running and autoStartDaemon=false: ${(err as Error).message}`);
        }
        logger.info('daemon version probe failed; attempting start', { reason: (err as Error).message });
        assertOpen();
        await startDaemon();
        assertOpen();
        socketPath = await discoverSocketPath();
      }
    }
    logger.info('daemon socket discovered', { socketPath });

    const cmd = codexCmd(['app-server', 'proxy', '--sock', socketPath]);
    assertOpen();
    const readyAt = opts.remoteHost.snapshot().statusChangedAt;
    const ch = await opts.remoteHost.execStream(cmd, { timeoutMs: handshakeTimeoutMs });
    try { assertOpen(); } catch (error) { ch.kill(); throw error; }
    attachedSocketPath = socketPath;
    sshReadyAt = readyAt;
    channel = ch;

    ch.onStderr((s) => {
      const trimmed = s.trim();
      if (trimmed && !opts.redactRemoteDiagnostics) {
        logger.warn('proxy stderr', { line: trimmed.slice(0, 500) });
        fireStderr(trimmed);
      }
    });
    ch.onClose((info) => {
      if (state !== 'closed') {
        const reason = info.signal ? `signal=${info.signal}` : `exit code=${info.code ?? 'null'}`;
        fireClose(`proxy channel closed (${reason})`, state === 'open' && info.code == null && !info.signal);
      }
    });
    ch.onError((err) => {
      fireClose(`proxy channel error: ${err.message}`);
    });

    ch.onStdoutBytes((chunk) => {
      if (state === 'closed') return;
      if (!handshakeDone) {
        processHandshakeBytes(chunk);
        return;
      }
      if (receiver) receiver.write(chunk);
    });

    receiver = new Receiver({
      isServer: false,
      binaryType: 'nodebuffer',
      maxPayload: 16 * 1024 * 1024,
    });
    sender = new Sender({
      write: (chunk: Buffer, cb?: (err?: Error) => void) => {
        try {
          ch.write(chunk);
          if (cb) cb();
        } catch (err) {
          if (cb) cb(err as Error);
        }
      },
      cork: () => { },
      uncork: () => { },
    });

    const keyBytes = randomBytes(16);
    const key = keyBytes.toString('base64');
    expectedAccept = computeWsAccept(key);
    const req = [
      'GET / HTTP/1.1',
      'Host: localhost',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '', '',
    ].join('\r\n');
    ch.write(req);
    logger.debug('sent ws upgrade request');

    handshakeTimer = setTimeout(() => {
      if (state === 'connecting') {
        fireClose(`handshake timeout after ${handshakeTimeoutMs}ms`);
      }
    }, handshakeTimeoutMs);
    handshakeTimer.unref?.();
  };

  const discoverSocketPath = async (): Promise<string> => {
    const cmd = codexCmd(['app-server', 'daemon', 'version']);
    const result = await opts.remoteHost.exec(cmd, { timeoutMs: 10_000, label: 'codex-daemon-version' });
    if (result.exitCode !== 0) {
      throw new Error(`daemon version exit=${result.exitCode}: ${result.stderr.trim().slice(0, 200) || '(no stderr)'}`);
    }
    let parsed: DaemonVersionOutput;
    try {
      parsed = JSON.parse(result.stdout) as DaemonVersionOutput;
    } catch (e) {
      throw new Error(`daemon version stdout not JSON: ${(e as Error).message}; raw="${result.stdout.slice(0, 200)}"`);
    }
    const sock = parsed.socketPath ?? parsed.socket_path;
    if (typeof sock !== 'string' || !sock) {
      throw new Error(`daemon version JSON missing socketPath: keys=${Object.keys(parsed).join(',')}`);
    }
    return sock;
  };

  const startDaemon = async (): Promise<void> => {
    const cmd = codexCmd(['app-server', 'daemon', 'bootstrap', '--remote-control']);
    const result = await opts.remoteHost.exec(cmd, { timeoutMs: 30_000, label: 'codex-daemon-bootstrap' });
    if (result.exitCode !== 0) {
      throw new Error(
        `daemon bootstrap exit=${result.exitCode}: ${result.stderr.trim().slice(0, 400) || '(no stderr)'}`,
      );
    }
  };

  bootstrap().catch((err) => {
    const reason = opts.redactRemoteDiagnostics ? 'SSH Codex daemon attachment failed' : (err as Error).message;
    logger.error('bootstrap failed', { message: reason });
    fireClose(`bootstrap failed: ${reason}`);
  });

  return {
    async reconnect(signal: AbortSignal): Promise<Transport> {
      if (!attachedSocketPath || sshReadyAt === undefined) throw new Error('Codex proxy never connected');
      await opts.remoteHost.waitForReconnect(sshReadyAt, signal);
      signal.throwIfAborted();
      return createSshDaemonTransport({
        ...opts,
        beforeDaemonProbe: undefined,
        autoStartDaemon: false,
        socketPath: attachedSocketPath,
      });
    },

    writeLine(line: string): Promise<void> {
      if (state === 'closed') {
        return Promise.reject(new Error('SshDaemonTransport.writeLine after close'));
      }
      if (state === 'connecting') {
        return new Promise<void>((resolve, reject) => {
          pendingWrites.push({ line, resolve, reject });
        });
      }
      return sendTextFrame(line);
    },

    onLine(handler: LineHandler): () => void {
      lineHandlers.add(handler);
      if (!lineHandlerArmed) {
        lineHandlerArmed = true;
        if (lineBuffer.length > 0) {
          const drained = lineBuffer.splice(0);
          for (const line of drained) {
            for (const cb of lineHandlers) cb(line);
          }
        }
      }
      return () => { lineHandlers.delete(handler); };
    },

    onStderr(handler: StderrHandler): () => void {
      stderrHandlers.add(handler);
      return () => { stderrHandlers.delete(handler); };
    },

    onClose(handler: CloseHandler): () => void {
      closeHandlers.add(handler);
      return () => { closeHandlers.delete(handler); };
    },

    async close(reason = 'SshDaemonTransport.close()'): Promise<void> {
      if (state === 'closed') return;
      if (sender && state === 'open') {
        try {
          await new Promise<void>((resolve) => {
            sender!.close(1000, 'client closing', true, () => resolve());
            setTimeout(resolve, 500).unref?.();
          });
        } catch { }
      }
      fireClose(reason);
    },
  };
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

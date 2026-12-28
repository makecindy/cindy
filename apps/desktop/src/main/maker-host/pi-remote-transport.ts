import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import type { RemoteHost, ExecStreamHandle } from '@cindy/maker-remote-ssh';
import { probeRemoteAgent, probePiManager } from '@cindy/maker-remote-ssh';

import { shellQuote } from './remote-agent-file-ops.js';
export { shellQuote, createRemoteAgentFileOps as createRemotePiFileOps } from './remote-agent-file-ops.js';
import { piManagerEnsure, piManagerKill } from './pi-manager-client.js';
import type {
  PiTransport,
  PiTransportCloseInfo,
  PiLineHandler,
  PiCloseHandler,
  PiOversizedFrameHandler,
} from '@cindy/maker-core';

interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export interface SshPiTransportOptions {
  remoteHost: RemoteHost;
  binaryPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  logger: Logger;
  handshakeTimeoutMs?: number;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_STDERR_LINE_CHARS = 16 * 1024;

export { redactCredentialText } from './piCredentialRedaction.js';
import { redactCredentialText } from './piCredentialRedaction.js';
const SSH_JSONL_MAX_BUFFER_CHARS = 16 * 1024 * 1024;
const MAX_PENDING_WRITES = 256;
const BACKPRESSURE_TIMEOUT_MS = 30_000;

const remotePiBinaryPathCache = new Map<string, string>();

export async function resolveRemotePiBinaryPath(host: RemoteHost): Promise<string> {
  const hostId = host.id;
  const cached = remotePiBinaryPathCache.get(hostId);
  if (cached) return cached;
  const probe = await probeRemoteAgent(host, 'pi');
  if (!probe.binaryPath) {
    throw new Error(
      `pi not installed on remote host ${hostId} — run install (Settings → Remote → Pi) or wait for silent install`,
    );
  }
  remotePiBinaryPathCache.set(hostId, probe.binaryPath);
  return probe.binaryPath;
}

export function createSshPiTransport(opts: SshPiTransportOptions): PiTransport {
  return createSshPiChannelTransport(
    opts,
    (o) => {
      const args = o.args.map(shellQuote).join(' ');
      const script = `
        while IFS= read -r LINE; do
          [ -z "$LINE" ] && break
          KEY=${'${LINE%%=*}'}
          case "$KEY" in
            [A-Za-z_][A-Za-z0-9_]*) VAL=${'${LINE#*=}'}; export "$KEY"="$VAL" ;;
          esac
        done
        cd ${shellQuote(o.cwd)} || exit 1
        exec ${shellQuote(o.binaryPath)} ${args}
      `.trim();
      return `bash -c ${shellQuote(script)}`;
    },
    (o) => ({
      envViaStdin: o.env,
      envViaFile: undefined,
      daemonSessionId: undefined,
    }),
  );
}

async function buildPiManagerDaemonCmd(
  opts: SshPiTransportOptions,
  chanOpts: SshPiChannelOptions,
  logger: Logger,
): Promise<string> {
  const sessionId = chanOpts.daemonSessionId!;
  const envEntries = Object.entries(chanOpts.envViaFile ?? {}).filter(([, v]) => v !== undefined);
  const env: Record<string, string> = {};
  for (const [k, v] of envEntries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /[\r\n\0]/.test(v!)) {
      throw new Error(`pi-manager: unsafe env entry ${JSON.stringify(k)} — key must be [A-Za-z_][A-Za-z0-9_]*, value must not contain newlines or NUL`);
    }
    env[k] = v!;
  }
  const envHash = createHash('sha256')
    .update(Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n'))
    .digest('hex');
  const unsafeDollar = (s: string): boolean => {
    const rest = s.startsWith('$HOME/') ? s.slice('$HOME/'.length) : s;
    return /[\$`"]/.test(rest);
  };
  if (unsafeDollar(opts.cwd) || unsafeDollar(opts.binaryPath)) {
    throw new Error('pi-manager: unsafe cwd or binaryPath (contains $, backtick, or double-quote)');
  }
  const quotePiArg = (arg: string): string => {
    if (!arg.startsWith('$HOME/')) return shellQuote(arg);
    const rest = arg.slice('$HOME/'.length);
    if (/[\$`"]/.test(rest)) {
      throw new Error('pi-manager: unsafe arg value (contains $, backtick, or double-quote after $HOME/)');
    }
    return `"${arg}"`;
  };
  const piCmd = [
    `cd "${opts.cwd}" || exit 1`,
    `exec "${opts.binaryPath}" ${opts.args.map(quotePiArg).join(' ')}`,
  ].join('\n');
  const launchHash = createHash('sha256')
    .update(envHash)
    .update('\n')
    .update(piCmd)
    .update('\n')
    .update(opts.cwd)
    .digest('hex');
  const ensured = await piManagerEnsure(opts.remoteHost, logger, {
    sessionId,
    cmd: piCmd,
    env,
    envHash: launchHash,
    restart: true,
  });
  logger.debug('pi session ensured', {
    hostId: opts.remoteHost.id,
    sessionId,
    isReattach: ensured.isReattach,
  });
  const { nodeBinaryPath, piManagerBinaryPath } = await resolvePiManagerBinaryPaths(opts.remoteHost, logger);
  const bridgeScript = [
    `"${nodeBinaryPath}" "${piManagerBinaryPath}" bridge --socket "${ensured.sockPath}"`,
  ].join(' ');
  return `bash -c ${shellQuote(bridgeScript)}`;
}

const piManagerPathsCache = new Map<string, { nodeBinaryPath: string; piManagerBinaryPath: string }>();

export function invalidateRemotePiPathCaches(hostId: string): void {
  remotePiBinaryPathCache.delete(hostId);
  piManagerPathsCache.delete(hostId);
}

async function resolvePiManagerBinaryPaths(
  remoteHost: RemoteHost,
  logger: Logger,
): Promise<{ nodeBinaryPath: string; piManagerBinaryPath: string }> {
  const cached = piManagerPathsCache.get(remoteHost.id);
  if (cached) return cached;
  const probe = await probePiManager(remoteHost);
  const paths = { nodeBinaryPath: probe.nodeBinaryPath, piManagerBinaryPath: probe.piManagerBinaryPath };
  piManagerPathsCache.set(remoteHost.id, paths);
  return paths;
}

export function createSshPiDaemonTransport(opts: SshPiTransportOptions & {
  daemonSessionId?: string;
}): PiTransport {
  if (!opts.daemonSessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(opts.daemonSessionId)) {
    if (opts.daemonSessionId) {
      throw new Error(
        `pi daemon: unsafe daemonSessionId ${JSON.stringify(opts.daemonSessionId)} — only [A-Za-z0-9_-]{1,128} allowed`,
      );
    }
    opts.logger.warn('pi daemon: no daemonSessionId for this session — falling back to direct transport (no persistence)');
    return createSshPiTransport(opts);
  }
  return createSshPiChannelTransport(
    opts,
    (o) => {
      throw new Error('unreachable');
    },
    (o) => ({
      envViaStdin: undefined,
      envViaFile: o.env,
      daemonSessionId: opts.daemonSessionId,
    }),
  );
}

interface SshPiChannelOptions {
  envViaStdin: Record<string, string | undefined> | undefined;
  envViaFile: Record<string, string | undefined> | undefined;
  daemonSessionId: string | undefined;
}

function createSshPiChannelTransport(
  opts: SshPiTransportOptions,
  buildDirectCmd: (o: SshPiTransportOptions) => string,
  buildChannelOpts: (o: SshPiTransportOptions) => SshPiChannelOptions,
): PiTransport {
  const logger = opts.logger.child('pi-ssh-transport');
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

  let channel: ExecStreamHandle | null = null;
  let closed = false;
  let handshakeTimer: NodeJS.Timeout | null = null;
  let envWritten = false;

  const lineHandlers = new Set<PiLineHandler>();
  const oversizedHandlers = new Set<PiOversizedFrameHandler>();
  const closeHandlers = new Set<PiCloseHandler>();
  const stderrHandlers = new Set<(line: string) => void>();
  const pendingWrites: Array<{ line: string; resolve: () => void; reject: (err: Error) => void }> = [];
  let stderrBuffer = '';
  let skippingOversizedStderr = false;
  let stdoutBuffer = '';
  let skippingOversizedLine = false;
  let stdoutDecoder = new StringDecoder('utf8');
  let stdoutPendingParts: string[] = [];
  let stdoutPendingChars = 0;
  const takeStdoutPending = (text: string): string => {
    if (stdoutPendingParts.length === 0) return stdoutBuffer + text;
    const joined = `${stdoutBuffer}${stdoutPendingParts.join('')}${text}`;
    stdoutPendingParts = [];
    stdoutPendingChars = 0;
    return joined;
  };

  let flushedTail = false;
  const flushStdoutTail = (): void => {
    if (flushedTail) return;
    flushedTail = true;
    const tail = takeStdoutPending(stdoutDecoder.end());
    stdoutBuffer = '';
    if (!skippingOversizedLine && tail.trim().length > 0 && tail.length <= SSH_JSONL_MAX_BUFFER_CHARS) {
      fireLine(tail.endsWith('\r') ? tail.slice(0, -1) : tail);
    }
  };

  const fireClose = (info: PiTransportCloseInfo): void => {
    if (closed) return;
    closed = true;
    flushStdoutTail();
    if (!skippingOversizedStderr && stderrBuffer) emitStderrLine(stderrBuffer);
    stderrBuffer = '';
    if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
    clearBackpressureTimer();
    clearDrainListener();
    waitingDrain = false;
    const err = new Error(`pi ssh transport closed: ${info.reason}`);
    if (drainingWrite) {
      const active = drainingWrite;
      drainingWrite = null;
      active.reject(err);
    }
    for (const w of pendingWrites.splice(0)) w.reject(err);
    try { channel?.kill(); } catch { }
    channel = null;
    for (const handler of closeHandlers) {
      try { handler(info); } catch { }
    }
  };

  const fireLine = (line: string): void => {
    for (const handler of lineHandlers) handler(line);
  };

  const fireOversizedFrame = (): void => {
    for (const handler of oversizedHandlers) {
      try { handler(); } catch { }
    }
  };

  const fireStderr = (line: string): void => {
    for (const handler of stderrHandlers) handler(line);
  };

  const emitStderrLine = (line: string): void => {
    if (!line.trim()) return;
    const redacted = redactCredentialText(redactSensitiveText(line.replace(/\r$/, '')));
    logger.warn('pi ssh stderr', { line: redacted.slice(0, 500) });
    fireStderr(redacted);
  };
  const consumeStderr = (chunk: string): void => {
    if (closed) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline === -1 ? chunk.length : newline;
      if (!skippingOversizedStderr) {
        if (stderrBuffer.length + end - start > MAX_STDERR_LINE_CHARS) {
          stderrBuffer = '';
          skippingOversizedStderr = true;
        } else {
          stderrBuffer += chunk.slice(start, end);
        }
      }
      if (newline === -1) break;
      if (!skippingOversizedStderr) emitStderrLine(stderrBuffer);
      stderrBuffer = '';
      skippingOversizedStderr = false;
      start = newline + 1;
    }
  };

  let backpressureTimer: NodeJS.Timeout | null = null;
  let unsubscribeDrain: (() => void) | null = null;
  let waitingDrain = false;
  let drainingWrite: { resolve: () => void; reject: (err: Error) => void } | null = null;
  const clearBackpressureTimer = (): void => {
    if (backpressureTimer) { clearTimeout(backpressureTimer); backpressureTimer = null; }
  };
  const clearDrainListener = (): void => {
    if (unsubscribeDrain) {
      const off = unsubscribeDrain;
      unsubscribeDrain = null;
      try {
        if (typeof off === 'function') off();
      } catch { }
    }
  };
  const isTransportClosed = (): boolean => closed;
  const drainPending = (): void => {
    while (!waitingDrain && !closed && channel && pendingWrites.length > 0) {
      const next = pendingWrites[0]!;
      let ok = false;
      try {
        ok = channel.write(next.line + '\n');
      } catch (err) {
        if (pendingWrites[0] === next) pendingWrites.shift();
        next.reject(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      if (isTransportClosed()) return;
      if (pendingWrites[0] === next) pendingWrites.shift();
      if (ok) {
        next.resolve();
        continue;
      }
      waitingDrain = true;
      drainingWrite = { resolve: next.resolve, reject: next.reject };
      clearBackpressureTimer();
      backpressureTimer = setTimeout(() => {
        backpressureTimer = null;
        waitingDrain = false;
        clearDrainListener();
        fireClose({
          code: null,
          signal: null,
          reason: 'pi ssh write backpressure timeout (channel stuck?)',
        });
      }, BACKPRESSURE_TIMEOUT_MS);
      backpressureTimer.unref?.();
      clearDrainListener();
      let off: (() => void) | null = null;
      let drainedSync: boolean = false;
      const onChannelDrain = (): void => {
        if (off) {
          if (unsubscribeDrain === off) unsubscribeDrain = null;
          const unsub = off;
          off = null;
          try {
            if (typeof unsub === 'function') unsub();
          } catch { }
        } else {
          drainedSync = true;
        }
        if (closed || !waitingDrain) return;
        waitingDrain = false;
        clearBackpressureTimer();
        const settled = drainingWrite;
        drainingWrite = null;
        settled?.resolve();
        drainPending();
      };
      off = channel.onDrain(onChannelDrain);
      if (drainedSync || isTransportClosed()) {
        const unsub = off;
        off = null;
        try {
          if (typeof unsub === 'function') unsub();
        } catch { }
      } else {
        unsubscribeDrain = off;
      }
    }
  };

  const writeLine = (line: string): Promise<void> => {
    if (closed) return Promise.reject(new Error('pi ssh transport already closed'));
    if (pendingWrites.length >= MAX_PENDING_WRITES) {
      fireClose({
        code: null,
        signal: null,
        reason: `pi ssh write queue overflow (${MAX_PENDING_WRITES} pending — channel stuck?)`,
      });
      return Promise.reject(new Error('pi ssh transport write queue overflow'));
    }
    return new Promise<void>((resolve, reject) => {
      pendingWrites.push({ line, resolve, reject });
      if (channel && envWritten) drainPending();
    });
  };

  void (async () => {
    try {
      const chanOpts = buildChannelOpts(opts);
      let cmd: string;
      if (chanOpts.daemonSessionId) {
        cmd = await buildPiManagerDaemonCmd(opts, chanOpts, logger);
      } else {
        cmd = buildDirectCmd(opts);
      }

      const lateChannel = await opts.remoteHost.execStream(cmd, { timeoutMs: handshakeTimeoutMs });
      if (closed) {
        try { lateChannel.kill(); } catch { }
        return;
      }
      channel = lateChannel;
      const ch = channel;
      if (!chanOpts.daemonSessionId && chanOpts.envViaStdin) {
        const envEntries = Object.entries(chanOpts.envViaStdin).filter(([, v]) => v !== undefined);
        for (const [k, v] of envEntries) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /[\r\n\0]/.test(v!)) {
            fireClose({
              code: null,
              signal: null,
              reason: `unsafe env entry ${JSON.stringify(k)} — key must be [A-Za-z_][A-Za-z0-9_]*, value must not contain newlines or NUL`,
            });
            ch.kill();
            return;
          }
        }
        const envLines = envEntries.map(([k, v]) => `${k}=${v}`);
        ch.write(envLines.join('\n') + '\n\n');
      }
      ch.onStdoutBytes((chunk: Buffer) => {
        if (closed) return;
        if (handshakeTimer) { clearTimeout(handshakeTimer); handshakeTimer = null; }
        const text = stdoutDecoder.write(chunk);
        if (
          !skippingOversizedLine &&
          !text.includes('\n') &&
          stdoutBuffer.length + stdoutPendingChars + text.length <= SSH_JSONL_MAX_BUFFER_CHARS
        ) {
          if (text.length > 0) {
            stdoutPendingParts.push(text);
            stdoutPendingChars += text.length;
          }
          drainPending();
          return;
        }
        stdoutBuffer = takeStdoutPending(text);
        while (true) {
          if (skippingOversizedLine) {
            const newlineIndex = stdoutBuffer.indexOf('\n');
            if (newlineIndex === -1) {
              stdoutBuffer = '';
              stdoutDecoder = new StringDecoder('utf8');
              break;
            }
            stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
            skippingOversizedLine = false;
            continue;
          }
          const newlineIndex = stdoutBuffer.indexOf('\n');
          if (newlineIndex === -1) {
            if (stdoutBuffer.length > SSH_JSONL_MAX_BUFFER_CHARS) {
              logger.warn('pi ssh stdout buffer exceeded limit — discarding until next newline', {
                hostId: opts.remoteHost.id,
                bytes: stdoutBuffer.length,
              });
              skippingOversizedLine = true;
              fireOversizedFrame();
              stdoutBuffer = '';
              stdoutDecoder = new StringDecoder('utf8');
            }
            break;
          }
          if (newlineIndex > SSH_JSONL_MAX_BUFFER_CHARS) {
            logger.warn('pi ssh stdout discarded oversized JSONL frame', {
              hostId: opts.remoteHost.id,
              bytes: newlineIndex,
            });
            fireOversizedFrame();
            stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
            continue;
          }
          let line = stdoutBuffer.slice(0, newlineIndex);
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line.trim().length === 0) continue;
          fireLine(line);
        }
        drainPending();
      });
      envWritten = true;
      drainPending();
      ch.onStderr(consumeStderr);
      ch.onClose((info) => {
        if (!closed) {
          const reason = info.signal
            ? `ssh channel closed (signal=${info.signal})`
            : `ssh channel closed (exit code=${info.code ?? 'null'})`;
          const signal = (info.signal ?? null) as NodeJS.Signals | null;
          fireClose({ code: info.code ?? null, signal, reason });
        }
      });
      ch.onError((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        fireClose({ code: null, signal: null, reason: `ssh channel error: ${msg}` });
      });

    } catch (err) {
      logger.error('pi ssh transport setup failed', {
        hostId: opts.remoteHost.id,
        stage: 'setup',
        channelEstablished: channel !== null,
        pendingWrites: pendingWrites.length,
        error: err instanceof Error ? err.message : String(err),
      });
      fireClose({
        code: null,
        signal: null,
        reason: `execStream failed: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
  })();

  handshakeTimer = setTimeout(() => {
    if (closed) return;
    if (pendingWrites.length === 0) {
      handshakeTimer = null;
      return;
    }
    const reason = `ssh handshake timeout after ${handshakeTimeoutMs}ms (channel established: ${channel !== null})`;
    logger.error('pi ssh handshake timeout', {
      hostId: opts.remoteHost.id,
      stage: 'handshake',
      timeoutMs: handshakeTimeoutMs,
      channelEstablished: channel !== null,
      pendingWrites: pendingWrites.length,
    });
    try { channel?.kill(); } catch { }
    fireClose({ code: null, signal: null, reason });
  }, handshakeTimeoutMs);
  handshakeTimer.unref?.();

  return {
    writeLine,

    onLine(handler: PiLineHandler): () => void {
      lineHandlers.add(handler);
      return () => { lineHandlers.delete(handler); };
    },

    onStderr(handler: (line: string) => void): () => void {
      stderrHandlers.add(handler);
      return () => { stderrHandlers.delete(handler); };
    },

    onClose(handler: PiCloseHandler): () => void {
      closeHandlers.add(handler);
      return () => { closeHandlers.delete(handler); };
    },

    onOversizedFrame(handler: PiOversizedFrameHandler): () => void {
      oversizedHandlers.add(handler);
      return () => { oversizedHandlers.delete(handler); };
    },

    async close(reason = 'pi ssh transport close()'): Promise<void> {
      if (closed) return;
      fireClose({ code: null, signal: null, reason });
    },

    get pid(): undefined {
      return undefined;
    },

    isClosed(): boolean {
      return closed;
    },

    get remoteBinaryPath(): string {
      return opts.binaryPath;
    },

    async killRemoteSession(): Promise<void> {
      const chanOpts = buildChannelOpts(opts);
      if (!chanOpts.daemonSessionId) return;
      await killRemotePiManagerSession(
        opts.remoteHost,
        chanOpts.daemonSessionId,
        logger,
      );
    },
  };
}

export async function killRemotePiManagerSession(
  remoteHost: RemoteHost,
  sessionId: string,
  logger?: Logger,
): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    throw new Error(`pi daemon: unsafe sessionId ${JSON.stringify(sessionId)} — only [A-Za-z0-9_-]{1,128} allowed`);
  }
  try {
    await piManagerKill(remoteHost, logger ?? remoteHostLogger, sessionId);
  } catch (err) {
    if ((err as { code?: string })?.code === 'SESSION_NOT_FOUND') {
      logger?.debug?.('pi killRemoteSession: session already gone (idempotent success)', { sessionId });
      return;
    }
    throw err;
  }
}

const remoteHostLogger: Logger = {
  debug: () => undefined,
  info: (msg, ctx) => console.log('[pi-ssh]', msg, ctx ?? ''),
  warn: (msg, ctx) => console.error('[pi-ssh][warn]', msg, ctx ?? ''),
  error: (msg, ctx) => console.error('[pi-ssh][error]', msg, ctx ?? ''),
  child: () => remoteHostLogger,
};

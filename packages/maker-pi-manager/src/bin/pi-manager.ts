import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ManagerServer } from '../server.js';
import { PiSessionRegistry, scrubCredentialText } from '../session-registry.js';
import {
  METHODS,
  NOTIFICATIONS,
  PI_MANAGER_BUNDLE_VERSION,
  PROTOCOL_VERSION,
  type PiEnsureParams,
  type PiEnsureResult,
  type PiKillParams,
  type PiListResult,
} from '../protocol.js';

const MANAGER_VERSION = PI_MANAGER_BUNDLE_VERSION;

interface ParsedArgs {
  command: 'daemon' | 'bridge' | 'version' | 'help';
  socket?: string;
  detach?: boolean;
  inner?: boolean;
  logFile?: string;
  bridgeSock?: string;
  idleTimeoutSeconds?: number;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const rest = argv.slice(2);
  if (rest.length === 0 || rest[0] === '--help' || rest[0] === '-h') {
    return { command: 'help' };
  }
  if (rest[0] === '--version' || rest[0] === '-v') {
    return { command: 'version' };
  }
  if (rest[0] === 'bridge') {
    let socket: string | undefined;
    for (let i = 1; i < rest.length; i++) {
      const [flag, inlineValue] = splitFlag(rest[i]);
      if (flag === '--socket' || flag === '-s') {
        socket = inlineValue ?? rest[i + 1];
        if (inlineValue === undefined) i++;
      } else {
        console.error(`pi-manager bridge: unknown option "${rest[i]}"`);
        process.exit(2);
      }
    }
    if (!socket) {
      console.error('pi-manager bridge: --socket <path> is required');
      process.exit(2);
    }
    return { command: 'bridge', bridgeSock: socket };
  }
  if (rest[0] === 'daemon') {
    let socket: string | undefined;
    let detach = false;
    let inner = false;
    let logFile: string | undefined;
    let idleTimeoutSeconds: number | undefined;
    for (let i = 1; i < rest.length; i++) {
      const [flag, inlineValue] = splitFlag(rest[i]);
      if (flag === '--socket' || flag === '-s') {
        socket = inlineValue ?? rest[i + 1];
        if (inlineValue === undefined) i++;
      } else if (flag === '--detach') {
        detach = true;
      } else if (flag === '--inner') {
        inner = true;
      } else if (flag === '--log-file') {
        logFile = inlineValue ?? rest[i + 1];
        if (inlineValue === undefined) i++;
      } else if (flag === '--idle-timeout') {
        const raw = (inlineValue ?? rest[i + 1] ?? '').trim();
        if (!/^(0|[1-9]\d*)$/.test(raw)) {
          console.error('pi-manager daemon: --idle-timeout must be a non-negative integer (seconds)');
          process.exit(2);
        }
        idleTimeoutSeconds = Number(raw);
        if (inlineValue === undefined) i++;
      } else {
        console.error(`pi-manager daemon: unknown option "${rest[i]}"`);
        process.exit(2);
      }
    }
    if (!socket) {
      console.error('pi-manager daemon: --socket <path> is required');
      process.exit(2);
    }
    if (detach && !logFile) {
      console.error('pi-manager daemon: --log-file <path> is required with --detach');
      process.exit(2);
    }
    return { command: 'daemon', socket, detach, inner, logFile, idleTimeoutSeconds };
  }
  console.error(`pi-manager: unknown command "${rest[0]}"`);
  return { command: 'help' };
}

export function splitFlag(arg: string): [string, string | undefined] {
  if (arg.startsWith('--') || arg.startsWith('-')) {
    const eq = arg.indexOf('=');
    if (eq > 0) return [arg.slice(0, eq), arg.slice(eq + 1)];
  }
  return [arg, undefined];
}

function printHelp(): void {
  console.error(
    [
      'pi-manager — Cindy pi remote daemon',
      '',
      'Commands:',
      '  pi-manager daemon --socket <path>             Run daemon in the foreground',
      '  pi-manager daemon --socket <path> --detach \\  Re-spawn self as detached',
      '         --log-file <path>                      background process, print PID',
      '                                            to stdout, exit. The grandchild',
      '                                            becomes the actual daemon.',
      '  pi-manager bridge --socket <path>             Pipe stdin/stdout to/from the',
      '                                            session unix socket (replaces',
      '                                            `nc -U` for hosts without nc).',
      '  pi-manager --version                          Print version info as JSON',
      '  pi-manager --help                             Print this message',
      '',
      `Manager version: ${MANAGER_VERSION}`,
      `Protocol version: ${PROTOCOL_VERSION}`,
    ].join('\n'),
  );
}

function selfDetachAndExit(socketPath: string, logFile: string): void {
  const logFd = fs.openSync(logFile, 'a', 0o600);
  const child = spawn(
    process.execPath,
    [process.argv[1], 'daemon', '--socket', socketPath, '--inner'],
    {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    },
  );
  child.unref();
  fs.closeSync(logFd);
  if (!child.pid) {
    process.stderr.write('[pi-mgr] selfDetachAndExit: spawn returned no PID — grandchild failed to start\n');
    process.exit(1);
  }
  process.stdout.write(`${child.pid}\n`, () => {
    process.exit(0);
  });
}

export function printVersion(): void {
  process.stdout.write(
    JSON.stringify({
      managerVersion: MANAGER_VERSION,
      protocolVersion: PROTOCOL_VERSION,
    }) + '\n',
  );
}

function runBridge(sockPath: string): void {
  const sock = net.createConnection(sockPath);
  const connectTimer = setTimeout(() => {
    console.error(`[pi-mgr] bridge connect timed out: ${sockPath}`);
    sock.destroy();
    process.exit(1);
  }, 10_000);
  sock.on('connect', () => {
    clearTimeout(connectTimer);
    process.stdin.pipe(sock);
    sock.pipe(process.stdout);
  });
  sock.on('error', (err) => {
    clearTimeout(connectTimer);
    console.error(`[pi-mgr] bridge error: ${err.message}`);
    process.exit(1);
  });
  process.stdin.on('end', () => {
    sock.end();
  });
  sock.on('close', () => {
    flushAndExit();
  });
}

function flushAndExit(code = 0): void {
  process.stdout.write('', () => {
    process.exit(code);
  });
}

function installCrashGuards(): void {
  const crashDetail = (err: unknown): string => {
    const e = err instanceof Error ? err : new Error(String(err));
    const stack = e.stack
      ? e.stack.split('\n').slice(0, 8).join('\n')
      : '(no stack)';
    return scrubCredentialText(`${e.name}: ${e.message}\n${stack}`).slice(0, 2000);
  };
  process.on('uncaughtException', (err) => {
    console.error('[pi-mgr] uncaughtException (daemon stays alive):', crashDetail(err));
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[pi-mgr] unhandledRejection (daemon stays alive):', crashDetail(reason));
  });
}

const SENSITIVE_ENV_KEY_PREFIXES = [
  'ANTHROPIC_',
  'CLAUDE_CODE_',
  'CINDY_PI_',
  'OPENAI_',
  'CODEX_',
  'GOOGLE_',
  'GEMINI_',
  'AZURE_',
  'MISTRAL_',
  'DEEPSEEK_',
  'REPLICATE_',
  'GROQ_',
  'TOGETHER_',
  'COHERE_',
  'AWS_',
  'GITHUB_',
  'GITLAB_',
  'HF_',
  'TAVILY_',
  'BRAVE_',
  'XAI_',
  'OPENROUTER_',
  'PERPLEXITY_',
  'VOYAGE_',
  'ANYSCALE_',
  'FIREWORKS_',
  'NVIDIA_',
] as const;

const SENSITIVE_ENV_KEY_SUFFIXES = [
  '_API_KEY',
  '_SECRET',
  '_TOKEN',
  '_AUTH',
  '_PASSWORD',
  '_PASSWD',
] as const;

const SENSITIVE_ENV_KEY_EXACT = new Set<string>([
  'API_KEY',
  'SECRET',
  'TOKEN',
  'AUTH',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'CREDENTIALS',
  'ACCESS_TOKEN',
  'AUTH_TOKEN',
  'API_TOKEN',
]);

export function stripSensitiveEnv(): string[] {
  const stripped: string[] = [];
  for (const key of Object.keys(process.env)) {
    const upper = key.toUpperCase();
    if (
      SENSITIVE_ENV_KEY_PREFIXES.some((p) => upper.startsWith(p))
      || SENSITIVE_ENV_KEY_SUFFIXES.some((s) => upper.endsWith(s))
      || SENSITIVE_ENV_KEY_EXACT.has(upper)
    ) {
      delete process.env[key];
      stripped.push(key);
    }
  }
  return stripped;
}

async function runDaemon(
  socketPath: string,
  registryBase: string,
  idleTimeoutSeconds?: number,
): Promise<void> {
  installCrashGuards();
  try { process.chdir('/'); } catch { }
  const stripped = stripSensitiveEnv();
  if (stripped.length > 0) {
    console.error('[pi-mgr] stripped sensitive env keys at boot:', stripped.join(', '));
  }

  const daemonDir = registryBase;
  const sockDir = path.join(daemonDir, 'socks');
  const envDir = path.join(daemonDir, 'env');
  const server = new ManagerServer({
    socketPath,
    managerVersion: MANAGER_VERSION,
  });
  const registry = new PiSessionRegistry({
    sockDir,
    envDir,
    ...(idleTimeoutSeconds !== undefined
      ? { idleTimeoutMs: idleTimeoutSeconds * 1000 }
      : {}),
    onSessionClosed: (sessionId, reason, detail) => {
      const notification = {
        type: 'notification',
        method: NOTIFICATIONS.SESSION_CLOSED,
        params: { sessionId, reason, ...(detail !== undefined ? { detail } : {}) },
      } as const;
      server.notifyAll(notification);
    },
  });

  server.setHandler(METHODS.PI_ENSURE, async (params) => {
    const p = (params ?? {}) as Partial<PiEnsureParams>;
    if (typeof p.sessionId !== 'string' || typeof p.cmd !== 'string' || typeof p.envHash !== 'string'
      || typeof p.env !== 'object' || p.env === null) {
      throw makeError('INVALID_PARAMS', 'pi/ensure requires sessionId, cmd, env, envHash');
    }
    const result = await registry.ensure(
      p.sessionId,
      p.cmd,
      p.env as Record<string, string>,
      p.envHash,
      p.restart === true,
    );
    return result satisfies PiEnsureResult;
  });

  server.setHandler(METHODS.PI_KILL, async (params) => {
    const p = (params ?? {}) as Partial<PiKillParams>;
    if (typeof p.sessionId !== 'string') {
      throw makeError('INVALID_PARAMS', 'pi/kill requires sessionId');
    }
    await registry.kill(p.sessionId);
    return {};
  });

  server.setHandler(METHODS.PI_LIST, async () => {
    const result: PiListResult = { sessions: registry.list() };
    return result;
  });

  server.setHandler(METHODS.PI_SHUTDOWN, async () => {
    registry.beginShutdown();
    setTimeout(() => {
      void (async () => {
        try {
          await registry.shutdownAll('killed');
        } catch (err) {
          console.error(
            '[pi-mgr] pi/shutdown: sessions survived SIGKILL — refusing clean exit; credentials may leak',
            err instanceof Error ? err.message : String(err),
          );
          process.exit(1);
          return;
        }
        registry.close();
        await server.stop();
        process.exit(0);
      })();
    }, 50);
    return {};
  });

  const pidFile = path.join(daemonDir, 'pi-manager.pid');
  let shutdownStarted = false;
  const shutdown = async (): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    try {
      await registry.shutdownAll('killed');
      registry.close();
      await server.stop();
      try { fs.unlinkSync(pidFile); } catch { }
      process.exit(0);
    } catch (err) {
      console.error('[pi-mgr] shutdown failed, forcing exit:', String(err instanceof Error ? err.message : err));
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGHUP', () => void shutdown());
  process.on('SIGQUIT', () => void shutdown());

  await server.start();
  console.error(`[pi-mgr] daemon ready (version ${MANAGER_VERSION}, protocol ${PROTOCOL_VERSION})`);
}

function makeError(code: 'INVALID_PARAMS', message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  switch (args.command) {
    case 'help':
      printHelp();
      process.exit(0);
      break;
    case 'version':
      printVersion();
      process.exit(0);
      break;
    case 'bridge':
      runBridge(args.bridgeSock!);
      break;
    case 'daemon': {
      if (args.detach && !args.inner) {
        selfDetachAndExit(args.socket!, args.logFile!);
        return;
      }
      const registryBase = args.socket ? path.dirname(args.socket) : '.';
      await runDaemon(args.socket!, registryBase, args.idleTimeoutSeconds);
      break;
    }
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  if (import.meta.url === pathToFileURL(entry).href) return true;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  void main();
}

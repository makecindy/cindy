import { createLogger } from '../logger.js';
import { TerminalScreen } from './terminal-screen.js';

export interface SetupTokenTerminal {
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number }) => void): unknown;
  kill(signal?: string): void;
}

export type SpawnSetupTokenTerminal = (
  binary: string,
  args: string[],
  options: { cols: number; rows: number; env: Record<string, string>; cwd: string; name: string },
) => SetupTokenTerminal;

export type ClaudeSetupTokenResult =
  | { ok: true; token: string }
  | { ok: false; reason: 'login_cancelled' | 'timeout' | 'local_unavailable' | 'login_failed' | 'token_not_permitted' };

const COLS = 2000;
const ROWS = 60;
const TOKEN = /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{80,}$/;
const CREATED = /token created successfully|\blong-lived authentication token created$/i;
const AFTER_TOKEN = /Store this token securely/i;
const NOT_PERMITTED = /does not permit/i;
const SETTLE_MS = 250;
const log = createLogger('claude-native-cli');

function tokenLines(lines: readonly string[]): string[] {
  return lines.map(line => line.trim()).filter(line => TOKEN.test(line));
}

export function readSetupTokenScreen(lines: readonly string[]): string | null {
  if (!lines.some(line => CREATED.test(line)) || !lines.some(line => AFTER_TOKEN.test(line))) return null;
  const tokens = tokenLines(lines);
  return tokens.length === 1 ? tokens[0] : null;
}

export function runClaudeSetupToken(options: {
  binary: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal: AbortSignal;
  timeoutMs: number;
  spawn: SpawnSetupTokenTerminal;
}): Promise<ClaudeSetupTokenResult> {
  if (options.signal.aborted) return Promise.resolve({ ok: false, reason: 'login_cancelled' });
  const env: Record<string, string> = { TERM: 'xterm-256color' };
  for (const [key, value] of Object.entries(options.env)) if (typeof value === 'string') env[key] = value;
  let terminal: SetupTokenTerminal;
  try {
    terminal = options.spawn(options.binary, ['setup-token'], {
      cols: COLS, rows: ROWS, env, cwd: options.cwd, name: 'xterm-256color',
    });
  } catch {
    return Promise.resolve({ ok: false, reason: 'local_unavailable' });
  }
  return new Promise((resolve) => {
    const screen = new TerminalScreen(COLS, ROWS);
    let settled = false;
    let candidate: string | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: ClaudeSetupTokenResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(settleTimer);
      options.signal.removeEventListener('abort', onAbort);
      try { terminal.kill(); } catch { }
      resolve(result);
    };
    const onAbort = () => finish({ ok: false, reason: 'login_cancelled' });
    const timeout = setTimeout(() => finish({ ok: false, reason: 'timeout' }), options.timeoutMs);
    options.signal.addEventListener('abort', onAbort, { once: true });
    const inspect = () => {
      if (settled) return;
      const lines = screen.lines();
      const token = readSetupTokenScreen(lines);
      if (!token) {
        candidate = null;
        if (lines.some(line => NOT_PERMITTED.test(line))) finish({ ok: false, reason: 'token_not_permitted' });
        return;
      }
      if (candidate === token) finish({ ok: true, token });
      else {
        candidate = token;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(inspect, SETTLE_MS);
      }
    };
    terminal.onData((data) => {
      if (settled) return;
      screen.write(data);
      const token = readSetupTokenScreen(screen.lines());
      if (token !== candidate) candidate = null;
      clearTimeout(settleTimer);
      settleTimer = setTimeout(inspect, SETTLE_MS);
    });
    terminal.onExit(({ exitCode }) => {
      if (settled) return;
      const lines = screen.lines();
      const token = readSetupTokenScreen(lines);
      if (token) finish({ ok: true, token });
      else if (lines.some(line => NOT_PERMITTED.test(line))) finish({ ok: false, reason: 'token_not_permitted' });
      else {
        log.warn('claude setup-token exited without a recognized token', {
          exitCode,
          sawSuccessTitle: lines.some(line => CREATED.test(line)),
          sawStorageHint: lines.some(line => AFTER_TOKEN.test(line)),
          tokenLineCount: tokenLines(lines).length,
        });
        finish({ ok: false, reason: 'login_failed' });
      }
    });
  });
}

import { createHmac, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { TerminalPromptRequest } from '../service.js';
import { createSystemProcessProbe, verifyAskpassChain, verifyAskpassRecoveryChain, type ProcessProbe, type VerifiedAsker } from './processChain.js';

export const INPUT_HANDOFF_ROUTE_ENV = 'CINDY_INPUT_HANDOFF_ROUTE';
const ROUTE_HEADER = 'x-cindy-route';
const PID_HEADER = 'x-cindy-pid';
const PROMPT_MAX_BYTES = 4096;

export interface AuthRecoveryRequest {
  sessionId: string;
  prompt: string;
  asker: VerifiedAsker;
}

export interface AskpassHostDeps {
  getAuthRecovery?(request: AuthRecoveryRequest): Promise<string | null>;
  startTerminalPrompt(request: TerminalPromptRequest): { ok: true; abandon?(): void } | { ok: false };
  isDisabledForSession(sessionId: string): Promise<boolean>;
  probe?: ProcessProbe;
  uid?: number;
  tmpRoot?: string;
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  logger?: { warn(message: string, context?: Record<string, unknown>): void };
}

export function askpassHelperScript(socketPath: string): string {
  const quoted = `'${socketPath.replace(/'/g, `'\\''`)}'`;
  return [
    '#!/bin/sh',
    '# Cindy input handoff: asks the owner for the password this program needs.',
    `sock=${quoted}`,
    `route="\${${INPUT_HANDOFF_ROUTE_ENV}:-}"`,
    '[ -n "$route" ] && [ -S "$sock" ] || exit 1',
    'curl=/usr/bin/curl',
    '[ -x "$curl" ] || exit 1',
    'if [ "${CINDY_INPUT_HANDOFF_PREFER_TERMINAL:-}" != "1" ]; then',
    `  recovery=$("$curl" -sf --max-time 25 --unix-socket "$sock" \\`,
    `    -H "${ROUTE_HEADER}: $route" -H "${PID_HEADER}: $$" \\`,
    '    --data-urlencode "prompt=$1" http://cindy/auth-recovery) || recovery=',
    '  if [ -n "$recovery" ]; then',
    '    printf "%s\\n" "$recovery" >&2',
    '    exit 1',
    '  fi',
    'fi',
    `exec "$curl" -sS -f --no-buffer --max-time 3700 --unix-socket "$sock" \\`,
    `  -H "${ROUTE_HEADER}: $route" -H "${PID_HEADER}: $$" \\`,
    '  --data-urlencode "prompt=$1" http://cindy/askpass',
    '',
  ].join('\n');
}

export class AskpassHost {
  private dir: string | null = null;
  private server: http.Server | null = null;
  private preparing: Promise<void> | null = null;
  private lifecycleGeneration = 0;
  private exitCleanupRegistered = false;
  private readonly pendingCleanupDirs = new Set<string>();
  private readonly key = randomBytes(32);
  private readonly routes = new Map<string, string>();
  private readonly probe: ProcessProbe;
  private readonly uid: number;
  private readonly platform: NodeJS.Platform;
  private readonly onProcessExit = () => {
    this.exitCleanupRegistered = false;
    const dirs = new Set(this.pendingCleanupDirs);
    this.pendingCleanupDirs.clear();
    if (this.dir) {
      dirs.add(this.dir);
      this.dir = null;
    }
    for (const dir of dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
      }
    }
  };

  constructor(private readonly deps: AskpassHostDeps) {
    this.platform = deps.platform ?? process.platform;
    this.probe = deps.probe ?? createSystemProcessProbe(this.platform);
    this.uid = deps.uid ?? (process.getuid?.() ?? -1);
  }

  get supported(): boolean {
    return (this.platform === 'darwin' || this.platform === 'linux') && this.uid >= 0;
  }

  get socketPath(): string | null {
    return this.dir ? path.join(this.dir, 's') : null;
  }

  get helperPath(): string | null {
    return this.dir ? path.join(this.dir, 'askpass') : null;
  }

  prepare(): Promise<void> {
    if (!this.supported) return Promise.resolve();
    this.preparing ??= this.doPrepare().finally(() => { this.preparing = null; });
    return this.preparing;
  }

  envFor(sessionId: string): Record<string, string> {
    const helper = this.helperPath;
    if (!this.supported || !helper || !sessionId) return {};
    void this.prepare();
    const route = createHmac('sha256', this.key).update(sessionId).digest('base64url').slice(0, 32);
    this.routes.set(route, sessionId);
    const base = this.deps.baseEnv ?? process.env;
    const wanted: Record<string, string> = {
      [INPUT_HANDOFF_ROUTE_ENV]: route,
      SUDO_ASKPASS: helper,
      SSH_ASKPASS: helper,
      SSH_ASKPASS_REQUIRE: 'force',
      GIT_ASKPASS: helper,
    };
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(wanted)) {
      if (name === INPUT_HANDOFF_ROUTE_ENV || !base[name]) out[name] = value;
    }
    if (!out.SSH_ASKPASS) delete out.SSH_ASKPASS_REQUIRE;
    return out;
  }

  private syncExitCleanup(): void {
    const needed = this.dir !== null || this.pendingCleanupDirs.size > 0;
    if (needed && !this.exitCleanupRegistered) {
      this.exitCleanupRegistered = true;
      process.once('exit', this.onProcessExit);
    } else if (!needed && this.exitCleanupRegistered) {
      process.removeListener('exit', this.onProcessExit);
      this.exitCleanupRegistered = false;
    }
  }

  private async teardownCurrent(): Promise<void> {
    const server = this.server;
    this.server = null;
    const dir = this.dir;
    this.dir = null;
    if (dir) this.pendingCleanupDirs.add(dir);
    this.syncExitCleanup();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      this.pendingCleanupDirs.delete(dir);
    }
    this.syncExitCleanup();
  }

  async close(): Promise<void> {
    this.lifecycleGeneration += 1;
    await this.teardownCurrent();
  }

  private async doPrepare(): Promise<void> {
    const generation = this.lifecycleGeneration;
    if (this.dir && this.server?.listening) {
      const socketPath = this.socketPath!;
      const helperPath = this.helperPath!;
      const alive = await stat(socketPath).then((s) => s.isSocket(), () => false)
        && await stat(helperPath).then((s) => s.isFile(), () => false);
      if (alive || this.lifecycleGeneration !== generation) return;
      await this.teardownCurrent();
      if (this.lifecycleGeneration !== generation) return;
    }
    const dir = await mkdtemp(path.join(this.deps.tmpRoot ?? os.tmpdir(), 'cindy-ih-'));
    let server: http.Server | null = null;
    try {
      await chmod(dir, 0o700);
      const socket = path.join(dir, 's');
      await writeFile(path.join(dir, 'askpass'), askpassHelperScript(socket), { mode: 0o700 });
      server = http.createServer((req, res) => void this.handle(req, res));
      server.requestTimeout = 0;
      server.headersTimeout = 10_000;
      server.timeout = 0;
      const listeningServer = server;
      await new Promise<void>((resolve, reject) => {
        listeningServer.once('error', reject);
        listeningServer.listen(socket, () => {
          listeningServer.off('error', reject);
          resolve();
        });
      });
      await chmod(socket, 0o600).catch(() => undefined);
      if (this.lifecycleGeneration !== generation) {
        listeningServer.closeAllConnections?.();
        await new Promise<void>((resolve) => listeningServer.close(() => resolve()));
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        return;
      }
      this.dir = dir;
      this.server = listeningServer;
      this.syncExitCleanup();
    } catch (error) {
      if (server) {
        await new Promise<void>((resolve) => {
          try {
            server!.closeAllConnections?.();
            server!.close(() => resolve());
          } catch {
            resolve();
          }
        });
      }
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const refuse = (reason: string) => {
      if (reason) this.deps.logger?.warn('input handoff askpass refused', { reason });
      if (!res.headersSent) res.writeHead(403, { 'content-type': 'text/plain' });
      res.end();
    };
    const recovery = req.url === '/auth-recovery';
    if (req.method !== 'POST' || (!recovery && req.url !== '/askpass')) return refuse('request');
    const sessionId = this.routes.get(String(req.headers[ROUTE_HEADER] ?? ''));
    const pid = Number(req.headers[PID_HEADER]);
    const prompt = await readPrompt(req).catch(() => null);
    if (!sessionId || !Number.isSafeInteger(pid) || prompt === null) return refuse('request');
    const verdict = recovery
      ? await verifyAskpassRecoveryChain(this.probe, pid, this.helperPath ?? '\u0000', this.uid)
      : await verifyAskpassChain(this.probe, pid, this.socketPath ?? '\u0000', this.uid);
    if (!verdict.ok) return refuse(verdict.reason);
    if (await this.deps.isDisabledForSession(sessionId).catch(() => true)) return refuse('disabled');
    if (recovery) {
      const message = await this.deps.getAuthRecovery?.({ sessionId, prompt, asker: verdict.asker })
        .catch(() => null);
      if (req.socket.destroyed) return;
      if (await this.deps.isDisabledForSession(sessionId).catch(() => true)) return refuse('disabled');
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(message ?? '');
      return;
    }
    if (req.socket.destroyed) return;

    let settled = false;
    const started = this.deps.startTerminalPrompt({
      sessionId,
      prompt,
      program: verdict.asker.program,
      command: verdict.asker.command,
      answer: (value) => {
        if (settled) return;
        settled = true;
        if (value === null || res.destroyed) return refuse('');
        const body = Buffer.from(`${value}\n`, 'utf8');
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': body.length });
        res.end(body, () => body.fill(0));
      },
    });
    if (!started.ok) {
      settled = true;
      return refuse('');
    }
    res.on('close', () => {
      if (!settled) {
        settled = true;
        started.abandon?.();
      }
    });
  }
}

async function readPrompt(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > PROMPT_MAX_BYTES) throw new Error('too large');
    chunks.push(chunk as Buffer);
  }
  const prompt = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('prompt');
  if (prompt === null) throw new Error('missing');
  return prompt;
}

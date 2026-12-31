import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { CodexCommandGateAdapter, CodexCommandGateBinding } from '@cindy/maker-core';

import { COMMAND_QUEUE_WAIT_HARD_MAX_MS, type CommandConcurrencyGate } from './command-concurrency-gate.js';
import { isHeavyCommand } from './command-load.js';

const TOKEN_VARIABLE = 'CINDY_COMMAND_GATE_TOKEN';
const HOOK_TIMEOUT_SEC = (3 * COMMAND_QUEUE_WAIT_HARD_MAX_MS) / 1000;
const HOOK_MATCHER = '^Bash$';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const START_CONFIRMATION_MS = 10 * 60_000;

interface CodexCommandGateDeps {
  gate: () => CommandConcurrencyGate;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
  platform?: NodeJS.Platform;
  startConfirmationMs?: number;
}

interface Scope {
  id: string;
  token: Buffer;
  unconfirmed: Map<string, ReturnType<typeof setTimeout>>;
}

export function codexCommandHookArgs(command: string): string[] {
  const identity = JSON.stringify({
    event_name: 'pre_tool_use',
    hooks: [{ async: false, command, timeout: HOOK_TIMEOUT_SEC, type: 'command' }],
    matcher: HOOK_MATCHER,
  });
  const trustedHash = `sha256:${createHash('sha256').update(identity).digest('hex')}`;
  const handler = `{type="command",command=${JSON.stringify(command)},timeout=${HOOK_TIMEOUT_SEC}}`;
  const key = JSON.stringify('/<session-flags>/config.toml:pre_tool_use:0:0');
  return [
    '-c', `hooks.PreToolUse=[{matcher=${JSON.stringify(HOOK_MATCHER)},hooks=[${handler}]}]`,
    '-c', `hooks.state={${key}={trusted_hash=${JSON.stringify(trustedHash)}}}`,
  ];
}

export function createCodexCommandGate(deps: CodexCommandGateDeps): CodexCommandGateAdapter & { close(): void } {
  const scopes = new Map<string, Scope>();
  const startConfirmationMs = deps.startConfirmationMs ?? START_CONFIRMATION_MS;
  let listening: Promise<{ server: Server; port: number }> | undefined;

  function listen(): Promise<{ server: Server; port: number }> {
    listening ??= new Promise<{ server: Server; port: number }>((resolve, reject) => {
      const server = createServer((request, response) => {
        void answer(request, response).catch((error: unknown) => {
          deps.log.warn('codex command gate request failed, letting the command run', {
            error: error instanceof Error ? error.message : String(error),
          });
          if (!response.writableEnded) response.end('{}');
        });
      });
      server.requestTimeout = 0;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        resolve({ server, port: (server.address() as AddressInfo).port });
      });
    }).catch((error: unknown) => {
      listening = undefined;
      throw error;
    });
    return listening;
  }

  function scopeFor(request: IncomingMessage): Scope | undefined {
    const presented = createHash('sha256').update(request.headers.authorization ?? '').digest();
    return [...scopes.values()].find((scope) => timingSafeEqual(scope.token, presented));
  }

  async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const scope = scopeFor(request);
    if (!scope || request.method !== 'POST') {
      response.writeHead(403).end();
      return;
    }
    const cancelled = new AbortController();
    response.once('close', () => {
      if (!response.writableEnded) cancelled.abort();
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes <= MAX_BODY_BYTES) chunks.push(chunk);
    }
    const input = bytes <= MAX_BODY_BYTES
      ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as { tool_use_id?: unknown; tool_input?: { command?: unknown } }
      : {};
    const toolUseId = input.tool_use_id;
    if (typeof toolUseId === 'string' && isHeavyCommand(input.tool_input?.command)) {
      const gate = deps.gate();
      await gate.acquire({
        toolUseId, sessionId: scope.id, heavy: true, background: true, releasedOnExit: true, signal: cancelled.signal,
      });
      if (cancelled.signal.aborted || !scopes.has(scope.id)) gate.release(toolUseId, 'hook-cancelled', scope.id);
      else expectStart(scope, toolUseId);
    }
    if (!response.destroyed) response.end('{}');
  }

  function expectStart(scope: Scope, toolUseId: string): void {
    clearTimeout(scope.unconfirmed.get(toolUseId));
    const timer = setTimeout(() => {
      scope.unconfirmed.delete(toolUseId);
      deps.gate().release(toolUseId, 'never-started', scope.id);
    }, startConfirmationMs);
    timer.unref?.();
    scope.unconfirmed.set(toolUseId, timer);
  }

  function confirmStart(scope: Scope, toolUseId: string): void {
    clearTimeout(scope.unconfirmed.get(toolUseId));
    scope.unconfirmed.delete(toolUseId);
  }

  return {
    async bindAppServer(): Promise<CodexCommandGateBinding | undefined> {
      if ((deps.platform ?? process.platform) === 'win32') return undefined;
      let port: number;
      try {
        ({ port } = await listen());
      } catch (error) {
        deps.log.warn('codex command gate unavailable, Codex commands will not wait for a slot', {
          code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
        });
        return undefined;
      }
      const secret = randomBytes(24).toString('hex');
      const scope: Scope = {
        id: `codex-${randomBytes(8).toString('hex')}`,
        token: createHash('sha256').update(`Bearer ${secret}`).digest(),
        unconfirmed: new Map(),
      };
      scopes.set(scope.id, scope);
      const command = `curl -q -sS --noproxy '*' -m ${HOOK_TIMEOUT_SEC} -H "Authorization: Bearer $${TOKEN_VARIABLE}" `
        + `--data-binary @- http://127.0.0.1:${port}/command 2>/dev/null || true`;
      const releaseAll = (reason: string): void => {
        for (const timer of scope.unconfirmed.values()) clearTimeout(timer);
        scope.unconfirmed.clear();
        deps.gate().releaseSession(scope.id, reason);
      };
      return {
        extraArgs: codexCommandHookArgs(command),
        env: { [TOKEN_VARIABLE]: secret },
        commandStarted: (itemId) => confirmStart(scope, itemId),
        commandEnded: (itemId) => {
          confirmStart(scope, itemId);
          deps.gate().release(itemId, 'command-ended', scope.id);
        },
        releaseAll,
        dispose: () => {
          scopes.delete(scope.id);
          releaseAll('app-server-retired');
        },
      };
    },
    close(): void {
      scopes.clear();
      void listening?.then(({ server }) => {
        server.closeAllConnections();
        server.close();
      }, () => {});
      listening = undefined;
    },
  };
}

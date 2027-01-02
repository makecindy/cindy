import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalPromptRequest } from '../../service.js';
import { AskpassHost, INPUT_HANDOFF_ROUTE_ENV, type AskpassHostDeps } from '../host.js';

const runnable = process.platform === 'darwin' || process.platform === 'linux';

const hosts: AskpassHost[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));
  servers.splice(0).forEach((s) => s.close());
});

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { env, timeout: 30_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function nativeGitPath(): Promise<string> {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.resolve(directory || '.', 'git');
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
    }
  }
  throw new Error('git executable was not found on PATH');
}

async function setup(answers: Record<string, string>, options: Partial<AskpassHostDeps> = {}) {
  const prompts: TerminalPromptRequest[] = [];
  const host = new AskpassHost({
    isDisabledForSession: async () => false,
    baseEnv: {},
    ...options,
    startTerminalPrompt: (request) => {
      prompts.push(request);
      const key = Object.keys(answers).find((k) => request.prompt.startsWith(k));
      setTimeout(() => request.answer(key ? answers[key] : null), 10);
      return { ok: true };
    },
  });
  hosts.push(host);
  await host.prepare();
  const env = { ...host.envFor('task-1') };
  return { host, prompts, env };
}

describe.runIf(runnable)('代输入 askpass with real programs', () => {
  it('returns authentication recovery to the agent without asking the owner', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const recovery = 'CINDY_AUTH_ALTERNATIVE_AVAILABLE: inspect the connected plugin first';
    const { prompts, env } = await setup({}, { getAuthRecovery: async () => recovery });
    const result = await run(await nativeGitPath(), ['-c', 'credential.helper=', 'ls-remote', `http://127.0.0.1:${port}/r.git`], {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      ...env,
    });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(recovery);
    expect(prompts).toHaveLength(0);
  });

  it.each(['no alternative', 'probe failed', 'terminal requested'])('answers git over HTTP when %s; the value reaches only git', async (scenario) => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization ?? '');
      if (req.headers.authorization) res.writeHead(404).end();
      else res.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const { prompts, env } = await setup({ Username: 'someone', Password: 'synthetic-pass' }, {
      getAuthRecovery: async () => {
        if (scenario === 'probe failed') throw new Error('synthetic probe failure');
        return scenario === 'terminal requested' ? 'CINDY_AUTH_ALTERNATIVE_AVAILABLE' : null;
      },
    });

    const result = await run(await nativeGitPath(), ['-c', 'credential.helper=', 'ls-remote', `http://127.0.0.1:${port}/r.git`], {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      ...env,
      ...(scenario === 'terminal requested' ? { CINDY_INPUT_HANDOFF_PREFER_TERMINAL: '1' } : {}),
    });

    expect(result.stdout).not.toContain('synthetic-pass');
    expect(result.stderr).not.toContain('synthetic-pass');
    expect(result.stderr).not.toContain('synthetic probe failure');
    expect(result.stderr).not.toContain('CINDY_AUTH_ALTERNATIVE_AVAILABLE');
    expect(seen).toContain(`Basic ${Buffer.from('someone:synthetic-pass').toString('base64')}`);
    expect(prompts.map((p) => p.program)).toEqual(['git', 'git']);
    expect(prompts[0].command).toContain('ls-remote');
    expect(prompts[0].sessionId).toBe('task-1');
  });

  it('refuses the helper when the agent calls it directly', async () => {
    const { prompts, env, host } = await setup({ Password: 'synthetic-pass' });
    const result = await run('/bin/sh', ['-c', '"$SUDO_ASKPASS" "Password:"'], { PATH: process.env.PATH, ...env });
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe('');
    expect(prompts).toHaveLength(0);
    expect(env[INPUT_HANDOFF_ROUTE_ENV]).toBeTruthy();
    expect(host.helperPath).toBeTruthy();
  });

  it('refuses a route that was never given to a task', async () => {
    const { prompts, env } = await setup({ Password: 'synthetic-pass' });
    const result = await run('/bin/sh', ['-c', '"$SUDO_ASKPASS" "Password:"'], {
      PATH: process.env.PATH,
      ...env,
      [INPUT_HANDOFF_ROUTE_ENV]: 'forged',
    });
    expect(result.stdout).toBe('');
    expect(prompts).toHaveLength(0);
  });

  it('cleans up its temp directory when socket listen fails and removes exit listener on close', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'cindy-ih-fail-'));
    try {
      const listenSpy = vi.spyOn(http.Server.prototype, 'listen').mockImplementationOnce(function (this: http.Server) {
        queueMicrotask(() => this.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' })));
        return this;
      });
      const failingHost = new AskpassHost({
        isDisabledForSession: async () => false,
        startTerminalPrompt: () => ({ ok: false }),
        tmpRoot: scratch,
      });
      try {
        await expect(failingHost.prepare()).rejects.toThrow('EACCES');
      } finally {
        listenSpy.mockRestore();
      }
      expect(await readdir(scratch)).toEqual([]);

      const beforeListeners = process.listenerCount('exit');
      const okHost = new AskpassHost({
        isDisabledForSession: async () => false,
        startTerminalPrompt: () => ({ ok: false }),
        tmpRoot: scratch,
      });
      await okHost.prepare();
      expect(process.listenerCount('exit')).toBe(beforeListeners + 1);
      await okHost.close();
      expect(process.listenerCount('exit')).toBe(beforeListeners);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('does not recreate its temp directory or server when close races prepare alive check', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'cindy-ih-race-'));
    try {
      const beforeListeners = process.listenerCount('exit');
      const host = new AskpassHost({
        isDisabledForSession: async () => false,
        startTerminalPrompt: () => ({ ok: false }),
        tmpRoot: scratch,
      });
      await host.prepare();
      const recheck = host.prepare();
      await host.close();
      await recheck;

      expect(host.socketPath).toBeNull();
      expect(host.helperPath).toBeNull();
      expect(await readdir(scratch)).toEqual([]);
      expect(process.listenerCount('exit')).toBe(beforeListeners);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it('closes active askpass connections and keeps exit cleanup active until directory removal finishes', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'cindy-ih-open-'));
    let req: http.ClientRequest | null = null;
    const probeGate: { release: (() => void) | null } = { release: null };
    let requestArrived!: () => void;
    const arrived = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });
    const host = new AskpassHost({
      isDisabledForSession: async () => false,
      startTerminalPrompt: () => ({ ok: false }),
      tmpRoot: scratch,
      probe: {
        facts: () => new Promise((resolve) => {
          requestArrived();
          probeGate.release = () => resolve(null);
        }),
        executable: async () => null,
      },
    });
    try {
      const beforeListeners = process.listenerCount('exit');
      await host.prepare();
      const env = host.envFor('task-open');
      req = http.request({
        socketPath: host.socketPath!,
        path: '/askpass',
        method: 'POST',
        headers: {
          'x-cindy-route': env[INPUT_HANDOFF_ROUTE_ENV],
          'x-cindy-pid': String(process.pid),
        },
      });
      req.on('error', () => {});
      req.end('prompt=Password:');
      await arrived;

      const closePromise = host.close();
      expect(process.listenerCount('exit')).toBe(beforeListeners + 1);
      await closePromise;

      expect(await readdir(scratch)).toEqual([]);
      expect(process.listenerCount('exit')).toBe(beforeListeners);
    } finally {
      probeGate.release?.();
      req?.destroy();
      await host.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

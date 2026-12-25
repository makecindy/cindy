import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PiAgent, type AgentDeps, type PiTransport } from '@cindy/maker-core';
import { PiSessionRegistry } from '@cindy/maker-pi-manager';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPiGlobalContext } from '../../../../../../packages/maker-core/src/agents/pi/global-context.js';
import { createRemotePiFileOps } from '../pi-remote-transport.js';

vi.mock('../pi-manager-client.js', () => ({ piManagerEnsure: vi.fn(), piManagerKill: vi.fn() }));

function runBash(
  command: string,
  env: NodeJS.ProcessEnv,
  input?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/bash', ['-c', command], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('bash command timed out'));
    }, 10_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin.end(input, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

function computePiManagerLaunchHash(env: Record<string, string | undefined>, cmd: string, cwd: string): string {
  const envHash = createHash('sha256')
    .update(Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join('\n'))
    .digest('hex');
  return createHash('sha256')
    .update(envHash)
    .update('\n')
    .update(cmd)
    .update('\n')
    .update(cwd)
    .digest('hex');
}

// symlink-platform-skip: Windows cannot enforce POSIX directory search permissions or run the target host's native bash/stat filesystem semantics.
describe.skipIf(process.platform === 'win32')('remote Pi context filesystem errors (real shell)', () => {
  let root: string;
  let remotePath: string | undefined;
  let ops: ReturnType<typeof createRemotePiFileOps>;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(tmpdir(), 'pi-r-'));
    remotePath = undefined;
    const host = {
      exec: async (command: string, execOpts?: { input?: string }) => runBash(
        command,
        { ...process.env, HOME: root, PATH: remotePath ?? process.env.PATH },
        execOpts?.input,
      ),
    } as unknown as RemoteHost;
    ops = createRemotePiFileOps(host);
  });
  afterEach(async () => {
    await fs.chmod(path.join(root, 'denied'), 0o700).catch(() => {});
    await fs.chmod(path.join(root, 'unreadable-perm.json'), 0o600).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });

  it('distinguishes missing files, directories and symlinks without interpreting path syntax', async () => {
    await expect(ops.stat('$HOME/absent/AGENTS.md')).resolves.toBeNull();
    await expect(ops.stat('$HOME/.')).resolves.toEqual({ isFile: false });
    const name = "rules '$() `literal` .md";
    await fs.writeFile(path.join(root, name), 'rules');
    await fs.symlink(path.join(root, name), path.join(root, 'AGENTS.md'));
    await expect(ops.stat(`$HOME/${name}`)).resolves.toEqual({ isFile: true });
    await expect(readPiGlobalContext('$HOME', ops)).resolves.toEqual([{ name: 'AGENTS.md', content: 'rules' }]);
    await fs.unlink(path.join(root, name));
    await expect(ops.stat('$HOME/AGENTS.md')).resolves.toBeNull();
    await expect(ops.lstat!('$HOME/AGENTS.md')).resolves.toEqual({ isSymbolicLink: true });
    await fs.symlink(path.join(root, 'loop'), path.join(root, 'loop'));
    await expect(ops.stat('$HOME/loop')).rejects.toThrow('ELOOP');
  });

  it('reports which context file could not be checked when a parent is a file', async () => {
    await fs.writeFile(path.join(root, 'private-parent'), 'not a directory');
    await expect(readPiGlobalContext('$HOME/private-parent', ops)).rejects.toThrow(
      /^remote stat failed \(exit 1\): ENOTDIR \(a path component is not a directory\) while checking AGENTS\.override\.md$/,
    );
    await expect(ops.lstat!('$HOME/private-parent/project')).rejects.toThrow('ENOTDIR');
  });

  it.each([
    ['missing', 'STAT_NOT_FOUND'],
    ['incompatible', 'STAT_PROBE_FAILED'],
  ])('diagnoses a %s stat command', async (fixture, code) => {
    remotePath = path.join(root, 'bin');
    await fs.mkdir(remotePath);
    await fs.symlink('/bin/bash', path.join(remotePath, 'bash'));
    if (fixture === 'incompatible') {
      await fs.writeFile(path.join(remotePath, 'stat'), '#!/bin/bash\nexit 1\n', { mode: 0o700 });
    }
    await expect(ops.stat('$HOME/AGENTS.md')).rejects.toThrow(code);
  });

  it('reads a bounded native history tail on the remote filesystem with literal paths', async () => {
    const name = "rollout '$() `literal`.jsonl";
    await fs.writeFile(path.join(root, name), 'old history\n'.repeat(100) + 'CURRENT RECEIPT');
    await expect(ops.readFile(`$HOME/${name}`, 11)).resolves.toBe('old history');
    await expect(ops.readFileTail!(`$HOME/${name}`, 15)).resolves.toBe('CURRENT RECEIPT');
    await expect(ops.readFileTail!('$HOME/missing.jsonl', 15)).rejects.toThrow('remote read failed');
  });

  it('propagates an unsearchable directory as EACCES, including through a symlink', async (ctx) => {
    const denied = path.join(root, 'denied');
    await fs.mkdir(denied);
    await fs.writeFile(path.join(denied, 'AGENTS.md'), 'must not disappear');
    await fs.symlink(path.join(denied, 'AGENTS.md'), path.join(root, 'AGENTS.md'));
    await fs.chmod(denied, 0);
    if (await fs.stat(path.join(denied, 'AGENTS.md')).then(() => true, () => false)) ctx.skip();
    await expect(readPiGlobalContext('$HOME/denied', ops)).rejects.toThrow('EACCES');
    await expect(readPiGlobalContext('$HOME', ops)).rejects.toThrow('EACCES');
  });

  it('propagates read denial for a file that can still be statted', async (ctx) => {
    const file = path.join(root, 'AGENTS.md');
    await fs.writeFile(file, 'private rules');
    await fs.chmod(file, 0);
    if (await fs.readFile(file).then(() => true, () => false)) ctx.skip();
    await expect(ops.stat('$HOME/AGENTS.md')).resolves.toEqual({ isFile: true });
    await expect(readPiGlobalContext('$HOME', ops)).rejects.toThrow('remote read failed');
  });

  it('performs single-exec POSIX locked atomic CAS writes and conditional deletes without touching successor writers', async (ctx) => {
    const remoteFile = '$HOME/runtime/perm-cas.json';
    const localFile = path.join(root, 'runtime', 'perm-cas.json');
    const oldContent = JSON.stringify({ mode: 'auto', readOnlyRoots: [], writableRoots: [], _writer: 'old-h:1' }) + '\n';
    const successorContent = JSON.stringify({ mode: 'ask', readOnlyRoots: [], writableRoots: [], _writer: 'old-h:10' }) + '\n';
    const rollbackContent = JSON.stringify({ mode: 'bypassPermissions', readOnlyRoots: [], writableRoots: [], _writer: 'old-h:2' }) + '\n';

    await expect(ops.writeFileAtomic!(remoteFile, oldContent)).resolves.toBe(true);
    expect(await fs.readFile(localFile, 'utf8')).toBe(oldContent);
    await expect(ops.writeFileAtomic!(remoteFile, successorContent)).resolves.toBe(true);
    expect(await fs.readFile(localFile, 'utf8')).toBe(successorContent);

    await expect(ops.writeFileAtomic!(remoteFile, rollbackContent, { expectedWriter: 'old-h:1' })).resolves.toBe(false);
    expect(await fs.readFile(localFile, 'utf8')).toBe(successorContent);
    await expect(ops.rmFileIfWriterMatches!(remoteFile, 'old-h:1')).resolves.toBe(false);
    expect(await fs.readFile(localFile, 'utf8')).toBe(successorContent);

    await expect(ops.writeFileAtomic!(remoteFile, rollbackContent, { expectedWriter: 'old-h:10' })).resolves.toBe(true);
    expect(await fs.readFile(localFile, 'utf8')).toBe(rollbackContent);
    await expect(ops.rmFileIfWriterMatches!(remoteFile, 'old-h:2')).resolves.toBe(true);
    await expect(fs.stat(localFile)).rejects.toThrow();

    await expect(ops.writeFileAtomic!(remoteFile, oldContent, { expectedWriter: 'old-h:2' })).resolves.toBe(false);
    await expect(ops.rmFileIfWriterMatches!(remoteFile, 'old-h:2')).resolves.toBe(false);

    const concurrent = await Promise.all(
      Array.from({ length: 8 }, (_, idx) => ops.writeFileAtomic!(
        remoteFile,
        JSON.stringify({ mode: idx % 2 === 0 ? 'ask' : 'auto', readOnlyRoots: [], writableRoots: [], _writer: `c:${idx}` }) + '\n',
      )),
    );
    expect(concurrent.every((applied) => applied === true)).toBe(true);
    const { _writer: expectedWriter } = JSON.parse(await fs.readFile(localFile, 'utf8')) as { _writer: string };
    expect(expectedWriter).toMatch(/^c:[0-7]$/);
    const competing = await Promise.all([oldContent, successorContent, rollbackContent].map(content =>
      ops.writeFileAtomic!(remoteFile, content, { expectedWriter })));
    expect(competing.filter(Boolean)).toHaveLength(1);
    const runtimeEntries = await fs.readdir(path.join(root, 'runtime'));
    expect(runtimeEntries.sort()).toEqual(['perm-cas.json', 'perm-cas.json.lock.guard']);

    const unreadableLocal = path.join(root, 'unreadable-perm.json');
    await fs.writeFile(unreadableLocal, oldContent, { mode: 0o600 });
    await fs.chmod(unreadableLocal, 0);
    if (await fs.readFile(unreadableLocal).then(() => true, () => false)) ctx.skip();
    await expect(ops.writeFileAtomic!('$HOME/unreadable-perm.json', rollbackContent, { expectedWriter: 'old-h:1' }))
      .rejects.toThrow('remote write failed');
    await expect(ops.rmFileIfWriterMatches!('$HOME/unreadable-perm.json', 'old-h:1'))
      .rejects.toThrow('remote rm failed');
  });

  it('releases the permission lock after the remote writer is killed inside the critical section', async () => {
    const remoteFile = '$HOME/perm-killed.json';
    const oldContent = '{"_writer":"old:1"}\n';
    const newContent = '{"_writer":"new:1"}\n';
    await expect(ops.writeFileAtomic!(remoteFile, oldContent)).resolves.toBe(true);
    const testBin = path.join(root, 'bin');
    await fs.mkdir(testBin);
    await fs.writeFile(path.join(testBin, 'mv'), '#!/bin/bash\nkill -KILL "$PPID"\nexit 1\n', { mode: 0o700 });
    remotePath = [testBin, process.env.PATH].join(path.delimiter);
    await expect(ops.writeFileAtomic!(remoteFile, newContent)).rejects.toThrow('remote write failed');
    remotePath = undefined;
    expect(await fs.readFile(path.join(root, 'perm-killed.json'), 'utf8')).toBe(oldContent);
    await expect(ops.writeFileAtomic!(remoteFile, newContent, { expectedWriter: 'old:1' })).resolves.toBe(true);
    await expect(ops.rmFileIfWriterMatches!(remoteFile, 'new:1')).resolves.toBe(true);
  });

  it('keeps the same PiSessionRegistry PID on same-config remote reattach and protects successor permissions on rollback/delete', async () => {
    const sockDir = path.join(root, 's');
    const envDir = path.join(root, 'e');
    const registry = new PiSessionRegistry({
      sockDir,
      envDir,
      idleTimeoutMs: 0,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
    const remoteEnvs: Array<Record<string, string | undefined>> = [];
    const ensureResults: Array<{ isReattach: boolean; pid: number }> = [];
    const noopLogger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      child: () => noopLogger,
    };
    const createRemoteStub = (): PiTransport => {
      const lineHandlers = new Set<(line: string) => void>();
      return {
        writeLine: async (line: string) => {
          try {
            const req = JSON.parse(line) as { id?: string; type?: string };
            if (req.id) {
              const reply = JSON.stringify({
                type: 'response',
                id: req.id,
                command: req.type ?? 'ok',
                success: true,
                data: req.type === 'get_state'
                  ? { sessionId: 'same-cfg-reattach', sessionFile: '$HOME/.xdt-server/v1/pi-agent-home/sessions/same-cfg-reattach.jsonl' }
                  : {},
              });
              queueMicrotask(() => {
                for (const cb of lineHandlers) cb(reply);
              });
            }
          } catch {}
        },
        onLine: (cb) => {
          lineHandlers.add(cb);
          return () => { lineHandlers.delete(cb); };
        },
        onStderr: () => () => {},
        onClose: () => () => {},
        close: async () => {},
        pid: 4321,
        isClosed: () => false,
        remoteBinaryPath: '/remote/pi',
        killRemoteSession: async () => {},
      };
    };
    let afterAtomicWrite: ((file: string, expectedWriter?: string) => Promise<void> | void) | undefined;
    let failAtomicWrite: ((file: string, expectedWriter?: string) => Error | undefined) | undefined;
    const wrappedOps: typeof ops = {
      ...ops,
      writeFileAtomic: async (file, content, writeOpts) => {
        const err = failAtomicWrite?.(file, writeOpts?.expectedWriter);
        if (err) throw err;
        const applied = await ops.writeFileAtomic!(file, content, writeOpts);
        await afterAtomicWrite?.(file, writeOpts?.expectedWriter);
        return applied;
      },
    };
    const daemonCmd = `exec ${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 60000)"`;
    const makeAgent = () => new PiAgent({
      binaryPath: '/local/pi',
      auth: {
        getState: async () => ({ authenticated: true }),
        getAuthEnv: async () => ({ ANTHROPIC_API_KEY: 'test-key' }),
      },
      runtimeConfig: {
        endpoint: 'https://gateway.example.test',
        remoteEndpoint: 'https://gateway.example.test',
        agentHome: '$HOME/.cindy-pi',
        piRemoteAgentHome: '$HOME/.cindy-pi',
      },
      logger: noopLogger,
      resolveRemotePiBinaryPath: async () => '/remote/pi',
      derivePiProxySessionToken: (sid: string) => createHash('sha256').update(sid).digest('base64url'),
      getRemotePiFileOps: () => wrappedOps,
      getRemotePiTransport: async (_hostId: string, transportOpts: { env?: Record<string, string | undefined> }) => {
        const envCopy: Record<string, string | undefined> = { ...(transportOpts.env ?? {}) };
        remoteEnvs.push(envCopy);
        const launchHash = computePiManagerLaunchHash(envCopy, daemonCmd, root);
        const cleanEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(envCopy)) {
          if (typeof v === 'string') cleanEnv[k] = v;
        }
        const ensured = await registry.ensure(
          'same-cfg-reattach',
          daemonCmd,
          cleanEnv,
          launchHash,
          true,
        );
        const listed = registry.list().find((entry) => entry.sessionId === 'same-cfg-reattach');
        ensureResults.push({ isReattach: ensured.isReattach, pid: listed!.pid });
        return createRemoteStub();
      },
      getPiNativeProviders: async () => ({ providers: [], env: {} }),
    } as unknown as AgentDeps);

    let firstHandle: Awaited<ReturnType<PiAgent['startSession']>> | undefined;
    let secondHandle: Awaited<ReturnType<PiAgent['startSession']>> | undefined;
    try {
      firstHandle = await makeAgent().startSession({
        sessionId: 'same-cfg-reattach',
        workingDir: root,
        model: 'local-model',
        permissionMode: 'auto',
        remoteHostId: 'remote-host',
      });
      secondHandle = await makeAgent().startSession({
        sessionId: 'same-cfg-reattach',
        workingDir: root,
        model: 'local-model',
        permissionMode: 'auto',
        remoteHostId: 'remote-host',
      });

      expect(remoteEnvs[1]).toEqual(remoteEnvs[0]);
      expect(remoteEnvs[1]!.CINDY_PI_PERMISSION_FILE).toBe(remoteEnvs[0]!.CINDY_PI_PERMISSION_FILE);
      expect(ensureResults[0]!.isReattach).toBe(false);
      expect(ensureResults[1]!.isReattach).toBe(true);
      expect(ensureResults[1]!.pid).toBe(ensureResults[0]!.pid);

      const permRemotePath = remoteEnvs[0]!.CINDY_PI_PERMISSION_FILE!;
      const permLocalPath = permRemotePath.replace(/^\$HOME\//, `${root}/`);

      let active = true;
      const retire = { assertCurrent: () => { if (!active) throw new Error('writer retired'); } };
      let tightenedRaw = '';
      afterAtomicWrite = async (target, expectedWriter) => {
        if (target !== permRemotePath || expectedWriter !== undefined) return;
        afterAtomicWrite = undefined;
        await secondHandle!.setPermissionMode!('ask');
        tightenedRaw = await fs.readFile(permLocalPath, 'utf8');
        active = false;
      };
      await expect(firstHandle.setExtraDirs!(['/refs/rejected-1'], null, undefined, retire))
        .rejects.toThrow('writer retired');
      expect(JSON.parse(tightenedRaw).mode).toBe('ask');
      expect(await fs.readFile(permLocalPath, 'utf8')).toBe(tightenedRaw);

      active = true;
      const rollbackWriteErr = new Error('remote rollback write failed');
      afterAtomicWrite = async (target, expectedWriter) => {
        if (target !== permRemotePath || expectedWriter !== undefined) return;
        afterAtomicWrite = undefined;
        await secondHandle!.setPermissionMode!('ask');
        tightenedRaw = await fs.readFile(permLocalPath, 'utf8');
        active = false;
      };
      failAtomicWrite = (target, expectedWriter) => (
        target === permRemotePath && expectedWriter !== undefined ? rollbackWriteErr : undefined
      );
      const failure = await firstHandle.setExtraDirs!(['/refs/rejected-2'], null, undefined, retire)
        .then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      if (!(failure instanceof AggregateError)) throw new Error('expected AggregateError');
      expect(failure.message).toBe('Pi permission rollback failed');
      expect(failure.errors).toEqual([new Error('writer retired'), rollbackWriteErr]);
      expect(await fs.readFile(permLocalPath, 'utf8')).toBe(tightenedRaw);
      const runtimeEntries = await fs.readdir(path.dirname(permLocalPath));
      expect(runtimeEntries.filter((name) => name.endsWith('.lock') || name.includes('.tmp.'))).toEqual([]);
    } finally {
      afterAtomicWrite = undefined;
      failAtomicWrite = undefined;
      await secondHandle?.close();
      await firstHandle?.close();
      await registry.shutdownAll('killed');
    }
  }, 15_000);
});

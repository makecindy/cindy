// #15627, git-integration: a real smart-HTTP clone starts index-pack and stalls
// with tmp_pack open. Unit children cannot reproduce Windows sharing locks.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runGit } from '../git-review/gitRunner';
import { prepareNewProject } from '../projectCreation';

vi.mock('../dialogue-workspace-settings.js', () => ({ dialogueWorkspaceRoots: () => [] }));

it.runIf(process.platform === 'win32')('ends the stalled clone tree before removing its allocated directory', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-clone-cleanup-')));
  const repository = path.join(root, 'source.git');
  const projects = path.join(root, 'projects');
  const destination = path.join(projects, 'stalled');
  const git = (args: string[], input?: Buffer) => {
    const result = spawnSync('git', args, { input, windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
    if (result.error) throw result.error;
    expect(result.status, result.stderr?.toString()).toBe(0);
    return result.stdout;
  };
  let requestStalled!: () => void;
  const stalled = new Promise<void>((resolve) => { requestStalled = resolve; });
  let outcome: Promise<unknown> | undefined;
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      const refs = git(['upload-pack', '--stateless-rpc', '--advertise-refs', repository]);
      const body = Buffer.concat([Buffer.from('001e# service=git-upload-pack\n0000'), refs]);
      response.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement', 'Content-Length': body.length });
      response.end(body);
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const pack = git(['upload-pack', '--stateless-rpc', repository], Buffer.concat(chunks));
      response.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-result', 'Content-Length': pack.length });
      response.write(pack.subarray(0, 6 * 1024 * 1024), requestStalled);
    }
  });
  try {
    git(['init', '--bare', repository]);
    const stream: Buffer[] = [];
    for (let i = 1; i <= 120; i++) {
      const bytes = randomBytes(80 * 1024);
      stream.push(Buffer.from(`blob\nmark :${i}\ndata ${bytes.length}\n`), bytes, Buffer.from('\n'));
    }
    stream.push(Buffer.from('commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1700000000 +0000\ndata 7\nfixture\n'));
    for (let i = 1; i <= 120; i++) stream.push(Buffer.from(`M 100644 :${i} sample${i}.bin\n`));
    stream.push(Buffer.from('\ndone\n'));
    git(['--git-dir', repository, 'fast-import', '--quiet'], Buffer.concat(stream));
    git(['--git-dir', repository, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    await mkdir(projects);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    outcome = prepareNewProject({ name: 'stalled', repositoryUrl: `http://127.0.0.1:${port}/stalled.git` }, () => {}, {
      root: async () => projects,
      github: async () => '',
      git: (args, opts) => runGit(args, { ...opts, cloneIdleTimeoutMs: 5_000, timeoutMs: 15_000 }),
    }).catch((error: Error) => error);
    await Promise.race([stalled, outcome.then((result) => {
      throw result instanceof Error ? result : new Error('Clone finished before the fixture stalled');
    })]);
    await vi.waitFor(async () => {
      expect((await readdir(path.join(destination, '.git', 'objects', 'pack'))).some((name) => name.startsWith('tmp_pack_'))).toBe(true);
    });
    // Bind the native descendants to this clone before it is terminated.
    const processes = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process -Filter "Name LIKE \'git%\'" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'],
    { windowsHide: true, encoding: 'utf8', timeout: 10_000 })) as Array<{ ProcessId: number; ParentProcessId: number; CommandLine: string }>;
    const clone = processes.find((entry) => entry.CommandLine?.includes(destination) && entry.CommandLine.includes('clone'));
    expect(clone).toBeDefined();
    const owned = new Set([clone!.ProcessId]);
    for (let i = 0; i < processes.length; i++) {
      for (const entry of processes) if (owned.has(entry.ParentProcessId)) owned.add(entry.ProcessId);
    }
    expect(processes.some((entry) => owned.has(entry.ProcessId) && entry.CommandLine?.includes('index-pack'))).toBe(true);
    expect(await outcome).toMatchObject({ message: '[PRECONDITION_FAILED] Git reported no clone progress for 0.08333333333333333 minutes. The clone timed out.' });
    for (const pid of owned) expect(() => process.kill(pid, 0), `clone descendant ${pid}`).toThrow();
    await expect(stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(projects)).toEqual([]);
  } finally {
    await outcome;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

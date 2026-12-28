import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { ExecServerRelay } from '../controller/execServerRelay';
import { ExecutorWorkspace } from '../executor/workspace';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorAction } from '../executor/gate';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', process.platform + '-' + process.arch, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');

describe.skipIf(!fs.existsSync(CODEX))('native exec-server workspace projection', () => {
  it.skipIf(process.platform !== 'win32')('enforces a POSIX agent workspace policy on the Windows executor without removing unsupported restrictions', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-sandbox-')));
    const codexHome = path.join(root, 'codex-home');
    fs.mkdirSync(codexHome);
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    fs.mkdirSync(path.join(project, '.git'));
    fs.writeFileSync(path.join(project, 'denied.txt'), 'isolated fixture');
    const virtual = '/Users/agent/workspace';
    const workspace = new ExecutorWorkspace({ workingDir: project, aliases: [{ from: virtual, to: project }] });
    workspace.setVirtualRoot('/Users/agent');
    const messages: Array<Record<string, any>> = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX, cwd: project, workspace, authorize: () => ({ ok: true }),
      env: { ...process.env, CODEX_HOME: codexHome },
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'sandbox', kind: 'message', data: JSON.stringify(message) });
    let backgroundPid: number | undefined;
    const sandbox = {
      permissions: { type: 'managed', network: 'restricted', file_system: { type: 'restricted', entries: [
        { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
        { path: { type: 'path', path: `file://${virtual}` }, access: 'write' },
        { path: { type: 'path', path: `file://${virtual}/.git` }, access: 'read' },
      ] } },
      cwd: `file://${virtual}`, userHomeDir: 'file:///Users/agent',
      temporaryDirectories: [`file://${virtual}`], windowsSandboxLevel: 'disabled',
    };
    const params = {
      argv: [process.execPath, '-e', `const fs=require('node:fs');let r={};fs.writeFileSync('allowed.txt','ok');r.workspaceWrite=fs.readFileSync('allowed.txt','utf8')==='ok';for(const [k,p] of ${JSON.stringify([['outsideDenied', path.join(root, 'outside.txt')], ['gitDenied', path.join(project, '.git', 'outside.txt')]])}){try{fs.writeFileSync(p,'escape');r[k]=false}catch(e){r[k]=e.code==='EACCES'||e.code==='EPERM'}}console.log(JSON.stringify(r));if(!Object.values(r).every(Boolean))process.exitCode=3;`],
      cwd: `file://${virtual}`, env: { SystemRoot: process.env.SystemRoot, TEMP: project, TMP: project }, tty: false, sandbox,
    };
    try {
      relay.handle({ t: 'ws', connId: 'sandbox', kind: 'open', path: '/ws/exec-server' });
      send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
      await expect.poll(() => messages.find(item => item.id === 1), { timeout: 5000 }).toBeDefined();
      send({ method: 'initialized', params: {} });
      send({ id: 2, method: 'process/start', params: { ...params, processId: 'workspace' } });
      await expect.poll(() => messages.find(item => item.id === 2), { timeout: 5000 }).toBeDefined();
      expect(messages.find(item => item.id === 2)?.error).toBeUndefined();
      expect(messages.find(item => item.id === 2)?.result.sandboxType).toBe('windowsRestrictedToken');
      await expect.poll(() => messages.find(item => item.method === 'process/exited'), { timeout: 5000 }).toBeDefined();
      expect(messages.find(item => item.method === 'process/exited')?.params.exitCode).toBe(0);
      const output = messages.filter(item => item.method === 'process/output').map(item => Buffer.from(item.params.chunk, 'base64').toString()).join('');
      expect(JSON.parse(output)).toEqual({ workspaceWrite: true, outsideDenied: true, gitDenied: true });
      expect(fs.existsSync(path.join(root, 'outside.txt'))).toBe(false);
      expect(fs.existsSync(path.join(project, '.git', 'outside.txt'))).toBe(false);
      const shell = messages.find(item => item.id === 1)?.result.environmentInfo.shell;
      expect(shell.name).toBe('powershell');
      send({ id: 3, method: 'process/start', params: { ...params, processId: 'shell',
        argv: [shell.path, '-NoLogo', '-NoProfile', '-Command', "[Console]::WriteLine('CINDY_SANDBOX_SHELL_OK')"],
      } });
      await expect.poll(() => messages.find(item => item.id === 3), { timeout: 5000 }).toBeDefined();
      expect(messages.find(item => item.id === 3)?.error).toBeUndefined();
      await expect.poll(() => messages.find(item => item.method === 'process/exited' && item.params.processId === 'shell'), { timeout: 5000 }).toBeDefined();
      expect(messages.find(item => item.method === 'process/exited' && item.params.processId === 'shell')?.params.exitCode).toBe(0);
      expect(messages.filter(item => item.method === 'process/output' && item.params.processId === 'shell')
        .map(item => Buffer.from(item.params.chunk, 'base64').toString()).join('')).toContain('CINDY_SANDBOX_SHELL_OK');
      send({ id: 4, method: 'process/start', params: { ...params, processId: 'deny-read', sandbox: {
        ...sandbox, permissions: { ...sandbox.permissions, file_system: { ...sandbox.permissions.file_system, entries: [
          ...sandbox.permissions.file_system.entries,
          { path: { type: 'path', path: `file://${virtual}/denied.txt` }, access: 'deny' },
        ] } },
      } } });
      await expect.poll(() => messages.find(item => item.id === 4), { timeout: 5000 }).toBeDefined();
      expect(messages.find(item => item.id === 4)?.error.message).toContain('refusing to run unsandboxed');
      send({ id: 5, method: 'process/start', params: { ...params, processId: 'background',
        argv: [process.execPath, '-e', "console.log('CHILD_PID:'+process.pid);setInterval(()=>{},1000)"],
      } });
      await expect.poll(() => {
        const output = messages.filter(item => item.method === 'process/output' && item.params.processId === 'background')
          .map(item => Buffer.from(item.params.chunk, 'base64').toString()).join('');
        const match = /CHILD_PID:(\d+)/.exec(output);
        backgroundPid = match ? Number(match[1]) : undefined;
        return backgroundPid;
      }, { timeout: 5000 }).toBeGreaterThan(0);
      relay.close();
      await expect.poll(() => {
        try { process.kill(backgroundPid!, 0); return false; } catch { return true; }
      }, { timeout: 3000 }).toBe(true);
    } finally {
      relay.close();
      if (backgroundPid) try { process.kill(backgroundPid); } catch { }
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('starts an executable through an alias without adding shell quoting', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-argv-')));
    const programs = path.join(root, 'Program Files');
    const executableName = process.platform === 'win32' ? 'node.exe' : 'node';
    const executable = path.join(programs, executableName);
    fs.mkdirSync(programs);
    if (process.platform === 'win32') {
      fs.copyFileSync(process.execPath, executable);
    } else {
      fs.symlinkSync(process.execPath, executable);
    }
    const virtual = '/agent/programs';
    const workspace = new ExecutorWorkspace({ workingDir: root, aliases: [{ from: virtual, to: programs }] });
    const messages: Array<Record<string, any>> = [];
    const actions: ExecutorAction[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX,
      cwd: root,
      workspace,
      authorize: (action) => { actions.push(action); return { ok: true }; },
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    const send = (message: unknown) => relay.handle({
      t: 'ws', connId: 'argv', kind: 'message', data: JSON.stringify(message),
    });
    try {
      relay.handle({ t: 'ws', connId: 'argv', kind: 'open', path: '/ws/exec-server' });
      send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
      await expect.poll(() => messages.find((item) => item.id === 1), { timeout: 5000 }).toBeDefined();
      expect(messages.find((item) => item.id === 1)?.error).toBeUndefined();
      send({ method: 'initialized', params: {} });
      send({ id: 2, method: 'process/start', params: {
        processId: 'argv',
        argv: [`${virtual}/${executableName}`, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'space in argument', 'literal "quotes"'],
        cwd: pathToFileURL(root).href,
        env: { PATH: programs, ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir() } : {}) },
        tty: false,
      } });
      await expect.poll(() => messages.find((item) => item.id === 2), { timeout: 5000 }).toBeDefined();
      expect(messages.find((item) => item.id === 2)?.error).toBeUndefined();
      await expect.poll(() => messages.find((item) => item.method === 'process/exited'), { timeout: 5000 }).toBeDefined();
      expect(messages.find((item) => item.method === 'process/exited')?.params.exitCode).toBe(0);
      const output = messages.filter((item) => item.method === 'process/output')
        .map((item) => Buffer.from(item.params.chunk, 'base64').toString()).join('');
      expect(JSON.parse(output)).toEqual(['space in argument', 'literal "quotes"']);
      expect(actions).toEqual([expect.objectContaining({ kind: 'exec', cwd: root })]);
    } finally {
      relay.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('initializes and executes with virtual paths while the file and authorization stay on this computer', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-projection-')));
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const virtual = '/Users/agent/workspace';
    const workspace = new ExecutorWorkspace({ workingDir: project, aliases: [{ from: virtual, to: project }] });
    workspace.setVirtualRoot('/Users/agent');
    const messages: Array<Record<string, any>> = [];
    const actions: ExecutorAction[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX,
      cwd: project,
      workspace,
      authorize: (action) => { actions.push(action); return { ok: true }; },
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
    try {
      relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
      send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
      await expect.poll(() => messages.find((item) => item.id === 1), { timeout: 5000 }).toBeDefined();
      const init = messages.find((item) => item.id === 1)!;
      expect(init.result.environmentInfo.cwd).toBe('file:///Users/agent/workspace');
      expect(init.result.environmentInfo.userHomeDir).not.toBe(pathToFileURL(os.homedir()).href);
      send({ method: 'initialized', params: {} });
      send({ id: 2, method: 'process/start', params: {
        processId: 'p1',
        argv: [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "correct computer"); console.log(process.cwd());', virtual + '/made.txt'],
        cwd: 'file:///Users/agent/workspace',
        env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir() } : {},
        tty: false,
      } });
      await expect.poll(() => messages.some((item) => item.method === 'process/closed'), { timeout: 5000 }).toBe(true);
      expect(messages.find((item) => item.id === 2)?.error).toBeUndefined();
      expect(fs.readFileSync(path.join(project, 'made.txt'), 'utf8')).toBe('correct computer');
      const output = messages.filter((item) => item.method === 'process/output')
        .map((item) => Buffer.from(item.params.chunk, 'base64').toString()).join('');
      expect(output.trim()).toBe(virtual);
      expect(actions).toEqual([expect.objectContaining({ kind: 'exec', cwd: project })]);
      expect(JSON.stringify(messages)).not.toContain(project.replace(/\\/g, '\\\\'));

      const target = path.join(project, 'paths.json');
      const original = { out: path.join(project, 'build', 'out.txt'), label: 'before' };
      fs.writeFileSync(target, JSON.stringify(original));
      send({ id: 3, method: 'fs/writeFile', params: {
        path: 'file://' + virtual + '/paths.json',
        dataBase64: Buffer.from(JSON.stringify({ out: virtual + '/build/out.txt', label: 'after' })).toString('base64'),
      } });
      await expect.poll(() => messages.find((item) => item.id === 3), { timeout: 5000 }).toBeDefined();
      expect(messages.find((item) => item.id === 3)?.error).toBeUndefined();
      expect(fs.readFileSync(target, 'utf8')).toBe(JSON.stringify({ ...original, label: 'after' }));
      expect(actions.at(-1)).toEqual({ kind: 'write', path: target });
    } finally {
      relay.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe.skipIf(!fs.existsSync(CODEX))('native exec-server message forwarding', () => {
  it.each(['normal', 'plan', 'readonly'] as const)('answers single messages and closes on anything else in %s mode', async (mode) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-forward-')));
    fs.writeFileSync(path.join(root, 'hello.txt'), 'hello');
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const confirm = vi.fn(async () => false as const);
    const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused', confirm });
    const messages: Array<{ id?: number; method?: string; params?: { chunk?: string }; result?: unknown; error?: unknown }> = [];
    const closed: string[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX, cwd: root, workspace,
      authorize: (action) => executor.check(action),
      confirm: (...args) => executor.confirm(...args),
      env: { ...process.env, HOME: root, CODEX_HOME: root },
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind === 'close') closed.push(frame.connId);
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    const raw = (data: string) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data });
    const reply = async (id: number) => {
      await expect.poll(() => messages.find((item) => item.id === id), { timeout: 5000 }).toBeDefined();
      return messages.find((item) => item.id === id)!;
    };
    const hello = pathToFileURL(path.join(root, 'hello.txt')).href;
    const read = (id: number) => ({ id, method: 'fs/readFile', params: { path: hello, sandbox: null } });
    try {
      relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
      raw(JSON.stringify({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } }));
      expect((await reply(1)).error).toBeUndefined();
      raw(JSON.stringify({ method: 'initialized', params: {} }, null, 2));
      raw(JSON.stringify(read(2), null, 2));
      expect((await reply(2)).result).toEqual({ dataBase64: Buffer.from('hello').toString('base64') });
      if (mode !== 'readonly') {
        raw(JSON.stringify({ id: 3, method: 'process/start', params: {
          processId: 'echo', argv: process.platform === 'win32' ? ['cmd.exe', '/c', 'echo hello'] : ['/bin/sh', '-c', 'echo hello'],
          cwd: pathToFileURL(root).href, env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}, tty: false,
        } }));
        expect((await reply(3)).error).toBeUndefined();
        await expect.poll(() => messages.some((item) => item.method === 'process/closed'), { timeout: 5000 }).toBe(true);
        expect(Buffer.concat(messages.filter((item) => item.method === 'process/output')
          .map((item) => Buffer.from(item.params?.chunk ?? '', 'base64'))).toString().trim()).toBe('hello');
      }
      expect(closed).toEqual([]);
      raw([read(4), read(5)].map((item) => JSON.stringify(item)).join('\n'));
      await expect.poll(() => closed, { timeout: 5000 }).toEqual(['c1']);
      expect(messages.filter((item) => item.id === 4 || item.id === 5)).toEqual([]);
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      relay.close();
      await executor.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe.runIf(fs.existsSync(CODEX) && process.platform === 'darwin')('native exec-server pkill guard', () => {
  it('resolves pkill to the guard in the login shell reported by exec-server', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-pkill-')));
    const messages: Array<Record<string, any>> = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX,
      cwd: root,
      workspace: new ExecutorWorkspace({ workingDir: root }),
      authorize: () => ({ ok: true }),
      env: { HOME: root, CODEX_HOME: root, PATH: '/usr/bin:/bin' },
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'pkill', kind: 'message', data: JSON.stringify(message) });
    try {
      relay.handle({ t: 'ws', connId: 'pkill', kind: 'open', path: '/ws/exec-server' });
      send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
      await expect.poll(() => messages.find((item) => item.id === 1), { timeout: 5000 }).toBeDefined();
      send({ method: 'initialized', params: {} });
      send({ id: 2, method: 'process/start', params: {
        processId: 'pkill',
        argv: [messages.find((item) => item.id === 1)!.result.environmentInfo.shell.path, '-lc', 'command -v pkill'],
        cwd: pathToFileURL(root).href,
        env: {},
        envPolicy: { inherit: 'all', ignoreDefaultExcludes: true, exclude: [], set: {}, includeOnly: [] },
        tty: false,
      } });
      await expect.poll(() => messages.some((item) => item.method === 'process/closed'), { timeout: 5000 }).toBe(true);
      const output = messages.filter((item) => item.method === 'process/output')
        .map((item) => Buffer.from(item.params.chunk, 'base64').toString()).join('');
      expect(output).toMatch(/\/cindy-pkill-guard-[^/]+\/bin\/pkill$/m);
    } finally {
      relay.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe.skipIf(!fs.existsSync(CODEX) || process.platform === 'win32')('exec-server relay busy tracking', () => {
  it('is busy while a started process runs, idle after it closes or its connection is dropped, and reset drops the exec-server', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-busy-')));
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const messages: Array<{ id?: number; method?: string; params?: { processId?: string }; error?: unknown }> = [];
    let parts = '';
    let ended = 0;
    let failNextPush = false;
    const relay = new ExecServerRelay({
      codexPath: CODEX,
      cwd: root,
      workspace,
      authorize: (action) => (action.kind === 'exec' && action.command.includes('denied') ? { ok: false, reason: 'no' } : { ok: true }),
      onProcessesEnded: () => {
        ended += 1;
      },
      push: async (frames) => {
        if (failNextPush) {
          failNextPush = false;
          throw new Error('link down');
        }
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts)); parts = ''; }
        }
      },
    });
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
    const start = (id: number, processId: string, script: string) => send({ id, method: 'process/start', params: {
      processId, argv: ['/bin/sh', '-c', script], cwd: pathToFileURL(root).href, env: {}, tty: false,
    } });
    try {
      relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
      expect(relay.busy()).toBe(false);
      send({ id: 1, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
      await expect.poll(() => messages.find((item) => item.id === 1), { timeout: 5000 }).toBeDefined();
      send({ method: 'initialized', params: {} });
      await expect.poll(() => relay.busy(), { timeout: 5000 }).toBe(false);
      ended = 0;

      start(2, 'denied', 'echo denied');
      await expect.poll(() => messages.find((item) => item.id === 2)?.error, { timeout: 5000 }).toBeDefined();
      await expect.poll(() => relay.busy(), { timeout: 5000 }).toBe(false);
      expect(ended).toBe(0);

      start(3, 'short', 'exit 0');
      await expect.poll(() => messages.some((item) => item.method === 'process/closed' && item.params?.processId === 'short'), { timeout: 5000 }).toBe(true);
      await expect.poll(() => relay.busy(), { timeout: 5000 }).toBe(false);
      expect(ended).toBe(1);

      start(4, 'long', 'sleep 30');
      await expect.poll(() => messages.some((item) => item.id === 4), { timeout: 5000 }).toBe(true);
      expect(relay.busy()).toBe(true);
      expect(ended).toBe(1);
      send({ id: 5, method: 'process/terminate', params: { processId: 'long' } });
      await expect.poll(() => messages.some((item) => item.method === 'process/closed' && item.params?.processId === 'long'), { timeout: 5000 }).toBe(true);
      await expect.poll(() => relay.busy(), { timeout: 5000 }).toBe(false);
      expect(ended).toBe(2);

      start(6, 'local', 'sleep 30');
      await expect.poll(() => messages.some((item) => item.id === 6), { timeout: 5000 }).toBe(true);
      expect(relay.busy()).toBe(true);
      failNextPush = true;
      send({ id: 7, method: 'cindy/test-ping', params: {} });
      await expect.poll(() => ended, { timeout: 5000 }).toBe(3);

      relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
      send({ id: 8, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
      await expect.poll(() => messages.find((item) => item.id === 8), { timeout: 5000 }).toBeDefined();
      send({ method: 'initialized', params: {} });
      start(10, 'dropped', 'sleep 30');
      await expect.poll(() => messages.some((item) => item.id === 10), { timeout: 5000 }).toBe(true);
      expect(relay.busy()).toBe(true);
      relay.handle({ t: 'ws', connId: 'c1', kind: 'close' });
      await expect.poll(() => relay.busy(), { timeout: 5000 }).toBe(false);
      expect(ended).toBe(4);

      relay.reset();
      expect(relay.busy()).toBe(false);
      relay.handle({ t: 'ws', connId: 'c2', kind: 'open', path: '/ws/exec-server' });
      relay.handle({ t: 'ws', connId: 'c2', kind: 'message', data: JSON.stringify({ id: 9, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } }) });
      await expect.poll(() => messages.find((item) => item.id === 9), { timeout: 5000 }).toBeDefined();

      const sendC2 = (message: unknown) => relay.handle({ t: 'ws', connId: 'c2', kind: 'message', data: JSON.stringify(message) });
      sendC2({ method: 'initialized', params: {} });
      sendC2({ id: 11, method: 'process/start', params: {
        processId: 'missing-binary', argv: [path.join(root, 'no-such-binary')], cwd: pathToFileURL(root).href, env: {}, tty: false,
      } });
      await expect.poll(() => messages.find((item) => item.id === 11), { timeout: 5000 }).toBeDefined();
      expect(messages.find((item) => item.id === 11)?.error).toBeDefined();
      await expect.poll(() => ended, { timeout: 5000 }).toBe(5);
    } finally {
      relay.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe.skipIf(!fs.existsSync(CODEX))('native exec-server request methods', () => {
  interface Reply { id?: number; method?: string; params?: { chunk?: string }; result?: Record<string, unknown>; error?: { code: number } }

  async function connect(mode?: 'normal' | 'plan' | 'readonly') {
    const { RemoteExecutor } = await import('../executor/executor');
    const { ExecutorGate } = await import('../executor/gate');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-methods-')));
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const asked: ExecutorAction[] = [];
    const executor = new RemoteExecutor({
      workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused',
      confirm: async (request) => { asked.push(request as unknown as ExecutorAction); return false; },
    });
    const messages: Reply[] = [];
    const closed: string[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX, cwd: root, workspace,
      authorize: (action) => mode ? executor.check(action) : { ok: true },
      confirm: (...args) => executor.confirm(...args),
      env: { ...process.env, HOME: root, CODEX_HOME: root },
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind === 'close') closed.push(frame.connId);
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts) as Reply); parts = ''; }
        }
      },
    });
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
    let nextId = 1;
    const call = async (method: string, params: unknown) => {
      const id = nextId++;
      send({ id, method, params });
      await expect.poll(() => messages.find((item) => item.id === id), { timeout: 5000 }).toBeDefined();
      return messages.find((item) => item.id === id)!;
    };
    relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
    expect((await call('initialize', { clientName: 'cindy-test', clientVersion: '1' })).error).toBeUndefined();
    send({ method: 'initialized', params: {} });
    const close = async () => {
      relay.close();
      await executor.close();
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    };
    return { root, messages, closed, asked, call, close };
  }

  it.each(['normal', 'plan', 'readonly'] as const)('answers an unlisted method and continues with known ones in %s mode', async (mode) => {
    let visits = 0;
    const server = createServer((_request, response) => { visits += 1; response.end('fixture'); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const { root, messages, closed, asked, call, close } = await connect(mode);
    try {
      const url = `http://127.0.0.1:${port}/`;
      expect((await call('http/unlisted', { method: 'GET', url, requestId: 'r1' })).error?.code).toBe(-32601);
      expect((await call('http/request', { method: 'GET', url, requestId: 'r1' })).error?.code).toBe(-32001);
      expect(visits).toBe(0);
      expect(asked).toEqual([]);

      fs.writeFileSync(path.join(root, 'hello.txt'), 'hello');
      const uri = pathToFileURL(path.join(root, 'hello.txt')).href;
      const encoded = Buffer.from('hello').toString('base64');
      expect((await call('fs/readFile', { path: uri, sandbox: null })).result).toEqual({ dataBase64: encoded });
      expect((await call('fs/open', { handleId: 'h1', path: uri, sandbox: null })).error).toBeUndefined();
      expect((await call('fs/readBlock', { handleId: 'h1', offset: 0, len: 16 })).result).toMatchObject({ chunk: encoded });
      expect((await call('fs/close', { handleId: 'h1' })).error).toBeUndefined();
      expect((await call('environment/info', null)).error).toBeUndefined();

      if (mode !== 'readonly' && process.platform !== 'win32') {
        const started = await call('process/start', {
          processId: 'p1', argv: ['/bin/sh', '-c', 'cat'], cwd: pathToFileURL(root).href, env: {}, tty: false, pipeStdin: true,
        });
        expect(started.error).toBeUndefined();
        expect((await call('process/write', { processId: 'p1', chunk: encoded, writeId: 'w1' })).result).toEqual({ status: 'accepted' });
        await expect.poll(() => messages.filter((item) => item.method === 'process/output')
          .map((item) => Buffer.from(item.params?.chunk ?? '', 'base64').toString()).join(''), { timeout: 5000 }).toBe('hello');
        expect((await call('process/read', { processId: 'p1' })).error).toBeUndefined();
        expect((await call('process/terminate', { processId: 'p1' })).error).toBeUndefined();
        await expect.poll(() => messages.some((item) => item.method === 'process/closed'), { timeout: 5000 }).toBe(true);
      }
      expect(closed).toEqual([]);
      expect(asked).toEqual([]);
    } finally {
      await close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('knows every forwarded method', async () => {
    const { FORWARDED_REQUEST_METHODS } = await import('../controller/execServerRelay');
    const { closed, call, close } = await connect();
    try {
      const unknown: string[] = [];
      for (const method of FORWARDED_REQUEST_METHODS) {
        if (method !== 'initialize' && (await call(method, {})).error?.code === -32601) unknown.push(method);
      }
      expect(unknown).toEqual([]);
      expect(closed).toEqual([]);
    } finally { await close(); }
  });
});

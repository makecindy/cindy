import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths.js';
import { isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, open, opendir, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DEVICE_SHARE_SHELL_MAX_SECONDS, type DeviceSharePolicy } from '../../shared/deviceShare.js';
import { killProcessTree } from '../scheduler-host/proc-util.js';
import { resolveInstalledPowerShell } from '../remote-agent/windowsPowerShell.js';
import { admitThroughSharedGate } from '../maker-host/shared-command-gate.js';
import { explicitToolchainThreads, localCommandThreadCapEnv } from '../maker-host/toolchain-thread-cap.js';
import { trackTaskExecutionProcess } from '../process-monitor/codex-process-registry.js';
import { gitPathOutput } from '../worktree/gitPathOutput.js';
import { ensureManagedWorktreeExcluded } from '../worktree/managedWorktreeExclude.js';
import type { DeviceShareAction, DeviceShareWorkspace } from './deviceShareCore.js';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from '../worktree/liveSessionRefs.js';
import { preparationIdentity, type SharedCheckout } from './deviceSharePreparation.js';
import { isInsideCanonicalRoot } from './deviceSharePathCore.js';

function unavailable(): never { throw new Error('DEVICE_SHARE_WORKSPACE_UNAVAILABLE'); }

async function directory(value: string) {
  if (!path.isAbsolute(value)) unavailable();
  const canonical = await realpath(value);
  if (!(await stat(canonical)).isDirectory()) unavailable();
  return canonical;
}

export async function normalizeDeviceSharePolicy(input: DeviceSharePolicy) {
  const directories = [...new Set(await Promise.all(input.directories.map(directory)))];
  if (input.worktree === 'required' && input.maxPermissionMode === 'plan') unavailable();
  if (process.platform === 'linux') {
    await Promise.all([access('/usr/bin/bwrap'), access('/usr/bin/python3')]);
    if (directories.some(item => item === '/' || /^\/(usr|bin|dev|etc|sys|proc|lib64?|run)(\/|$)/.test(item))) unavailable();
  } else if (process.platform !== 'darwin' && process.platform !== 'win32') unavailable();
  return { ...input, directories };
}

function inside(root: string, value: string) {
  const relative = path.relative(root, value);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

export function isolatedArguments(root: string, cwd: string, readonly: boolean, program: string, args: string[],
  limits: Record<string, string> = {}) {
  if (!inside(root, cwd)) unavailable();
  return ['--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    ...Object.entries(limits).flatMap(([name, value]) => ['--setenv', name, value]),
    readonly ? '--ro-bind' : '--bind', root, root, '--chdir', cwd, '--', program, ...args];
}

async function execute(cwd: string, root: string, program: string, args: string[], signal: AbortSignal, action?: DeviceShareAction) {
  const linux = process.platform === 'linux';
  const file = action && action.kind !== 'shell' ? action : undefined;
  const seconds = action?.kind === 'shell' ? action.timeout : undefined;
  const limits = action?.kind === 'shell' ? { ...localCommandThreadCapEnv(), ...explicitToolchainThreads() } : {};
  let input: string | undefined;
  if (linux) {
    if (!root || await directory(root) !== root) unavailable();
    if (file) input = JSON.stringify({ root, action: file });
    const readonly = !!file && ['read', 'stat', 'list'].includes(file.kind);
    args = isolatedArguments(root, cwd, readonly, program, args, limits);
    program = '/usr/bin/bwrap';
  }
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'TMP', 'TEMP', 'LANG', 'PATHEXT', 'LOCALAPPDATA', 'APPDATA',
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'ComSpec', 'SystemDrive', 'HOMEDRIVE', 'HOMEPATH',
    'P4PORT', 'P4USER', 'P4CLIENT', 'P4CONFIG', 'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'GOROOT', 'GOPATH',
    'CARGO_HOME', 'RUSTUP_HOME', 'DOTNET_ROOT', 'VSINSTALLDIR', 'VCINSTALLDIR', 'INCLUDE', 'LIB', 'LIBPATH', 'SDKROOT', 'DEVELOPER_DIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, limits);
  return new Promise<{ code: number | null; output: string; timedOut?: true }>((resolve, reject) => {
    const options = { cwd, env, windowsHide: true, detached: process.platform !== 'win32' };
    const child = input === undefined
      ? spawn(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(program, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
    if (action?.kind === 'shell') trackTaskExecutionProcess(child, 'acp', 'device-share');
    let interrupted = false;
    let termination: Promise<boolean> | undefined;
    const abort = () => {
      if (interrupted) return;
      interrupted = true;
      termination = new Promise(resolve => killProcessTree(child.pid, child, resolve));
    };
    child.stdin?.on('error', abort);
    child.stdin?.end(input);
    let timedOut = false;
    const timeout = setTimeout(() => {
      if (interrupted) return;
      timedOut = seconds !== undefined;
      abort();
    }, file ? 30_000 : Math.min(seconds ?? DEVICE_SHARE_SHELL_MAX_SECONDS, DEVICE_SHARE_SHELL_MAX_SECONDS) * 1000);
    signal.addEventListener('abort', abort, { once: true });
    let output = '';
    const collect = (chunk: string) => {
      if (output.length < fileLimit) output += chunk.slice(0, fileLimit - output.length);
    };
    child.stdout.setEncoding('utf8').on('data', collect);
    if (file) child.stderr.resume();
    else child.stderr.setEncoding('utf8').on('data', collect);
    child.once('error', () => reject(new Error('DEVICE_SHARE_WORKSPACE_UNAVAILABLE')));
    child.once('close', async code => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      if (termination && !await termination) return reject(new Error('DEVICE_SHARE_TERMINATION_UNCONFIRMED'));
      if (timedOut && !signal.aborted) resolve({ code: null, output, timedOut: true });
      else if (signal.aborted || interrupted || code === null) reject(new Error('DEVICE_SHARE_INTERRUPTED'));
      else resolve({ code, output });
    });
  });
}

const linuxReserveProgram = String.raw`
import fcntl, os, stat, subprocess, sys
name = subprocess.check_output(['git', 'rev-parse', '--git-path', 'info/exclude']).rstrip(b'\n')
with os.fdopen(os.open(name, os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK, 0o644), 'a+b') as f:
    info = os.fstat(f.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_size > 1048576:
        sys.exit(1)
    fcntl.flock(f, fcntl.LOCK_EX)
    f.seek(0)
    content = f.read(1048577)
    rule = b'/' + sys.argv[1].encode() + b'/'
    if rule not in content.splitlines():
        f.write((b'\n' if content and not content.endswith(b'\n') else b'') + rule + b'\n')
os.makedirs(sys.argv[1], exist_ok=True)
parent_fd = os.open(sys.argv[1], os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    os.mkdir(sys.argv[2], dir_fd=parent_fd)
finally:
    os.close(parent_fd)
`;

const linuxFileProgram = String.raw`
import json, os, stat, sys, tempfile
limit = 524288
req = json.load(sys.stdin.buffer)
root, action = req['root'], req['action']
kind = action['kind']
target = os.path.abspath(action['path'])
def check(ok):
    if not ok:
        raise ValueError()
def within(path):
    return os.path.commonpath((root, os.path.realpath(path))) == root
def entry_type(mode):
    if stat.S_ISLNK(mode): return 'symlink'
    if stat.S_ISDIR(mode): return 'directory'
    check(stat.S_ISREG(mode))
    return 'file'
def bounded(data):
    check(len(data) <= limit)
    return data
def read():
    check(stat.S_ISREG(os.stat(target).st_mode))
    with open(target, 'rb') as stream:
        return bounded(stream.read(limit + 1)).decode('utf-8')
check(within(target if target == root else os.path.dirname(target)))
if kind != 'stat':
    check(within(target))
out = ''
if kind == 'read':
    if 'offset' in action or 'limit' in action:
        check(stat.S_ISREG(os.stat(target).st_mode))
        start = max(0, action.get('offset', 1) - 1)
        count = action.get('limit')
        data = bytearray()
        with open(target, 'rb') as stream:
            for i in range(start):
                while True:
                    chunk = stream.readline(65536)
                    if not chunk or chunk.endswith(b'\n'): break
                if not chunk: break
            while count is None or count > 0:
                chunk = stream.readline(limit + 2 - len(data))
                if not chunk: break
                data.extend(chunk)
                check(len(data) <= limit + 1)
                if count is not None:
                    count -= 1
                    if count == 0 and data.endswith(b'\n'): data.pop()
        out = bounded(data).decode('utf-8')
    else:
        out = read()
elif kind == 'stat':
    info = os.lstat(target)
    out = json.dumps(dict(type=entry_type(info.st_mode), size=info.st_size, mtimeMs=info.st_mtime_ns // 1000000))
elif kind == 'list':
    rows = []
    with os.scandir(target) as entries:
        for item in entries:
            check(len(rows) < 1000)
            rows.append(dict(name=item.name, type=entry_type(item.stat(follow_symlinks=False).st_mode)))
    out = json.dumps(rows, ensure_ascii=False, separators=(',', ':'))
elif kind == 'mkdir':
    os.makedirs(target, exist_ok=True)
elif kind in ('edit', 'write'):
    original = os.lstat(target) if os.path.lexists(target) else None
    check(original is None or stat.S_ISREG(original.st_mode))
    if kind == 'edit':
        source = read()
        old, new = action['oldText'], action['newText']
        count = source.count(old)
        check(count and (action['replaceAll'] or count == 1))
        check(len(source) + count * (len(new) - len(old)) <= limit)
        data = source.replace(old, new)
    else:
        data = action['content']
    encoded = bounded(data.encode('utf-8'))
    with tempfile.NamedTemporaryFile(dir=os.path.dirname(target), delete=False) as temp:
        try:
            temp.write(encoded)
            if original is not None:
                os.fchmod(temp.fileno(), original.st_mode & 0o777)
            temp.close()
            os.replace(temp.name, target)
        finally:
            if os.path.exists(temp.name): os.unlink(temp.name)
else:
    raise ValueError()
sys.stdout.buffer.write(bounded(out.encode('utf-8')))
`;

const fileLimit = 524288;

function fileType(entry: { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }) {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  unavailable();
}

async function readText(target: string, signal: AbortSignal, range?: { offset?: number; limit?: number }) {
  if (!(await stat(target)).isFile()) unavailable();
  const handle = await open(target, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) unavailable();
    if (range && (range.offset !== undefined || range.limit !== undefined)) {
      let skip = Math.max(0, (range.offset ?? 1) - 1);
      let left = range.limit ?? Infinity;
      const chunks: Buffer[] = [];
      let size = 0;
      const stream = handle.createReadStream({ autoClose: false, signal });
      for await (const chunk of stream) {
        const bytes = chunk as Buffer;
        let start = 0;
        let end = bytes.length;
        for (let i = 0; i < bytes.length; i++) {
          if (bytes[i] !== 10) continue;
          if (skip) { skip--; start = i + 1; }
          else if (--left === 0) { end = i; break; }
        }
        if (!skip) {
          size += end - start;
          if (size > fileLimit) unavailable();
          chunks.push(bytes.subarray(start, end));
        }
        if (!left) break;
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    if (info.size > fileLimit) unavailable();
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) unavailable();
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset));
  } finally { await handle.close(); }
}

async function nativeFile(cwd: string, action: Exclude<DeviceShareAction, { kind: 'shell' }>, signal: AbortSignal) {
  const target = path.resolve(cwd, action.path);
  switch (action.kind) {
    case 'read': return readText(target, signal, action);
    case 'list': {
      const rows: { name: string; type: string }[] = [];
      for await (const entry of await opendir(target)) {
        signal.throwIfAborted();
        if (rows.length >= 1000) unavailable();
        rows.push({ name: entry.name, type: fileType(entry) });
      }
      const output = JSON.stringify(rows);
      if (Buffer.byteLength(output) > fileLimit) unavailable();
      return output;
    }
    case 'stat': {
      const info = await lstat(target);
      return JSON.stringify({ type: fileType(info), size: info.size, mtimeMs: info.mtimeMs });
    }
    case 'mkdir':
      await mkdir(target, { recursive: true });
      return '';
    case 'write':
    case 'edit': {
      const original = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (original && !original.isFile()) unavailable();
      let data: string;
      if (action.kind === 'write') data = action.content;
      else {
        const source = await readText(target, signal);
        const parts = source.split(action.oldText);
        const count = parts.length - 1;
        if (!count || (!action.replaceAll && count !== 1) ||
          source.length + count * (action.newText.length - action.oldText.length) > fileLimit) unavailable();
        data = parts.join(action.newText);
      }
      if (Buffer.byteLength(data) > fileLimit) unavailable();
      const temporary = path.join(path.dirname(target), '.cindy-' + randomUUID());
      signal.throwIfAborted();
      const handle = await open(temporary, 'wx', original ? original.mode & 0o777 : 0o600);
      try {
        try {
          await handle.writeFile(data, { signal });
        } finally { await handle.close(); }
        signal.throwIfAborted();
        await rename(temporary, target);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      return '';
    }
  }
}

function checkoutIdentity(root: string, target: string, head: string, treePath: string): SharedCheckout {
  return {
    root: preparationIdentity(root, true),
    directory: preparationIdentity(target, true),
    link: preparationIdentity(path.join(target, '.git'), false),
    head, treePath,
  };
}

async function verifySharedCheckout(
  root: string, target: string, branch: string, previous: SharedCheckout, git: (args: string[]) => Promise<string>,
) {
  if (hasLiveSessionReference({ path: target }, await loadLiveSessionPathKeys({ contextPath: root }))) unavailable();
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const [top, linked, head] = (await git(['-C', target, 'rev-parse', '--path-format=absolute',
    '--show-toplevel', '--git-common-dir', 'HEAD'])).split(/\r?\n/);
  if (!top || !linked || !common || path.resolve(top) !== target || linked !== common || head !== previous.head) unavailable();
  const registration = (await git(['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
  if (!registration.includes(['worktree ' + top, 'HEAD ' + head, 'branch refs/heads/' + branch].join('\0'))) unavailable();
  if (await git(['-C', target, '--no-optional-locks', 'status', '--porcelain', '--ignored', '--untracked-files=all', '--ignore-submodules=none'])) unavailable();
  if (!isDeepStrictEqual(checkoutIdentity(root, target, head, previous.treePath), previous)) unavailable();
}

export const deviceShareWorkspace: DeviceShareWorkspace = {
  isolatesShellDescendants: process.platform === 'linux',
  admit: (scopeId, command, signal) => admitThroughSharedGate(scopeId)({ command, signal, giveUpAfterMs: 0 }),
  async release(root, workspaceId, signal) {
    if (!/^[a-f0-9]{64}$/.test(workspaceId) || await directory(root) !== root) unavailable();
    const target = path.join(root, MANAGED_WORKTREE_DIR_NAME, workspaceId);
    if (await directory(target) !== target) unavailable();
    const git = (args: string[]) => execute(root, root, 'git',
      ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args], signal);
    const branch = await git(['-C', target, 'symbolic-ref', 'HEAD']);
    if (branch.code !== 0 || branch.output.trim() !== 'refs/heads/cindy/shared-' + workspaceId) unavailable();
    const status = await git(['-C', target, 'status', '--porcelain', '--ignored', '--untracked-files=all']);
    if (status.code !== 0 || status.output || await directory(target) !== target) unavailable();
    const removed = await git(['worktree', 'remove', '--', target]);
    if (removed.code !== 0) unavailable();
  },
  async open(value, worktreeId, policy, signal, projectRoot, preparation) {
    const cwd = await directory(projectRoot ?? value);
    if (projectRoot && (!path.isAbsolute(value) || !inside(cwd, value))) unavailable();
    const task = projectRoot ? await directory(value) : cwd;
    if (projectRoot && (cwd !== projectRoot || !isInsideCanonicalRoot(cwd, task) || !policy.directories.includes(cwd))) unavailable();
    if (!projectRoot && process.platform === 'linux' && (cwd !== value || !policy.directories.includes(value))) unavailable();
    if (!worktreeId) return { cwd: task };
    if (!/^[a-f0-9]{64}$/.test(worktreeId)) unavailable();
    const prefixResult = await execute(cwd, cwd, 'git', ['rev-parse', '--show-prefix'], signal);
    const prefix = gitPathOutput(prefixResult.output);
    if (prefixResult.code !== 0 || /[\r\n]/.test(prefix) || prefix && (!prefix.endsWith('/') || path.isAbsolute(prefix))) unavailable();
    const relative = path.relative(cwd, task);
    const treePath = prefix + relative.split(path.sep).join('/');
    if (treePath) {
      const probe = await execute(cwd, cwd, 'git', ['-c', 'core.hooksPath=', 'cat-file', '-t', 'HEAD:' + treePath], signal);
      if (probe.code !== 0 || probe.output.trim() !== 'tree') unavailable();
    }
    const target = path.join(cwd, MANAGED_WORKTREE_DIR_NAME, worktreeId);
    const worktreeProjectRoot = path.resolve(target, prefix);
    if (!inside(target, worktreeProjectRoot)) unavailable();
    const branch = 'cindy/shared-' + worktreeId;
    const git = async (args: string[]) => {
      const result = await execute(cwd, cwd, 'git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args], signal);
      if (result.code !== 0) unavailable();
      return gitPathOutput(result.output);
    };
    if (preparation?.previous) {
      if (await directory(target) !== target ||
        !isDeepStrictEqual(checkoutIdentity(cwd, target, preparation.previous.head, treePath), preparation.previous)) unavailable();
      await verifySharedCheckout(cwd, target, branch, preparation.previous, git);
    } else {
      const head = await git(['rev-parse', 'HEAD']);
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || await git(['branch', '--list', branch])) unavailable();
      preparation?.begin();
      if (process.platform === 'linux') {
        const reserved = await execute(cwd, cwd, '/usr/bin/python3',
          ['-I', '-S', '-c', linuxReserveProgram, MANAGED_WORKTREE_DIR_NAME, worktreeId], signal);
        if (reserved.code !== 0) unavailable();
      } else {
        const parent = path.dirname(target);
        await mkdir(parent, { recursive: true });
        if (await directory(parent) !== parent) unavailable();
        await ensureManagedWorktreeExcluded(cwd, target, () => signal.throwIfAborted(), prefix);
        if (await directory(parent) !== parent) unavailable();
        await mkdir(target).catch(unavailable);
      }
      const identity = preparationIdentity(target, true);
      if (await directory(target) !== target || preparationIdentity(target, true) !== identity) unavailable();
      preparation?.check();
      await git(['worktree', 'add', '-b', branch, '--', target, head]);
      const proof = checkoutIdentity(cwd, target, head, treePath);
      if (proof.directory !== identity) unavailable();
      preparation?.confirm(proof);
    }
    const nested = await directory(path.join(worktreeProjectRoot, relative));
    if (await directory(target) !== target || await directory(worktreeProjectRoot) !== worktreeProjectRoot
      || !isInsideCanonicalRoot(worktreeProjectRoot, nested)) unavailable();
    return { cwd: nested, worktreeProjectRoot };
  },
  async run(value, action, root, signal, restrictReads = false) {
    const cwd = await directory(value);
    signal.throwIfAborted();
    if (action.kind === 'shell') {
      const win = process.platform === 'win32';
      const shellDir = action.cwd ? await directory(action.cwd) : cwd;
      if (!isInsideCanonicalRoot(cwd, shellDir)) unavailable();
      const program = win ? await resolveInstalledPowerShell() : '/bin/sh';
      if (!program) unavailable();
      const result = await execute(shellDir, root, program,
        win ? ['-NoProfile', '-NonInteractive', '-Command', action.command] : ['-c', action.command], signal, action);
      if (result.timedOut) return { text: result.output, timedOut: true };
      if (result.code === null) unavailable();
      return { text: result.output, exitCode: result.code };
    }
    if (process.platform === 'linux') {
      const result = await execute(cwd, root, '/usr/bin/python3', ['-I', '-S', '-c', linuxFileProgram], signal, action);
      if (result.code !== 0) unavailable();
      return { text: result.output };
    }
    if (process.platform !== 'win32' && process.platform !== 'darwin') unavailable();
    if (restrictReads) {
      if (action.kind !== 'read' && action.kind !== 'list' && action.kind !== 'stat') unavailable();
      if (await directory(root) !== root || !isInsideCanonicalRoot(root, cwd)) unavailable();
      const target = path.resolve(cwd, action.path);
      if (!inside(root, target)) unavailable();
      const resolved = await realpath(target);
      if (!isInsideCanonicalRoot(root, resolved)) unavailable();
      signal.throwIfAborted();
      return { text: await nativeFile(cwd, { ...action, path: resolved }, signal) };
    }
    return { text: await nativeFile(cwd, action, signal) };
  },
};

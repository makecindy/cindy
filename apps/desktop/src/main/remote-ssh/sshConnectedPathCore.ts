import { posix } from 'node:path';
import { shellQuoteSh } from './remoteSshAgentTransportCore.js';
import type { IpcMainInvokeEvent } from 'electron';
import { peekCommittedAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { captureTemplateDocument } from '../maker-ipc/scheduleTemplateCreateCore.js';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { readSshDraftGitHead } from '../git-context/remoteSessionDirResolver.js';
import { generateModelWorktreeName, type ModelWorktreeNameRequestText } from '../worktree/modelName.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface SshLocalDocument {
  current(): boolean;
  ownerCurrent?(): boolean;
  source: 'local' | 'device';
}

const activeDocuments = new WeakMap<object, SshLocalDocument>();

export function captureLocalSshDocument(event: IpcMainInvokeEvent, assertTrusted: (event: IpcMainInvokeEvent) => void) {
  assertTrusted(event);
  const frame = event.senderFrame;
  if (!frame) throwIpcError('PERMISSION_DENIED', 'A local document is required');
  const existing = activeDocuments.get(frame);
  if (existing?.current()) return existing;
  const owner = peekCommittedAppSession();
  const sameFrame = captureTemplateDocument(event.sender, () => {
    try { assertTrusted(event); return frame === event.sender.mainFrame; } catch { return false; }
  });
  const ownerCurrent = () => {
    const session = peekCommittedAppSession();
    return !!owner && !isAppSessionBoundaryPending() && session?.generation === owner.generation
      && session.dataOwnerId === owner.dataOwnerId;
  };
  const document: SshLocalDocument = {
    source: 'local',
    ownerCurrent,
    current() {
      return ownerCurrent() && sameFrame();
    },
  };
  assertSshDocument(document);
  activeDocuments.set(frame, document);
  return document;
}

export function assertSshDocument(document: SshLocalDocument) {
  if (document.source !== 'local' || !document.current())
    throwIpcError('PERMISSION_DENIED', 'The SSH action no longer belongs to this document');
}

export function assertSshOwner(document: SshLocalDocument) {
  const valid = document.ownerCurrent ? document.ownerCurrent() : document.current();
  if (document.source !== 'local' || !valid)
    throwIpcError('PERMISSION_DENIED', 'The SSH action no longer belongs to this account');
}

export async function generateDocumentWorktreeName(document: SshLocalDocument, raw: unknown,
  loadModel: () => Promise<ModelWorktreeNameRequestText>, assertDeliveryCurrent?: () => void) {
  assertSshDocument(document);
  const input = (raw as { taskText?: unknown } | null)?.taskText;
  if (typeof input !== 'string' || !input.trim()) return { name: null };
  const model = await loadModel();
  assertSshDocument(document);
  let dispatched = false;
  const name = await generateModelWorktreeName(input, args => {
    assertSshDocument(document);
    dispatched = true;
    return model(args);
  });
  if (dispatched && assertDeliveryCurrent) assertDeliveryCurrent();
  else assertSshDocument(document);
  return { name };
}

type GitPorts = Parameters<typeof readSshDraftGitHead>[1];

export async function readDocumentSshDraft(document: SshLocalDocument, raw: unknown,
  permitted: (host: string, dir: string) => boolean, ports: GitPorts & {
    captureReady(id: string): Promise<() => void>;
  }) {
  const request = raw as { remoteHostId?: unknown; workingDir?: unknown } | null;
  const hostId = request?.remoteHostId;
  const dir = request?.workingDir;
  if (typeof hostId !== 'string' || typeof dir !== 'string') return null;
  const current = () => document.source === 'local' && document.current() && ports.isCurrentOwner() && permitted(hostId, dir);
  if (!current()) return null;
  const original = ports.getHost(hostId);
  if (original?.getStatus() !== 'ready') return null;
  try {
    const ready = await ports.captureReady(hostId);
    const check = () => {
      ready();
      if (!current() || ports.getHost(hostId) !== original || original.getStatus() !== 'ready')
        throwIpcError('SSH_NOT_CONNECTED', 'The SSH draft connection changed');
    };
    check();
    const guarded = {
      getStatus: () => original.getStatus(),
      exec(command: string, options: Parameters<typeof original.exec>[1]) {
        check();
        const args = { ...options, beforeDispatch: check };
        return original.exec(command, args);
      },
    };
    const value = await readSshDraftGitHead(raw, { ...ports, isCurrentOwner: () => { check(); return true; }, getHost: () => guarded });
    check();
    return value;
  } catch {
    return null;
  }
}

export async function withReadySshHost<T>(id: string, current: () => void,
  get: (hostId: string) => RemoteHost | undefined,
  captureTarget: (host: RemoteHost) => Promise<() => void>,
  run: (host: RemoteHost, check: () => void) => Promise<T>) {
  current();
  const host = get(id);
  if (!host || host.getStatus() !== 'ready') throwIpcError('SSH_NOT_CONNECTED', 'The SSH connection is not ready');
  const target = await captureTarget(host);
  const check = () => {
    current();
    if (host !== get(id) || host.getStatus() !== 'ready') throwIpcError('SSH_NOT_CONNECTED', 'The SSH connection changed');
    target();
  };
  check();
  const result = await run(host, check);
  check();
  return result;
}

export async function probeRemoteDirectoryPath(
  host: RemoteHost,
  inputPath: string,
  beforeDispatch?: () => void,
): Promise<{ kind: 'dir' | 'file' | 'missing' | 'symlink-missing' | 'inaccessible'; resolvedPath: string }> {
  if (/[\r\n\0]/.test(inputPath)) throw new Error('Remote path contains unsupported control characters');
  const script = `
case "$1" in
  '~'|'~/'*) p="$HOME${'$'}{1:1}" ;;
  *)         p="$1" ;;
esac
case "$p" in
  *$'\\r'*|*$'\\n'*) exit 64 ;;
esac
abs_for() {
  local target="$1"
  if [ -d "$target" ]; then
    (cd -P -- "$target" && printf '%s' "$PWD")
  else
    local parent base
    parent="$(dirname -- "$target")"
    base="$(basename -- "$target")"
    if [ -d "$parent" ]; then
      (cd -P -- "$parent" && printf '%s/%s' "$PWD" "$base")
    else
      printf '%s' "$target"
    fi
  fi
}
if [ -d "$p" ]; then
  kind=dir
elif [ -e "$p" ]; then
  kind=file
else
  kind=missing
  cur="$p"
  while [ "${'$'}{cur%/}" != "$cur" ] && [ "$cur" != "/" ]; do
    cur="${'$'}{cur%/}"
  done
  while [ -n "$cur" ] && [ "$cur" != "/" ] && [ "$cur" != "." ]; do
    if [ -L "$cur" ]; then
      kind=symlink-missing
      break
    fi
    if [ -d "$cur" ] && [ ! -x "$cur" ]; then
      kind=inaccessible
      break
    fi
    next="$(dirname -- "$cur")"
    [ "$next" = "$cur" ] && break
    cur="$next"
  done
  if [ "$kind" = "missing" ] && [ "$cur" = "/" ] && [ ! -x "/" ]; then
    kind=inaccessible
  fi
fi
if [ "$kind" = "inaccessible" ]; then
  resolved="$p"
else
  resolved="$(abs_for "$p" && printf '.')" || exit 64
  resolved="${'$'}{resolved%.}"
fi
case "$resolved" in
  *$'\\r'*|*$'\\n'*) exit 64 ;;
esac
printf '%s %s\\n' "$kind" "$resolved"
`;
  const result = await host.exec(
    `bash -c ${shellQuoteSh(script)} _ ${shellQuoteSh(inputPath)}`,
    { timeoutMs: 10_000, label: 'stat-remote-path', ...(beforeDispatch && { beforeDispatch }) },
  );
  if (result.exitCode !== 0) {
    throw new Error(`bash exit=${result.exitCode}: ${result.stderr.trim().slice(0, 200) || '(no stderr)'}`);
  }
  const line = result.stdout.replace(/\r?\n$/, '').split(/\r?\n/).pop() ?? '';
  const spaceIdx = line.indexOf(' ');
  if (spaceIdx < 0) {
    throw new Error(`unexpected stat output: "${line.slice(0, 200)}"`);
  }
  const kindRaw = line.slice(0, spaceIdx);
  const resolvedPath = line.slice(spaceIdx + 1);
  if (
    kindRaw !== 'dir' &&
    kindRaw !== 'file' &&
    kindRaw !== 'missing' &&
    kindRaw !== 'symlink-missing' &&
    kindRaw !== 'inaccessible'
  ) {
    throw new Error(`unexpected stat kind: "${kindRaw}"`);
  }
  return { kind: kindRaw, resolvedPath };
}

export async function statRemotePath(
  host: RemoteHost,
  inputPath: string,
  beforeDispatch?: () => void,
): Promise<{ kind: 'dir' | 'file' | 'missing'; resolvedPath: string }> {
  const result = await probeRemoteDirectoryPath(host, inputPath, beforeDispatch);
  if (result.kind === 'inaccessible')
    throw Object.assign(new Error('Remote path is inaccessible'), { code: 'EACCES' });
  return {
    kind: result.kind === 'symlink-missing' ? 'missing' : result.kind,
    resolvedPath: result.resolvedPath,
  };
}

export interface SshPhysicalDirectory {
  root: string;
  dev: string;
  ino: string;
}

export async function mkdirInSelectedSshDirectory(host: Pick<RemoteHost, 'exec'>, inputPath: string,
  grant: SshPhysicalDirectory, assertCurrent: () => void) {
  const { root, dev, ino } = grant;
  const invalid = (dir: string) => !posix.isAbsolute(dir) || posix.normalize(dir) !== dir || /[\0\r\n]/.test(dir);
  if (invalid(root) || invalid(inputPath) || !/^\d+$/.test(dev) || !/^[1-9]\d*$/.test(ino))
    throwIpcError('PERMISSION_DENIED', 'SSH directory selection is invalid');
  const relative = posix.relative(root, inputPath);
  if (relative === '..' || relative.startsWith('../')) throwIpcError('PERMISSION_DENIED', 'Path is outside the selected SSH directory');
  const program = [
    'import os, sys', 'root, dev, ino, relative, mode = sys.argv[1:]',
    'flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW', 'fd = os.open("/", flags)',
    'try:',
    '    for name in filter(None, root.split("/")):',
    '        child = os.open(name, flags, dir_fd=fd)', '        os.close(fd)', '        fd = child',
    '    selected = os.fstat(fd)',
    '    if (selected.st_dev, selected.st_ino) != (int(dev), int(ino)): sys.exit(65)',
    '    for name in filter(None, relative.split("/")):',
    '        if mode == "create":', '            try: os.mkdir(name, dir_fd=fd)', '            except FileExistsError: pass',
    '        child = os.open(name, flags, dir_fd=fd)', '        os.close(fd)', '        fd = child',
    'finally: os.close(fd)',
  ].join('\n');
  assertCurrent();
  let dispatched = false;
  const run = (mode: 'create' | 'verify') => {
    const command = ['python3', '-c', program, root, dev, ino, relative, mode].map(shellQuoteSh).join(' ');
    return host.exec(command, { timeoutMs: 15_000, label: 'mkdir-p-remote', beforeDispatch() {
      assertCurrent();
      dispatched = true;
    } });
  };
  let result;
  try {
    result = await run('create');
  } catch (error) {
    if (!dispatched) throw error;
    try {
      assertCurrent();
      const verified = await run('verify');
      assertCurrent();
      if (verified.exitCode === 0) return { resolvedPath: inputPath };
    } catch { }
    throwIpcError('RESULT_UNKNOWN', 'SSH directory creation was not confirmed');
  }
  assertCurrent();
  if (result.exitCode !== 0) throwIpcError('SSH_EXEC_FAILED', 'Could not create the directory under the selected SSH directory');
  return { resolvedPath: inputPath };
}

export async function listRemoteDir(
  host: RemoteHost,
  inputPath: string,
  beforeDispatch?: () => void,
): Promise<{ resolvedPath: string; entries: Array<{ name: string; kind: 'dir' | 'symlink' }> }> {
  const script = `
case "$1" in
  '~'|'~/'*) p="$HOME${'$'}{1:1}" ;;
  *)         p="$1" ;;
esac
if [ ! -d "$p" ]; then
  printf 'ERR not a directory\\n' >&2
  exit 2
fi
abs="$(cd "$p" && pwd -P)"
printf 'OK %s\\n' "$abs"
for entry in "$abs"/.* "$abs"/*; do
  [ -e "$entry" ] || continue
  name="${'$'}{entry##*/}"
  case "$name" in '.'|'..') continue ;; esac
  if [ -L "$entry" ] && [ -d "$entry" ]; then
    printf 'L %s\\n' "$name"
  elif [ -d "$entry" ]; then
    printf 'D %s\\n' "$name"
  fi
done
`;
  const result = await host.exec(
    `bash -c ${shellQuoteSh(script)} _ ${shellQuoteSh(inputPath)}`,
    { timeoutMs: 5_000, label: 'list-remote-dir', ...(beforeDispatch && { beforeDispatch }) },
  );
  if (result.exitCode !== 0) {
    throw new Error(`bash exit=${result.exitCode}: ${result.stderr.trim().slice(0, 200) || '(no stderr)'}`);
  }
  const lines = result.stdout.split(/\r?\n/).filter(Boolean);
  const header = lines.shift() ?? '';
  if (!header.startsWith('OK ')) {
    throw new Error(`unexpected ls output: ${header.slice(0, 80)}`);
  }
  const resolvedPath = header.slice(3);
  const entries: Array<{ name: string; kind: 'dir' | 'symlink' }> = [];
  for (const line of lines) {
    if (line.startsWith('D ')) entries.push({ name: line.slice(2), kind: 'dir' });
    else if (line.startsWith('L ')) entries.push({ name: line.slice(2), kind: 'symlink' });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { resolvedPath, entries };
}

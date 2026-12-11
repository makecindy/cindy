import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { holdOriginal } from './host-package-windows-observer.ts';

type HostCommand = ['serve'] | ['stop'] | ['status', '--json'];
export type ProcessIdentity = { executable: string; parent: number; started: string };
export type ProcessEntry = { pid: number; parent: number; name: string; pathError?: string };
const windows = process.platform === 'win32';
const darwin = process.platform === 'darwin';

const DARWIN_LIBPROC_SCRIPT = [
  'import ctypes, errno, json, sys',
  'PROC_ALL_PIDS = 1',
  'PROC_PIDTBSDINFO = 3',
  'PROC_PIDT_SHORTBSDINFO = 13',
  'PROC_PIDPATHINFO_MAXSIZE = 4096',
  'SZOMB = 5',
  'class ProcBsdInfo(ctypes.Structure):',
  '  _fields_ = [',
  '    ("pbi_flags", ctypes.c_uint32), ("pbi_status", ctypes.c_uint32), ("pbi_xstatus", ctypes.c_uint32),',
  '    ("pbi_pid", ctypes.c_uint32), ("pbi_ppid", ctypes.c_uint32),',
  '    ("pbi_uid", ctypes.c_uint32), ("pbi_gid", ctypes.c_uint32),',
  '    ("pbi_ruid", ctypes.c_uint32), ("pbi_rgid", ctypes.c_uint32),',
  '    ("pbi_svuid", ctypes.c_uint32), ("pbi_svgid", ctypes.c_uint32),',
  '    ("rfu_1", ctypes.c_uint32), ("pbi_comm", ctypes.c_char * 16), ("pbi_name", ctypes.c_char * 32),',
  '    ("pbi_nfiles", ctypes.c_uint32), ("pbi_pgid", ctypes.c_uint32), ("pbi_pjobc", ctypes.c_uint32),',
  '    ("e_tdev", ctypes.c_uint32), ("e_tpgid", ctypes.c_uint32), ("pbi_nice", ctypes.c_int32),',
  '    ("pbi_start_tvsec", ctypes.c_uint64), ("pbi_start_tvusec", ctypes.c_uint64),',
  '  ]',
  'class ProcBsdShortInfo(ctypes.Structure):',
  '  _fields_ = [',
  '    ("pbsi_pid", ctypes.c_uint32), ("pbsi_ppid", ctypes.c_uint32), ("pbsi_pgid", ctypes.c_uint32),',
  '    ("pbsi_status", ctypes.c_uint32), ("pbsi_comm", ctypes.c_char * 16), ("pbsi_flags", ctypes.c_uint32),',
  '    ("pbsi_uid", ctypes.c_uint32), ("pbsi_gid", ctypes.c_uint32),',
  '    ("pbsi_ruid", ctypes.c_uint32), ("pbsi_rgid", ctypes.c_uint32),',
  '    ("pbsi_svuid", ctypes.c_uint32), ("pbsi_svgid", ctypes.c_uint32), ("pbsi_rfu", ctypes.c_uint32),',
  '  ]',
  'assert ctypes.sizeof(ProcBsdInfo) == 136',
  'assert ctypes.sizeof(ProcBsdShortInfo) == 64',
  'lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)',
  'lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]',
  'lib.proc_pidinfo.restype = ctypes.c_int',
  'lib.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]',
  'lib.proc_pidpath.restype = ctypes.c_int',
  'lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]',
  'lib.proc_listpids.restype = ctypes.c_int',
  'def err_name(code):',
  '  return errno.errorcode.get(code, f"errno={code}" if code else "short read")',
  'def fail(message):',
  '  sys.stderr.write(message + "\\n")',
  '  sys.exit(1)',
  'def read_identity(pid):',
  '  if pid <= 0 or pid > 0x7fffffff: return None',
  '  info = ProcBsdInfo()',
  '  size = ctypes.sizeof(info)',
  '  ctypes.set_errno(0)',
  '  ret = lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ctypes.byref(info), size)',
  '  err = ctypes.get_errno()',
  '  if ret < size:',
  '    if ret <= 0 and err == errno.ESRCH: return None',
  '    fail(f"proc_pidinfo({pid}) failed: ret={ret}, errno={err} ({err_name(err)})")',
  '  if info.pbi_status == SZOMB: return None',
  '  if info.pbi_pid != pid: fail(f"proc_pidinfo({pid}) returned mismatched pid {info.pbi_pid}")',
  '  buf = ctypes.create_string_buffer(PROC_PIDPATHINFO_MAXSIZE)',
  '  ctypes.set_errno(0)',
  '  plen = lib.proc_pidpath(pid, buf, PROC_PIDPATHINFO_MAXSIZE)',
  '  err = ctypes.get_errno()',
  '  if plen <= 0:',
  '    if err == errno.ESRCH: return None',
  '    fail(f"proc_pidpath({pid}) failed: ret={plen}, errno={err} ({err_name(err)})")',
  '  if plen > PROC_PIDPATHINFO_MAXSIZE: fail(f"proc_pidpath({pid}) returned length {plen} exceeding {PROC_PIDPATHINFO_MAXSIZE}")',
  '  executable = buf.raw[:plen].split(b"\\x00", 1)[0].decode("utf-8", "replace")',
  '  if not executable: fail(f"proc_pidpath({pid}) returned empty path")',
  '  return {"executable": executable, "parent": int(info.pbi_ppid), "started": f"{info.pbi_start_tvsec}.{info.pbi_start_tvusec:06d}"}',
  'def list_processes(root_pid=None):',
  '  ctypes.set_errno(0)',
  '  nbytes = lib.proc_listpids(PROC_ALL_PIDS, 0, None, 0)',
  '  err = ctypes.get_errno()',
  '  if nbytes <= 0: fail(f"proc_listpids(size) failed: ret={nbytes}, errno={err} ({err_name(err)})")',
  '  cap = max(nbytes // ctypes.sizeof(ctypes.c_int) + 256, 1024)',
  '  count = 0',
  '  for _ in range(4):',
  '    arr = (ctypes.c_int * cap)()',
  '    ctypes.set_errno(0)',
  '    got = lib.proc_listpids(PROC_ALL_PIDS, 0, arr, ctypes.sizeof(arr))',
  '    err = ctypes.get_errno()',
  '    if got <= 0: fail(f"proc_listpids(read) failed: ret={got}, errno={err} ({err_name(err)})")',
  '    count = got // ctypes.sizeof(ctypes.c_int)',
  '    if count < cap: break',
  '    cap *= 2',
  '  else: fail("proc_listpids buffer exhausted after 4 attempts")',
  '  info = ProcBsdShortInfo()',
  '  size = ctypes.sizeof(info)',
  '  entries = []',
  '  children = {}',
  '  seen = set()',
  '  for i in range(count):',
  '    pid = int(arr[i])',
  '    if pid <= 0 or pid in seen: continue',
  '    seen.add(pid)',
  '    ctypes.set_errno(0)',
  '    ret = lib.proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, ctypes.byref(info), size)',
  '    err = ctypes.get_errno()',
  '    if ret < size:',
  '      if ret <= 0 and err == errno.ESRCH: continue',
  '      fail(f"proc_pidinfo({pid}, short) failed: ret={ret}, errno={err} ({err_name(err)})")',
  '    if info.pbsi_status == SZOMB: continue',
  '    if info.pbsi_pid != pid: fail(f"proc_pidinfo({pid}, short) returned mismatched pid {info.pbsi_pid}")',
  '    ppid = int(info.pbsi_ppid)',
  '    comm = info.pbsi_comm.decode("utf-8", "replace")',
  '    entries.append((pid, ppid, comm))',
  '    children.setdefault(ppid, []).append(pid)',
  '  subtree = None',
  '  if root_pid is not None:',
  '    subtree = {root_pid}',
  '    queue = [root_pid]',
  '    for current in queue:',
  '      for child in children.get(current, ()):',
  '        if child not in subtree:',
  '          subtree.add(child)',
  '          queue.append(child)',
  '  rows = []',
  '  buf = ctypes.create_string_buffer(PROC_PIDPATHINFO_MAXSIZE)',
  '  for pid, ppid, comm in entries:',
  '    if subtree is not None and pid not in subtree:',
  '      rows.append({"pid": pid, "parent": ppid, "name": comm})',
  '      continue',
  '    ctypes.set_errno(0)',
  '    plen = lib.proc_pidpath(pid, buf, PROC_PIDPATHINFO_MAXSIZE)',
  '    err = ctypes.get_errno()',
  '    if plen > PROC_PIDPATHINFO_MAXSIZE: fail(f"proc_pidpath({pid}) returned length {plen} exceeding {PROC_PIDPATHINFO_MAXSIZE}")',
  '    if plen > 0:',
  '      name = buf.raw[:plen].split(b"\\x00", 1)[0].decode("utf-8", "replace")',
  '      if not name: fail(f"proc_pidpath({pid}) returned empty path")',
  '      rows.append({"pid": pid, "parent": ppid, "name": name})',
  '    elif err == errno.ESRCH: continue',
  '    elif err == errno.ENOENT: rows.append({"pid": pid, "parent": ppid, "name": comm})',
  '    elif subtree is None and err in (errno.EPERM, errno.EACCES):',
  '      rows.append({"pid": pid, "parent": ppid, "name": comm, "pathError": f"proc_pidpath({pid}) failed: ret={plen}, errno={err} ({err_name(err)})"})',
  '    else: fail(f"proc_pidpath({pid}) failed: ret={plen}, errno={err} ({err_name(err)})")',
  '  return rows',
  'mode = sys.argv[1]',
  'if mode == "identity": print(json.dumps(read_identity(int(sys.argv[2]))))',
  'elif mode == "list": print(json.dumps(list_processes(int(sys.argv[2]) if len(sys.argv) > 2 else None)))',
  'else: sys.exit(2)',
].join('\n');

function runDarwinLibproc<T>(args: string[], timeout: number, maxBuffer: number): T {
  try {
    const output = execFileSync('/usr/bin/python3', ['-I', '-c', DARWIN_LIBPROC_SCRIPT, ...args], {
      encoding: 'utf8',
      timeout,
      maxBuffer,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1' },
    }).trim();
    return JSON.parse(output) as T;
  } catch (error) {
    const detail = (error as { stderr?: string | Buffer }).stderr?.toString().trim();
    if (detail) {
      const wrapped = new Error(`libproc ${args[0] ?? 'query'} failed: ${detail}`, { cause: error }) as NodeJS.ErrnoException;
      const match = /\(([A-Z][A-Z0-9_]*)\)/.exec(detail);
      if (match) wrapped.code = match[1];
      throw wrapped;
    }
    throw error;
  }
}

export function releaseLauncher(dir: string, args: HostCommand) {
  if (!windows) return { command: path.join(dir, 'cindy-host'), args, windowsVerbatimArguments: false };
  const cmd = path.join(dir, 'cindy-host.cmd');
  assert.doesNotMatch(cmd, /["%\r\n]/, 'Unsupported cmd launcher path');
  return {
    command: process.env.ComSpec || path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', `""${cmd}" ${args.join(' ')}"`],
    windowsVerbatimArguments: true,
  };
}

export async function releaseCommand(dir: string, args: ['stop'] | ['status', '--json'], cwd: string, env: NodeJS.ProcessEnv) {
  const entry = releaseLauncher(dir, args);
  const { stdout } = await promisify(execFile)(entry.command, entry.args, {
    cwd, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: entry.windowsVerbatimArguments, timeout: 15_000,
  });
  return stdout;
}

export function readProcessIdentity(pid: number): ProcessIdentity | null {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  if (windows) {
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction Stop; if ($p) { $p | Select-Object ExecutablePath, ParentProcessId, CreationDate | ConvertTo-Json -Compress }`;
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 10_000, windowsHide: true,
    }).trim();
    if (!output) return null;
    const row = JSON.parse(output) as { ExecutablePath: string; ParentProcessId: number; CreationDate: string };
    return { executable: row.ExecutablePath, parent: row.ParentProcessId, started: row.CreationDate };
  }
  if (darwin) {
    return runDarwinLibproc<ProcessIdentity | null>(['identity', String(pid)], 15_000, 1024 * 1024);
  }
  let output: string;
  try {
    output = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'stat=', '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='], {
      encoding: 'utf8', timeout: 5_000, env: { ...process.env, LANG: 'C' },
    }).trim();
  } catch (error) {
    if ((error as { status?: number }).status === 1) return null;
    throw error;
  }
  const row = /^(\S+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/.exec(output);
  assert.ok(row, `Unexpected process identity: ${output}`);
  if (row[1].includes('Z')) return null;
  let executable = row[4];
  if (process.platform === 'linux') {
    try { executable = realpathSync(`/proc/${pid}/exe`); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  return { executable, parent: Number(row[2]), started: row[3] };
}

export function parsePosixProcessList(output: string): ProcessEntry[] {
  return output.split(/\r?\n/).flatMap(line => {
    const m = /^\s*(\S+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m || m[1].includes('Z')) return [];
    const name = m[4].trim();
    return name ? [{ pid: Number(m[2]), parent: Number(m[3]), name }] : [];
  });
}

export function listProcesses(rootPid?: number): ProcessEntry[] {
  if (rootPid !== undefined) assert.ok(Number.isSafeInteger(rootPid) && rootPid > 0);
  if (windows) {
    const json = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress'], { encoding: 'utf8', timeout: 15_000, windowsHide: true }).trim();
    if (!json) return [];
    const parsed = JSON.parse(json) as { ProcessId: number; ParentProcessId: number; Name: string } | { ProcessId: number; ParentProcessId: number; Name: string }[];
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.map(p => ({ pid: p.ProcessId, parent: p.ParentProcessId, name: p.Name }));
  }
  if (darwin) {
    return runDarwinLibproc<ProcessEntry[]>(rootPid === undefined ? ['list'] : ['list', String(rootPid)], 15_000, 8 * 1024 * 1024);
  }
  return parsePosixProcessList(
    execFileSync('ps', ['-axo', 'stat=,pid=,ppid=,comm='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LANG: 'C' } }),
  );
}

export function verifyPackagedHost(dir: string, pid: number, launcherPid: number) {
  const identity = readProcessIdentity(pid);
  assert.ok(identity, 'Host exited before its identity could be checked');
  const executable = path.join(dir, 'bin', windows ? 'node.exe' : 'node');
  const samePath = (file: string) => windows ? realpathSync(file).toLowerCase() : realpathSync(file);
  assert.equal(samePath(identity.executable), samePath(executable), 'Host uses its bundled Node');
  assert.equal(windows ? identity.parent : pid, launcherPid, 'Endpoint belongs to the spawned launcher');
  assert.ok(identity.started);
  return identity;
}

export async function holdPackagedPair(dir: string, started: { pid: number; launcherPid: number; identity: ReturnType<typeof verifyPackagedHost> }, env: NodeJS.ProcessEnv) {
  const opened = await Promise.allSettled([started.pid, started.launcherPid].map(pid => holdOriginal(pid, env, true)));
  try {
    const [host, launcher] = opened.map(r => { if (r.status === 'rejected') throw r.reason; return r.value; });
    assert.deepEqual(verifyPackagedHost(dir, started.pid, started.launcherPid), started.identity);
    assert.ok(BigInt(launcher.identity.birth) <= BigInt(host.identity.birth), 'Launcher PID was reused');
    return { host, launcher };
  } catch (e) { for (const r of opened) if (r.status === 'fulfilled') r.value.detach(); throw e; }
}

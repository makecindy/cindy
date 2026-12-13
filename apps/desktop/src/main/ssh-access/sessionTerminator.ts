import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseSshEd25519PublicKey } from '@cindy/device-link';
import { sshKeyFingerprint } from './sshAccessRecord.js';

const execFileAsync = promisify(execFile);
const KILL_GRACE_MS = 2_000;
const MAX_AUTH_INFO_BYTES = 64 * 1024;
const MAX_AUTH_LOG_BYTES = 4 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 5_000;

export interface SshProcess {
  pid: number;
  ppid: number;
  uid: number;
  command: string;
}

export interface SessionTerminatorPorts {
  platform: NodeJS.Platform | string;
  user: string;
  uid: number;
  selfPid: number;
  listProcesses(): Promise<SshProcess[]>;
  readEnviron(pid: number): Promise<string | null>;
  readAuthInfo(file: string): Promise<string | null>;
  readAuthLog(monitorPids: readonly number[]): Promise<string>;
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  wait(ms: number): Promise<void>;
}

export interface SessionTerminationReport {
  supported: boolean;
  terminated: number;
  unmapped: number;
}

export interface SessionTerminator {
  readonly endsKeySessions: boolean;
  terminateFingerprints(fingerprints: ReadonlySet<string>, assertCurrent?: () => void): Promise<SessionTerminationReport>;
  terminateAll(assertCurrent?: () => void): Promise<SessionTerminationReport>;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ACCEPTED = /\b(?:sshd|sshd-session)\[(\d+)\]: Accepted publickey for (\S+) from \S+ port \d+ ssh2: [A-Z0-9-]+ (SHA256:[A-Za-z0-9+/]{43})\b/;

export function parseProcessTable(output: string): SshProcess[] {
  const rows: SshProcess[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*?)\s*$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), command: match[4]! });
  }
  return rows;
}

export function parseAcceptedPublickeyLog(log: string, user: string): Map<number, string> {
  const byMonitor = new Map<number, string>();
  for (const line of log.split('\n')) {
    const match = ACCEPTED.exec(line);
    if (match && match[2] === user) byMonitor.set(Number(match[1]), match[3]!);
  }
  return byMonitor;
}

export function createSessionTerminator(ports: SessionTerminatorPorts): SessionTerminator {
  const session = new RegExp(`^(?:sshd|sshd-session): ${escapeRegExp(ports.user)}@\\S+`);
  const identity = (row: SshProcess) => `${row.pid}:${row.ppid}:${row.uid}:${row.command}`;

  function sessionsOf(table: readonly SshProcess[]): SshProcess[] {
    const byPid = new Map(table.map((row) => [row.pid, row]));
    const ancestors = new Set<number>();
    for (let pid: number | undefined = ports.selfPid, hops = 0; pid && hops < 64; hops += 1) {
      ancestors.add(pid);
      pid = byPid.get(pid)?.ppid;
    }
    return table.filter((row) => row.uid === ports.uid && session.test(row.command) && !ancestors.has(row.pid));
  }

  async function fingerprintFromAuthInfo(table: readonly SshProcess[], sessionPid: number): Promise<string | null> {
    for (const child of table) {
      if (child.ppid !== sessionPid || child.uid !== ports.uid) continue;
      const environ = await ports.readEnviron(child.pid);
      const file = environ?.split('\0').find((entry) => entry.startsWith('SSH_USER_AUTH='))?.slice('SSH_USER_AUTH='.length);
      const info = file ? await ports.readAuthInfo(file) : null;
      for (const line of info?.split('\n') ?? []) {
        const key = /^publickey (.+)$/.exec(line.trim());
        const parsed = key ? parseSshEd25519PublicKey(key[1]) : null;
        if (parsed) return sshKeyFingerprint(parsed.publicKey);
      }
    }
    return null;
  }

  async function end(targets: readonly SshProcess[], assertCurrent?: () => void): Promise<number> {
    if (!targets.length) return 0;
    const live = async (wanted: ReadonlySet<string>) => (await ports.listProcesses()).filter((row) => wanted.has(identity(row)));
    const signalled = new Set<string>();
    for (const row of await live(new Set(targets.map(identity)))) {
      assertCurrent?.();
      try { ports.kill(row.pid, 'SIGTERM'); signalled.add(identity(row)); } catch { }
    }
    if (!signalled.size) return 0;
    await ports.wait(KILL_GRACE_MS);
    for (const row of await live(signalled)) {
      assertCurrent?.();
      try { ports.kill(row.pid, 'SIGKILL'); } catch { }
    }
    return signalled.size;
  }

  const endsKeySessions = ports.platform === 'linux' && ports.uid !== 0;

  return {
    endsKeySessions,
    async terminateFingerprints(fingerprints, assertCurrent) {
      if (!endsKeySessions) return { supported: false, terminated: 0, unmapped: 0 };
      if (!fingerprints.size) return { supported: true, terminated: 0, unmapped: 0 };
      const table = await ports.listProcesses();
      const sessions = sessionsOf(table);
      const mapped = new Map<number, string>();
      for (const row of sessions) {
        const fingerprint = await fingerprintFromAuthInfo(table, row.pid);
        if (fingerprint) mapped.set(row.pid, fingerprint);
      }
      const unknown = sessions.filter((row) => !mapped.has(row.pid));
      if (unknown.length) {
        const fromLog = parseAcceptedPublickeyLog(await ports.readAuthLog([...new Set(unknown.map((row) => row.ppid))]), ports.user);
        for (const row of unknown) {
          const fingerprint = fromLog.get(row.ppid);
          if (fingerprint) mapped.set(row.pid, fingerprint);
        }
      }
      const targets = sessions.filter((row) => fingerprints.has(mapped.get(row.pid) ?? ''));
      const unmapped = sessions.filter((row) => !mapped.has(row.pid)).length;
      return { supported: true, terminated: await end(targets, assertCurrent), unmapped };
    },
    async terminateAll(assertCurrent) {
      if ((ports.platform !== 'linux' && ports.platform !== 'darwin') || ports.uid === 0) return { supported: false, terminated: 0, unmapped: 0 };
      return { supported: true, terminated: await end(sessionsOf(await ports.listProcesses()), assertCurrent), unmapped: 0 };
    },
  };
}

async function readHead(file: string, max: number): Promise<string | null> {
  try {
    const handle = await fs.open(file, 'r');
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      while (total < max) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, max - total));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        chunks.push(chunk.subarray(0, bytesRead));
        total += bytesRead;
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function readTail(file: string, max: number): Promise<string | null> {
  try {
    const handle = await fs.open(file, 'r');
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, max);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      return buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export function nodeSessionTerminatorPorts(platform: NodeJS.Platform | string = process.platform): SessionTerminatorPorts {
  const info = os.userInfo();
  return {
    platform,
    user: info.username,
    uid: info.uid,
    selfPid: process.pid,
    async listProcesses() {
      const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,uid=,args='], { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
      return parseProcessTable(stdout);
    },
    readEnviron: (pid) => readHead(`/proc/${pid}/environ`, 256 * 1024),
    async readAuthInfo(file) {
      if (!path.isAbsolute(file) || !/^sshauth\.[A-Za-z0-9]+$/.test(path.basename(file))) return null;
      const stat = await fs.lstat(file).catch(() => null);
      if (!stat?.isFile() || stat.uid !== info.uid) return null;
      return readHead(file, MAX_AUTH_INFO_BYTES);
    },
    async readAuthLog(monitorPids) {
      if (!monitorPids.length) return '';
      try {
        const { stdout } = await execFileAsync('journalctl', ['--no-pager', '-q', '-o', 'short', '-n', '2000',
          ...monitorPids.map((pid) => `_PID=${pid}`)], { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
        if (stdout.trim()) return stdout;
      } catch { }
      const wanted = new Set(monitorPids.map(String));
      const log = await readTail('/var/log/auth.log', MAX_AUTH_LOG_BYTES);
      return (log ?? '').split('\n').filter((line) => wanted.has(/\[(\d+)\]:/.exec(line)?.[1] ?? '')).join('\n');
    },
    kill: (pid, signal) => { process.kill(pid, signal); },
    wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }),
  };
}

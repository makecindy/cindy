import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const X11_PROBE_TIMEOUT_MS = 2_000;
const X11_PEER_CRED_TIMEOUT_MS = 1_000;
const X11_MAX_WINDOWS_TO_INSPECT = 512;
const X11_CARDINAL_ATOM = 6;
const X11_MAP_STATE_VIEWABLE = 2;
const XAUTH_FAMILY_LOCAL = 256;
const XAUTH_FAMILY_WILD = 65535;
const XAUTH_MIT_MAGIC_COOKIE_1 = 'MIT-MAGIC-COOKIE-1';

const PYTHON_SO_PEERCRED_SCRIPT = [
  'import socket, struct',
  's = socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM)',
  'try:',
  '    pid, uid, _gid = struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))',
  '    print(f"{pid} {uid}")',
  'finally:',
  '    s.close()',
].join('\n');

async function resolvePython3Executable(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const standardDirs = [
    path.posix.join('/', 'usr', 'bin'),
    path.posix.join('/', 'usr', 'local', 'bin'),
    path.posix.join('/', 'bin'),
  ];
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([...standardDirs, ...pathDirs])];
  for (const dir of dirs) {
    const candidate = path.join(dir, 'python3');
    try {
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

/**
 * Verifies the live connected AF_UNIX peer credentials (`SO_PEERCRED`) on an
 * already-established `net.Socket` FD before any Xauthority bytes are written.
 * Eliminates the pre-connect path-swap TOCTOU window. Fails closed (`false`)
 * if peer credentials cannot be retrieved or do not match `expectedServerPid`
 * (and current process UID when available).
 */
export async function isConnectedUnixSocketPeerOwnedByPid(params: {
  socket: net.Socket;
  expectedServerPid: number;
  socketPath?: string;
  pythonPath?: string;
}): Promise<boolean> {
  if (
    process.platform !== 'linux' ||
    !Number.isSafeInteger(params.expectedServerPid) ||
    params.expectedServerPid <= 0
  ) {
    return false;
  }
  const fd = (params.socket as unknown as { _handle?: { fd?: number } })._handle?.fd;
  if (typeof fd !== 'number' || !Number.isSafeInteger(fd) || fd < 0) {
    return false;
  }
  const pythonExec = params.pythonPath ?? (await resolvePython3Executable());
  if (!pythonExec) {
    return false;
  }

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let stdout = '';
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    let child;
    try {
      child = spawn(pythonExec, ['-c', PYTHON_SO_PEERCRED_SCRIPT], {
        stdio: ['ignore', 'pipe', 'ignore', fd],
      });
    } catch {
      finish(false);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited helper.
      }
      finish(false);
    }, X11_PEER_CRED_TIMEOUT_MS);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', () => finish(false));
    child.on('exit', (code) => {
      if (code !== 0) {
        finish(false);
        return;
      }
      const parts = stdout.trim().split(/\s+/);
      if (parts.length < 2) {
        finish(false);
        return;
      }
      const peerPid = Number(parts[0]);
      const peerUid = Number(parts[1]);
      if (peerPid !== params.expectedServerPid) {
        finish(false);
        return;
      }
      if (typeof process.getuid === 'function' && peerUid !== process.getuid()) {
        finish(false);
        return;
      }
      finish(true);
    });
  });
}

function pad4(len: number): number {
  return (len + 3) & ~3;
}

function encodeXauthorityRecord(
  family: number,
  address: Buffer,
  displayNumber: string,
  cookie: Buffer,
): Buffer {
  const numBuf = Buffer.from(displayNumber, 'utf8');
  const nameBuf = Buffer.from(XAUTH_MIT_MAGIC_COOKIE_1, 'ascii');
  const out = Buffer.alloc(
    2 + 2 + address.length + 2 + numBuf.length + 2 + nameBuf.length + 2 + cookie.length,
  );
  let offset = 0;
  out.writeUInt16BE(family, offset);
  offset += 2;
  out.writeUInt16BE(address.length, offset);
  offset += 2;
  address.copy(out, offset);
  offset += address.length;
  out.writeUInt16BE(numBuf.length, offset);
  offset += 2;
  numBuf.copy(out, offset);
  offset += numBuf.length;
  out.writeUInt16BE(nameBuf.length, offset);
  offset += 2;
  nameBuf.copy(out, offset);
  offset += nameBuf.length;
  out.writeUInt16BE(cookie.length, offset);
  offset += 2;
  cookie.copy(out, offset);
  return out;
}

/**
 * Encode standard libXau binary Xauthority records (`FamilyLocal` for the host
 * plus `FamilyWild` fallback) for a 16-byte `MIT-MAGIC-COOKIE-1` secret without
 * spawning `xauth` or exposing the cookie in process `argv`.
 */
export function encodeXauthorityRecords(
  displayNumber: string,
  cookie: Buffer,
  hostname: string = os.hostname(),
): Buffer {
  if (!/^\d+$/.test(displayNumber)) {
    throw new Error(`Invalid X11 display number: ${displayNumber}`);
  }
  if (cookie.length !== 16) {
    throw new Error(`Expected 16-byte MIT-MAGIC-COOKIE-1 secret, got ${cookie.length} bytes`);
  }
  const localAddr = Buffer.from(hostname, 'utf8');
  const records: Buffer[] = [];
  if (localAddr.length > 0 && localAddr.length <= 0xffff) {
    records.push(encodeXauthorityRecord(XAUTH_FAMILY_LOCAL, localAddr, displayNumber, cookie));
  }
  records.push(encodeXauthorityRecord(XAUTH_FAMILY_WILD, Buffer.alloc(0), displayNumber, cookie));
  return Buffer.concat(records);
}

/**
 * Parse `/proc/net/unix` and return the socket inodes of listening (`SO_ACCEPTCON`,
 * `SOCK_STREAM`, `SS_UNCONNECTED`) Unix domain sockets bound to `socketPath`.
 */
export function parseListeningUnixSocketInodes(procNetUnix: string, socketPath: string): Set<string> {
  const inodes = new Set<string>();
  for (const rawLine of procNetUnix.split(/\r?\n/).slice(1)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match =
      /^[0-9a-f]+:\s+[0-9a-f]+\s+[0-9a-f]+\s+([0-9a-f]+)\s+([0-9a-f]+)\s+([0-9a-f]+)\s+(\d+)\s+(.+)$/i.exec(
        line,
      );
    if (!match) continue;
    const flags = Number.parseInt(match[1]!, 16);
    const type = match[2]!;
    const state = match[3]!;
    const inode = match[4]!;
    const boundPath = match[5]!.trim();
    if ((flags & 0x10000) !== 0 && type === '0001' && state === '01' && boundPath === socketPath) {
      inodes.add(inode);
    }
  }
  return inodes;
}

/**
 * Verify via Linux kernel `/tmp/.X<N>-lock` + `/proc/net/unix` + `/proc/<pid>/fd/*`
 * that the listening X11 Unix domain socket at `socketPath` is owned by `pid`.
 */
export async function isX11SocketOwnedByPid(params: {
  pid: number;
  socketPath: string;
  lockPath?: string;
  readFile?: (filePath: string, encoding: 'utf8') => Promise<string>;
  readdir?: (dirPath: string) => Promise<string[]>;
  readlink?: (linkPath: string) => Promise<string>;
}): Promise<boolean> {
  if (!Number.isSafeInteger(params.pid) || params.pid <= 0) return false;
  const readFile = params.readFile ?? ((p, enc) => fs.readFile(p, enc));
  const readdir = params.readdir ?? ((p) => fs.readdir(p));
  const readlink = params.readlink ?? ((p) => fs.readlink(p));

  if (params.lockPath) {
    let lockText: string;
    try {
      lockText = await readFile(params.lockPath, 'utf8');
    } catch {
      return false;
    }
    const lockPid = Number.parseInt(lockText.trim(), 10);
    if (lockPid !== params.pid) return false;
  }

  let procNetUnix: string;
  try {
    procNetUnix = await readFile('/proc/net/unix', 'utf8');
  } catch {
    return false;
  }
  const targetInodes = parseListeningUnixSocketInodes(procNetUnix, params.socketPath);
  if (targetInodes.size === 0) return false;

  let fds: string[];
  try {
    fds = await readdir(`/proc/${params.pid}/fd`);
  } catch {
    return false;
  }
  for (const fd of fds) {
    let target: string;
    try {
      target = await readlink(`/proc/${params.pid}/fd/${fd}`);
    } catch {
      continue;
    }
    const match = /^socket:\[(\d+)\]$/.exec(target);
    if (match && targetInodes.has(match[1]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse a standard binary Xauthority file and extract the MIT-MAGIC-COOKIE-1
 * entry matching `displayNumber` (e.g. `"99"` for `:99`).
 */
export function parseXauthorityCookie(raw: Buffer, displayNumber: string): Buffer | null {
  let offset = 0;
  while (offset + 2 <= raw.length) {
    // uint16be family
    offset += 2;
    if (offset + 2 > raw.length) break;
    const addrLen = raw.readUInt16BE(offset);
    offset += 2 + addrLen;
    if (offset + 2 > raw.length) break;
    const numLen = raw.readUInt16BE(offset);
    offset += 2;
    if (offset + numLen > raw.length) break;
    const num = raw.subarray(offset, offset + numLen).toString('utf8');
    offset += numLen;
    if (offset + 2 > raw.length) break;
    const nameLen = raw.readUInt16BE(offset);
    offset += 2;
    if (offset + nameLen > raw.length) break;
    const name = raw.subarray(offset, offset + nameLen).toString('utf8');
    offset += nameLen;
    if (offset + 2 > raw.length) break;
    const dataLen = raw.readUInt16BE(offset);
    offset += 2;
    if (offset + dataLen > raw.length) break;
    const data = raw.subarray(offset, offset + dataLen);
    offset += dataLen;

    if (name === 'MIT-MAGIC-COOKIE-1' && (num === displayNumber || num === '')) {
      return Buffer.from(data);
    }
  }
  return null;
}

class SocketByteReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private waiters: Array<{
    count: number;
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
      this.flush();
    });
    socket.on('error', (err) => {
      this.fail(err);
    });
    socket.on('close', () => {
      this.ended = true;
      this.fail(new Error('X11 socket closed unexpectedly'));
    });
  }

  private fail(err: Error): void {
    if (!this.failure) this.failure = err;
    const pending = this.waiters.splice(0);
    for (const waiter of pending) {
      waiter.reject(err);
    }
  }

  private flush(): void {
    while (this.waiters.length > 0 && this.buffer.length >= this.waiters[0]!.count) {
      const waiter = this.waiters.shift()!;
      const out = this.buffer.subarray(0, waiter.count);
      this.buffer = this.buffer.subarray(waiter.count);
      waiter.resolve(out);
    }
  }

  readExact(count: number): Promise<Buffer> {
    if (count === 0) return Promise.resolve(Buffer.alloc(0));
    if (this.buffer.length >= count) {
      const out = this.buffer.subarray(0, count);
      this.buffer = this.buffer.subarray(count);
      return Promise.resolve(out);
    }
    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.reject(new Error('X11 socket closed'));
    return new Promise((resolve, reject) => {
      this.waiters.push({ count, resolve, reject });
    });
  }
}

async function readX11Response(reader: SocketByteReader): Promise<{ ok: boolean; packet: Buffer }> {
  while (true) {
    const head = await reader.readExact(32);
    const kind = head[0]!;
    if (kind === 0) {
      return { ok: false, packet: head };
    }
    if (kind === 1) {
      const extraWords = head.readUInt32LE(4);
      const extraBytes = extraWords * 4;
      if (extraBytes > 4 * 1024 * 1024) {
        throw new Error('X11 reply too large');
      }
      const extra = extraBytes > 0 ? await reader.readExact(extraBytes) : Buffer.alloc(0);
      return { ok: true, packet: Buffer.concat([head, extra]) };
    }
    // Discard 32-byte X11 event and continue waiting for our reply/error.
  }
}

function buildSetupPacket(cookie: Buffer): Buffer {
  const authName = Buffer.from('MIT-MAGIC-COOKIE-1', 'ascii');
  const namePadded = pad4(authName.length);
  const dataPadded = pad4(cookie.length);
  const buf = Buffer.alloc(12 + namePadded + dataPadded);
  buf[0] = 0x6c; // 'l' little-endian
  buf.writeUInt16LE(11, 2); // protocol major
  buf.writeUInt16LE(0, 4); // protocol minor
  buf.writeUInt16LE(authName.length, 6);
  buf.writeUInt16LE(cookie.length, 8);
  authName.copy(buf, 12);
  cookie.copy(buf, 12 + namePadded);
  return buf;
}

function buildInternAtomPacket(name: string): Buffer {
  const nameBuf = Buffer.from(name, 'ascii');
  const padded = pad4(nameBuf.length);
  const buf = Buffer.alloc(8 + padded);
  buf[0] = 16; // InternAtom
  buf[1] = 1; // only-if-exists = true
  buf.writeUInt16LE((8 + padded) / 4, 2);
  buf.writeUInt16LE(nameBuf.length, 4);
  nameBuf.copy(buf, 8);
  return buf;
}

function buildWindowOnlyPacket(opcode: number, windowId: number): Buffer {
  const buf = Buffer.alloc(8);
  buf[0] = opcode;
  buf.writeUInt16LE(2, 2);
  buf.writeUInt32LE(windowId >>> 0, 4);
  return buf;
}

function buildGetCardinalPropertyPacket(windowId: number, propertyAtom: number): Buffer {
  const buf = Buffer.alloc(24);
  buf[0] = 20; // GetProperty
  buf[1] = 0; // delete = false
  buf.writeUInt16LE(6, 2);
  buf.writeUInt32LE(windowId >>> 0, 4);
  buf.writeUInt32LE(propertyAtom >>> 0, 8);
  buf.writeUInt32LE(X11_CARDINAL_ATOM, 12);
  buf.writeUInt32LE(0, 16); // long-offset
  buf.writeUInt32LE(1, 20); // long-length (1 CARD32)
  return buf;
}

export interface X11WindowProbeParams {
  display: string;
  xauthority: string;
  pid: number;
  /** Optional owning Xvfb server PID: verified against socket/lock ownership before sending the Xauthority cookie. */
  expectedServerPid?: number;
  x11SocketDir?: string;
  x11LockDir?: string;
  /** Optional explicit IPC endpoint override (allows cross-platform tests using Windows named pipes). */
  socketPath?: string;
  /** Optional override for pre-connect socket-ownership check (defaults to Linux kernel /proc/net/unix + lock verification). */
  verifySocketOwner?: (params: { pid: number; socketPath: string; lockPath?: string }) => Promise<boolean>;
  /** Optional override for post-connect peer-credential check on the live socket FD (defaults to Linux SO_PEERCRED). */
  verifyConnectedPeer?: (params: {
    socket: net.Socket;
    expectedServerPid: number;
    socketPath: string;
    pythonPath?: string;
  }) => Promise<boolean> | boolean;
  /** Optional resolved python3 executable path for SO_PEERCRED verification. */
  pythonPath?: string;
  timeoutMs?: number;
}

/**
 * Connects directly to the target X11 Unix socket using the provided XAUTHORITY
 * cookie (never mutating `process.env`) and verifies that at least one currently
 * viewable (`IsViewable`) X11 window on that display carries `_NET_WM_PID === pid`.
 * When `expectedServerPid` is supplied, verifies both pre-connect socket ownership
 * AND post-connect live socket peer credentials (`SO_PEERCRED`) BEFORE transmitting
 * any Xauthority cookie bytes. Fails closed (`false`) on any error.
 */
export async function hasViewableX11WindowForPid(params: X11WindowProbeParams): Promise<boolean> {
  const match = /^:(\d+)(?:\.\d+)?$/.exec(params.display.trim());
  if (!match || !Number.isSafeInteger(params.pid) || params.pid <= 0) {
    return false;
  }
  const displayNum = match[1]!;
  let rawAuth: Buffer;
  try {
    rawAuth = await fs.readFile(params.xauthority);
  } catch {
    return false;
  }
  const cookie = parseXauthorityCookie(rawAuth, displayNum);
  if (!cookie) return false;

  const socketPath =
    params.socketPath ?? path.join(params.x11SocketDir ?? '/tmp/.X11-unix', `X${displayNum}`);
  if (params.expectedServerPid !== undefined) {
    const lockPath = params.socketPath
      ? undefined
      : path.join(params.x11LockDir ?? '/tmp', `.X${displayNum}-lock`);
    const verifyOwner = params.verifySocketOwner ?? isX11SocketOwnedByPid;
    const owned = await verifyOwner({
      pid: params.expectedServerPid,
      socketPath,
      lockPath,
    }).catch(() => false);
    if (!owned) return false;
  }
  const timeoutMs = params.timeoutMs ?? X11_PROBE_TIMEOUT_MS;

  let socket: net.Socket | null = null;
  let timer: NodeJS.Timeout | null = null;
  try {
    const probePromise = (async () => {
      socket = net.createConnection(socketPath);
      const reader = new SocketByteReader(socket);
      await new Promise<void>((resolve, reject) => {
        socket!.once('connect', resolve);
        socket!.once('error', reject);
      });

      if (params.expectedServerPid !== undefined) {
        const verifyPeer = params.verifyConnectedPeer ?? isConnectedUnixSocketPeerOwnedByPid;
        let peerOwned = false;
        try {
          peerOwned = Boolean(
            await verifyPeer({
              socket,
              expectedServerPid: params.expectedServerPid,
              socketPath,
              ...(params.pythonPath ? { pythonPath: params.pythonPath } : {}),
            }),
          );
        } catch {
          peerOwned = false;
        }
        if (!peerOwned || socket.destroyed) {
          return false;
        }
      }

      socket.write(buildSetupPacket(cookie));
      const setupHead = await reader.readExact(8);
      if (setupHead[0] !== 1) return false; // auth failed or rejected
      const additionalBytes = setupHead.readUInt16LE(6) * 4;
      const setupBody = await reader.readExact(additionalBytes);
      if (setupBody.length < 32) return false;
      const vendorLen = setupBody.readUInt16LE(16);
      const numScreens = setupBody[20]!;
      const numFormats = setupBody[21]!;
      if (numScreens < 1) return false;
      const screen0Offset = 32 + pad4(vendorLen) + numFormats * 8;
      if (screen0Offset + 4 > setupBody.length) return false;
      const rootWindow = setupBody.readUInt32LE(screen0Offset);

      // Intern _NET_WM_PID (only-if-exists).
      socket.write(buildInternAtomPacket('_NET_WM_PID'));
      const atomReply = await readX11Response(reader);
      if (!atomReply.ok) return false;
      const netWmPidAtom = atomReply.packet.readUInt32LE(8);
      if (netWmPidAtom === 0) return false;

      const queryChildren = async (parent: number): Promise<number[]> => {
        socket!.write(buildWindowOnlyPacket(15, parent)); // QueryTree
        const treeReply = await readX11Response(reader);
        if (!treeReply.ok) return [];
        const count = treeReply.packet.readUInt16LE(16);
        const ids: number[] = [];
        for (let i = 0; i < count && 32 + (i + 1) * 4 <= treeReply.packet.length; i++) {
          ids.push(treeReply.packet.readUInt32LE(32 + i * 4));
        }
        return ids;
      };

      const checkWindow = async (win: number): Promise<boolean> => {
        socket!.write(buildWindowOnlyPacket(3, win)); // GetWindowAttributes
        const attrReply = await readX11Response(reader);
        if (!attrReply.ok || attrReply.packet.length < 27) return false;
        const mapState = attrReply.packet[26]!;
        if (mapState !== X11_MAP_STATE_VIEWABLE) return false;

        socket!.write(buildGetCardinalPropertyPacket(win, netWmPidAtom));
        const propReply = await readX11Response(reader);
        if (!propReply.ok || propReply.packet.length < 36) return false;
        const format = propReply.packet[1]!;
        const valueLen = propReply.packet.readUInt32LE(16);
        if (format !== 32 || valueLen < 1) return false;
        return propReply.packet.readUInt32LE(32) === params.pid;
      };

      // Inspect direct root children (bare Xvfb) and 1 level of reparented frames (WM).
      const topChildren = await queryChildren(rootWindow);
      let inspected = 0;
      for (const win of topChildren) {
        if (inspected >= X11_MAX_WINDOWS_TO_INSPECT) break;
        inspected += 1;
        if (await checkWindow(win)) return true;
        const nested = await queryChildren(win);
        for (const child of nested) {
          if (inspected >= X11_MAX_WINDOWS_TO_INSPECT) break;
          inspected += 1;
          if (await checkWindow(child)) return true;
        }
      }
      return false;
    })();

    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
    });

    return await Promise.race([probePromise, timeoutPromise]);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    if (socket) {
      try {
        (socket as net.Socket).destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}

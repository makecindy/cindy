import { app, type Display } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { createLogger } from '../logger';
import { isWaylandDesktop } from '../remote-desktop/waylandCapture';
import type { RegionRect, RegionScreenshotBitmap } from '../../shared/regionScreenshot';

const log = createLogger('region-screenshot:snapshot');
const exec = promisify(execFile);
const REQUEST_TIMEOUT_MS = 600;
const MAX_FRAME_PIXELS = 32_000_000;
const MAX_REPLY_LINE_BYTES = Math.ceil(MAX_FRAME_PIXELS * 4 / 3) * 4 + 65536;

export interface SnapshotWindow {
  handle: number;
  pid: number | null;
  rect: [number, number, number, number];
  snapRects?: [number, number, number, number][];
}

const LOCAL_X11_DISPLAY_RE = /^:\d{1,5}(?:\.\d{1,2})?$/;

export function isLinuxX11SnapshotSupported(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (platform !== 'linux') return false;
  if (isWaylandDesktop(platform, env)) return false;
  return LOCAL_X11_DISPLAY_RE.test(env.DISPLAY ?? '');
}

export interface X11CoordinateMapping {
  scale: number;
  x: number;
  y: number;
}

export function x11CoordinateMapping(
  displays: readonly Pick<Display, 'scaleFactor' | 'bounds'>[],
): X11CoordinateMapping | null {
  const scale = displays[0]?.scaleFactor;
  if (scale === undefined || !Number.isFinite(scale) || scale <= 0) return null;
  if (displays.some((display) => display.scaleFactor !== scale)) return null;
  return {
    scale,
    x: Math.min(...displays.map(({ bounds }) => bounds.x)),
    y: Math.min(...displays.map(({ bounds }) => bounds.y)),
  };
}

function snapshotBinaryName(platform: string = process.platform): string {
  if (platform === 'darwin') return 'cindy-macos-screenshot-snapshot';
  if (platform === 'linux') return 'cindy-linux-screenshot-snapshot';
  return 'cindy-windows-screenshot-snapshot.exe';
}

interface DevSourceTarget {
  root: string;
  files: string[];
  directory: string;
  binary: string;
}

type DevCacheProbeResult =
  | { kind: 'hit'; binary: string }
  | { kind: 'miss'; target: DevSourceTarget }
  | { kind: 'error' };

let devCacheProbe: Promise<DevCacheProbeResult> | null = null;
let devBuild: Promise<string | null> | null = null;
let devBinary: string | null = null;

export function resetDevSnapshotBinaryCacheForTest(): void {
  devCacheProbe = null;
  devBuild = null;
  devBinary = null;
}

export function windowsSnapshotCargoTarget(arch: NodeJS.Architecture = process.arch): string {
  if (arch === 'arm64') return 'aarch64-pc-windows-msvc';
  if (arch === 'x64') return 'x86_64-pc-windows-msvc';
  throw new Error(`Unsupported Windows snapshot architecture: ${arch}`);
}

async function resolveCargoCommand(): Promise<string> {
  const roots = [process.env.USERPROFILE, os.homedir()].filter(
    (value, index, array): value is string => Boolean(value) && array.indexOf(value) === index,
  );
  for (const root of roots) {
    const candidate = path.join(root, '.cargo', 'bin', 'cargo.exe');
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
    }
  }
  return 'cargo';
}

async function probeCachedBinary(): Promise<DevCacheProbeResult> {
  try {
    const root = path.join(app.getAppPath(), 'native', 'region-screenshot');
    const files =
      process.platform === 'darwin'
        ? [path.join(root, 'macos-snapshot.swift')]
        : process.platform === 'linux'
          ? ['main.c', 'build.mjs'].map((f) => path.join(root, 'linux-x11-snapshot', f))
          : ['src/main.rs', 'Cargo.toml', 'Cargo.lock'].map((f) =>
              path.join(root, 'windows-snapshot', f),
            );
    const digest = createHash('sha256').update(process.arch).update('v1');
    if (process.platform === 'win32') digest.update(windowsSnapshotCargoTarget());
    for (const file of files) digest.update(await fs.readFile(file));
    const directory = path.join(
      app.getPath('userData'),
      'region-screenshot',
      'native',
      digest.digest('hex'),
    );
    const binary = path.join(directory, snapshotBinaryName());
    try {
      await fs.access(binary);
      devBinary = binary;
      return { kind: 'hit', binary };
    } catch {
      return { kind: 'miss', target: { root, files, directory, binary } };
    }
  } catch (error: unknown) {
    log.warn('snapshot helper build failed; snapping disabled in this run', { error });
    return { kind: 'error' };
  }
}

async function compileFromSource(target: DevSourceTarget): Promise<string | null> {
  const { root, files, directory, binary } = target;
  await fs.mkdir(directory, { recursive: true });
  if (process.platform === 'linux') {
    await exec('node', [path.join(root, 'linux-x11-snapshot', 'build.mjs'), directory], {
      timeout: 60_000,
      maxBuffer: 64_000,
    });
    return binary;
  }
  const temporary = `${binary}.${process.pid}.tmp`;
  if (process.platform === 'darwin') {
    await exec('swiftc', [files[0], '-O', '-o', temporary], { timeout: 180_000 });
  } else {
    const cargoTarget = windowsSnapshotCargoTarget();
    const cargo = await resolveCargoCommand();
    await exec(
      cargo,
      [
        'build',
        '--release',
        '--locked',
        '--target',
        cargoTarget,
        '--manifest-path',
        path.join(root, 'windows-snapshot', 'Cargo.toml'),
        '--target-dir',
        path.join(directory, 'build'),
      ],
      { timeout: 300_000, windowsHide: true },
    );
    await fs.copyFile(
      path.join(directory, 'build', cargoTarget, 'release', snapshotBinaryName()),
      temporary,
    );
  }
  await fs.rename(temporary, binary);
  return binary;
}

export function resolveSnapshotBinary(waitForBuild = true): Promise<string | null> {
  if (
    process.platform !== 'win32' &&
    process.platform !== 'darwin' &&
    !isLinuxX11SnapshotSupported()
  ) {
    return Promise.resolve(null);
  }
  if (app.isPackaged) {
    return Promise.resolve(
      path.join(process.resourcesPath, 'tools', 'region-screenshot', snapshotBinaryName()),
    );
  }
  if (devBinary) return Promise.resolve(devBinary);
  devCacheProbe ??= probeCachedBinary();
  devBuild ??= devCacheProbe
    .then((probe) => {
      if (probe.kind === 'hit') return probe.binary;
      if (probe.kind === 'error') return null;
      return compileFromSource(probe.target).then((binary) => {
        devBinary = binary;
        return binary;
      });
    })
    .catch((error: unknown) => {
      log.warn('snapshot helper build failed; snapping disabled in this run', { error });
      return null;
    });
  if (waitForBuild) return devBuild;
  return devCacheProbe.then((probe) => (probe.kind === 'hit' ? probe.binary : devBinary));
}

interface Pending {
  resolve: (value: Record<string, unknown> | null) => void;
  timer: ReturnType<typeof setTimeout>;
  frameEdge?: number;
}

export class SnapshotHelper {
  isAvailable(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.stdin.writable);
  }

  async scrollTarget(
    candidates: readonly SnapshotWindow[],
    x: number,
    y: number,
    exclude: readonly number[] = [],
  ): Promise<SnapshotWindow | null> {
    const response = await this.request({
      op: 'scroll-target',
      x,
      y,
      ...(exclude.length > 0 ? { exclude } : {}),
    });
    return candidates.find(({ handle, pid, rect }) => handle === response?.hwnd && pid === response?.pid
      && x >= rect[0] && x < rect[2] && y >= rect[1] && y < rect[3]) ?? null;
  }

  async scroll(
    window: SnapshotWindow,
    x: number,
    y: number,
    delta: number,
    exclude: readonly number[] = [],
  ): Promise<boolean> {
    const response = await this.request({
      op: 'scroll',
      hwnd: window.handle,
      pid: window.pid,
      x,
      y,
      delta,
      ...(exclude.length > 0 ? { exclude } : {}),
    });
    return response?.ok === true;
  }
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private lineChunks: Buffer[] = [];
  private lineBytes = 0;
  private binary: { message: Record<string, unknown>; pixels: Buffer; received: number } | null = null;

  static async start(waitForBuild = true): Promise<SnapshotHelper> {
    const helper = new SnapshotHelper();
    const binary = await resolveSnapshotBinary(waitForBuild);
    if (binary) helper.spawn(binary);
    return helper;
  }

  private spawn(binary: string): void {
    try {
      const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      const fail = (error: Error) => {
        if (this.child !== child) return;
        log.warn('snapshot helper failed to run', { error });
        this.dispose();
      };
      child.on('error', fail);
      child.stdin.on('error', fail);
      child.stdout.on('error', fail);
      child.stderr.on('error', fail);
      child.on('exit', () => {
        if (this.child === child) this.dispose();
      });
      child.stderr.resume();
      child.stdout.on('data', (chunk: Buffer) => {
        if (this.child === child) this.onData(chunk);
      });
      child.stdout.on('end', () => {
        if (this.child === child) this.dispose();
      });
    } catch (error) {
      log.warn('snapshot helper spawn threw', { error });
      this.child = null;
    }
  }

  private onData(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length && this.child) {
      if (this.binary) {
        const frame = this.binary;
        const size = Math.min(chunk.length - offset, frame.pixels.length - frame.received);
        chunk.copy(frame.pixels, frame.received, offset, offset + size);
        frame.received += size;
        offset += size;
        if (frame.received === frame.pixels.length) {
          this.binary = null;
          this.resolveResponse({ ...frame.message, pixels: frame.pixels });
        }
        continue;
      }
      const newline = chunk.indexOf(10, offset);
      const end = newline === -1 ? chunk.length : newline;
      const part = chunk.subarray(offset, end);
      this.lineBytes += part.length;
      if (this.lineBytes > MAX_REPLY_LINE_BYTES) {
        this.dispose();
        return;
      }
      if (newline === -1) {
        this.lineChunks.push(part);
        return;
      }
      const line = this.lineChunks.length === 0 ? part : Buffer.concat([...this.lineChunks, part], this.lineBytes);
      this.lineChunks = [];
      this.lineBytes = 0;
      offset = newline + 1;
      this.onLine(line.toString('utf8'));
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.encoding === 'bgra') {
      const entry = this.pending.get(typeof message.id === 'number' ? message.id : NaN);
      const { width, height, byteLength } = message;
      if (!entry?.frameEdge || !validFrameSize(width, height, entry.frameEdge)
        || byteLength !== (width as number) * (height as number) * 4) {
        this.dispose();
        return;
      }
      this.binary = { message, pixels: Buffer.allocUnsafeSlow(byteLength as number), received: 0 };
      return;
    }
    this.resolveResponse(message);
  }

  private resolveResponse(message: Record<string, unknown>): void {
    const id = typeof message.id === 'number' ? message.id : NaN;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(message);
  }

  private request(payload: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS) {
    const child = this.child;
    if (!child || !child.stdin.writable) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        this.dispose();
      }, timeoutMs);
      this.pending.set(id, {
        resolve, timer,
        ...(payload.op === 'frame' && typeof payload.edge === 'number' ? { frameEdge: payload.edge } : {}),
      });
      try {
        child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, (error) => {
          if (error && this.child === child) this.dispose();
        });
      } catch {
        this.dispose();
      }
    });
  }

  async windows(): Promise<SnapshotWindow[]> {
    const response = await this.request({ op: 'windows' }, 1500);
    const list = Array.isArray(response?.windows) ? response.windows : [];
    const windows: SnapshotWindow[] = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const { hwnd, pid, rect, snapRects } = raw as Record<string, unknown>;
      if (typeof hwnd !== 'number' || !isRectTuple(rect)) continue;
      windows.push({ handle: hwnd, pid: typeof pid === 'number' ? pid : null, rect,
        ...(Array.isArray(snapRects) ? { snapRects: snapRects.slice(0, 256).filter(isRectTuple)
          .filter((r) => r[0] >= rect[0] && r[1] >= rect[1] && r[2] <= rect[2] && r[3] <= rect[3]) } : {}),
      });
    }
    return windows;
  }

  async windowAt(
    windows: readonly SnapshotWindow[], x: number, y: number, exclude: readonly number[],
  ): Promise<SnapshotWindow | null> {
    const contains = ({ rect }: SnapshotWindow) => x >= rect[0] && x < rect[2] && y >= rect[1] && y < rect[3];
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const response = await this.request({ op: 'window-at', x, y, exclude });
      if (typeof response?.hwnd === 'number') {
        return windows.find((window) => window.handle === response.hwnd && contains(window)) ?? null;
      }
    }
    return windows.find(contains) ?? null;
  }

  async elements(window: SnapshotWindow, x: number, y: number): Promise<{
    rects: SnapshotWindow['rect'][]; preferredRect?: SnapshotWindow['rect'];
  }> {
    const response = await this.request({
      op: 'elements',
      hwnd: window.handle,
      rect: window.rect,
      ...(window.pid !== null ? { pid: window.pid } : {}),
      x: Math.round(x),
      y: Math.round(y),
    });
    const rects = Array.isArray(response?.rects) ? response.rects : [];
    const preferred = response?.preferredRect;
    const valid = (rect: unknown): rect is SnapshotWindow['rect'] => isRectTuple(rect)
      && rect[0] <= x && x < rect[2] && rect[1] <= y && y < rect[3];
    return {
      rects: rects.filter(valid),
      ...(valid(preferred) ? { preferredRect: preferred } : {}),
    };
  }

  async frontmostPid(): Promise<number | null> {
    if (process.platform !== 'darwin') return null;
    const response = await this.request({ op: 'frontmost' });
    return typeof response?.pid === 'number' ? response.pid : null;
  }

  async activate(pid: number): Promise<void> {
    if (process.platform !== 'darwin') return;
    await this.request({ op: 'activate', pid });
  }

  async keys(): Promise<string[] | null> {
    const response = await this.request({ op: 'keys' });
    if (!Array.isArray(response?.keys)) return null;
    return response.keys.filter((value): value is string => typeof value === 'string' && value.length <= 16).slice(0, 8);
  }

  async screenInsets(): Promise<Map<number, number>> {
    const insets = new Map<number, number>();
    if (process.platform !== 'darwin') return insets;
    const response = await this.request({ op: 'screens' });
    for (const raw of Array.isArray(response?.screens) ? response.screens : []) {
      const { id, top } = (raw ?? {}) as Record<string, unknown>;
      if (Number.isInteger(id) && typeof top === 'number' && top >= 0 && top < 200) insets.set(id as number, top);
    }
    return insets;
  }

  async capture(
    rect: RegionRect,
    edge: number,
    displayProfile: boolean | 'verify-sdr' = false,
    options?: { even?: boolean },
  ): Promise<(RegionScreenshotBitmap & { icc?: Uint8Array<ArrayBuffer>; sdrFromHdr?: boolean }) | null> {
    const response = await this.request({
      op: 'frame',
      ...rect,
      edge,
      encoding: 'bgra',
      ...(options?.even && { even: true }),
      ...(displayProfile && { displayProfile: true }),
      ...(displayProfile === 'verify-sdr' && { verifySdr: true }),
    }, 1500);
    if (!response) return null;
    if (displayProfile === 'verify-sdr' && response.sdrVerified !== true && response.sdrFromHdr !== true) return null;
    const { width, height } = response;
    if (typeof width !== 'number' || typeof height !== 'number' || !validFrameSize(width, height, edge)) return null;
    let bytes: Buffer;
    if (Buffer.isBuffer(response.pixels)) bytes = response.pixels;
    else if (typeof response.pixels === 'string') {
      if (response.pixels.length > Math.ceil(width * height * 4 / 3) * 4) return null;
      bytes = Buffer.from(response.pixels, 'base64');
    } else return null;
    if (bytes.length !== width * height * 4) return null;
    return {
      width, height,
      ...(displayProfile && response.sdrFromHdr === true && { sdrFromHdr: true }),
      ...(displayProfile && response.sdrFromHdr !== true && typeof response.icc === 'string' && response.icc.length <= 5592408
        && { icc: new Uint8Array(Buffer.from(response.icc, 'base64')) }),
      data: bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes),
    };
  }

  dispose(): void {
    const child = this.child;
    this.child = null;
    this.binary = null;
    this.lineChunks = [];
    this.lineBytes = 0;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    this.pending.clear();
    if (child && child.exitCode === null) {
      child.stdin.destroy();
      try {
        child.kill();
      } catch {
      }
    }
  }
}

function validFrameSize(width: unknown, height: unknown, edge: number): boolean {
  return typeof width === 'number' && typeof height === 'number'
    && Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
    && width <= edge && height <= edge && width * height <= MAX_FRAME_PIXELS;
}

function isRectTuple(value: unknown): value is [number, number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    value[2] > value[0] &&
    value[3] > value[1]
  );
}

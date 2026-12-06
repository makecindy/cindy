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

/**
 * 框选截图的窗口 / 界面元素识别程序 (native/region-screenshot)。
 *
 * 一次截图起一个进程, 会话结束即退出: 定格时取一次窗口列表, 悬停时按需查指针下
 * 的界面元素。默认只回几何信息 (和 macOS 的进程号), 不读窗口标题或内容。
 * 录制时用户开启「显示按键」后才按帧查询当前按下的物理按键；不读输入框、不存历史，
 * 结束或暂停录制后不再查询。macOS 未授权输入监控时返回不可用，不自行请求权限。
 * Windows 录制只读取 main 已校验的选区像素，留在当前用户会话；不启动提权服务。
 * 打包版随包分发; 源码模式按源码指纹编译一次缓存到 userData。找不到、编译失败、
 * 超时或崩溃一律降级为「不吸附」, 截图本身不受影响。
 */

const log = createLogger('region-screenshot:snapshot');
const exec = promisify(execFile);
const REQUEST_TIMEOUT_MS = 600;
const MAX_FRAME_PIXELS = 32_000_000;
// Old helpers reply with one base64 JSON line. Bound that compatibility path too.
const MAX_REPLY_LINE_BYTES = Math.ceil(MAX_FRAME_PIXELS * 4 / 3) * 4 + 65536;

export interface SnapshotWindow {
  /** Windows: HWND; macOS: CGWindowID。只在本次会话内使用。 */
  handle: number;
  pid: number | null;
  /** Windows 为物理像素, macOS 为全局 DIP; [left, top, right, bottom]。 */
  rect: [number, number, number, number];
  snapRects?: [number, number, number, number][];
}

const LOCAL_X11_DISPLAY_RE = /^:\d{1,5}(?:\.\d{1,2})?$/;

/** Linux X11 snapshot helper runs only on pure local X11 (never Wayland/XWayland or TCP DISPLAY). */
export function isLinuxX11SnapshotSupported(
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (platform !== 'linux') return false;
  if (isWaylandDesktop(platform, env)) return false;
  return LOCAL_X11_DISPLAY_RE.test(env.DISPLAY ?? '');
}

/** Linux X11 根窗口像素与 Electron DIP 的映射 (单一缩放 + 全部显示器的左上角)。 */
export interface X11CoordinateMapping {
  scale: number;
  x: number;
  y: number;
}

/**
 * Electron 的 screenToDipPoint / dipToScreenPoint 只在 Windows 上存在。X11 上 Electron 把
 * 根窗口像素按统一缩放折算成 DIP: 根像素 = (DIP − 全部显示器左上角) × scaleFactor
 * (与 remote-desktop/linuxInput.ts 的 x11InputGeometry 一致)。各显示器缩放不一致时无法
 * 无歧义换算, 返回 null, 退回各自安全的降级路径, 而不是用错坐标。
 */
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

/** @internal 仅单测隔离模块级 Dev 缓存状态使用。 */
export function resetDevSnapshotBinaryCacheForTest(): void {
  devCacheProbe = null;
  devBuild = null;
  devBinary = null;
}

function cargoCommand(): string {
  const candidate = path.join(os.homedir(), '.cargo', 'bin', 'cargo.exe');
  return candidate;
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
    let cargo = cargoCommand();
    try {
      await fs.access(cargo);
    } catch {
      cargo = 'cargo';
    }
    await exec(
      cargo,
      [
        'build',
        '--release',
        '--locked',
        '--manifest-path',
        path.join(root, 'windows-snapshot', 'Cargo.toml'),
        '--target-dir',
        path.join(directory, 'build'),
      ],
      { timeout: 300_000, windowsHide: true },
    );
    await fs.copyFile(path.join(directory, 'build', 'release', snapshotBinaryName()), temporary);
  }
  await fs.rename(temporary, binary);
  return binary;
}

/** 识别程序路径; 不支持的平台或源码模式编译失败返回 null (只尝试一次)。 */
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
  // 已有指纹缓存时等待毫秒级的磁盘校验直接命中；仅在真正需要后台编译时跳过等待。
  return devCacheProbe.then((probe) => (probe.kind === 'hit' ? probe.binary : devBinary));
}

interface Pending {
  resolve: (value: Record<string, unknown> | null) => void;
  timer: ReturnType<typeof setTimeout>;
  frameEdge?: number;
}

/** 一次截图会话内的识别程序进程。所有请求失败都返回空结果, 不抛错。 */
export class SnapshotHelper {
  /** 原生识别程序子进程是否存活且可写；以实际能力为准，不按平台硬编码。 */
  isAvailable(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.stdin.writable);
  }

  /** Resolve through input-transparent overlays, but only within the captured windows. */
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

  /** One bounded wheel step in the captured window; never an arbitrary input bridge. */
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
      // 流的 error 不会转发成 ChildProcess.error; 保留监听器接住关闭后的迟到错误。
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

  /** JSON line, optionally followed by exactly byteLength raw BGRA bytes.
   * Never repeatedly concatenate a growing frame or decode pixels as text. */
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
      // Invalid binary framing cannot be skipped: the following pixels would
      // otherwise be interpreted as another request's JSON response.
      if (!entry?.frameEdge || !validFrameSize(width, height, entry.frameEdge)
        || byteLength !== (width as number) * (height as number) * 4) {
        this.dispose();
        return;
      }
      // Exact, unpooled backing storage: a view crossing IPC must not expose
      // another reply's bytes. Publish only after every byte has been received.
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
        // 顺序协议不能取消 native 当前调用; 超时后结束本次 helper，避免旧查询排队。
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

  /** Resolve only captured targets; an unknown native hit is an occluder, not a reason to look below it. */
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
    // Windows already excludes click-through windows during enumeration. Old
    // native helpers and unavailable helpers retain rectangle-only snapping.
    return windows.find(contains) ?? null;
  }

  /** 指针下的界面元素 (由内到外), 坐标系同 {@link SnapshotWindow.rect}。 */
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

  /** macOS: 截图前的前台应用进程号, 结束后把焦点还给它。 */
  async frontmostPid(): Promise<number | null> {
    if (process.platform !== 'darwin') return null;
    const response = await this.request({ op: 'frontmost' });
    return typeof response?.pid === 'number' ? response.pid : null;
  }

  async activate(pid: number): Promise<void> {
    if (process.platform !== 'darwin') return;
    await this.request({ op: 'activate', pid });
  }

  /** Only requested while the user explicitly enabled key display during recording. Never logged. */
  async keys(): Promise<string[] | null> {
    const response = await this.request({ op: 'keys' });
    if (!Array.isArray(response?.keys)) return null;
    return response.keys.filter((value): value is string => typeof value === 'string' && value.length <= 16).slice(0, 8);
  }

  /** macOS: 每块显示器 (按 Display.id) 顶部被摄像头刘海占用的高度 (DIP)。 */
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

  /** Windows capture in the current user session; no elevated desktop broker. */
  async capture(rect: RegionRect, edge: number, displayProfile: boolean | 'verify-sdr' = false): Promise<(RegionScreenshotBitmap & { icc?: Uint8Array<ArrayBuffer>; sdrFromHdr?: boolean }) | null> {
    // Opt-in keeps new native helpers compatible with older hosts; old helpers
    // ignore encoding and continue returning their existing base64 JSON reply.
    const response = await this.request({ op: 'frame', ...rect, edge, encoding: 'bgra',
      ...(displayProfile && { displayProfile: true }), ...(displayProfile === 'verify-sdr' && { verifySdr: true }) }, 1500);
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
      data: bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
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
        /* already gone */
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

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  DesktopIceServer,
  DesktopInput,
  RemoteDesktopCursor,
  RemoteDesktopCursorFrame,
  RemoteDesktopDisplay,
  RemoteDesktopLease,
  RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import type { NativeVideoSource } from '../media/nativeMediaClient.js';
import type {
  PlatformDesktopAdapter,
  ResolveVideoSourceContext,
} from '../remoteDesktopService.js';
import { NativeInputBridge } from './nativeInputBridge.js';

const execFileAsync = promisify(execFile);

export function resolveMacOsH264CaptureBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const envPath = process.env.CINDY_MACOS_H264_CAPTURE_BIN?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../dist/native/cindy-macos-h264-capture'),
    path.resolve(here, '../native/cindy-macos-h264-capture'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve optional native Windows (`windows-host`) or Linux (`linux-capture`) capture binary
 * staged alongside the independent daemon so PR #15068's static-frame & cursor-cache protocol
 * can be reused directly without Electron.
 */
export function resolveNativePlatformCaptureBinary(
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === 'darwin') return resolveMacOsH264CaptureBinary();
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (platform === 'win32') {
    const envPath = process.env.CINDY_WINDOWS_HOST_BIN?.trim();
    if (envPath && fs.existsSync(envPath)) return envPath;
    for (const candidate of [
      path.resolve(here, '../../dist/native/cindy-windows-desktop-host.exe'),
      path.resolve(here, '../native/cindy-windows-desktop-host.exe'),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  if (platform === 'linux') {
    const envPath = process.env.CINDY_LINUX_CAPTURE_BIN?.trim();
    if (envPath && fs.existsSync(envPath)) return envPath;
    for (const candidate of [
      path.resolve(here, '../../dist/native/cindy-linux-desktop-capture'),
      path.resolve(here, '../native/cindy-linux-desktop-capture'),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  return null;
}

/**
 * Shared stationary-frame & cursor-cache resolver matching PR #15068 (`windows-host` /
 * `linux-capture`) and PR #15027 (`macos-capture`). When a native helper emits
 * `{ same: true }` (and optionally omits unchanged `cursor`), reuses the previously
 * encoded JPEG and cached cursor without re-encoding or dropping cursor overlay state.
 */
export class StaticFrameCache {
  private lastJpeg = '';
  private lastCursor: RemoteDesktopCursor | null = null;

  reset(): void {
    this.lastJpeg = '';
    this.lastCursor = null;
  }

  resolve(raw: {
    same?: boolean;
    jpeg?: string;
    cursor?: RemoteDesktopCursor | null;
  }): RemoteDesktopCursorFrame | null {
    const cursor =
      raw.same === true && raw.cursor === undefined
        ? this.lastCursor
        : (raw.cursor ?? null);
    if (raw.same === true) {
      if (!this.lastJpeg) return null;
      this.lastCursor = cursor;
      return { jpeg: this.lastJpeg, cursor };
    }
    if (typeof raw.jpeg !== 'string' || raw.jpeg.length === 0) return null;
    this.lastJpeg = raw.jpeg;
    this.lastCursor = cursor;
    return { jpeg: raw.jpeg, cursor };
  }
}

async function probeMacDisplays(): Promise<RemoteDesktopDisplay[]> {
  try {
    const { stdout } = await execFileAsync(
      'system_profiler',
      ['SPDisplaysDataType', '-json'],
      { timeout: 4000 },
    );
    const parsed = JSON.parse(stdout) as {
      SPDisplaysDataType?: Array<{
        spdisplays_ndrvs?: Array<{
          _name?: string;
          _spdisplays_displayID?: string;
          _spdisplays_pixels?: string;
        }>;
      }>;
    };
    const out: RemoteDesktopDisplay[] = [];
    for (const gpu of parsed.SPDisplaysDataType ?? []) {
      for (const drv of gpu.spdisplays_ndrvs ?? []) {
        const match = /(\d+)\s*x\s*(\d+)/.exec(drv._spdisplays_pixels ?? '');
        const width = match ? Number.parseInt(match[1], 10) : 1920;
        const height = match ? Number.parseInt(match[2], 10) : 1080;
        out.push({
          id: drv._spdisplays_displayID || String(out.length + 1),
          name: drv._name || `Display ${out.length + 1}`,
          width,
          height,
        });
      }
    }
    if (out.length > 0) return out;
  } catch {
    /* fallback below */
  }
  return [{ id: '1', name: 'Display 1', width: 1920, height: 1080 }];
}

async function probeLinuxDisplays(): Promise<RemoteDesktopDisplay[]> {
  try {
    const { stdout } = await execFileAsync('xrandr', ['--current'], { timeout: 3000 });
    const out: RemoteDesktopDisplay[] = [];
    for (const line of stdout.split('\n')) {
      const m = /^(\S+)\s+connected\b.*?(\d+)x(\d+)\+\d+\+\d+/.exec(line);
      if (m) {
        out.push({
          id: m[1],
          name: m[1],
          width: Number.parseInt(m[2], 10),
          height: Number.parseInt(m[3], 10),
        });
      }
    }
    if (out.length > 0) return out;
  } catch {
    /* fallback below */
  }
  return [{ id: 'default', name: 'Display 1', width: 1920, height: 1080 }];
}

/**
 * Build macOS `cindy-macos-h264-capture` CLI arguments incorporating PR #15027
 * cursor overlay and post-unlock settle delay parameters.
 */
export function buildMacOsH264CaptureArgs(
  displayId: string,
  settings?: RemoteDesktopVideoSettings,
  context?: ResolveVideoSourceContext,
): string[] {
  const fps = settings?.fps === 60 ? 60 : 30;
  const bitrate =
    settings?.quality === 'saver'
      ? 1_800_000
      : settings?.quality === 'hd'
        ? 8_000_000
        : 4_000_000;
  const maxEdge = settings?.quality === 'saver' ? 1600 : 2560;
  const args = [displayId, String(fps), String(bitrate), String(maxEdge)];
  if (context?.cursorOverlay) {
    args.push('--cursor-overlay');
  }
  if (typeof context?.postUnlockDelayMs === 'number' && context.postUnlockDelayMs > 0) {
    args.push('--post-unlock-delay-ms', String(Math.round(context.postUnlockDelayMs)));
  }
  return args;
}

/**
 * Default OS platform adapter for Cindy Remote Daemon (zero Electron imports).
 */
export function createDefaultPlatformAdapter(options: {
  synthetic?: boolean;
  iceServers?: DesktopIceServer[];
  onInput?: (events: DesktopInput[]) => void;
  inputBinaryPath?: string;
} = {}): PlatformDesktopAdapter {
  const platform = process.platform;
  if (options.synthetic) {
    return {
      platform,
      async listDisplays() {
        return [{ id: 'synthetic-1', name: 'Synthetic Display', width: 640, height: 360 }];
      },
      async canControl() {
        return true;
      },
      injectInput(events) {
        options.onInput?.(events);
      },
      async resolveVideoSource(_lease, settings) {
        return {
          kind: 'synthetic',
          width: 640,
          height: 360,
          fps: settings?.fps === 60 ? 30 : (settings?.fps ?? 15),
        };
      },
      async loadIceServers() {
        return options.iceServers ?? [];
      },
    };
  }

  const listDisplays = async (): Promise<RemoteDesktopDisplay[]> => {
    if (platform === 'darwin') return probeMacDisplays();
    if (platform === 'linux') return probeLinuxDisplays();
    return [{ id: '1', name: 'Display 1', width: 1920, height: 1080 }];
  };

  const nativeInput = new NativeInputBridge({
    platform,
    binaryPath: options.inputBinaryPath,
    resolveDisplay: async (displayId) => {
      const displays = await listDisplays();
      return displays.find((d) => d.id === displayId) ?? displays[0] ?? null;
    },
  });

  return {
    platform,
    listDisplays,
    async canControl() {
      if (nativeInput.getBinaryPath()) return nativeInput.canControl();
      return true;
    },
    async startInput(displayId) {
      if (nativeInput.getBinaryPath()) {
        await nativeInput.start(displayId);
      }
    },
    injectInput(events) {
      if (options.onInput) {
        options.onInput(events);
        return;
      }
      if (nativeInput.getBinaryPath()) {
        return nativeInput.inject(events);
      }
      return;
    },
    stopInput() {
      nativeInput.stop();
    },
    async releaseInput() {
      await nativeInput.release();
    },
    ...(nativeInput.getBinaryPath()
      ? {
          lockScreen: (isCurrent, signal) => nativeInput.lockScreen(isCurrent, signal),
        }
      : {}),
    async resolveVideoSource(
      lease: RemoteDesktopLease,
      settings?: RemoteDesktopVideoSettings,
      context?: ResolveVideoSourceContext,
    ): Promise<NativeVideoSource> {
      const macH264 = resolveMacOsH264CaptureBinary();
      if (platform === 'darwin' && macH264 && /^\d+$/.test(lease.display.id)) {
        return {
          kind: 'h264-command',
          executable: macH264,
          args: buildMacOsH264CaptureArgs(lease.display.id, settings, context),
        };
      }
      // Windows (`windows-host`) and Linux (`linux-capture`) connect via the external
      // frame/H.264 feed using `StaticFrameCache` to reuse PR #15068 static frames & cursor cache.
      return { kind: 'external' };
    },
    ...(options.iceServers ? { loadIceServers: async () => options.iceServers! } : {}),
  };
}

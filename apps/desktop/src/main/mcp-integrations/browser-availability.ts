/**
 * Pure browser-availability helpers — intentionally electron-free so they are
 * unit-testable without booting Electron. Imported by mcp-integrations/browser.ts
 * (which adds the electron-coupled runtime/IPC wiring on top).
 */

import { open as fsOpen, realpath as fsRealpath } from 'node:fs/promises';

const SNAP_WRAPPER_READ_BYTES = 4096;
const SNAP_WRAPPER_LINE_RE =
  /(?:^|[\s"'=;(])(?:\/snap\/bin\/|\/var\/lib\/snapd\/snap\/|(?:\S*\/)?snap\s+run\b)/;

/** Local browser detection result surfaced to Settings →「电脑使用」. */
export interface BrowserAvailability {
  /** Whether a usable local browser executable was detected. */
  detected: boolean;
  /** Detected browser kind (e.g. "chrome" / "edge" / "brave"), if any. */
  browserKind: string | null;
  /** Absolute path to the detected browser executable, if any. */
  executablePath: string | null;
  /**
   * Present and true on Linux when the detected external browser resolves to a
   * Snap package (or a distro wrapper script invoking Snap, such as Ubuntu's
   * `/usr/bin/chromium-browser`). Snap confinement blocks access to Cindy's
   * isolated `--user-data-dir` under `~/.config/Cindy/...`.
   */
  snapPackaged?: boolean;
}

/**
 * Returns true if an executable path directly points to a Snap-packaged binary
 * or Snap launcher.
 */
export function isSnapBrowserPath(executablePath: string | null): boolean {
  if (!executablePath) return false;
  return (
    executablePath.startsWith('/snap/') ||
    executablePath.startsWith('/var/lib/snapd/snap/') ||
    executablePath === '/usr/bin/snap'
  );
}

/**
 * Inspects a script header (must begin with `#!`) to determine whether it
 * delegates execution to a Snap package, ignoring comment lines.
 */
export function isSnapWrapperScriptContent(content: string): boolean {
  if (!content.startsWith('#!')) return false;
  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (SNAP_WRAPPER_LINE_RE.test(trimmed)) return true;
  }
  return false;
}

async function readFileHead(filePath: string, maxBytes: number): Promise<Buffer> {
  const handle = await fsOpen(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export interface SnapBrowserDetectionOptions {
  platform?: NodeJS.Platform;
  realpath?: (targetPath: string) => Promise<string>;
  readHead?: (targetPath: string, maxBytes: number) => Promise<Buffer>;
}

/**
 * Asynchronously detects whether a detected Linux browser executable is
 * Snap-packaged — either directly (`/snap/bin/...`), via symlink, or via a
 * small shell wrapper script (such as Ubuntu's `/usr/bin/chromium-browser`).
 */
export async function detectSnapBrowserExecutable(
  executablePath: string | null,
  options: SnapBrowserDetectionOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux' || !executablePath) return false;
  if (isSnapBrowserPath(executablePath)) return true;

  const resolvePath = options.realpath ?? fsRealpath;
  let resolved = executablePath;
  try {
    resolved = await resolvePath(executablePath);
  } catch {
    resolved = executablePath;
  }
  if (isSnapBrowserPath(resolved)) return true;

  const readHead = options.readHead ?? readFileHead;
  try {
    const head = await readHead(resolved, SNAP_WRAPPER_READ_BYTES);
    // Only inspect scripts (`#!`); ELF binaries (`\x7fELF`) return immediately.
    if (head.length < 2 || head[0] !== 0x23 || head[1] !== 0x21) return false;
    return isSnapWrapperScriptContent(head.toString('utf8'));
  } catch {
    return false;
  }
}

/**
 * Maps the runtime `status` payload to a BrowserAvailability. The runtime
 * `status` action only probes detection — it never launches a browser — so
 * this is safe to call eagerly from the Settings UI.
 */
export function extractBrowserAvailability(statusData: unknown): BrowserAvailability {
  const data = (statusData ?? {}) as {
    detectedBrowser?: unknown;
    detectedExecutablePath?: unknown;
  };
  const executablePath =
    typeof data.detectedExecutablePath === 'string' && data.detectedExecutablePath.length > 0
      ? data.detectedExecutablePath
      : null;
  const browserKind =
    typeof data.detectedBrowser === 'string' && data.detectedBrowser.length > 0
      ? data.detectedBrowser
      : null;
  return { detected: executablePath !== null, browserKind, executablePath };
}

export interface ResolveBrowserAvailabilityOptions extends SnapBrowserDetectionOptions {
  /** Whether real-profile ("use my browser logins") mode is currently enabled. */
  useRealProfile?: boolean;
  /** Async resolver returning the Chromium browser that real-profile mode will actually launch. */
  resolveRealProfileSource?: () => Promise<{ kind: string; executablePath: string } | null>;
}

/**
 * Async variant used by main IPC: enriches `extractBrowserAvailability` with
 * `snapPackaged: true` when the Linux external browser that will actually be
 * launched resolves to a Snap package. When `useRealProfile` is enabled, this
 * evaluates the browser chosen by `browser-real-profile/source.ts` + `launch.ts`
 * rather than `status.detectedExecutablePath`.
 */
export async function resolveBrowserAvailability(
  statusData: unknown,
  options: ResolveBrowserAvailabilityOptions = {},
): Promise<BrowserAvailability> {
  const platform = options.platform ?? process.platform;
  let availability = extractBrowserAvailability(statusData);
  if (platform === 'linux' && options.useRealProfile === true && options.resolveRealProfileSource) {
    const source = await options.resolveRealProfileSource().catch(() => null);
    if (source?.executablePath) {
      availability = {
        detected: true,
        browserKind: source.kind,
        executablePath: source.executablePath,
      };
    }
  }
  if (!availability.detected) return availability;
  const snapPackaged = await detectSnapBrowserExecutable(availability.executablePath, {
    ...options,
    platform,
  });
  return snapPackaged ? { ...availability, snapPackaged: true } : availability;
}

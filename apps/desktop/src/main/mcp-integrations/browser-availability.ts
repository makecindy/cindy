import { open as fsOpen, realpath as fsRealpath } from 'node:fs/promises';

const SNAP_WRAPPER_READ_BYTES = 4096;
const SNAP_WRAPPER_LINE_RE =
  /(?:^|[\s"'=;(])(?:\/snap\/bin\/|\/var\/lib\/snapd\/snap\/|(?:\S*\/)?snap\s+run\b)/;

export interface BrowserAvailability {
  detected: boolean;
  browserKind: string | null;
  executablePath: string | null;
  snapPackaged?: boolean;
}

export function isSnapBrowserPath(executablePath: string | null): boolean {
  if (!executablePath) return false;
  return (
    executablePath.startsWith('/snap/') ||
    executablePath.startsWith('/var/lib/snapd/snap/') ||
    executablePath === '/usr/bin/snap'
  );
}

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
    if (head.length < 2 || head[0] !== 0x23 || head[1] !== 0x21) return false;
    return isSnapWrapperScriptContent(head.toString('utf8'));
  } catch {
    return false;
  }
}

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
  useRealProfile?: boolean;
  resolveRealProfileSource?: () => Promise<{ kind: string; executablePath: string } | null>;
}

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

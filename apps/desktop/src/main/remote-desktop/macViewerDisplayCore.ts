import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import type { RemoteDesktopDisplay } from '@cindy/device-link';

const execFileAsync = promisify(execFile);

export interface ViewerDisplayHandle {
  readonly displayId?: string;
  resize(width: number, height: number, isCurrent: () => boolean): Promise<RemoteDesktopDisplay>;
  restore?(isCurrent: () => boolean): Promise<RemoteDesktopDisplay>;
  dispose(): void;
}

export type MacViewerDisplayExec = (
  file: string,
  args: string[],
  options: { timeout: number },
) => Promise<{ stdout: string }>;

export type MacViewerDisplaySpawn = (
  command: string,
  args: string[],
  options: { stdio: 'pipe' },
) => ChildProcessWithoutNullStreams;

export async function probeMacViewerDisplayBinary(
  executable: string,
  exec: MacViewerDisplayExec = execFileAsync,
): Promise<boolean> {
  try {
    await exec(executable, ['--probe'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function waitForMacViewerDisplayRestoreCore(options: {
  displayId: string;
  expected: { width: number; height: number } | undefined;
  listDisplays: () => Promise<RemoteDesktopDisplay[]> | RemoteDesktopDisplay[];
  requireCurrent: () => void;
  released?: (displays: RemoteDesktopDisplay[]) => boolean;
  headlessReplacement?: boolean;
  attempts?: number;
  delayMs?: number;
}): Promise<RemoteDesktopDisplay> {
  const {
    displayId,
    expected,
    listDisplays,
    requireCurrent,
    released = () => true,
    headlessReplacement = false,
    attempts = 100,
    delayMs = 50,
  } = options;
  let releasedAttempts = 0;
  for (let attempt = 0; attempt < attempts; attempt++) {
    requireCurrent();
    const displays = await listDisplays();
    requireCurrent();
    if (released(displays)) {
      releasedAttempts++;
      const display = displays.find((item) => item.id === displayId);
      if (headlessReplacement && !display && displays.length === 1) {
        const replacement = displays[0]!;
        if (
          !expected ||
          (replacement.width === expected.width && replacement.height === expected.height) ||
          releasedAttempts >= 10
        ) {
          return {
            id: replacement.id,
            name: replacement.name || 'Display',
            width: replacement.width,
            height: replacement.height,
          };
        }
      } else if (
        !headlessReplacement &&
        (!display ||
          !expected ||
          (display.width === expected.width && display.height === expected.height))
      ) {
        return {
          id: displayId,
          name: display?.name || 'Display',
          width: display?.width || expected?.width || 0,
          height: display?.height || expected?.height || 0,
        };
      } else if (
        headlessReplacement &&
        display &&
        (!expected || (display.width === expected.width && display.height === expected.height))
      ) {
        return {
          id: display.id,
          name: display.name || 'Display',
          width: display.width,
          height: display.height,
        };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
}

function isValidMacViewerDisplayId(displayId: string): boolean {
  if (!/^[1-9][0-9]{0,9}$/.test(displayId)) return false;
  const value = Number(displayId);
  return Number.isSafeInteger(value) && value > 0 && value <= 0xffff_ffff;
}

export async function createMacViewerDisplayCore(options: {
  executable: string;
  sourceDisplayId: string;
  listDisplays: () => Promise<RemoteDesktopDisplay[]> | RemoteDesktopDisplay[];
  isCurrent: () => boolean;
  onFailure: () => void;
  spawnProcess?: MacViewerDisplaySpawn;
  resizePollAttempts?: number;
  resizePollDelayMs?: number;
}): Promise<ViewerDisplayHandle> {
  const {
    executable,
    sourceDisplayId,
    listDisplays,
    isCurrent,
    onFailure,
    spawnProcess = spawn,
    resizePollAttempts = 40,
    resizePollDelayMs = 50,
  } = options;
  if (!isValidMacViewerDisplayId(sourceDisplayId)) {
    throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
  }
  if (!isCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
  const initialDisplays = await listDisplays();
  if (!isCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
  const singleInitialDisplay = initialDisplays.length === 1;
  const original = initialDisplays.find((display) => display.id === sourceDisplayId);
  const child = spawnProcess(executable, [], { stdio: 'pipe' });
  let exited = false;
  child.once('exit', () => {
    exited = true;
  });
  let closed = false;
  let virtualDisplayId: number | undefined;
  let headlessReplacement = false;
  let pendingResize: Promise<unknown> | null = null;
  child.stderr.resume();
  const failed = () => {
    if (!closed) onFailure();
  };
  child.on('error', failed);
  child.on('exit', failed);
  child.stdin.on('error', failed);
  return {
    get displayId() {
      return virtualDisplayId === undefined ? undefined : String(virtualDisplayId);
    },
    async resize(width, height, current) {
      if (closed || !current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (
        exited ||
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width < 320 ||
        height < 320 ||
        width > 4096 ||
        height > 4096
      ) {
        throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
      }
      type DisplayReply = {
        id: number;
        logicalWidth: number;
        logicalHeight: number;
        headless?: boolean;
      };
      const requestPromise = new Promise<DisplayReply>((resolve, reject) => {
        let text = '';
        const finish = (error?: Error, value?: DisplayReply) => {
          clearTimeout(timer);
          child.stdout.off('data', receive);
          child.off('exit', handleExit);
          child.off('error', handleExit);
          child.stdin.off('error', handleExit);
          error ? reject(error) : resolve(value!);
        };
        const handleExit = () => finish(new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE'));
        const receive = (chunk: Buffer) => {
          text += chunk.toString();
          if (text.length > 4096) return handleExit();
          const newline = text.indexOf('\n');
          if (newline < 0) return;
          try {
            const value = JSON.parse(text.slice(0, newline));
            if (value.error === 'DISPLAY_SIZE_FAILED') {
              if (
                singleInitialDisplay &&
                value.headless === true &&
                Number.isSafeInteger(value.id) &&
                value.id > 0 &&
                value.id <= 0xffff_ffff
              ) {
                virtualDisplayId = value.id;
                headlessReplacement = true;
              }
              return handleExit();
            }
            if (
              !Number.isSafeInteger(value.id) ||
              value.id <= 0 ||
              value.width !== width ||
              value.height !== height ||
              !Number.isSafeInteger(value.logicalWidth) ||
              value.logicalWidth <= 0 ||
              value.logicalWidth > 4096 ||
              !Number.isSafeInteger(value.logicalHeight) ||
              value.logicalHeight <= 0 ||
              value.logicalHeight > 4096 ||
              Math.abs(value.logicalWidth * height - value.logicalHeight * width) >
                Math.max(width, height)
            ) {
              return handleExit();
            }
            finish(undefined, value);
          } catch {
            handleExit();
          }
        };
        const timer = setTimeout(handleExit, 8000);
        child.stdout.on('data', receive);
        child.once('exit', handleExit);
        child.once('error', handleExit);
        child.stdin.once('error', handleExit);
        child.stdin.write(`${JSON.stringify({ sourceDisplayId, width, height })}\n`);
      });
      pendingResize = requestPromise;
      let result: DisplayReply;
      try {
        result = await requestPromise;
      } finally {
        if (pendingResize === requestPromise) pendingResize = null;
      }
      virtualDisplayId = result.id;
      headlessReplacement = result.headless === true && singleInitialDisplay;
      const expectedId = String(result.id);
      for (let attempt = 0; attempt < resizePollAttempts; attempt++) {
        if (closed || !current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        const displays = await listDisplays();
        if (closed || !current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        const actual = displays.find((d) => d.id === expectedId);
        if (actual?.width === result.logicalWidth && actual.height === result.logicalHeight) {
          return {
            id: actual.id,
            name: actual.name || 'Cindy Remote Desktop',
            width: actual.width,
            height: actual.height,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, resizePollDelayMs));
      }
      throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
    },
    async restore(this: ViewerDisplayHandle, current) {
      this.dispose();
      if (pendingResize) await pendingResize.catch(() => {});
      const targetVirtualId = virtualDisplayId === undefined ? undefined : String(virtualDisplayId);
      return waitForMacViewerDisplayRestoreCore({
        displayId: sourceDisplayId,
        expected: original ? { width: original.width, height: original.height } : undefined,
        listDisplays,
        requireCurrent: () => {
          if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        },
        released: (displays) =>
          exited && (!targetVirtualId || !displays.some((item) => item.id === targetVirtualId)),
        headlessReplacement,
      });
    },
    dispose() {
      if (closed) return;
      closed = true;
      child.stdin.end();
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const termTimer = setTimeout(() => {
        if (exited) return;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (!exited) child.kill('SIGKILL');
        }, 1500);
        killTimer.unref();
      }, 1500);
      termTimer.unref();
      child.once('exit', () => {
        clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
      });
    },
  };
}

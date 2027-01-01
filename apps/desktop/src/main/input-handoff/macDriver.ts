import { execFile, spawn } from 'node:child_process';
import { nativeImage } from 'electron';
import { promisify } from 'node:util';
import {
  forgetDesktopInputChecks,
  readDesktopInputPermission,
  resolveDesktopInputBinary,
} from '../remote-desktop/inputHost.js';
import { encodeNativeJsonLine } from '../utils/nativeJson.js';
import type {
  FoundQr,
  NativeActRequest,
  NativeActResult,
  NativeAxSnapshot,
  NativeWindowList,
  NativeWindowRef,
  PointerRequest,
  WindowCapture,
  WindowCaptureError,
} from './types.js';
import { captureWindowArea, captureWindowQr, cutQrFromImage, type DetectedQr } from './windowCapture.js';

const exec = promisify(execFile);

export interface HandoffDriver {
  permission(): Promise<'granted' | 'missing' | 'unknown'>;
  requestPermission(): Promise<void>;
  windows(options?: { background?: boolean; targetPid?: number }): Promise<NativeWindowList>;
  snapshot(pid: number, window?: NativeWindowRef): Promise<NativeAxSnapshot | { error: string }>;
  act(request: NativeActRequest): Promise<NativeActResult>;
  exposePage?(pid: number, on: boolean): Promise<boolean>;
  commandLine(pid: number): Promise<string>;
  capture?(target: { pid: number; window: NativeWindowRef }): Promise<WindowCapture | { error: WindowCaptureError }>;
  focusedField?(pid: number): Promise<{ editable: boolean; secure: boolean }>;
  pointer?(request: PointerRequest): Promise<NativeActResult>;
  qr?(target: { pid: number; window: NativeWindowRef }, frame: number[] | null): Promise<FoundQr | null | { error: WindowCaptureError }>;
  raise?(target: { pid: number; window: NativeWindowRef }): Promise<{ frame: number[]; windowId: number; activated?: boolean } | { error: WindowCaptureError }>;
}

async function runHelper(request: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const binary = await resolveDesktopInputBinary();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['--handoff'], { stdio: 'pipe' });
    child.stderr.resume();
    let output = '';
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      if (!settled) {
        settled = true;
        reject(new Error('INPUT_HANDOFF_HELPER_TIMEOUT'));
      }
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 8_000_000) child.kill('SIGKILL');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      child.stdin.destroy();
      if (settled) return;
      settled = true;
      const line = output.trim();
      if (line === 'permission') return resolve({ error: 'permission' });
      if (code === 77) return resolve({ error: 'unavailable' });
      try {
        resolve(JSON.parse(line));
      } catch {
        resolve({ error: code === 0 ? 'invalid' : 'unavailable' });
      }
    });
    child.stdin.on('error', () => undefined);
    child.stdin.write(encodeNativeJsonLine(request));
  });
}

export async function detectHandoffQr(jpeg: Buffer): Promise<DetectedQr[] | null> {
  const binary = await resolveDesktopInputBinary();
  const reply = await new Promise<string>((resolve, reject) => {
    const child = spawn(binary, ['--handoff-qr'], { stdio: 'pipe' });
    child.stderr.resume();
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
      if (output.length > 64_000) child.kill('SIGKILL');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', () => {
      clearTimeout(timer);
      child.stdin.destroy();
      resolve(output.trim());
    });
    child.stdin.on('error', () => undefined);
    child.stdin.write(`${jpeg.length}\n`);
    child.stdin.write(jpeg);
  });
  let parsed: { codes?: unknown };
  try {
    parsed = JSON.parse(reply) as { codes?: unknown };
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.codes)) return null;
  const codes: DetectedQr[] = [];
  for (const code of parsed.codes) {
    const entry = code as Partial<DetectedQr>;
    if (typeof entry?.text !== 'string' || !Array.isArray(entry.box) || entry.box.length !== 4 ||
      !entry.box.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= -0.05 && n <= 1.05)) continue;
    codes.push({ text: entry.text, box: entry.box.map((n) => Math.min(1, Math.max(0, n))) });
  }
  return codes;
}

export async function readPictureQr(
  bytes: Buffer,
): Promise<{ text: string; jpeg: Buffer; width: number; height: number } | null | { error: 'not_image' | 'unreadable' }> {
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) return { error: 'not_image' };
  const found = await cutQrFromImage(image, detectHandoffQr);
  if (!found) return null;
  if ('error' in found) return { error: 'unreadable' };
  return { text: found.text, jpeg: found.jpeg, width: found.width, height: found.height };
}

export async function isSecureInputTarget(target: { pid: number; point?: { x: number; y: number } }): Promise<boolean> {
  if (process.platform !== 'darwin') throw new Error('INPUT_HANDOFF_SECURE_PROBE_UNSUPPORTED');
  if (!Number.isSafeInteger(target.pid) || target.pid <= 0) throw new Error('INPUT_HANDOFF_SECURE_PROBE_INVALID_PID');
  const point = target.point && Number.isFinite(target.point.x) && Number.isFinite(target.point.y)
    ? [target.point.x, target.point.y] : undefined;
  const result = await runHelper({ op: 'secure', pid: target.pid, ...(point ? { point } : {}) }, 3000);
  if (result && typeof result === 'object') {
    if ('error' in result) {
      if (isWindowCaptureError(result.error)) throw new Error(`INPUT_HANDOFF_SECURE_PROBE_FAILED: ${result.error}`);
    } else if ('secure' in result && typeof result.secure === 'boolean') {
      return result.secure;
    }
  }
  throw new Error('INPUT_HANDOFF_SECURE_PROBE_INVALID_RESPONSE');
}

function isWindowCaptureError(error: unknown): error is WindowCaptureError {
  return error === 'permission' || error === 'unavailable' || error === 'target_gone' || error === 'locked';
}

function captureError(error: unknown): WindowCaptureError {
  return isWindowCaptureError(error) ? error : 'unavailable';
}

async function windowIdAt(pid: number, frame: number[], windowId?: number): Promise<number | { error: WindowCaptureError }> {
  const found = (await runHelper({ op: 'windowid', pid, frame, windowId }, 3000)) as { windowId?: unknown; error?: string };
  const id = found.windowId;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && id <= 0xffff_ffff ? id : { error: captureError(found.error) };
}

async function raiseWindow(target: { pid: number; window: NativeWindowRef }): Promise<
  { frame: number[]; windowId?: number; activated?: boolean } | { error: WindowCaptureError }
> {
  const raised = (await runHelper({ op: 'raise', pid: target.pid, window: target.window }, 6000)) as {
    frame?: unknown;
    windowId?: unknown;
    activated?: unknown;
    error?: string;
  };
  const frame = raised.frame;
  if (!Array.isArray(frame) || frame.length !== 4 || !frame.every((n) => typeof n === 'number' && Number.isFinite(n)))
    return { error: captureError(raised.error) };
  const windowId = raised.windowId;
  return {
    frame: frame as number[],
    ...(typeof windowId === 'number' && Number.isSafeInteger(windowId) && windowId > 0 && windowId <= 0xffff_ffff ? { windowId } : {}),
    ...(typeof raised.activated === 'boolean' ? { activated: raised.activated } : {}),
  };
}

export function createMacHandoffDriver(): HandoffDriver {
  return {
    async permission() {
      const status = await readDesktopInputPermission();
      return status === 'granted' ? 'granted' : status === 'missing' ? 'missing' : 'unknown';
    },
    async requestPermission() {
      const binary = await resolveDesktopInputBinary();
      forgetDesktopInputChecks();
      try {
        await exec(binary, ['--request-permission'], { timeout: 5000, maxBuffer: 1024 }).catch(() => undefined);
      } finally {
        forgetDesktopInputChecks();
      }
    },
    async windows(options) {
      const result = (await runHelper({
        op: 'windows', background: options?.background, targetPid: options?.targetPid,
      }, 8000)) as NativeWindowList & { error?: string };
      if (result.error || !Array.isArray(result.apps)) throw new Error(result.error ?? 'unavailable');
      return result;
    },
    async snapshot(pid, window) {
      const result = (await runHelper({ op: 'snapshot', pid, ...(window ? { window } : {}) }, 10_000)) as
        | NativeAxSnapshot
        | { error: string };
      return result;
    },
    async act(request) {
      const typingMs = request.kind === 'text' ? Math.min(request.value?.length ?? 0, 4096) * 25 : 0;
      return (await runHelper({ op: 'act', ...request }, 15_000 + typingMs)) as NativeActResult;
    },
    async exposePage(pid, on) {
      const result = (await runHelper({ op: 'exposePage', pid, on }, 3000)) as { changed?: unknown };
      return result.changed === true;
    },
    async capture(target) {
      const raised = await raiseWindow(target);
      if ('error' in raised) return raised;
      return raised.windowId ? captureWindowArea(raised.frame, raised.windowId) : { error: 'unavailable' };
    },
    async qr(target, frame) {
      if (frame) {
        const id = await windowIdAt(target.pid, frame, target.window.windowId);
        return typeof id === 'number' ? captureWindowQr(frame, id, detectHandoffQr) : id;
      }
      const raised = await raiseWindow(target);
      if ('error' in raised) return raised;
      return raised.windowId ? captureWindowQr(raised.frame, raised.windowId, detectHandoffQr) : { error: 'unavailable' };
    },
    async raise(target) {
      const raised = await raiseWindow(target);
      if ('error' in raised) return raised;
      return raised.windowId
        ? { frame: raised.frame, windowId: raised.windowId, ...(raised.activated !== undefined ? { activated: raised.activated } : {}) }
        : { error: 'unavailable' };
    },
    async focusedField(pid) {
      const result = (await runHelper({ op: 'focused', pid }, 3000)) as { editable?: unknown; secure?: unknown };
      return { editable: result.editable === true, secure: result.secure === true };
    },
    async pointer(request) {
      const typingMs = request.kind === 'type' ? Math.min(request.value.length, 4096) * 25 : 0;
      return (await runHelper({ op: 'pointer', ...request }, 10_000 + typingMs)) as NativeActResult;
    },
    async commandLine(pid) {
      try {
        const { stdout } = await exec('/bin/ps', ['-o', 'args=', '-p', String(pid)], {
          timeout: 3000,
          maxBuffer: 64 * 1024,
        });
        return stdout.trim();
      } catch {
        return '';
      }
    },
  };
}

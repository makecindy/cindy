import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SESSION_HAS_GRAPHIC_ACCESS = 0x0010;
const SESSION_IS_ROOT = 0x0001;
const MAC_LOGIN_SESSION_RE = /^darwin-audit:[1-9]\d{0,15}$/;
const JXA_READ_SECURITY_SESSION =
  'ObjC.import("Security");const s=Ref(),a=Ref();const r=$.SessionGetInfo(-1,s,a);JSON.stringify({rc:r,sid:s[0],attrs:a[0]});';

let cachedSession: string | null | undefined;
let inflightSession: Promise<string | null> | undefined;

export function isValidMacLoginSessionId(value: unknown): value is string {
  return typeof value === 'string' && MAC_LOGIN_SESSION_RE.test(value);
}

export function parseMacSecuritySessionInfo(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw.trim()) as { rc?: unknown; sid?: unknown; attrs?: unknown };
    if (
      !parsed || typeof parsed !== 'object'
      || parsed.rc !== 0
      || typeof parsed.sid !== 'number' || !Number.isSafeInteger(parsed.sid) || parsed.sid < 1
      || typeof parsed.attrs !== 'number' || !Number.isSafeInteger(parsed.attrs) || parsed.attrs < 0
    ) {
      return null;
    }
    if ((parsed.attrs & SESSION_HAS_GRAPHIC_ACCESS) === 0 || (parsed.attrs & SESSION_IS_ROOT) !== 0) {
      return null;
    }
    const id = `darwin-audit:${parsed.sid}`;
    return isValidMacLoginSessionId(id) ? id : null;
  } catch {
    return null;
  }
}

export function isMacLoginSessionStale(endpointSession: unknown, currentSession: string | null): boolean {
  if (!isValidMacLoginSessionId(currentSession)) return false;
  if (!isValidMacLoginSessionId(endpointSession)) return false;
  return endpointSession !== currentSession;
}

export interface ReadMacLoginSessionOptions {
  readonly platform?: NodeJS.Platform;
  readonly exec?: (file: string, args: readonly string[]) => Promise<{ stdout: string }>;
  readonly bypassCache?: boolean;
}

async function probeMacLoginSession(
  exec: (file: string, args: readonly string[]) => Promise<{ stdout: string }>,
): Promise<string | null> {
  try {
    const { stdout } = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA_READ_SECURITY_SESSION]);
    return parseMacSecuritySessionInfo(stdout);
  } catch {
    return null;
  }
}

export async function readMacLoginSessionId(options: ReadMacLoginSessionOptions = {}): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  const exec = options.exec ?? ((file, args) => run(file, [...args], { timeout: 2_000, maxBuffer: 4096 }));
  if (options.bypassCache || options.exec || options.platform !== undefined) {
    return probeMacLoginSession(exec);
  }
  if (cachedSession !== undefined) return cachedSession;
  inflightSession ??= probeMacLoginSession(exec).then(value => {
    cachedSession = value;
    return value;
  }).finally(() => {
    inflightSession = undefined;
  });
  return inflightSession;
}

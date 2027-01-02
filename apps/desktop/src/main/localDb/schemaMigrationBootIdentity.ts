import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
let identity: string | undefined;
let pending: Promise<string | null> | undefined;

const NON_ZERO_UUID =
  '(?!00000000-0000-0000-0000-000000000000$)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
export const LEGACY_WINDOWS_BOOT_IDENTITY_RE = new RegExp(`^win32:${NON_ZERO_UUID}$`);
export const CURRENT_WINDOWS_BOOT_IDENTITY_RE = new RegExp(`^win32:v2:${NON_ZERO_UUID}$`);

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const KERNEL_GENERAL_EVENT_12_QUERY =
  "/q:*[System[Provider[@Name='Microsoft-Windows-Kernel-General'] and EventID=12]]";

export function isWindowsBootIdentityV2(boot: string): boolean {
  return CURRENT_WINDOWS_BOOT_IDENTITY_RE.test(boot);
}

export function isValidStoredWindowsBootIdentity(boot: string): boolean {
  return CURRENT_WINDOWS_BOOT_IDENTITY_RE.test(boot) || LEGACY_WINDOWS_BOOT_IDENTITY_RE.test(boot);
}

export function bootIdentityFormatVersion(boot: string): string {
  if (CURRENT_WINDOWS_BOOT_IDENTITY_RE.test(boot)) return 'win32:v2';
  if (LEGACY_WINDOWS_BOOT_IDENTITY_RE.test(boot)) return 'win32:v1';
  if (boot.startsWith('win32:')) return 'win32:unknown';
  return 'non-win32';
}

export function isProvenDifferentBoot(
  previous: string | null | undefined,
  current: string | null | undefined,
): boolean {
  if (!previous || !current) return false;
  const previousVersion = bootIdentityFormatVersion(previous);
  const currentVersion = bootIdentityFormatVersion(current);
  if (previousVersion === 'win32:unknown' || currentVersion === 'win32:unknown') return false;
  if (previousVersion !== currentVersion) return false;
  return previous !== current;
}

export function parseWindowsKernelBootEventXml(xml: string): string | null {
  const trimmed = xml.trim();
  if (!trimmed) return null;
  const eventOpenCount = (trimmed.match(/<Event\b/g) ?? []).length;
  const eventCloseCount = (trimmed.match(/<\/Event>/g) ?? []).length;
  if (eventOpenCount !== 1 || eventCloseCount !== 1) return null;
  if (!/<Provider\b[^>]*\bName=['"]Microsoft-Windows-Kernel-General['"][^>]*\/?>/.test(trimmed)) {
    return null;
  }
  if (!/<EventID(?:\s[^>]*)?>12<\/EventID>/.test(trimmed)) return null;
  if (!/<Channel>System<\/Channel>/.test(trimmed)) return null;
  if (!/<Execution\b[^>]*\bProcessID=['"]4['"][^>]*\/?>/.test(trimmed)) return null;
  if (!/<Security\b[^>]*\bUserID=['"]S-1-5-18['"][^>]*\/?>/.test(trimmed)) return null;
  const recordMatch = /<EventRecordID>([1-9]\d*)<\/EventRecordID>/.exec(trimmed);
  const createdMatch = /<TimeCreated\b[^>]*\bSystemTime=['"]([^'"]+)['"][^>]*\/?>/.exec(trimmed);
  const startMatch = /<Data\b[^>]*\bName=['"]StartTime['"][^>]*>([^<]+)<\/Data>/.exec(trimmed);
  if (!recordMatch || !createdMatch || !startMatch) return null;
  const recordId = recordMatch[1];
  const timeCreated = createdMatch[1].trim();
  const startTime = startMatch[1].trim();
  if (!ISO_UTC_RE.test(timeCreated) || !ISO_UTC_RE.test(startTime)) return null;
  const digest = createHash('sha256')
    .update('cindy:win32-boot-identity:v2\0')
    .update(recordId)
    .update('\0')
    .update(startTime)
    .update('\0')
    .update(timeCreated)
    .digest();
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return `win32:v2:${uuid}`;
}

export async function readSchemaMigrationBootIdentity(): Promise<string | null> {
  if (identity) return identity;
  if (pending) return pending;
  pending = probe()
    .then((value) => {
      if (value) identity = value;
      return value;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending;
}

async function probe(): Promise<string | null> {
  try {
    if (process.platform === 'win32') {
      const wevtutil = path.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'wevtutil.exe',
      );
      const { stdout } = await run(
        wevtutil,
        ['qe', 'System', KERNEL_GENERAL_EVENT_12_QUERY, '/c:1', '/rd:true', '/f:xml'],
        {
          timeout: 5_000,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 64 * 1024,
        },
      );
      return parseWindowsKernelBootEventXml(stdout);
    }
    let value: string;
    if (process.platform === 'linux') {
      value = await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8');
    } else if (process.platform === 'darwin') {
      value = (
        await run('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
          timeout: 5_000,
          encoding: 'utf8',
        })
      ).stdout;
    } else {
      return null;
    }
    const uuid = value.trim().toLowerCase();
    return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uuid) &&
      uuid !== '00000000-0000-0000-0000-000000000000'
      ? `${process.platform}:${uuid}`
      : null;
  } catch {
    return null;
  }
}

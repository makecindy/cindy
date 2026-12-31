import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { chromium } from 'playwright-core';
import { hostChromium } from './chromium-loader.js';

const exec = promisify(execFile);
const PROBE_TIMEOUT_MS = 10_000;
const libraryName = /^[A-Za-z0-9_+.-]+\.so(?:\.[A-Za-z0-9_+-]+)*$/;

export type HostChromiumReadiness =
  | { available: true }
  | { available: false; code: 'CHROMIUM_SYSTEM_LIBRARIES_MISSING'; message: string; missingLibraries: string[] }
  | { available: false; code: 'CHROMIUM_VERSION_MISMATCH' | 'CHROMIUM_APPARMOR_USERNS_RESTRICTED' | 'CHROMIUM_START_FAILED'; message: string };

interface ChromiumProbeOptions {
  executablePath: string | null;
  release?: { inventory: string; entry: string };
}

interface ChromiumProbeDeps {
  launch?: (options: Parameters<typeof chromium.launch>[0]) => Promise<{ close(): Promise<void> }>;
  linux?: boolean;
  missingLibraries?: (executable: string) => Promise<string[]>;
  appArmorRestrictsUserns?: () => Promise<boolean>;
}

const startFailed: HostChromiumReadiness = {
  available: false, code: 'CHROMIUM_START_FAILED',
  message: 'Chromium could not start with its sandbox enabled. Restart the Host after fixing it.',
};
const versionMismatch: HostChromiumReadiness = {
  available: false, code: 'CHROMIUM_VERSION_MISMATCH',
  message: 'Chromium does not match this Host release. Ask an administrator to update it. Restart the Host after fixing it.',
};

export function resolveHostChromiumExecutable(packaged: boolean, bundled: string | null): string | null {
  const configured = process.platform === 'linux' ? process.env.CINDY_HOST_CHROMIUM_EXECUTABLE?.trim() : undefined;
  return packaged ? (bundled ? configured || bundled : null) : hostChromium().executablePath();
}

export function createHostChromiumRuntime(layout: {
  packaged: boolean;
  chromiumExecutable: string | null;
  chromiumInventory?: ChromiumProbeOptions['release'];
}, deps: ChromiumProbeDeps = {}) {
  let executable = layout.packaged ? resolveHostChromiumExecutable(true, layout.chromiumExecutable) : undefined;
  const options = {
    get executablePath() {
      if (executable === undefined) executable = resolveHostChromiumExecutable(false, null);
      return executable;
    },
    release: layout.chromiumInventory,
  };
  return {
    get executablePath() { return options.executablePath; },
    probe: createHostChromiumProbe(options, deps),
  };
}

async function matchesRelease(executable: string, { inventory, entry }: NonNullable<ChromiumProbeOptions['release']>) {
  try {
    const expected = JSON.parse(await readFile(inventory, 'utf8'))[entry.replaceAll('\\', '/')];
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
    if (!(await stat(executable)).isFile()) return false;
    const digest = createHash('sha256');
    for await (const bytes of createReadStream(executable, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }))
      digest.update(bytes);
    return digest.digest('hex') === expected;
  } catch {
    return false;
  }
}

async function readMissingLibraries(executable: string): Promise<string[]> {
  const { stdout } = await exec('/usr/bin/ldd', [executable], {
    env: { ...process.env, LC_ALL: 'C' }, timeout: 3_000, maxBuffer: 64 * 1024,
  });
  return stdout.split('\n').flatMap(line => {
    const name = /^\s*(\S+)\s+=>\s+not found\s*$/.exec(line)?.[1];
    return name ? [name] : [];
  });
}

async function appArmorRestrictsUserns() {
  return (await readFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8')).trim() === '1';
}

export function createHostChromiumProbe(options: ChromiumProbeOptions, deps: ChromiumProbeDeps = {}) {
  let result: Promise<HostChromiumReadiness> | undefined;
  const linux = deps.linux ?? process.platform === 'linux';
  const missingLibraries = deps.missingLibraries ?? readMissingLibraries;
  const restricted = deps.appArmorRestrictsUserns ?? appArmorRestrictsUserns;
  async function probe(): Promise<HostChromiumReadiness> {
    const executable = options.executablePath;
    if (!executable || !path.isAbsolute(executable)) return startFailed;
    if (options.release && !await matchesRelease(executable, options.release)) return versionMismatch;
    const launcher = deps.launch ? { launch: deps.launch } : hostChromium();
    try {
      const browser = await launcher.launch({ executablePath: executable, headless: true, chromiumSandbox: true, timeout: PROBE_TIMEOUT_MS });
      await browser.close();
      return { available: true };
    } catch (error) {
      if (!linux) return startFailed;
      const libraries = await missingLibraries(executable).catch(() => []);
      const names = [...new Set(libraries.filter(name => name.length <= 128 && libraryName.test(name)))].sort().slice(0, 32);
      if (names.length) return {
        available: false, code: 'CHROMIUM_SYSTEM_LIBRARIES_MISSING', missingLibraries: names,
        message: `Chromium is missing system libraries: ${names.join(', ')}. Restart the Host after fixing it.`,
      };
      if (error instanceof Error && /No usable sandbox/i.test(error.message) && await restricted().catch(() => false)) return {
        available: false, code: 'CHROMIUM_APPARMOR_USERNS_RESTRICTED',
        message: 'Chromium sandbox is unavailable: AppArmor restricts unprivileged user namespaces. Restart the Host after fixing it.',
      };
      return startFailed;
    }
  }
  return () => result ??= probe().catch(error => {
    result = undefined;
    throw error;
  });
}

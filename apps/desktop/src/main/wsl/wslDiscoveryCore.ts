import { execFile as nodeExecFile } from 'node:child_process';

import { isValidWslDistroName } from './wslPathCore.js';

export interface WslDistroInfo {
  readonly name: string;
  readonly state: string;
  readonly version: 1 | 2;
  readonly isDefault: boolean;
}

export type WslReadinessFailureCode =
  | 'WSL_UNSUPPORTED_PLATFORM'
  | 'WSL_INVALID_DISTRO'
  | 'WSL_COMMAND_FAILED'
  | 'WSL_DISTRO_NOT_FOUND'
  | 'WSL1_UNSUPPORTED';

export type WslDistroReadiness =
  | { readonly ok: true; readonly distro: WslDistroInfo }
  | {
      readonly ok: false;
      readonly code: WslReadinessFailureCode;
      readonly message: string;
      readonly distro?: WslDistroInfo;
    };

export class WslDiscoveryError extends Error {
  readonly code: WslReadinessFailureCode;

  constructor(code: WslReadinessFailureCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WslDiscoveryError';
    this.code = code;
  }
}

export type WslListExecFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: Buffer; stderr: Buffer }>;

export interface WslDiscoveryOptions {
  readonly execFileFn?: WslListExecFn;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
  readonly cacheTtlMs?: number;
  readonly wslExePath?: string;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const LIST_TIMEOUT_MS = 10_000;
const LIST_MAX_BUFFER = 512 * 1024;

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean; env: NodeJS.ProcessEnv },
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      {
        encoding: 'buffer',
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        windowsHide: options.windowsHide,
        env: options.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({
          stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
          stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr),
        });
      },
    );
  });
}

export function decodeWslOutput(buffer: Buffer): string {
  if (buffer.length === 0) return '';
  const hasUtf16LeBom = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe;
  const hasUtf8Bom =
    buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  const looksUtf16Le = hasUtf16LeBom || (!hasUtf8Bom && buffer.includes(0));
  const raw = looksUtf16Le
    ? buffer.subarray(hasUtf16LeBom ? 2 : 0).toString('utf16le')
    : buffer.subarray(hasUtf8Bom ? 3 : 0).toString('utf8');
  return raw.replace(/^\uFEFF/, '').replace(/\0/g, '');
}

export function parseWslListVerboseOutput(raw: Buffer | string): WslDistroInfo[] {
  const text = Buffer.isBuffer(raw) ? decodeWslOutput(raw) : raw.replace(/^\uFEFF/, '').replace(/\0/g, '');
  const lines = text.split(/\r?\n/);
  const distros: WslDistroInfo[] = [];

  for (const rawLine of lines) {
    const trimmedRight = rawLine.trimEnd();
    if (!trimmedRight.trim()) continue;
    const match = /^\s*(\*)?\s+(\S+)\s+(\S+)\s+([12])\s*$/.exec(trimmedRight)
      ?? /^(\*)?\s*(\S+)\s{2,}(\S+)\s{2,}([12])\s*$/.exec(trimmedRight);
    if (!match) continue;
    const isDefault = match[1] === '*';
    const name = match[2]!;
    const state = match[3]!;
    const version = match[4] === '2' ? 2 : 1;
    if (!isValidWslDistroName(name)) continue;
    distros.push({ name, state, version, isDefault });
  }
  return distros;
}

export class WslDiscoveryService {
  private readonly execFileFn: WslListExecFn;
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly cacheTtlMs: number;
  private readonly wslExePath: string;
  private cache: { expiresAt: number; distros: WslDistroInfo[] } | null = null;
  private inFlight: Promise<WslDistroInfo[]> | null = null;

  constructor(options: WslDiscoveryOptions = {}) {
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.wslExePath = options.wslExePath ?? 'wsl.exe';
  }

  invalidateCache(): void {
    this.cache = null;
  }

  async listDistros(opts: { forceRefresh?: boolean } = {}): Promise<WslDistroInfo[]> {
    if (this.platform !== 'win32') return [];
    const current = this.now();
    if (!opts.forceRefresh && this.cache && current < this.cache.expiresAt) {
      return this.cache.distros;
    }
    if (!opts.forceRefresh && this.inFlight) {
      return this.inFlight;
    }
    const load = this.fetchDistros();
    this.inFlight = load;
    try {
      const distros = await load;
      this.cache = { distros, expiresAt: this.now() + this.cacheTtlMs };
      return distros;
    } finally {
      if (this.inFlight === load) this.inFlight = null;
    }
  }

  private async fetchDistros(): Promise<WslDistroInfo[]> {
    const { stdout } = await this.execFileFn(this.wslExePath, ['--list', '--verbose'], {
      timeout: LIST_TIMEOUT_MS,
      maxBuffer: LIST_MAX_BUFFER,
      windowsHide: true,
      env: { ...process.env, WSL_UTF8: '1' },
    });
    return parseWslListVerboseOutput(stdout);
  }

  async checkDistro(
    distro: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<WslDistroReadiness> {
    if (this.platform !== 'win32') {
      return {
        ok: false,
        code: 'WSL_UNSUPPORTED_PLATFORM',
        message: 'WSL native execution is only supported on Windows',
      };
    }
    if (!isValidWslDistroName(distro)) {
      return {
        ok: false,
        code: 'WSL_INVALID_DISTRO',
        message: 'Invalid WSL distro name',
      };
    }
    let distros: WslDistroInfo[];
    try {
      distros = await this.listDistros(opts);
    } catch (err) {
      this.invalidateCache();
      return {
        ok: false,
        code: 'WSL_COMMAND_FAILED',
        message: err instanceof Error ? err.message : String(err),
      };
    }
    const found = distros.find((d) => d.name.toLowerCase() === distro.toLowerCase());
    if (!found) {
      return {
        ok: false,
        code: 'WSL_DISTRO_NOT_FOUND',
        message: `WSL distro not found: ${distro}`,
      };
    }
    if (found.version !== 2) {
      return {
        ok: false,
        code: 'WSL1_UNSUPPORTED',
        message: `WSL1 distro is not supported by native file-service: ${found.name}`,
        distro: found,
      };
    }
    return { ok: true, distro: found };
  }

  async assertWsl2Distro(
    distro: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<WslDistroInfo> {
    const readiness = await this.checkDistro(distro, opts);
    if (!readiness.ok) {
      throw new WslDiscoveryError(readiness.code, readiness.message);
    }
    return readiness.distro;
  }
}

let sharedDiscovery: WslDiscoveryService | null = null;

export function getWslDiscoveryService(): WslDiscoveryService {
  if (!sharedDiscovery) sharedDiscovery = new WslDiscoveryService();
  return sharedDiscovery;
}

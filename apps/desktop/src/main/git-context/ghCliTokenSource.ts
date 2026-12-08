import { execFile } from 'node:child_process';
import * as fs from 'node:fs';

import { createLogger } from '../logger.js';
import { resolveGhBinary as resolveSharedGhBinary, systemGhBinary } from './ghBinary.js';

const log = createLogger('git-context/gh-cli');
const GH_AUTH_CHECK_ARGS = ['api', '--hostname', 'github.com', 'user', '--silent'];

export function ghAccountEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !['GH_TOKEN', 'GITHUB_TOKEN'].includes(key.toUpperCase()),
    ),
  );
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_NEGATIVE_CACHE_TTL_MS = 30_000;
const GH_TIMEOUT_MS = 3_000;
const GH_PROBE_TIMEOUT_MS = 15_000;

export interface GhCliTokenSourceDeps {
  resolveBinary?: () => Promise<string>;
  execFileFn?: (
    file: string,
    args: string[],
    opts: { timeout: number; env: NodeJS.ProcessEnv; windowsHide?: boolean; signal?: AbortSignal },
    cb: (err: Error | null, stdout: string, stderr: string) => void,
  ) => void;
  existsFn?: (p: string) => boolean;
  platform?: NodeJS.Platform;
  cacheTtlMs?: number;
  negativeCacheTtlMs?: number;
  now?: () => number;
}

export function checkGhAccount(
  binary: string,
  run: NonNullable<GhCliTokenSourceDeps['execFileFn']> = execFile,
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    run(binary, GH_AUTH_CHECK_ARGS, { timeout: GH_PROBE_TIMEOUT_MS, env: ghAccountEnv(), windowsHide: true, ...(signal ? { signal } : {}) },
      (error, _stdout, stderr) => {
        if (!error) return resolve(true);
        const { code, killed } = error as Error & { code?: string | number; killed?: boolean };
        if (!killed && (code === 4 || code === 'ENOENT' || /\(HTTP 401\)/.test(stderr))) return resolve(false);
        reject(new Error('network'));
      });
  });
}

export type GhCliTokenUnavailableReason =
  'gh-missing' | 'gh-not-logged-in' | 'gh-timeout' | 'gh-exec-failed';

export type GhCliTokenReadResult =
  { ok: true; token: string } | { ok: false; reason: GhCliTokenUnavailableReason };

export interface GhCliTokenSource {
  invalidate(): void;
  readToken(): Promise<string | null>;
  readTokenDetailed(): Promise<GhCliTokenReadResult>;
  probeAvailability(): Promise<boolean>;
}

function classifyExecError(err: Error): GhCliTokenUnavailableReason {
  const e = err as Error & { code?: unknown; killed?: boolean; signal?: unknown };
  if (e.code === 'ENOENT') return 'gh-missing';
  if (e.killed && typeof e.signal === 'string') return 'gh-timeout';
  if (typeof e.code === 'string') return 'gh-exec-failed';
  return 'gh-not-logged-in';
}

export function createGhCliTokenSource(deps: GhCliTokenSourceDeps = {}): GhCliTokenSource {
  const execFileFn = deps.execFileFn ?? execFile;
  const existsFn = deps.existsFn ?? fs.existsSync;
  const platform = deps.platform ?? process.platform;
  const ttl = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const negativeTtl = deps.negativeCacheTtlMs ?? DEFAULT_NEGATIVE_CACHE_TTL_MS;
  const now = deps.now ?? Date.now;

  let cached: { result: GhCliTokenReadResult; expiresAt: number } | null = null;
  let inFlight: Promise<GhCliTokenReadResult> | null = null;
  let generation = 0;

  function resolveGhBinary(): string {
    return systemGhBinary(platform, existsFn);
  }

  async function fetchToken(): Promise<GhCliTokenReadResult> {
    const bin = deps.resolveBinary ? await deps.resolveBinary() : resolveGhBinary();
    return new Promise<GhCliTokenReadResult>((resolve) => {
      try {
        execFileFn(
          bin,
          ['auth', 'token', '--hostname', 'github.com'],
          { timeout: GH_TIMEOUT_MS, env: ghAccountEnv() },
          (err, stdout) => {
            if (err) {
              const reason = classifyExecError(err);
              log.debug('gh auth token unavailable', { reason });
              resolve({ ok: false, reason });
              return;
            }
            const token = stdout.trim();
            resolve(
              token.length > 0 ? { ok: true, token } : { ok: false, reason: 'gh-not-logged-in' },
            );
          },
        );
      } catch (err) {
        log.debug('gh spawn threw', { err: String(err) });
        resolve({ ok: false, reason: 'gh-missing' });
      }
    });
  }

  async function readTokenDetailed(): Promise<GhCliTokenReadResult> {
    if (cached && cached.expiresAt > now()) return cached.result;
    if (inFlight) return inFlight;
    const gen = generation;
    inFlight = fetchToken()
      .then((result) => {
        if (gen === generation) {
          cached = { result, expiresAt: now() + (result.ok ? ttl : negativeTtl) };
        }
        return result;
      })
      .finally(() => {
        if (gen === generation) inFlight = null;
      });
    return inFlight;
  }

  let lastConfirmedUntil = 0;
  let probeGeneration = 0;
  async function probeAvailability(): Promise<boolean> {
    const request = ++probeGeneration;
    const bin = deps.resolveBinary ? await deps.resolveBinary() : resolveGhBinary();
    try {
      const available = await checkGhAccount(bin, execFileFn);
      if (request === probeGeneration) lastConfirmedUntil = available ? now() + ttl : 0;
      return available;
    } catch {
      return now() < lastConfirmedUntil;
    }
  }

  return {
    invalidate() {
      generation += 1;
      probeGeneration++;
      lastConfirmedUntil = 0;
      cached = null;
      inFlight = null;
    },
    probeAvailability,
    readTokenDetailed,
    async readToken(): Promise<string | null> {
      const result = await readTokenDetailed();
      return result.ok ? result.token : null;
    },
  };
}

let sharedSource: GhCliTokenSource | null = null;

export function invalidateSharedGhCliTokenSource(): void {
  sharedSource = null;
}

export function getSharedGhCliTokenSource(): GhCliTokenSource {
  if (!sharedSource)
    sharedSource = createGhCliTokenSource({ resolveBinary: resolveSharedGhBinary });
  return sharedSource;
}

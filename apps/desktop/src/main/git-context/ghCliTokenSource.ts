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
  listLogins(): Promise<GhCliLoginList | null>;
  readTokenForLogin(login: string): Promise<string | null>;
}

const LOGIN_RE = /^[a-zA-Z0-9_-]{1,39}$/;

export interface GhCliLoginList {
  logins: string[];
  complete: boolean;
  activeLogin?: string;
}

interface ParsedLogins {
  list: GhCliLoginList | null;
  failure: string | null;
}

function parseLogins(stdout: string): ParsedLogins {
  try {
    const { hosts } = JSON.parse(stdout) as { hosts?: unknown };
    if (!hosts || typeof hosts !== 'object') return { list: null, failure: 'invalid-json' };
    const entries = (hosts as Record<string, unknown>)['github.com'];
    if (entries === undefined) return { list: { logins: [], complete: true }, failure: null };
    if (!Array.isArray(entries)) return { list: null, failure: 'invalid-json' };
    const logins: string[] = [];
    let complete = true;
    let failure: string | null = null;
    let activeLogin: string | undefined;
    for (const entry of entries) {
      const { login, state, active } = (entry ?? {}) as {
        login?: unknown;
        state?: unknown;
        active?: unknown;
      };
      if (state !== 'success') {
        complete = false;
        failure ??= state === 'error' ? 'account-error' : state === 'timeout' ? 'account-timeout' : 'account-unavailable';
        continue;
      }
      if (typeof login !== 'string' || !LOGIN_RE.test(login)) {
        complete = false;
        failure ??= 'invalid-login';
        continue;
      }
      logins.push(login);
      if (active === true) activeLogin = login;
    }
    return {
      list: activeLogin === undefined ? { logins, complete } : { logins, complete, activeLogin },
      failure,
    };
  } catch {
    return { list: null, failure: 'invalid-json' };
  }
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
  let loginsCache: { list: GhCliLoginList | null; expiresAt: number } | null = null;
  let loginsInFlight: Promise<GhCliLoginList | null> | null = null;
  const loginTokens = new Map<string, { token: string; expiresAt: number }>();
  const loginTokenInFlight = new Map<string, Promise<string | null>>();
  let lastTokenFailureLoggedAt = -Infinity;
  let lastLoginListFailureLoggedAt = -Infinity;

  function noteLoginFailure(operation: string, stage: 'exec' | 'spawn' | 'parse', reason: string): void {
    log.warn(operation, { stage, reason });
  }

  function noteLoginTokenFailure(stage: 'exec' | 'spawn', err: unknown): void {
    const at = now();
    if (at - lastTokenFailureLoggedAt < 60_000) return;
    lastTokenFailureLoggedAt = at;
    const reason = err instanceof Error ? classifyExecError(err) : 'gh-exec-failed';
    noteLoginFailure('gh auth token read failed', stage, reason);
  }

  function noteLoginListFailure(stage: 'exec' | 'spawn', err: unknown): void {
    const at = now();
    if (at - lastLoginListFailureLoggedAt < 60_000) return;
    lastLoginListFailureLoggedAt = at;
    const reason = err instanceof Error ? classifyExecError(err) : 'gh-exec-failed';
    noteLoginFailure('gh auth account list failed', stage, reason);
  }

  function noteLoginListParseFailure(reason: string): void {
    const at = now();
    if (at - lastLoginListFailureLoggedAt < 60_000) return;
    lastLoginListFailureLoggedAt = at;
    noteLoginFailure('gh auth account list failed', 'parse', reason);
  }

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

  async function readLogins(): Promise<GhCliLoginList | null> {
    const bin = deps.resolveBinary ? await deps.resolveBinary() : resolveGhBinary();
    return new Promise<GhCliLoginList | null>((resolve) => {
      try {
        execFileFn(
          bin,
          ['auth', 'status', '--json', 'hosts', '--hostname', 'github.com'],
          { timeout: GH_PROBE_TIMEOUT_MS, env: ghAccountEnv(), windowsHide: true },
          (err, stdout) => {
            if (err) {
              const reason = classifyExecError(err);
              if (reason === 'gh-missing') {
                log.debug('gh auth account list unavailable', { stage: 'exec', reason });
                resolve({ logins: [], complete: true });
                return;
              }
              noteLoginListFailure('exec', err);
              resolve(null);
              return;
            }
            const parsed = parseLogins(stdout);
            if (parsed.failure) noteLoginListParseFailure(parsed.failure);
            resolve(parsed.list);
          },
        );
      } catch (err) {
        if (err instanceof Error && classifyExecError(err) === 'gh-missing') {
          log.debug('gh auth account list unavailable', { stage: 'spawn', reason: 'gh-missing' });
          resolve({ logins: [], complete: true });
          return;
        }
        noteLoginListFailure('spawn', err);
        resolve(null);
      }
    });
  }

  async function listLogins(): Promise<GhCliLoginList | null> {
    if (loginsCache && loginsCache.expiresAt > now()) return loginsCache.list;
    if (loginsInFlight) return loginsInFlight;
    const gen = generation;
    loginsInFlight = readLogins()
      .then((list) => {
        if (gen === generation) {
          if (list?.complete) {
            const live = new Set(list.logins);
            for (const login of loginTokens.keys()) if (!live.has(login)) loginTokens.delete(login);
          } else {
            for (const [login, entry] of loginTokens) if (entry.expiresAt <= now()) loginTokens.delete(login);
          }
          loginsCache = {
            list,
            expiresAt: now() + (list && list.complete && list.logins.length > 0 ? ttl : negativeTtl),
          };
        }
        return list;
      })
      .finally(() => {
        if (gen === generation) loginsInFlight = null;
      });
    return loginsInFlight;
  }

  async function requestLoginToken(login: string): Promise<string | null> {
    const bin = deps.resolveBinary ? await deps.resolveBinary() : resolveGhBinary();
    return new Promise<string | null>((resolve) => {
      try {
        execFileFn(
          bin,
          ['auth', 'token', '--hostname', 'github.com', '--user', login],
          { timeout: GH_TIMEOUT_MS, env: ghAccountEnv(), windowsHide: true },
          (err, stdout) => {
            if (err) {
              if (classifyExecError(err) === 'gh-missing') {
                log.debug('gh auth token unavailable', { stage: 'exec', reason: 'gh-missing' });
              } else {
                noteLoginTokenFailure('exec', err);
              }
            }
            const token = err ? '' : stdout.trim();
            resolve(token.length > 0 ? token : null);
          },
        );
      } catch (err) {
        if (err instanceof Error && classifyExecError(err) === 'gh-missing') {
          log.debug('gh auth token unavailable', { stage: 'spawn', reason: 'gh-missing' });
        } else {
          noteLoginTokenFailure('spawn', err);
        }
        resolve(null);
      }
    });
  }

  async function readTokenForLogin(login: string): Promise<string | null> {
    const hit = loginTokens.get(login);
    if (hit && hit.expiresAt > now()) return hit.token;
    const inflight = loginTokenInFlight.get(login);
    if (inflight) return inflight;
    const gen = generation;
    const p = requestLoginToken(login)
      .then((token) => {
        if (gen !== generation) return token;
        if (token) loginTokens.set(login, { token, expiresAt: now() + ttl });
        else loginTokens.delete(login);
        return token;
      })
      .finally(() => {
        if (loginTokenInFlight.get(login) === p) loginTokenInFlight.delete(login);
      });
    loginTokenInFlight.set(login, p);
    return p;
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
      loginsCache = null;
      loginsInFlight = null;
      loginTokens.clear();
      loginTokenInFlight.clear();
    },
    listLogins,
    probeAvailability,
    readTokenDetailed,
    readTokenForLogin,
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

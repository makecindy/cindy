import type { FileServiceRpcError } from '@cindy/remote-file-service/client';

import { describeErrorChain } from '../utils/errorChain.js';
import { WslDiscoveryError } from './wslDiscoveryCore.js';
import { parseWslUncPath, toWslUncPath, type ParsedWslPath } from './wslPathCore.js';

export const WSL_NATIVE_FS_ENV_KEY = 'CINDY_WSL_NATIVE_FS';

const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no']);
const ENABLED_VALUES = new Set(['1', 'true', 'on', 'yes']);

const NON_FALLBACK_RPC_CODES = new Set([
  'BINARY_FILE',
  'BAD_REQUEST',
  'FORBIDDEN',
  'OPERATION_FAILED',
]);

const PRE_DISPATCH_MUTATION_FALLBACK_CODES = new Set([
  'NODE_MISSING',
  'INSTALL_FAILED',
  'WSL_NODE_UNAVAILABLE',
  'SCHEMA_MISMATCH',
  'WSL1_UNSUPPORTED',
  'WSL_NOT_INSTALLED',
  'WSL_DISTRO_NOT_FOUND',
  'WSL_DISCOVERY_FAILED',
  'CHANNEL_CLOSED',
  'CHANNEL_ERROR',
  'TIMEOUT',
]);

export const WSL_MUTATION_OUTCOME_UNCERTAIN_CODE = 'WSL_MUTATION_OUTCOME_UNCERTAIN';

export class WslMutationUncertainError extends Error {
  readonly code = WSL_MUTATION_OUTCOME_UNCERTAIN_CODE;
  readonly op: string;
  readonly distro: string;
  override readonly cause: unknown;

  constructor(op: string, distro: string, cause: unknown) {
    super(
      `WSL mutating operation "${op}" on distro "${distro}" failed after RPC dispatch (${describeErrorChain(cause)}); outcome uncertain, local replay refused`,
    );
    this.name = 'WslMutationUncertainError';
    this.op = op;
    this.distro = distro;
    this.cause = cause;
  }
}

let runtimeOverride: boolean | null = null;

export function setWslNativeFsEnabledOverride(enabled: boolean | null): void {
  runtimeOverride = enabled;
}

export function isWslNativeFsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false;
  if (runtimeOverride !== null) return runtimeOverride;
  const raw = env[WSL_NATIVE_FS_ENV_KEY]?.trim().toLowerCase();
  if (!raw) return true;
  if (DISABLED_VALUES.has(raw)) return false;
  if (ENABLED_VALUES.has(raw)) return true;
  return true;
}

export function resolveWslFileTarget(
  workdir: string,
  opts: {
    remoteHostId?: string | null;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): ParsedWslPath | null {
  if (opts.remoteHostId) return null;
  if (!isWslNativeFsEnabled(opts.env, opts.platform)) return null;
  return parseWslUncPath(workdir);
}

export function translateOptionalExpectedPathToPosix(
  target: ParsedWslPath,
  expectedResolvedPath?: string,
): string | undefined {
  if (!expectedResolvedPath) return undefined;
  const parsed = parseWslUncPath(expectedResolvedPath);
  if (!parsed) return expectedResolvedPath;
  if (parsed.distro.toLowerCase() !== target.distro.toLowerCase()) return expectedResolvedPath;
  return parsed.posixPath;
}

export function translatePosixResolvedPathToUnc(
  target: ParsedWslPath,
  resolvedPath?: string,
): string | undefined {
  if (!resolvedPath) return resolvedPath;
  if (!resolvedPath.startsWith('/')) return resolvedPath;
  try {
    return toWslUncPath(target.distro, resolvedPath, target.host);
  } catch {
    return resolvedPath;
  }
}

export function isSemanticWslRpcError(err: unknown): boolean {
  const rpcErr = err as Partial<FileServiceRpcError> & { code?: unknown };
  const code = typeof rpcErr?.code === 'string' ? rpcErr.code : '';
  return NON_FALLBACK_RPC_CODES.has(code);
}

export function shouldFallbackFromWslError(
  err: unknown,
  opts?: {
    readonly mutating?: boolean;
    readonly dispatched?: boolean;
  },
): boolean {
  const rpcErr = err as Partial<FileServiceRpcError> & { code?: unknown };
  const code = typeof rpcErr?.code === 'string' ? rpcErr.code : '';
  if (opts?.mutating) {
    if (opts.dispatched !== false) return false;
    if (err instanceof WslDiscoveryError) return true;
    if (NON_FALLBACK_RPC_CODES.has(code)) return false;
    return PRE_DISPATCH_MUTATION_FALLBACK_CODES.has(code);
  }
  if (err instanceof WslDiscoveryError) return true;
  if (NON_FALLBACK_RPC_CODES.has(code)) return false;
  return true;
}

export interface WslFallbackLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

const FALLBACK_LOG_THROTTLE_MS = 30_000;
const fallbackLogTimestamps = new Map<string, number>();

export function resetWslFallbackLogThrottle(): void {
  fallbackLogTimestamps.clear();
}

function logThrottledWslWarning(
  distro: string,
  op: string,
  err: unknown,
  message: string,
  context: { logger?: WslFallbackLogger; now?: () => number },
): void {
  const now = context.now ? context.now() : Date.now();
  const throttleKey = `${distro}::${op}::${message}`;
  const lastLogged = fallbackLogTimestamps.get(throttleKey) ?? -Infinity;
  if (now - lastLogged < FALLBACK_LOG_THROTTLE_MS) return;
  fallbackLogTimestamps.set(throttleKey, now);
  const errorCode = (err as { code?: unknown } | null)?.code;
  const code = typeof errorCode === 'string' ? errorCode : 'WSL_NATIVE_FALLBACK';
  context.logger?.warn(message, {
    op,
    distro,
    code,
    reason: describeErrorChain(err),
  });
}

export async function runWithWslFallback<T>(
  target: ParsedWslPath | null,
  runWsl: (parsed: ParsedWslPath, markDispatched: () => void) => Promise<T>,
  runFallback: () => Promise<T>,
  context: {
    op: string;
    mutating?: boolean;
    logger?: WslFallbackLogger;
    now?: () => number;
  },
): Promise<T> {
  if (!target) return runFallback();
  let dispatched = false;
  const markDispatched = (): void => {
    dispatched = true;
  };
  try {
    return await runWsl(target, markDispatched);
  } catch (err) {
    const mutating = context.mutating === true;
    if (!shouldFallbackFromWslError(err, { mutating, dispatched })) {
      if (mutating && dispatched && !isSemanticWslRpcError(err)) {
        logThrottledWslWarning(
          target.distro,
          context.op,
          err,
          'wsl native mutating rpc outcome uncertain',
          context,
        );
        throw new WslMutationUncertainError(context.op, target.distro, err);
      }
      throw err;
    }
    logThrottledWslWarning(
      target.distro,
      context.op,
      err,
      'wsl native file-service fallback',
      context,
    );
    return runFallback();
  }
}

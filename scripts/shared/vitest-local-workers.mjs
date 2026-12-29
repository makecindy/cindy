import os from 'node:os';

export const VITEST_MAX_WORKERS_ENV = 'CINDY_VITEST_MAX_WORKERS';
export const DEFAULT_LOCAL_VITEST_MAX_WORKERS = 8;
export const HIGH_MEM_VITEST_THRESHOLD_BYTES = 32 * 1024 ** 3;
export const HIGH_MEM_LOCAL_VITEST_MAX_WORKERS = 14;

const UNLIMITED_ENV_VALUES = new Set(['0', 'auto', 'unlimited']);
const VITEST_POOL_CAP_ENV_KEYS = ['VITEST_MAX_FORKS', 'VITEST_MAX_THREADS'];

function parsePositiveSafeInteger(raw) {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function hasExplicitVitestPoolCap(env) {
  return VITEST_POOL_CAP_ENV_KEYS.some(
    (key) => parsePositiveSafeInteger(env?.[key]) !== undefined,
  );
}

function isTruthyEnvFlag(value) {
  if (value === undefined || value === null) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

export function isVitestCiEnvironment(env = process.env) {
  return isTruthyEnvFlag(env?.CI) || isTruthyEnvFlag(env?.GITHUB_ACTIONS);
}

export function parseVitestMaxWorkersEnv(raw) {
  if (raw === undefined || raw === null) return { mode: 'default' };
  const trimmed = String(raw).trim();
  if (!trimmed) return { mode: 'default' };
  if (UNLIMITED_ENV_VALUES.has(trimmed.toLowerCase())) {
    return { mode: 'unlimited' };
  }
  const parsed = parsePositiveSafeInteger(trimmed);
  if (parsed === undefined) return { mode: 'default' };
  return { mode: 'explicit', value: parsed };
}

export function resolveExplicitLocalVitestMaxWorkers(env = process.env) {
  if (isVitestCiEnvironment(env)) return undefined;
  const parsed = parseVitestMaxWorkersEnv(env?.[VITEST_MAX_WORKERS_ENV]);
  return parsed.mode === 'explicit' ? parsed.value : undefined;
}

export function resolveDefaultLocalVitestMaxWorkers({
  availableParallelism = os.availableParallelism(),
  totalMemBytes = os.totalmem(),
} = {}) {
  const cores = Number.isFinite(availableParallelism)
    ? Math.floor(availableParallelism)
    : 0;
  if (cores <= DEFAULT_LOCAL_VITEST_MAX_WORKERS) {
    return DEFAULT_LOCAL_VITEST_MAX_WORKERS;
  }
  const memoryBytes = Number.isFinite(totalMemBytes) ? totalMemBytes : 0;
  if (memoryBytes < HIGH_MEM_VITEST_THRESHOLD_BYTES) {
    return DEFAULT_LOCAL_VITEST_MAX_WORKERS;
  }
  return Math.min(
    HIGH_MEM_LOCAL_VITEST_MAX_WORKERS,
    Math.max(DEFAULT_LOCAL_VITEST_MAX_WORKERS, Math.floor(cores * 0.7)),
  );
}

export function resolveLocalVitestMaxWorkers({
  env = process.env,
  availableParallelism = os.availableParallelism(),
  totalMemBytes = os.totalmem(),
} = {}) {
  if (isVitestCiEnvironment(env)) return undefined;

  const parsed = parseVitestMaxWorkersEnv(env?.[VITEST_MAX_WORKERS_ENV]);
  if (parsed.mode === 'unlimited') return undefined;
  if (parsed.mode === 'explicit') return parsed.value;

  if (hasExplicitVitestPoolCap(env)) return undefined;

  const cores = Number.isFinite(availableParallelism)
    ? Math.floor(availableParallelism)
    : 0;
  const ceiling = resolveDefaultLocalVitestMaxWorkers({
    availableParallelism: cores,
    totalMemBytes,
  });
  if (cores <= ceiling) return undefined;
  return ceiling;
}

export function resolveLocalVitestWorkerBudget({
  env = process.env,
  availableParallelism = os.availableParallelism(),
  totalMemBytes = os.totalmem(),
} = {}) {
  if (isVitestCiEnvironment(env)) return undefined;

  const parsed = parseVitestMaxWorkersEnv(env?.[VITEST_MAX_WORKERS_ENV]);
  if (parsed.mode === 'unlimited') return undefined;
  if (parsed.mode === 'explicit') return parsed.value;

  if (hasExplicitVitestPoolCap(env)) return undefined;

  const cores = Number.isFinite(availableParallelism)
    ? Math.max(1, Math.floor(availableParallelism))
    : 1;
  const ceiling = resolveDefaultLocalVitestMaxWorkers({
    availableParallelism: cores,
    totalMemBytes,
  });
  return Math.max(1, Math.min(ceiling, cores));
}

export function resolveWorkspaceVitestWorkerCap({
  totalBudget,
  activeWorkspaces = 1,
  execution = 'normal',
} = {}) {
  if (!Number.isSafeInteger(totalBudget) || totalBudget < 1) return undefined;
  if (execution === 'exclusive') return totalBudget;
  const slots = Number.isFinite(activeWorkspaces)
    ? Math.max(1, Math.floor(activeWorkspaces))
    : 1;
  return Math.max(1, Math.floor(totalBudget / slots));
}

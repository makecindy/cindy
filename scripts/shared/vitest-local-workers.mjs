import os from 'node:os';

export const VITEST_MAX_WORKERS_ENV = 'CINDY_VITEST_MAX_WORKERS';
export const DEFAULT_LOCAL_VITEST_MAX_WORKERS = 8;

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

export function resolveLocalVitestMaxWorkers({
  env = process.env,
  availableParallelism = os.availableParallelism(),
} = {}) {
  if (isVitestCiEnvironment(env)) return undefined;

  const parsed = parseVitestMaxWorkersEnv(env?.[VITEST_MAX_WORKERS_ENV]);
  if (parsed.mode === 'unlimited') return undefined;
  if (parsed.mode === 'explicit') return parsed.value;

  if (hasExplicitVitestPoolCap(env)) return undefined;

  const cores = Number.isFinite(availableParallelism)
    ? Math.floor(availableParallelism)
    : 0;
  if (cores <= DEFAULT_LOCAL_VITEST_MAX_WORKERS) return undefined;
  return DEFAULT_LOCAL_VITEST_MAX_WORKERS;
}

export const VITEST_MAX_WORKERS_ENV: 'CINDY_VITEST_MAX_WORKERS';
export const DEFAULT_LOCAL_VITEST_MAX_WORKERS: 8;
export const HIGH_MEM_VITEST_THRESHOLD_BYTES: number;
export const HIGH_MEM_LOCAL_VITEST_MAX_WORKERS: 14;

export type ParsedVitestMaxWorkersEnv =
  | { mode: 'default' }
  | { mode: 'unlimited' }
  | { mode: 'explicit'; value: number };

export function isVitestCiEnvironment(
  env?: Readonly<Record<string, string | undefined>>,
): boolean;

export function parseVitestMaxWorkersEnv(raw: unknown): ParsedVitestMaxWorkersEnv;

export function resolveExplicitLocalVitestMaxWorkers(
  env?: Readonly<Record<string, string | undefined>>,
): number | undefined;

export function resolveDefaultLocalVitestMaxWorkers(options?: {
  availableParallelism?: number;
  totalMemBytes?: number;
}): number;

export function resolveLocalVitestMaxWorkers(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  availableParallelism?: number;
  totalMemBytes?: number;
}): number | undefined;

export function resolveLocalVitestWorkerBudget(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  availableParallelism?: number;
  totalMemBytes?: number;
}): number | undefined;

export function resolveWorkspaceVitestWorkerCap(options?: {
  totalBudget?: number;
  activeWorkspaces?: number;
  execution?: 'normal' | 'exclusive';
}): number | undefined;

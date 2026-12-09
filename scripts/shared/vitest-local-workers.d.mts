export const VITEST_MAX_WORKERS_ENV: 'CINDY_VITEST_MAX_WORKERS';
export const DEFAULT_LOCAL_VITEST_MAX_WORKERS: 8;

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

export function resolveLocalVitestMaxWorkers(options?: {
  env?: Readonly<Record<string, string | undefined>>;
  availableParallelism?: number;
}): number | undefined;

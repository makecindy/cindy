import os from 'node:os';

export const VITEST_MAX_WORKERS_ENV = 'CINDY_VITEST_MAX_WORKERS';
// 与 docs/dev-rules/desktop-unit-test-performance.md（32 CPU Windows 1/2/4/8 实测）
// 及 scripts/test-workspaces.config.mjs（desktopUnitWorkerCount）保持同一正式上限，
// 避免本机直跑 Vitest 在高核机器上拉起 16~32+ worker，同时不引入未经基准验证的新档位。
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

/**
 * 解析 `CINDY_VITEST_MAX_WORKERS` 环境变量：
 * - 未设置或非法值：`{ mode: 'default' }`（回落到核心数自适应默认值，不阻塞启动）
 * - `0` / `auto` / `unlimited`：`{ mode: 'unlimited' }`（交给 Vitest 原生默认）
 * - 正整数：`{ mode: 'explicit', value }`
 */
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

/**
 * 读取非 CI 本机的显式正整数覆写；CI 环境或未设置/关闭时返回 `undefined`。
 */
export function resolveExplicitLocalVitestMaxWorkers(env = process.env) {
  if (isVitestCiEnvironment(env)) return undefined;
  const parsed = parseVitestMaxWorkersEnv(env?.[VITEST_MAX_WORKERS_ENV]);
  return parsed.mode === 'explicit' ? parsed.value : undefined;
}

/**
 * 根据逻辑核心数计算非 CI 本机 Vitest 默认 `maxWorkers`：
 * - 1~8 核：返回 `undefined`，保持 Vitest 原生默认，不引入未经基准验证的降速
 * - >8 核：返回 `DEFAULT_LOCAL_VITEST_MAX_WORKERS`（8），与
 *   `docs/dev-rules/desktop-unit-test-performance.md` 已实测的 Desktop 单池 8-worker 正式基线
 *   及 `scripts/test-workspaces.config.mjs` 的 `desktopUnitWorkerCount` 对齐，避免高核机器
 *   直跑 Vitest 时拉起 16~32+ worker 抢占 CPU/内存。
 *
 * 优先级：Vitest CLI `--maxWorkers`（由 Vitest 原生覆盖配置） > `CINDY_VITEST_MAX_WORKERS` >
 * Vitest 标准池上限环境变量（`VITEST_MAX_FORKS` / `VITEST_MAX_THREADS`，如工具链限核注入） >
 * 本默认上限。
 * 需要更低并发（如多 worktree 并行）或更高并发（如高配工作站压榨吞吐）时，可通过
 * `CINDY_VITEST_MAX_WORKERS=<正整数>` 或 `0`/`auto`/`unlimited` 自主控制。
 * CI 环境（`CI` / `GITHUB_ACTIONS`）一律返回 `undefined`，完全不干预 CI 行为。
 */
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

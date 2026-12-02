import os from 'node:os';

export const VITEST_MAX_WORKERS_ENV = 'CINDY_VITEST_MAX_WORKERS';

const UNLIMITED_ENV_VALUES = new Set(['0', 'auto', 'unlimited']);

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
  if (!/^[1-9]\d*$/.test(trimmed)) return { mode: 'default' };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return { mode: 'default' };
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
 * - 1~4 核（低配）：返回 `undefined`，保持 Vitest 原生默认，不额外压低性能
 * - 5~8 核（中配）：`max(4, floor(cores * 0.75))`（6→4、8→6），兼顾前台流畅度与吞吐
 * - 9~16 核（高配）：`max(6, floor(cores / 2))`（12→6、14→7、16→8，对齐 Desktop 基准甜蜜点）
 * - >16 核（超高配工作站）：`min(12, floor(cores / 2))`（20→10、24+→12），保留高配算力同时避免默认拉起 20~30+ worker 爆内存
 *
 * 优先级：Vitest CLI `--maxWorkers`（由 Vitest 原生覆盖配置） > `CINDY_VITEST_MAX_WORKERS` > 本默认曲线。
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

  const cores = Number.isFinite(availableParallelism)
    ? Math.floor(availableParallelism)
    : 0;
  if (cores <= 4) return undefined;
  if (cores <= 8) return Math.max(4, Math.floor(cores * 0.75));
  return Math.min(12, Math.max(6, Math.floor(cores / 2)));
}

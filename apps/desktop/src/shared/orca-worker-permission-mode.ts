export const ORCA_WORKER_PERMISSION_MODES = ['auto', 'bypassPermissions'] as const;

export type OrcaWorkerPermissionMode = (typeof ORCA_WORKER_PERMISSION_MODES)[number];

export const DEFAULT_ORCA_WORKER_PERMISSION_MODE: OrcaWorkerPermissionMode =
  'bypassPermissions';

export function isOrcaWorkerPermissionMode(value: unknown): value is OrcaWorkerPermissionMode {
  return ORCA_WORKER_PERMISSION_MODES.some((mode) => mode === value);
}

export function resolveOrcaWorkerPermissionMode(
  value: unknown,
): OrcaWorkerPermissionMode {
  return isOrcaWorkerPermissionMode(value) ? value : DEFAULT_ORCA_WORKER_PERMISSION_MODE;
}

export function isFullAccessLeadPermissionMode(
  leadPermissionMode: unknown,
): boolean {
  return leadPermissionMode === 'bypassPermissions';
}

/**
 * 解析新建 Worker 的默认权限：
 * - Lead 本身已是完全访问（`bypassPermissions`）时，默认给 Worker 完全访问，不因历史上在其它任务记过 `auto` 而降级；
 * - 其余 Lead 沿用已保存的 Worker 创建偏好（无覆盖时按产品默认 `bypassPermissions`）。
 */
export function resolveDefaultOrcaWorkerPermissionMode(
  savedMode: unknown,
  leadPermissionMode?: unknown,
): OrcaWorkerPermissionMode {
  if (isFullAccessLeadPermissionMode(leadPermissionMode)) {
    return 'bypassPermissions';
  }
  return resolveOrcaWorkerPermissionMode(savedMode);
}

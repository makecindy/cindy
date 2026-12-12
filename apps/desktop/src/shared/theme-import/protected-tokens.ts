const PROTECTED_PREFIXES = [
  'login-',
  'diff-',
  'error-',
  'overlay-',
] as const;

const PROTECTED_IDS = new Set<string>([
  'destructive',
  'warning-accent',
  'warning-bg-soft',
  'warning-fg',
  'status-bar-accent',
  'settings-integration-warning',
  'plan-action-approve-icon-bg',
  'plan-action-approve-icon-fg',
  'perm-auto-selected-text',
  'perm-bypass-selected-text',
  'process-agent-task-icon',
  'process-agent-service-icon',
  'process-main-icon',
  'process-renderer-icon',
  'process-gpu-icon',
  'process-utility-icon',
  'pr-open-on-light',
  'pr-open-on-dark',
  'focus-ring',
  'focus-ring-soft',
  'text-selection-bg',
  'shadow-menu',
  'cmd-palette-shadow',
  'confirm-shadow',
]);

export function isProtectedToken(id: string): boolean {
  if (PROTECTED_IDS.has(id)) return true;
  return PROTECTED_PREFIXES.some((prefix) => id.startsWith(prefix));
}

export function stripProtectedTokens(colors: Record<string, string>): {
  colors: Record<string, string>;
  skipped: string[];
} {
  const out: Record<string, string> = {};
  const skipped: string[] = [];
  for (const [id, value] of Object.entries(colors)) {
    if (isProtectedToken(id)) {
      skipped.push(id);
      continue;
    }
    out[id] = value;
  }
  return { colors: out, skipped };
}

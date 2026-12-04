/** Local startup diagnostics only. These labels do not carry account or editor content. */
export const STARTUP_READINESS_CHANNEL = 'startup:renderer-readiness';

export const STARTUP_READINESS_STAGES = [
  'renderer-dispatch-evaluated',
  'renderer-i18n-ready',
  'main-entry-module-evaluated',
  'main-entry-pre-app-ready',
  'app-module-loaded',
  'app-render-submitted',
  'login-page-committed',
  'protected-shell-committed',
  'composer-editable-dom',
  'composer-visible-interactive',
] as const;

export type StartupReadinessStage = (typeof STARTUP_READINESS_STAGES)[number];

export function parseStartupReadinessStage(value: unknown): StartupReadinessStage | null {
  return typeof value === 'string' && STARTUP_READINESS_STAGES.includes(value as StartupReadinessStage)
    ? value as StartupReadinessStage
    : null;
}

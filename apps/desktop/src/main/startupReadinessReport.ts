import { parseStartupReadinessStage } from '../shared/startupReadiness';

/** A late interactive login is not part of process cold start. */
const STARTUP_WINDOW_MS = 120_000;

export function createStartupReadinessReporter(deps: {
  isCurrentMainFrame: (event: unknown) => boolean;
  elapsedMs: () => number;
  mark: (name: string) => void;
}) {
  const seen = new Set<string>();
  return (event: unknown, payload: unknown): void => {
    if (!deps.isCurrentMainFrame(event)) return;
    const stage = parseStartupReadinessStage(payload);
    if (!stage || seen.has(stage) || deps.elapsedMs() > STARTUP_WINDOW_MS) return;
    // A login completed after the app has shown its login page is an
    // interactive user action, not a continuation of process cold start.
    if (stage !== 'login-page-committed' && seen.has('login-page-committed')) return;
    if (stage === 'login-page-committed' && seen.has('protected-shell-committed')) return;
    if (['composer-editable-dom', 'composer-visible-interactive'].includes(stage) && !seen.has('protected-shell-committed')) return;
    const predecessor: Partial<Record<typeof stage, typeof stage>> = {
      'renderer-i18n-ready': 'renderer-dispatch-evaluated',
      'main-entry-module-evaluated': 'renderer-i18n-ready',
      'main-entry-pre-app-ready': 'main-entry-module-evaluated',
      'app-module-loaded': 'main-entry-pre-app-ready',
      'app-render-submitted': 'app-module-loaded',
    };
    if (predecessor[stage] && !seen.has(predecessor[stage])) return;
    seen.add(stage);
    deps.mark(`main-window-${stage}`);
  };
}

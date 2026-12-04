import { describe, expect, it, vi } from 'vitest';
import { createStartupReadinessReporter } from '../startupReadinessReport';

describe('startup readiness IPC boundary', () => {
  it('accepts only a current top-level main-window frame and fixed stage', () => {
    const currentFrame = {};
    const mark = vi.fn();
    const report = createStartupReadinessReporter({
      isCurrentMainFrame: (event) => event === currentFrame,
      elapsedMs: () => 2_000,
      mark,
    });
    report({}, 'composer-editable-dom');
    report(currentFrame, { stage: 'protected-shell-committed', content: 'private' });
    report(currentFrame, 'login-page');
    expect(mark).not.toHaveBeenCalled();
    report(currentFrame, 'protected-shell-committed');
    report(currentFrame, 'protected-shell-committed');
    report(currentFrame, 'composer-editable-dom');
    expect(mark.mock.calls).toEqual([
      ['main-window-protected-shell-committed'],
      ['main-window-composer-editable-dom'],
    ]);
  });

  it('does not turn a late interactive login into a cold-start measurement', () => {
    const mark = vi.fn();
    const report = createStartupReadinessReporter({
      isCurrentMainFrame: () => true,
      elapsedMs: () => 120_001,
      mark,
    });
    report({}, 'protected-shell-committed');
    expect(mark).not.toHaveBeenCalled();
  });

  it('ends the cold-start app path after the login page commits', () => {
    const mark = vi.fn();
    const report = createStartupReadinessReporter({
      isCurrentMainFrame: () => true,
      elapsedMs: () => 5_000,
      mark,
    });
    report({}, 'composer-editable-dom');
    report({}, 'login-page-committed');
    report({}, 'protected-shell-committed');
    report({}, 'composer-editable-dom');
    expect(mark.mock.calls).toEqual([['main-window-login-page-committed']]);
  });

  it('accepts renderer entry checkpoints only in their observed sequence', () => {
    // Test value: a stale or reordered IPC frame cannot manufacture the missing
    // stage that splits dynamic App loading from host bootstrap work.
    const mark = vi.fn();
    const report = createStartupReadinessReporter({ isCurrentMainFrame: () => true,
      elapsedMs: () => 4_000, mark });
    report({}, 'app-module-loaded');
    for (const stage of ['renderer-dispatch-evaluated', 'renderer-i18n-ready',
      'main-entry-module-evaluated', 'main-entry-pre-app-ready', 'app-module-loaded',
      'app-render-submitted'] as const) report({}, stage);
    expect(mark.mock.calls.map(([name]) => name)).toEqual([
      'main-window-renderer-dispatch-evaluated',
      'main-window-renderer-i18n-ready',
      'main-window-main-entry-module-evaluated',
      'main-window-main-entry-pre-app-ready',
      'main-window-app-module-loaded',
      'main-window-app-render-submitted',
    ]);
  });
});

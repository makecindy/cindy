export default {
  name: 'scheduler-busy-history',
  entry: './fixture.tsx',
  viewport: { width: 780, height: 620 },
  real: 'RunHistoryPane, RunHistoryCard, translations and the Run now button',
  notCovered: 'In-memory run and click receipt; no real scheduler, model, notifications or user data.',
  stubs: {
    'src/renderer/contexts/AuthContext': { partial: 'export const useOptionalDataOwnerGeneration = () => 0; export const useOptionalAuthUser = () => null;' },
    'src/renderer/hooks/useCCSessions': { partial: 'export const useCCSessions = () => ({ sessions: [] });' },
    'src/renderer/features/scheduler/hooks/useSessionReferences': 'export const useSessionReferences = () => new Map();',
    'src/renderer/features/scheduler/hooks/useRuns': 'export const useRuns = id => ({ runs: window.__busyHistoryRuns, runsScheduleId: id, hasLoaded: true, error: null });',
    'src/renderer/lib/sessionAttentionStore': { partial: 'export const clearSessionAttentionMany = () => {};' },
    'src/renderer/lib/sessionService': { partial: 'export const resolveReferences = async () => [];' },
    'src/renderer/lib/errorDiagnosisPrompt': { partial: 'export const buildErrorDiagnosisPrompt = () => ""; export const prefillErrorDiagnosisDraft = () => {};' },
  },
  cases: {
    default: { about: '一次性自动化撞忙未发送后，历史说明原因并保留立即运行入口' },
  },
  async ready(page) {
    await page.locator('h2').first().waitFor();
  },
  async check(page, ui) {
    const action = await ui.t('scheduler.button.runNow');
    await page.getByText(await ui.t('scheduler.runs.sessionBusyRecovery', { action }), { exact: true }).waitFor();
    await page.getByRole('button', { name: action, exact: true }).click();
    const clicks = await page.evaluate(() => window.__busyHistoryClicks);
    if (clicks !== 1) throw new Error(`Expected one isolated Run now action, received ${clicks}`);
  },
};

export const STARTUP_SCOPE = 'offscreen-electron-companion-fixture';

export function validateStartupSample(sample) {
  if (sample?.scope !== STARTUP_SCOPE || sample?.windowHidden !== true || sample?.offscreen !== true ||
      sample?.interactive !== true || sample?.networkBlockedRequests !== 0 ||
      !Number.isFinite(sample.processCreatedAtEpochMs) ||
      !Number.isFinite(sample.promptInteractiveAtEpochMs) ||
      sample.promptInteractiveAtEpochMs <= sample.processCreatedAtEpochMs) return false;
  return ['launchToWindowMs', 'navigationToFixtureReadyMs', 'routeToPromptMs', 'processToPromptMs']
    .every(key => Number.isFinite(sample.metrics?.[key]) && sample.metrics[key] >= 0);
}

export function summarizeStartup(samples) {
  if (!Array.isArray(samples) || !samples.length || !samples.every(validateStartupSample)) {
    throw new Error('Startup samples are missing or ineligible');
  }
  const metrics = {};
  for (const key of ['launchToWindowMs', 'navigationToFixtureReadyMs', 'routeToPromptMs', 'processToPromptMs']) {
    const values = samples.map(sample => sample.metrics[key]).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    metrics[key] = {
      unit: 'ms', count: values.length,
      median: values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2,
      min: values[0], max: values.at(-1),
    };
  }
  return { schemaVersion: 1, scope: STARTUP_SCOPE, samples: samples.length, metrics };
}

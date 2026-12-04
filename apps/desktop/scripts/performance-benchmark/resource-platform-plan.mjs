/** Read-only batch partition, so unsupported diagnostics do not abort unrelated resource jobs. */
import { resourceCapability } from '../../../../packages/maker-core/scripts/performance/resource-platform-capabilities.mjs';
const [platform = process.platform, ...extra] = process.argv.slice(2);
if (extra.length || !['win32', 'linux', 'darwin'].includes(platform)) throw Error('Expected win32|linux|darwin');
const scenarios = ['process-counters', 'engine-resource-concurrency', 'pi-session-concurrency', 'full-desktop-startup',
  'idle-run', 'resource-stability', 'h5', 'desktop-worker', 'worker-readiness', 'h1-login-idle', 'h6-physical-readiness'];
const jobs = scenarios.map(scenario => ({ scenario, platform, ...resourceCapability(scenario, platform) }));
console.log(JSON.stringify({ schema: 'cindy-resource-platform-plan-v1', sampleClass: 'plan-only',
  runnable: jobs.filter(job => job.supported), unsupported: jobs.filter(job => !job.supported),
  note: 'runnable still requires matching binaries/GUI/dependencies and device validation; no execution performed' }, null, 2));

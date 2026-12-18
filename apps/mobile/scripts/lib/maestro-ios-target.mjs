import { spawnSync } from 'node:child_process';
import { bootedSimulatorLinesForTarget } from './sim-whoami.mjs';

export function pinnedIosPlatform(platform) {
  if (platform !== 'auto' && platform !== 'ios') throw new Error('--udid requires iOS');
  return 'ios';
}

export function checkBootedTarget(udid) {
  const result = spawnSync('xcrun', ['simctl', 'list', 'devices', 'booted'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('Unable to verify iOS simulator ' + udid);
  const matches = bootedSimulatorLinesForTarget(result.stdout.split(/\r?\n/), udid);
  if (matches.length !== 1) throw new Error('Expected one booted iOS simulator with UDID ' + udid);
  return matches[0].trim();
}

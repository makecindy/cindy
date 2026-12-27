import { setFlagsFromString } from 'node:v8';
import type { CommandLine } from 'electron';

export function enableBaselineCodeFlushing(
  commandLine: Pick<CommandLine, 'hasSwitch' | 'getSwitchValue'>,
  arch: string = process.arch,
): boolean {
  const launchConfiguresV8 = commandLine.hasSwitch('js-flags')
    || ['enable-features', 'disable-features'].some((name) => /\bV8/.test(commandLine.getSwitchValue(name)));
  if (arch !== 'arm64' || launchConfiguresV8) return false;
  setFlagsFromString('--flush-baseline-code');
  return true;
}

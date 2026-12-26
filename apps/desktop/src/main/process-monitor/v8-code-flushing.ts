import { setFlagsFromString } from 'node:v8';

export function enableBaselineCodeFlushing(
  arch: string = process.arch,
  setFlags: (flags: string) => void = setFlagsFromString,
): boolean {
  if (arch !== 'arm64') return false;
  setFlags('--flush-baseline-code');
  return true;
}

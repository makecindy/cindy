import { setFlagsFromString } from 'node:v8';

const JS_FLAGS_SWITCH = /^(?:--?|\/)js-flags=/i;
const CODE_FLUSHING_FLAG =
  /^--?(?:no[-_]?)?(?:flush[-_](?:bytecode|baseline[-_]code|code[-_]based[-_]on[-_](?:time|tab[-_]visibility))|stress[-_]flush[-_]code)(?:=|$)/;

function launchConfiguresCodeFlushing(argv: readonly string[]): boolean {
  const terminator = argv.indexOf('--');
  return (terminator < 0 ? argv : argv.slice(0, terminator))
    .filter((arg) => JS_FLAGS_SWITCH.test(arg))
    .flatMap((arg) => arg.slice(arg.indexOf('=') + 1).split(/\s+/))
    .some((flag) => CODE_FLUSHING_FLAG.test(flag));
}

export function enableBaselineCodeFlushing(
  arch: string = process.arch,
  argv: readonly string[] = process.argv,
  setFlags: (flags: string) => void = setFlagsFromString,
): boolean {
  if (arch !== 'arm64' || launchConfiguresCodeFlushing(argv)) return false;
  setFlags('--flush-baseline-code');
  return true;
}

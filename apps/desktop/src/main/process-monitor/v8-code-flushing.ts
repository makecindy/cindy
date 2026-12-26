import { setFlagsFromString } from 'node:v8';

const JS_FLAGS_SWITCH = /^(?:--?|\/)js-flags=/i;
const CODE_FLUSHING_FLAG =
  /^--?(?:no[-_]?)?(?:flush[-_](?:bytecode|baseline[-_]code|code[-_]based[-_]on[-_](?:time|tab[-_]visibility))|stress[-_]flush[-_]code|jit[-_]fuzzing)(?:=|$)/;

function launchConfiguresCodeFlushing(argv: readonly string[]): boolean {
  const args = argv.map((arg) => arg.trim());
  const terminator = args.indexOf('--');
  return (terminator < 0 ? args : args.slice(0, terminator))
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

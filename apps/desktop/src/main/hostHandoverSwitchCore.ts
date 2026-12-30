import { join } from 'node:path';

import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';

export type PackagedHandover = 'off' | 'on' | 'stop';

const ARGUMENT = '--handover-to-host';

function readChoice(file: string): boolean | undefined {
  try {
    const saved = readAtomicFileSync(file, { repair: false });
    return saved === null ? undefined : JSON.parse(saved)?.enabled === true;
  } catch {
    return false;
  }
}

function takeArgument(argv: string[]): boolean {
  let taken = false;
  for (let index = argv.length - 1; index >= 0; index -= 1) {
    if (argv[index] !== ARGUMENT) continue;
    argv.splice(index, 1);
    taken = true;
  }
  return taken;
}

export function createHandoverSwitch(input: {
  packaged: PackagedHandover | null;
  appData: string;
  region: string;
  argv: string[];
}) {
  const { packaged } = input;
  const file = join(input.appData, `.cindy-handover-switch-${input.region}.json`);
  const requested = packaged !== null && takeArgument(input.argv);
  let withdrawn = false;
  const open = () => packaged !== null && !withdrawn &&
    (requested || (packaged !== 'stop' && (readChoice(file) ?? packaged === 'on')));
  return {
    open,
    offered: packaged === 'off' || packaged === 'on',
    withdrawn: () => withdrawn,
    choose(enabled: boolean) {
      atomicWriteFileSync(file, `${JSON.stringify({ enabled })}\n`);
      withdrawn = !enabled;
    },
  };
}

export type HandoverSwitch = ReturnType<typeof createHandoverSwitch>;

let launch: HandoverSwitch | undefined;

export function installHandoverSwitch(input: Parameters<typeof createHandoverSwitch>[0]): HandoverSwitch {
  launch = createHandoverSwitch(input);
  return launch;
}

export function installedHandoverSwitch(): HandoverSwitch | undefined {
  return launch;
}

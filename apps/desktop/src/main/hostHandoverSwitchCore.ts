import { join } from 'node:path';

import { atomicWriteFileSync, readAtomicFileSync } from './utils/atomicWriteFile.js';

export type PackagedHandover = 'off' | 'on' | 'stop';

export const HANDOVER_SWITCH_REQUIRES_BETA = true;

const ARGUMENT = '--handover-to-host';

export function isMacOutsideApplicationsFolder(input: {
  platform: NodeJS.Platform;
  packaged: boolean;
  isolated?: boolean;
  inApplicationsFolder?: () => boolean;
}): boolean {
  if (input.platform !== 'darwin' || !input.packaged || input.isolated) return false;
  if (typeof input.inApplicationsFolder !== 'function') return false;
  try {
    return !input.inApplicationsFolder();
  } catch {
    return false;
  }
}

function readSaved(file: string): { enabled?: boolean; failed: boolean } {
  try {
    const text = readAtomicFileSync(file, { repair: false });
    if (text === null) return { failed: false };
    const saved = JSON.parse(text);
    return { enabled: saved?.enabled === true, failed: saved?.failed === true };
  } catch {
    return { enabled: false, failed: false };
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
  started: () => boolean;
  outsideApplications?: () => boolean;
  beta?: () => boolean;
}) {
  const { packaged } = input;
  const file = join(input.appData, `.cindy-handover-switch-${input.region}.json`);
  const requested = packaged !== null && takeArgument(input.argv);
  let withdrawn = false;
  const save = (state: { enabled: boolean; failed?: true }) => atomicWriteFileSync(file, `${JSON.stringify(state)}\n`);
  let betaResult: boolean | undefined;
  const beta = (): boolean => {
    if (betaResult === undefined) {
      try { betaResult = input.beta ? input.beta() : true; } catch { betaResult = false; }
    }
    return betaResult;
  };
  const defaultOpen = () => packaged === 'on' && (!HANDOVER_SWITCH_REQUIRES_BETA || beta());
  const open = () => packaged !== null && !withdrawn &&
    (requested || (packaged !== 'stop' && (readSaved(file).enabled ?? defaultOpen())));
  return {
    open,
    offered: packaged === 'off' || packaged === 'on',
    beta,
    chosen: () => readSaved(file).enabled === true,
    started: () => input.started(),
    outsideApplications: () => input.outsideApplications?.() === true,
    withdrawn: () => withdrawn,
    failed: () => readSaved(file).failed,
    choose(enabled: boolean) {
      if (!enabled && input.started()) throw new Error('this computer has already begun switching');
      save({ enabled });
      withdrawn = !enabled;
    },
    abandon(): 'refused' | 'off' | 'unsaved' {
      if (packaged === null || input.started()) return 'refused';
      if (withdrawn) return 'off';
      withdrawn = true;
      try {
        save({ enabled: false, failed: true });
        return 'off';
      } catch {
        return 'unsaved';
      }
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

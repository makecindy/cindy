import { join } from 'node:path';
import { isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import {
  isProfileLockFreeSync,
  readEndpointFileSafe,
  requestControlledHostStop,
} from '../../../desktop/src/main/hostAttachConsistencyCore.js';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { readManagedReceipt } from '../../../desktop/src/main/profileHandoverLauncher.js';
import {
  parseReplacementStop,
  REPLACEMENT_STOP_EXIT_CODES,
  stopHostForReplacement,
  type ReplacementStopPorts,
} from '../agent/hostReplacementStopCore.js';
import { createDesktopScanner } from '../agent/profile-coexistence.js';
import { controlRequest } from '../control.mjs';
import { resolveHostAppDataDir, resolveHostRegion } from '../profile-path.mjs';

const REPLY_TIMEOUT_MS = 40_000;
const STOP_TIMEOUT_MS = 120_000;

export function replacementStopPorts(profile: string): ReplacementStopPorts {
  return {
    profileUsesHost: () => isHostProfileAdopted(profile),
    lockFree: () => isProfileLockFreeSync(profile),
    readEndpoint: () => readEndpointFileSafe(profile),
    tasksRunning: async endpoint => (await controlRequest(profile, endpoint, '/api/relaunch/blocking-activity', {})).busy !== false,
    otherDesktopRunning: async () => (await createDesktopScanner(profile, undefined, undefined,
      { requireAdmissionClient: true, readOnly: true })()).length > 0,
    stop: (endpoint, { intent, mode }) => requestControlledHostStop(profile, endpoint, {
      uninstall: intent === 'uninstall', whenIdle: true, unlessBusy: mode === 'stop-if-idle',
      requestTimeoutMs: REPLY_TIMEOUT_MS, timeoutMs: STOP_TIMEOUT_MS,
    }),
    cleanExitRecorded() {
      try { return typeof readManagedReceipt(join(profile, 'handover-reboot.sqlite'), true).reboot?.clean === 'string'; }
      catch { return false; }
    },
  };
}

export async function runReplacementStopCommand(args: readonly string[]): Promise<number | null> {
  const request = parseReplacementStop(args);
  if (!request) return null;
  if (process.platform !== 'win32') throw new Error('stop --for is only available on Windows');
  const profile = linuxCutoverPaths(resolveHostAppDataDir(), resolveHostRegion()).source;
  const outcome = await stopHostForReplacement(request, replacementStopPorts(profile));
  console.log(outcome);
  return REPLACEMENT_STOP_EXIT_CODES[outcome];
}

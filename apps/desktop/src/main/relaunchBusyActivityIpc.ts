import { ipcMain } from 'electron';

import { summarizeRelaunchActivity, type RelaunchTurnFacts } from '../shared/relaunchActivitySummary.js';
import { createLogger } from './logger.js';
import {
  evaluateRelaunchActivityStatus,
  evaluateRelaunchBusyActivity,
  type RelaunchActivityStatus,
  type RelaunchBusyActivity,
  type RelaunchBusyActivitySources,
} from './relaunchBusyActivity.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';

export type { RelaunchActivityStatus };

export const RELAUNCH_BLOCKING_ACTIVITY_CHANNEL = 'update-relaunch:blocking-activity';
export const RELAUNCH_BLOCKING_SUMMARY_CHANNEL = 'update-relaunch:blocking-summary';

const log = createLogger('relaunch-activity');
let currentSources: (() => RelaunchBusyActivitySources) | undefined;
let currentDescribeTurns: (() => Promise<RelaunchTurnFacts | null>) | undefined;
let currentListInTurnSessionIds: (() => readonly string[]) | undefined;

export interface RelaunchActivityClientDelegate {
  readonly readBlockingActivity: () => Promise<RelaunchBusyActivity>;
  readonly readActivityStatus: () => Promise<RelaunchActivityStatus>;
  readonly readBackgroundActivity: () => Promise<RelaunchBusyActivity>;
}

let clientDelegate: RelaunchActivityClientDelegate | null = null;

export function setRelaunchActivityClientDelegate(delegate: RelaunchActivityClientDelegate | null): void {
  clientDelegate = delegate;
}

export async function readRelaunchBlockingActivity(): Promise<RelaunchBusyActivity> {
  if (clientDelegate) return clientDelegate.readBlockingActivity();
  return currentSources
    ? evaluateRelaunchBusyActivity(currentSources())
    : { busy: true, reasons: ['not-ready'] };
}

export async function readRelaunchActivityStatus(): Promise<RelaunchActivityStatus> {
  if (clientDelegate) return clientDelegate.readActivityStatus();
  if (!currentSources) return { busy: true };
  return evaluateRelaunchActivityStatus(currentSources(), currentListInTurnSessionIds);
}

export async function readRelaunchBackgroundActivity(): Promise<RelaunchBusyActivity> {
  if (clientDelegate) return clientDelegate.readBackgroundActivity();
  if (!currentSources) return { busy: true, reasons: ['not-ready'] };
  const sources = currentSources();
  return evaluateRelaunchBusyActivity({
    ...sources,
    anySessionInTurn: () => false,
    anySchedulerRunRunning: sources.anyNonResumableSchedulerRunRunning ?? sources.anySchedulerRunRunning,
  });
}

function isSilentBusyProbe(payload: unknown): boolean {
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return (payload as { silent?: unknown }).silent === true;
}

async function readTurnFacts(reasons: readonly string[]): Promise<RelaunchTurnFacts | null> {
  if (!reasons.includes('session-in-turn') || !currentDescribeTurns) return null;
  try {
    return await currentDescribeTurns();
  } catch {
    return null;
  }
}

export function registerRelaunchBusyActivityIpc(
  resolveSources: () => RelaunchBusyActivitySources,
  options?: {
    describeTurns?: () => Promise<RelaunchTurnFacts | null>;
    listInTurnSessionIds?: () => readonly string[];
    readPiActivityForBanner?: () => Promise<boolean>;
  },
): void {
  currentSources = resolveSources;
  currentDescribeTurns = options?.describeTurns;
  currentListInTurnSessionIds = options?.listInTurnSessionIds;
  ipcMain.removeHandler(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL);
  ipcMain.handle(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL, async (event, payload) => {
    assertTrustedAppRendererEvent(event);
    const silent = isSilentBusyProbe(payload);
    if (silent && options?.readPiActivityForBanner) {
      try {
        if (await options.readPiActivityForBanner()) return true;
      } catch {
        return true;
      }
      return (await evaluateRelaunchBusyActivity({
        ...resolveSources(),
        anyPiSubagentRunning: () => false,
      })).busy;
    }
    const result = await evaluateRelaunchBusyActivity(resolveSources());
    if (result.busy && !silent) {
      log.info('manual relaunch has live activity', { reasons: result.reasons });
    }
    return result.busy;
  });

  ipcMain.removeHandler(RELAUNCH_BLOCKING_SUMMARY_CHANNEL);
  ipcMain.handle(RELAUNCH_BLOCKING_SUMMARY_CHANNEL, async (event) => {
    assertTrustedAppRendererEvent(event);
    const sources = resolveSources();
    const result = await evaluateRelaunchBusyActivity(sources);
    const reasons = [...result.reasons];
    if (
      sources.anyNonResumableSchedulerRunRunning
      && reasons.includes('session-in-turn')
      && !reasons.includes('scheduler-run-running')
      && !reasons.includes('scheduler-run-probe-failed')
    ) {
      try {
        if (await sources.anyNonResumableSchedulerRunRunning()) {
          reasons.push('scheduler-run-running');
        }
      } catch {
        reasons.push('scheduler-run-probe-failed');
      }
    }
    if (result.busy) {
      log.info('manual relaunch has live activity', { reasons });
    }
    const summary = summarizeRelaunchActivity(reasons, await readTurnFacts(reasons));
    return {
      busy: result.busy,
      categories: summary.categories,
      companionNames: summary.companionNames,
    };
  });
}

/**
 * Host-side relaunch busy activity service for client mode.
 *
 * Reuses Desktop's zero-Electron core evaluators (`relaunchBusyActivity.ts`,
 * `relaunchTurnFacts.ts`, `relaunchActivitySummary.ts`) directly so client-mode
 * windows get the exact same busy-probe, category summary, and race-recheck
 * semantics without duplicating any classification logic.
 */
import {
  evaluateRelaunchActivityStatus,
  evaluateRelaunchBusyActivity,
  type RelaunchActivityStatus,
  type RelaunchBusyActivitySources,
} from '../../desktop/src/main/relaunchBusyActivity.js';
import {
  summarizeRelaunchActivity,
  type RelaunchActivityCategory,
  type RelaunchTurnFacts,
} from '../../desktop/src/shared/relaunchActivitySummary.js';

export interface HostRelaunchActivityDeps {
  readonly resolveSources: () => RelaunchBusyActivitySources;
  readonly listInTurnSessionIds: () => readonly string[];
  readonly describeTurns?: () => Promise<RelaunchTurnFacts | null>;
  readonly readPiActivityForBanner?: () => Promise<boolean>;
  readonly logInfo?: (message: string, fields: { reasons: string[] }) => void;
}

export interface HostRelaunchBlockingSummary {
  busy: boolean;
  categories: RelaunchActivityCategory[];
  companionNames: string[];
}

export function createHostRelaunchActivity(deps: HostRelaunchActivityDeps) {
  async function readTurnFacts(reasons: readonly string[]): Promise<RelaunchTurnFacts | null> {
    if (!reasons.includes('session-in-turn') || !deps.describeTurns) return null;
    try {
      return await deps.describeTurns();
    } catch {
      return null;
    }
  }

  async function blockingActivity(options?: {
    silent?: boolean;
    excludeTurns?: boolean;
  }): Promise<{ busy: boolean }> {
    const silent = options?.silent === true;
    const excludeTurns = options?.excludeTurns === true;

    if (excludeTurns) {
      const result = await evaluateRelaunchBusyActivity({
        ...deps.resolveSources(),
        anySessionInTurn: () => false,
      });
      return { busy: result.busy };
    }

    if (silent && deps.readPiActivityForBanner) {
      try {
        if (await deps.readPiActivityForBanner()) return { busy: true };
      } catch {
        return { busy: true };
      }
      const result = await evaluateRelaunchBusyActivity({
        ...deps.resolveSources(),
        anyPiSubagentRunning: () => false,
      });
      return { busy: result.busy };
    }

    const result = await evaluateRelaunchBusyActivity(deps.resolveSources());
    if (result.busy && !silent) {
      deps.logInfo?.('manual relaunch has live activity', { reasons: result.reasons });
    }
    return { busy: result.busy };
  }

  async function blockingSummary(): Promise<HostRelaunchBlockingSummary> {
    const result = await evaluateRelaunchBusyActivity(deps.resolveSources());
    if (result.busy) {
      deps.logInfo?.('manual relaunch has live activity', { reasons: result.reasons });
    }
    const summary = summarizeRelaunchActivity(result.reasons, await readTurnFacts(result.reasons));
    return {
      busy: result.busy,
      categories: summary.categories,
      companionNames: summary.companionNames,
    };
  }

  async function status(): Promise<RelaunchActivityStatus> {
    return evaluateRelaunchActivityStatus(deps.resolveSources(), deps.listInTurnSessionIds);
  }

  return {
    blockingActivity,
    blockingSummary,
    status,
  };
}

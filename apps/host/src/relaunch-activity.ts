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
  readonly hasSharedExecution: () => boolean;
  readonly resolveSources: () => RelaunchBusyActivitySources;
  readonly listInTurnSessionIds: () => readonly string[];
  readonly describeTurns?: () => Promise<RelaunchTurnFacts | null>;
  readonly readPiActivityForBanner?: () => Promise<boolean>;
  readonly logInfo?: (message: string, fields: { reasons: string[] }) => void;
}

export interface HostWithoutAgentGraphState {
  readonly startupSettled: boolean;
  readonly shuttingDown: boolean;
  readonly hasAgentGraph: boolean;
  readonly ensureRuntimeInFlight: boolean;
  readonly guestAdoptionBusy: boolean;
  readonly localRuntimePending: boolean;
  readonly boundaryPending: boolean;
  readonly accountSwitchBusy: boolean;
  readonly loginCommitSealed: boolean;
  readonly invalidating: boolean;
  readonly logoutInFlight: boolean;
  readonly authRefreshInFlight: boolean;
  readonly startupRetryInFlight: boolean;
  readonly deletionBusy?: boolean;
}

export function isSettledWithoutAgentGraph(state: HostWithoutAgentGraphState): boolean {
  return !state.hasAgentGraph
    && state.startupSettled
    && !state.shuttingDown
    && !state.ensureRuntimeInFlight
    && !state.guestAdoptionBusy
    && !state.localRuntimePending
    && !state.boundaryPending
    && !state.accountSwitchBusy
    && !state.loginCommitSealed
    && !state.invalidating
    && !state.logoutInFlight
    && !state.authRefreshInFlight
    && !state.startupRetryInFlight
    && state.deletionBusy !== true;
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

    if (!silent && deps.hasSharedExecution()) return { busy: true };
    const result = await evaluateRelaunchBusyActivity(deps.resolveSources());
    if (result.busy && !silent) {
      deps.logInfo?.('manual relaunch has live activity', { reasons: result.reasons });
    }
    return { busy: result.busy || (!silent && deps.hasSharedExecution()) };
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

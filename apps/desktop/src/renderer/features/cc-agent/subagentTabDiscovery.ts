import type { SubagentRunsListResponse } from '@cindy/maker-shared/subagent-workspace';

export const REMOTE_SUBAGENT_DISCOVERY_POLL_MS = 5_000;

export const REMOTE_SUBAGENT_PRESENCE_POLL_MS = 20_000;

export const REMOTE_SUBAGENT_PUSH_FALLBACK_POLL_MS = 60_000;

export interface SubagentTabDiscoveryOptions {
  readonly sessionId: string;
  readonly deviceId?: string | null;
  readonly listLocal: () => Promise<SubagentRunsListResponse>;
  readonly listRemote: (deviceId: string) => Promise<SubagentRunsListResponse>;
  readonly subscribeLocalChanges: (onChanged: () => void) => () => void;
  readonly subscribeRemoteChanges?: (onChanged: () => void) => () => void;
  readonly registerTab: () => Promise<void>;
  readonly onPresenceChange?: (present: boolean) => void;
  readonly isRequestOwnerCurrent: () => boolean;
  readonly pollMs?: number;
  readonly presencePollMs?: number;
  readonly pushFallbackPollMs?: number;
}

export function startSubagentTabDiscovery(options: SubagentTabDiscoveryOptions): () => void {
  const {
    sessionId,
    deviceId,
    listLocal,
    listRemote,
    subscribeLocalChanges,
    subscribeRemoteChanges,
    registerTab,
    isRequestOwnerCurrent,
    onPresenceChange,
    pollMs = REMOTE_SUBAGENT_DISCOVERY_POLL_MS,
    presencePollMs = REMOTE_SUBAGENT_PRESENCE_POLL_MS,
    pushFallbackPollMs = REMOTE_SUBAGENT_PUSH_FALLBACK_POLL_MS,
  } = options;
  const remote = typeof deviceId === 'string' && deviceId.length > 0;

  let disposed = false;
  let registered = false;
  let observedRuns: Map<string, boolean> | undefined;
  let remotePushDriven = false;
  let poll: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
  let unsubscribeRemote: (() => void) | null = null;

  const stopPolling = (): void => {
    if (poll === null) return;
    clearTimeout(poll);
    poll = null;
  };

  const discover = async (): Promise<void> => {
    if (disposed || !sessionId || (registered && !onPresenceChange)) return;
    const response = remote ? await listRemote(deviceId as string) : await listLocal();
    if (disposed || !isRequestOwnerCurrent()) return;
    if (remote && response.changePush === true && subscribeRemoteChanges && !unsubscribeRemote) {
      remotePushDriven = true;
      unsubscribeRemote = subscribeRemoteChanges(onChange);
      changeDuringRound = true;
    }
    const runs = response.supported ? response.runs : [];
    onPresenceChange?.(runs.length > 0);
    if (!response.supported) return;
    const previous = observedRuns;
    const shouldRegister = runs.some((run) =>
      (run.status === 'running' && !previous?.get(run.id)) ||
      (previous !== undefined && !previous.has(run.id)),
    );
    if (shouldRegister) await registerTab();
    observedRuns ??= new Map();
    for (const run of runs) observedRuns.set(run.id, run.status === 'running');
    if (!shouldRegister || disposed) return;
    registered = true;
    if (onPresenceChange) return;
    stopPolling();
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeRemote?.();
    unsubscribeRemote = null;
  };

  let roundInFlight = false;
  let changeDuringRound = false;
  const runDiscovery = (): void => {
    stopPolling();
    roundInFlight = true;
    void discover().catch(() => undefined).finally(() => {
      roundInFlight = false;
      if (disposed) return;
      if (registered && !onPresenceChange) return;
      if (changeDuringRound) {
        changeDuringRound = false;
        runDiscovery();
        return;
      }
      if (!remote) return;
      const historyFound = Boolean(observedRuns?.size);
      const delay = remotePushDriven ? pushFallbackPollMs : historyFound ? presencePollMs : pollMs;
      poll = setTimeout(runDiscovery, delay);
    });
  };

  function onChange(): void {
    if (disposed) return;
    if (roundInFlight) {
      changeDuringRound = true;
      return;
    }
    runDiscovery();
  }

  if (remote) {
    runDiscovery();
  } else {
    runDiscovery();
    unsubscribe = subscribeLocalChanges(onChange);
  }

  return () => {
    disposed = true;
    stopPolling();
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeRemote?.();
    unsubscribeRemote = null;
  };
}

import type { SubagentRunsListResponse } from '@cindy/maker-shared/subagent-workspace';
import { scheduleAfterNextPaint } from '@/lib/afterNextPaint';

import {
  createRemoteSubagentPoll,
  type RemoteSubagentPoll,
  type SubagentPollRound,
} from '@/features/right-sidebar/plugins/subagents/remoteSubagentPoll';

export const REMOTE_SUBAGENT_DISCOVERY_POLL_MS = 5_000;

export const REMOTE_SUBAGENT_PRESENCE_POLL_MS = 20_000;

export const REMOTE_SUBAGENT_PUSH_FALLBACK_POLL_MS = 60_000;

export interface SubagentTabDiscoveryOptions {
  readonly sessionId: string;
  readonly deviceId?: string | null;
  readonly listLocal: () => Promise<SubagentRunsListResponse>;
  readonly remotePoll?: RemoteSubagentPoll | null;
  readonly listRemote: (deviceId: string, scheduling?: { background: true }) => Promise<SubagentRunsListResponse>;
  readonly subscribeLocalChanges: (onChanged: () => void) => () => void;
  readonly subscribeRemoteChanges?: (onChanged: () => void) => () => void;
  readonly registerTab: () => Promise<void>;
  readonly onPresenceChange?: (present: boolean) => void;
  readonly isRequestOwnerCurrent: () => boolean;
  readonly pollMs?: number;
  readonly presencePollMs?: number;
  readonly pushFallbackPollMs?: number;
  readonly deferInitialDiscovery?: boolean;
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
  const poll = remote ? options.remotePoll ?? createRemoteSubagentPoll(deviceId) : null;
  let stopPolling: (() => void) | undefined;
  let unsubscribe: (() => void) | null = null;
  let unsubscribeRemote: (() => void) | null = null;

  const current = () => !disposed && Boolean(sessionId) && (!registered || Boolean(onPresenceChange))
    && isRequestOwnerCurrent();

  const discover = async (round?: SubagentPollRound): Promise<void> => {
    if (!current()) return;
    const response = remote
      ? round?.background ? await listRemote(deviceId, { background: true }) : await listRemote(deviceId)
      : await listLocal();
    if (!current() || (round && !round.current())) return;
    round?.succeeded('list');
    if (remote && response.changePush === true && subscribeRemoteChanges && !unsubscribeRemote) {
      remotePushDriven = true;
      unsubscribeRemote = subscribeRemoteChanges(onChange);
      onChange();
    }
    const runs = response.supported ? response.runs : [];
    onPresenceChange?.(runs.length > 0);
    if (!response.supported) {
      round?.report('list', { code: 'UNSUPPORTED_CAPABILITY' });
      return;
    }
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
    stopPolling?.();
    unsubscribe?.();
    unsubscribe = null;
    unsubscribeRemote?.();
    unsubscribeRemote = null;
  };

  let localBusy = false;
  let localPending = false;
  function onChange(): void {
    if (!current()) return;
    if (poll) return poll.request();
    if (localBusy) {
      localPending = true;
      return;
    }
    localBusy = true;
    void discover().catch(() => undefined).finally(() => {
      localBusy = false;
      if (localPending) {
        localPending = false;
        onChange();
      }
    });
  }

  let cancelDeferredInitial: (() => void) | null = null;
  if (poll) {
    stopPolling = poll.start({
      read: discover,
      current,
      interval: () => remotePushDriven ? pushFallbackPollMs : observedRuns?.size ? presencePollMs : pollMs,
    });
  } else {
    if (options.deferInitialDiscovery) {
      cancelDeferredInitial = scheduleAfterNextPaint(onChange);
    } else {
      onChange();
    }
    unsubscribe = subscribeLocalChanges(onChange);
  }

  return () => {
    disposed = true;
    cancelDeferredInitial?.();
    cancelDeferredInitial = null;
    stopPolling?.();
    if (!options.remotePoll) poll?.dispose();
    unsubscribe?.();
    unsubscribeRemote?.();
  };
}

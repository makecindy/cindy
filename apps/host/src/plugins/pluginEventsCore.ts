import type { AgentEvent, Session } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createGhostNativeRecoveryObserver, createGhostSessionNotifier, createGhostSessionTapWith }
  from '../../../desktop/src/main/cindy-brain/ghostTaskObserversCore.js';
import type { GhostOwnerScope } from '../../../desktop/src/main/cindy-brain/ghostOwnerScope.js';
import type { createRuntimePluginHost } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { GhostTaskEventIndex } from '../../../desktop/src/main/cindy-brain/taskEventIndex.js';
import { taskStateActivityChanged } from '../../../desktop/src/main/agent-island/sessionActivityChanges.js';
import { isProvisionalSession } from '../../../desktop/src/main/localDb/provisionalSessions.js';
import type { TaskChangeEvent } from '../../../desktop/src/main/localDb/taskEvents.js';
import type { Logger } from '../../../desktop/src/main/logger.js';
import { installInteractionLifecycleObserver } from '../../../desktop/src/main/maker-ipc/interactionRouter.js';
import { projectMcpAppHistory } from '../../../desktop/src/main/mcp-apps/history.js';
import type { Message } from '../../../desktop/src/renderer/lib/ccAgent.types.js';
import { AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL, type AgentIslandSessionActivity } from '../../../desktop/src/shared/agentIsland.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { createHostSessionActivityTracker, noteHostSessionActivity } from '../agent/session-status-activity.js';
import { MESSAGE_METADATA_REFRESH } from '../events.mjs';

export const HOST_PLUGIN_EVENTS_NOTES = {
  source: 'Every committed task, message and activity change on the Host already passes through the event hub, so one listener turns them into plugin events. Turn, activity and tool events come from the live session itself.',
  rules: 'Which plugins and tasks qualify, waking, buffering, pausing and dropping are decided by the same gateway, index and session tap the desktop uses.',
  activity: 'A signed-in Host already tracks task activity for its paired devices and publishes it. Without an account nothing does, so the plugin events keep their own tracker.',
  titles: 'A title that repeats what the user typed is announced to windows only: a plugin that subscribed to task events has no right to the message text.',
};

type TaskPlugins = Pick<ReturnType<typeof createRuntimePluginHost>, 'getGhostSubscriptionGateway' | 'isGhostEligibleSession'>;
type HubEvent = { type?: string; [key: string]: unknown };
const OBSERVED = new Set(['session_created', 'session_changed', 'message_created', 'plugin_push']);

export interface HostTurnFacts {
  isStaleTerminal(event: AgentEvent): boolean;
  hasPendingQueuedWork?(sessionId: string): boolean;
}

export function createHostPluginEvents(ports: {
  taskPlugins: TaskPlugins;
  ownerScope: GhostOwnerScope;
  ownerStamp(): DataOwnerPushStamp | undefined;
  plugins(): InstalledGhost[];
  tracksActivity: boolean;
  log: Pick<Logger, 'debug' | 'warn'>;
}) {
  const { ownerStamp, log } = ports;
  const gateway = ports.taskPlugins.getGhostSubscriptionGateway;
  const isEligible = ports.taskPlugins.isGhostEligibleSession;
  const index = new GhostTaskEventIndex();
  let indexedOwner: DataOwnerPushStamp | undefined;
  let activities = new Map<string, AgentIslandSessionActivity>();
  const isCurrentOwner = (stamp: unknown) => {
    const owner = ownerStamp();
    return !!owner && matchesHostIpcOwnerStamp(stamp, owner);
  };
  const notify = createGhostSessionNotifier({ ownerScope: ports.ownerScope, gateway, isEligible });

  function current(): { index: GhostTaskEventIndex; owner: DataOwnerPushStamp } | null {
    const owner = ownerStamp();
    if (!owner) return null;
    if (!indexedOwner || !matchesHostIpcOwnerStamp(indexedOwner, owner)) {
      index.replace(ports.plugins(), owner);
      indexedOwner = owner;
    }
    return { index, owner };
  }

  function publishChange(change: TaskChangeEvent): void {
    const target = current();
    const kind = change.kind === 'message' ? 'message' : 'state';
    if (target?.index.subscribedKinds().includes(kind)) target.index.publish(change, target.owner, gateway);
  }

  function noteSession(sessionId: string, patch: Record<string, unknown>, titleRepeatsInput: boolean): void {
    if (patch.status === 'archived') notify('archived', { sessionId });
    if (isProvisionalSession(sessionId)) return;
    if (typeof patch.title === 'string' && !titleRepeatsInput) notify('updated', { sessionId, changes: { title: patch.title } });
    if (patch.status !== undefined) publishChange({ kind: 'state', sessionId, state: { status: patch.status } });
  }

  function noteActivities(list: readonly AgentIslandSessionActivity[]): void {
    const changedAtMs = Date.now();
    const next = new Map(list.map(activity => [activity.sessionId, activity]));
    const previous = activities;
    activities = next;
    for (const sessionId of new Set([...previous.keys(), ...next.keys()])) {
      const activity = next.get(sessionId) ?? null;
      if (taskStateActivityChanged(previous.get(sessionId) ?? null, activity)) {
        publishChange({ kind: 'state', sessionId, state: { activity, changedAtMs } });
      }
    }
  }

  let hasPendingQueuedWork: HostTurnFacts['hasPendingQueuedWork'];
  const tracker = ports.tracksActivity ? createHostSessionActivityTracker({
    emit() {}, hasPendingQueuedWork: id => hasPendingQueuedWork?.(id) === true,
    onForegroundActivityChanged: () => noteActivities(tracker!.getSessionActivitySnapshots()),
  }) : null;

  const tapPorts: Parameters<typeof createGhostSessionTapWith>[0] = {
    gateway, isEligible, log,
    observeTool(sessionId, event) {
      const target = current();
      if (target?.index.wantsToolEvent(event.type)) target.index.publishTool(sessionId, event, target.owner, gateway);
    },
  };

  function observe(event: HubEvent): void {
    if (!(tracker || OBSERVED.has(event.type ?? '')) || !isCurrentOwner(event.ownerStamp ?? ownerStamp())) return;
    if (tracker) noteHostSessionActivity(tracker, event);
    if (event.type === 'plugin_push') {
      if (event.channel === 'ghosts:changed') indexedOwner = undefined;
      else if (event.channel === AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL) noteActivities(event.payload as AgentIslandSessionActivity[]);
      return;
    }
    const { sessionId } = event;
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (event.type === 'session_created') {
      notify('created', { sessionId, ...(typeof event.workdir === 'string' && { workdir: event.workdir }) });
    } else if (event.type === 'session_changed') {
      if (event.patch) noteSession(sessionId, event.patch as Record<string, unknown>, event.titleRepeatsInput === true);
    } else if (event.type === 'message_created' && (event as Record<symbol, unknown>)[MESSAGE_METADATA_REFRESH] !== true) {
      const message = event.message as Message;
      publishChange({ kind: 'message', sessionId,
        message: { ...message, content: projectMcpAppHistory(message.content, message.agentMeta?.mcpApp === true) } });
    }
  }

  let detach: (() => unknown) | undefined;
  let disposed = false;

  return {
    attach(subscribe: (listener: (event: HubEvent) => void) => () => unknown): void {
      if (!disposed) detach ??= subscribe(observe);
    },
    sessionCreated: (input: { sessionId: string; workdir?: string }) => notify('created', input),
    observeSession(session: Session, turns: HostTurnFacts): () => void {
      hasPendingQueuedWork = turns.hasPendingQueuedWork;
      const tap = createGhostSessionTapWith(tapPorts, session.id, session.agentKind);
      const off = session.onEvent(event => { if (!turns.isStaleTerminal(event)) tap.handleEvent(event); });
      installInteractionLifecycleObserver(session, tap.interactionObserver);
      return () => {
        off();
        installInteractionLifecycleObserver(session, null);
        tap.dispose();
      };
    },
    nativeRecoveryObserver: createGhostNativeRecoveryObserver({
      index: () => current()?.index ?? null, ownerStamp, isCurrent: isCurrentOwner, gateway, log,
    }),
    dispose(): void {
      disposed = true;
      detach?.();
      tracker?.dispose();
    },
  };
}

export type HostPluginEvents = ReturnType<typeof createHostPluginEvents>;

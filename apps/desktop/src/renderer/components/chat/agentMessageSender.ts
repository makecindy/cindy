/**
 * Where an agent's message leads and whose files it talks about.
 *
 * - Open: the sender row's open icon goes to the sender. A Worker of the Lead showing the message
 *   is selected in the collaboration panel; anything else opens the sender's task (on its own
 *   device when the host stamped `device::task`). No sender task → no icon.
 * - Files: paths in the report are the sender's. They resolve on the sender's device against the
 *   sender's working directory, never against the receiving task's same-named local paths. When
 *   the sender's directory is not known yet, relative paths stay unresolved.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { MessageSender } from '@cindy/maker-shared/message-sender';

import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { useSessionNavigationMode } from '@/features/cc-agent/embeddedSessionNavigation';
import {
  getWorkerProjectionSnapshot,
  subscribeWorkerProjection,
  type WorkerInfo,
} from '@/features/cc-agent/hooks/workerProjectionStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { revealOrcaWorkersTab } from '@/features/right-sidebar/plugins/orca-workers/actions';
import { buildSessionDeepLink, buildSessionMessageDeepLink } from '@/lib/deepLink';
import { LOCAL_FILE_ORIGIN, originDeviceId, type SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { sessionsStore } from '@/lib/sessionsStore';
import { toast } from '@/lib/toast';
import type { AgentMessageOpenAction } from './AgentMessage';
import { useChatSessionFile, type ChatSessionFileContextValue } from './ChatSessionFileContext';
import { useSessionLinkTarget } from './SessionLinkChip';

interface SenderTarget {
  sessionId: string;
  deviceId?: string;
  messageClientId?: string;
}

const UNATTRIBUTED_REPORT_FILES: ChatSessionFileContextValue = {
  sessionId: undefined,
  workingDir: '',
  origin: LOCAL_FILE_ORIGIN,
  localConfirmed: false,
};

function senderTarget(sender: MessageSender): SenderTarget | null {
  if (sender.kind === 'workers' || !sender.sessionId) return null;
  return {
    sessionId: sender.sessionId,
    ...(sender.deviceId ? { deviceId: sender.deviceId } : {}),
    ...(sender.messageClientId ? { messageClientId: sender.messageClientId } : {}),
  };
}

/** The Lead's Worker this sender is: its local task, or the real task on its execution device. */
export function findSenderWorker(workers: readonly WorkerInfo[], target: SenderTarget | null): WorkerInfo | undefined {
  if (!target) return undefined;
  return workers.find((worker) =>
    target.deviceId
      ? worker.executionDevice?.deviceId === target.deviceId && worker.executionDevice.remoteSessionId === target.sessionId
      : worker.sessionId === target.sessionId || worker.executionDevice?.remoteSessionId === target.sessionId,
  );
}

/**
 * The file context an agent's message body renders in. Pure: callers pass what the host knows
 * about the sender's directory (`senderWorkingDir`, null when unknown).
 */
export function agentSenderFileContext(
  host: ChatSessionFileContextValue,
  target: SenderTarget | null,
  senderWorkingDir: string | null,
  viewerDeviceId?: string | null,
): ChatSessionFileContextValue {
  if (!target) return UNATTRIBUTED_REPORT_FILES;
  if (!target.deviceId && host.origin.kind === 'local' && !host.localConfirmed) return UNATTRIBUTED_REPORT_FILES;
  if (!target.deviceId && host.origin.kind === 'ssh' && !senderWorkingDir) return UNATTRIBUTED_REPORT_FILES;
  const elsewhere = target.deviceId && target.deviceId !== viewerDeviceId && target.deviceId !== 'local';
  if (target.deviceId && target.deviceId !== originDeviceId(host.origin)) {
    const origin: SessionFileOrigin = elsewhere
      ? { kind: 'device', deviceId: target.deviceId }
      : { kind: 'local' };
    return { sessionId: target.sessionId, workingDir: senderWorkingDir ?? '', origin, localConfirmed: false };
  }
  return {
    sessionId: target.sessionId,
    workingDir: senderWorkingDir ?? '',
    origin: host.origin,
    localConfirmed: Boolean(host.localConfirmed && senderWorkingDir),
  };
}

function useSenderWorkers(hostSessionId: string | undefined): readonly WorkerInfo[] {
  return useSyncExternalStore(
    (listener) => subscribeWorkerProjection(hostSessionId, listener),
    () => getWorkerProjectionSnapshot(hostSessionId).workers,
  );
}

/** The sender task's directory as this device knows it; null when it is not known (yet). */
function useSenderWorkingDir(target: SenderTarget | null, hostDeviceId: string | undefined, worker: WorkerInfo | undefined): string | null {
  const localDir = useSyncExternalStore(
    (onChange) => sessionsStore.subscribe(onChange),
    () => (target && !target.deviceId && !hostDeviceId ? sessionsStore.findById(target.sessionId)?.workingDir ?? null : null),
  );
  const remoteDeviceId = target?.deviceId ?? hostDeviceId;
  const remoteDir = useSyncExternalStore(
    (onChange) => remoteProjectsStore.subscribe(onChange),
    () => (target && remoteDeviceId
      ? remoteProjectsStore.getDeviceSessions(remoteDeviceId).find((session) => session.id === target.sessionId)?.workingDir ?? null
      : null),
  );
  if (target?.deviceId) return worker?.executionDevice?.workingDir ?? remoteDir ?? null;
  return (hostDeviceId ? remoteDir : localDir) || null;
}

export function useAgentSenderContext(sender: MessageSender, hostSessionId: string | undefined): {
  open?: AgentMessageOpenAction;
  fileContext: ChatSessionFileContextValue;
} {
  const { t } = useTranslation();
  const navigationMode = useSessionNavigationMode();
  const viewerDeviceId = useOptionalAuthDeviceId();
  const host = useChatSessionFile();
  const target = useMemo(() => senderTarget(sender), [sender]);
  // Only a Worker's message can point into the Lead's collaboration panel.
  const workers = useSenderWorkers(sender.kind === 'worker' ? hostSessionId : undefined);
  const worker = sender.kind === 'worker' ? findSenderWorker(workers, target) : undefined;
  const hostDeviceId = getStickySessionDeviceId(hostSessionId) ?? originDeviceId(host.origin);
  // A Worker on another computer reports through a local proxy task with no directory: its files are
  // on the execution device, in the real task there.
  const execution = worker?.executionDevice;
  const fileTarget = useMemo(
    () => (execution ? { sessionId: execution.remoteSessionId, deviceId: execution.deviceId } : target),
    [execution, target],
  );
  const senderWorkingDir = useSenderWorkingDir(fileTarget, hostDeviceId, worker);
  const { openTarget } = useSessionLinkTarget(
    target
      ? target.messageClientId
        ? buildSessionMessageDeepLink(target.sessionId, target.messageClientId, { deviceId: target.deviceId })
        : buildSessionDeepLink(target.sessionId, { deviceId: target.deviceId })
      : '',
  );
  const fileContext = useMemo(
    () => agentSenderFileContext(host, fileTarget, senderWorkingDir, viewerDeviceId),
    [host, fileTarget, senderWorkingDir, viewerDeviceId],
  );

  let open: AgentMessageOpenAction | undefined;
  if (target && navigationMode !== 'sidebar-embedded') {
    if (worker && hostSessionId) {
      open = {
        label: t('chat.userMessage.agentSender.openWorker'),
        onOpen: () => {
          const workerJumpSessionId = execution?.remoteSessionId ?? worker.sessionId;
          const revealOpts = target.messageClientId
            ? {
                focusWorkerSessionId: worker.sessionId,
                searchJump: {
                  kind: 'conversation-search' as const,
                  sessionId: workerJumpSessionId,
                  messageId: target.messageClientId,
                  messageIdKind: 'clientId' as const,
                  messageClientId: target.messageClientId,
                },
              }
            : { focusWorkerSessionId: worker.sessionId, searchJump: null };
          void revealOrcaWorkersTab(hostSessionId, revealOpts).catch(() =>
            toast.error(t('chat.markdownRenderer.openLinkFailed')));
        },
      };
    } else {
      open = {
        label: t('chat.userMessage.agentSender.openTask'),
        navigatesToTask: true,
        onOpen: () => {
          if (!target.deviceId && hostDeviceId) remoteProjectsStore.pinSessionOrigin(hostDeviceId, target.sessionId);
          void openTarget(false).catch(() => toast.error(t('chat.markdownRenderer.openLinkFailed')));
        },
      };
    }
  }
  return { open, fileContext };
}

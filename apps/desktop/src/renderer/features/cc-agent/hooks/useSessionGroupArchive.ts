import {
  PROJECT_ARCHIVE_CHANNEL,
  type ProjectArchiveMember,
  type ProjectArchiveOperation,
  type ProjectArchiveReceipt,
} from '../../../../shared/projectArchive';
import { isTaskListSession } from '@/lib/orcaSessionIdentity';
import { projectDisplayLabelWithMachine } from '../lib/remoteProjectIdentity';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { invalidateLocalSessionReadFlight } from '@/lib/localSessionReadFlight';
import {
  buildLocalRestoreIdentity,
  showBulkArchiveUndoToast,
  type BulkArchiveUndoEntry,
} from '../lib/bulkArchiveUndo';
import { isSessionRemovalRouteCurrent } from '../lib/sessionRemovalNavigation';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { NavigateFunction } from 'react-router-dom';
import type { ConfirmOptions, ConfirmWithCheckboxOptions } from '@/components/ui/confirm-dialog-provider';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { makerChatStore } from '@/lib/makerChatStore';
import { invalidateSessionScrollBookmark } from '@/lib/sessionScrollStore';
import { summarizeWorktreesForRemoval } from '@/lib/worktreeRemovalWarning';
import { archiveScheduleWarningMany } from '@/features/scheduler/lib/archiveScheduleWarning';
import { emitRefresh } from '@/lib/sessionsBus';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import type { ProjectNode } from '../lib/projectGrouping';
import { readBindingActionState, type BindingActionTarget } from '../lib/sessionBindingAction';
import { isDeviceLinkWriteBlocked } from '../lib/remoteSessionWriteGuard';
import {
  projectBulkArchiveActionForStatus,
  selectProjectBulkArchiveCandidates,
} from '../lib/projectBulkArchiveAction';
import type { FilterStatus } from './useSidebarFilter';
import {
  getAutomationSidebarGroupInfo,
  type AutomationSessionGroup,
  type AutomationScheduleSessionInfo,
} from '../lib/automationSidebarGrouping';

const log = createLogger('SessionGroupArchive');

async function archiveBlockReason(session: BindingActionTarget & { id: string }): Promise<'attached' | 'unavailable' | 'running' | null> {
  const binding = await readBindingActionState(session.id, session);
  if (binding !== 'unbound') return binding;
  return makerChatStore.getRunningSnapshot().get(session.id)?.isRunning ? 'running' : null;
}

type SessionGroupArchiveScope =
  | { kind: 'project'; project: ProjectNode; removal?: {
      confirm: (options: ConfirmWithCheckboxOptions) => Promise<{ ok: boolean; checked: boolean }>;
      finish: () => Promise<void>;
    } }
  | { kind: 'dialogue'; sessions: readonly Session[] }
  | {
      kind: 'automation';
      group: AutomationSessionGroup;
      scheduleSessionIndex: ReadonlyMap<string, AutomationScheduleSessionInfo>;
    };

interface SessionGroupArchiveOptions {
  sessions: readonly Session[];
  runningSessionIds: ReadonlySet<string>;
  status: FilterStatus;
  confirmDialog: (options: ConfirmOptions) => Promise<boolean>;
  refreshSessions: () => Promise<unknown>;
  patchLocal: (id: string, patch: Partial<Session>) => void;
  viewedSessionId?: string;
  navigate: NavigateFunction;
}

export function useSessionGroupArchive({
  sessions,
  runningSessionIds,
  status,
  confirmDialog,
  refreshSessions,
  patchLocal,
  viewedSessionId,
  navigate,
}: SessionGroupArchiveOptions) {
  const { t } = useTranslation();
  return useCallback(
    async (scope: SessionGroupArchiveScope) => {
      if (
        scope.kind === 'project'
          ? isDeviceLinkWriteBlocked(scope.project)
          : scope.kind === 'automation'
            ? scope.group.deviceLinkDeviceId ||
              scope.group.sessions.some((s) => s.deviceLinkDeviceId)
            : scope.sessions.some((session) => session.deviceLinkDeviceId)
      ) {
        toast.warning(
          t(
            scope.kind !== 'dialogue'
              ? 'ccAgent.remoteSession.actionsUnavailable'
              : 'ccAgent.sidebar.dialogueAction.remoteBulkUnavailable',
          ),
        );
        return;
      }
      const removal = scope.kind === 'project' ? scope.removal : undefined;
      if (removal && (scope.kind !== 'project' || scope.project.scope !== 'local')) return;
      const action =
        removal || scope.kind === 'automation' ? 'archive' : projectBulkArchiveActionForStatus(status);
      const memberIds =
        scope.kind === 'dialogue' ? new Set(scope.sessions.map((session) => session.id)) : null;
      const belongsToGroup = (session: Session): boolean =>
        scope.kind === 'automation'
          ? !session.deviceLinkDeviceId &&
            getAutomationSidebarGroupInfo(session, scope.scheduleSessionIndex)?.key ===
              scope.group.id
          : memberIds?.has(session.id) === true;
      const archiveCopy =
        scope.kind === 'project'
          ? 'archiveAll'
          : scope.kind === 'automation'
            ? 'automationArchiveAll'
            : 'dialogueArchiveAll';
      const restoreCopy = scope.kind === 'project' ? 'unarchiveAll' : 'dialogueRestoreAll';

      const owner = getDataOwnerGeneration();
      const deviceId = scope.kind === 'project' ? scope.project.deviceLinkDeviceId : null;
      const project = scope.kind === 'project' ? scope.project : null;
      const checkProjectBinding = project && !deviceId && window.electronAPI?.hostClientMode;
      const invokeProject = async (operation: ProjectArchiveOperation) => {
        if (!project) throw new Error('Missing archive project');
        const request = {
          ...operation,
          directory: project.workingDir,
          action: removal ? 'archiveOnRemoval' as const : action,
          remoteHostId: project.remoteHostId,
        };
        if (deviceId) {
          return window.electronAPI.deviceLink.invoke(deviceId, PROJECT_ARCHIVE_CHANNEL, [request]);
        }
        if (operation.operation !== 'preview') invalidateLocalSessionReadFlight();
        try {
          return await window.electronAPI.localDb.sessions.projectArchive(request);
        } finally {
          if (operation.operation !== 'preview') invalidateLocalSessionReadFlight();
        }
      };
      let projectMembers: ProjectArchiveMember[] = [];
      let unverifiedRemoteMembers = 0;
      if (project) {
        try {
          const preview = await invokeProject({ operation: 'preview' });
          if (!Array.isArray(preview)) throw new Error('Invalid project preview');
          if (!isDataOwnerGenerationCurrent(owner)) return;
          const known = new Map((deviceId ? remoteProjectsStore.getDeviceSessions(deviceId) : sessions)
            .map(row => [row.id, row]));
          const excludedIds = new Set<string>();
          const members: ProjectArchiveMember[] = preview;
          for (const { id } of members) {
            const row = known.get(id);
            if (row && !isTaskListSession(row)) excludedIds.add(id);
          }
          if (deviceId) {
            const unknownIds = [...new Set(members.map(member => member.id))].filter(id => !known.has(id));
            for (let start = 0; start < unknownIds.length; start += 4) {
              if (!isDataOwnerGenerationCurrent(owner)) return;
              await Promise.all(unknownIds.slice(start, start + 4).map(async id => {
                try {
                  const row = await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [id]) as Session | null;
                  if (!isDataOwnerGenerationCurrent(owner)) return;
                  if (row?.id === id && (row.status === 'active' || row.status === 'archived')) {
                    if (!isTaskListSession(row)) excludedIds.add(id);
                    return;
                  }
                } catch {
                  if (!isDataOwnerGenerationCurrent(owner)) return;
                }
                excludedIds.add(id);
                unverifiedRemoteMembers++;
              }));
            }
          }
          projectMembers = members.filter(member => !excludedIds.has(member.id));
        } catch (error) {
          log.warn('Project archive preview failed', error);
          if (isDataOwnerGenerationCurrent(owner))
            toast.error(
              t(
                deviceId
                  ? 'ccAgent.sidebar.projectAction.remotePreviewFailed'
                  : 'ccAgent.sidebar.projectAction.previewFailed',
              ),
            );
          return;
        }
      }
      const applyProject = async (id: string): Promise<ProjectArchiveReceipt> => {
        const receipt = await invokeProject({ operation: 'apply', sessionId: id });
        if (receipt === 'updated' && isDataOwnerGenerationCurrent(owner)) {
          const nextStatus = action === 'archive' ? 'archived' : 'active';
          if (deviceId) {
            remoteProjectsStore.applyPatch(deviceId, id, { status: nextStatus });
          } else {
            patchLocal(id, { status: nextStatus });
            if (nextStatus === 'archived') {
              makerChatStore.closeSessionQuery(id, undefined, { onlyIfIdle: true });
              makerChatStore.purgeSession(id);
            }
          }
          if (nextStatus === 'archived') invalidateSessionScrollBookmark(id, deviceId);
        }
        return receipt as ProjectArchiveReceipt;
      };

      const selection = selectProjectBulkArchiveCandidates(
        project ? [] : sessions,
        action,
        runningSessionIds,
        belongsToGroup,
      );
      const projectEligible = projectMembers
        .filter((member) => !member.blocked)
        .map((member) => ({ ...member, deviceLinkDeviceId: deviceId }));
      let skippedRunning =
        selection.skippedRunning +
        projectMembers.filter((member) => member.blocked === 'running').length;
      const skippedPinned =
        selection.skippedPinned +
        projectMembers.filter((member) => member.blocked === 'pinned').length;
      if (!isDataOwnerGenerationCurrent(owner)) return;

      if (action === 'unarchive') {
        const candidates = project ? projectEligible : selection.candidates;
        if (candidates.length === 0) {
          toast.warning(unverifiedRemoteMembers
            ? t('ccAgent.sidebar.unarchiveAll.partialFailure', { ok: 0, fail: unverifiedRemoteMembers })
            : t(`ccAgent.sidebar.${restoreCopy}.empty`));
          return;
        }

        const ok = await confirmDialog({
          title: t('ccAgent.sidebar.unarchiveAll.title'),
          description: t(`ccAgent.sidebar.${restoreCopy}.description`, {
            count: candidates.length,
          }),
          confirmText: t('ccAgent.sidebar.unarchiveAll.confirm'),
          cancelText: t('ccAgent.sidebar.unarchiveAll.cancel'),
        });
        if (!ok) return;

        const failed: string[] = [];
        for (const session of candidates) {
          try {
            if (!isDataOwnerGenerationCurrent(owner)) return;
            if ('hasWorktree' in session) {
              if ((await applyProject(session.id)) !== 'updated') failed.push(session.id);
              continue;
            }
            const restored = await sessionService.restoreIfArchived(session.id, session);
            if (!restored) {
              failed.push(session.id);
              continue;
            }
            patchLocal(restored.id, { status: 'active' });
          } catch (err) {
            log.error('[unarchive all]', err);
            failed.push(session.id);
          }
        }

        const succeededCount = candidates.length - failed.length;
        if (!deviceId) {
          try {
            await refreshSessions();
          } catch (err) {
            log.error('[unarchive all] refresh sessions failed', err);
          }
          emitRefresh();
        }

        const failedCount = failed.length + unverifiedRemoteMembers;
        if (failedCount === 0) {
          toast.success(t('ccAgent.sidebar.unarchiveAll.unarchived', { count: succeededCount }));
        } else {
          toast.error(
            t('ccAgent.sidebar.unarchiveAll.partialFailure', {
              ok: succeededCount,
              fail: failedCount,
            }),
          );
        }
        return;
      }

      let skippedAttached = projectMembers.filter((member) => member.blocked === 'attached').length;
      let skippedUnavailable = false;
      const preflightCandidates = project ? projectEligible : selection.candidates;
      const candidates = project && !checkProjectBinding ? preflightCandidates : (await Promise.all(
        preflightCandidates.map(async (session) => {
          const reason = await archiveBlockReason(session);
          if (reason === 'attached') skippedAttached++;
          if (reason === 'running') skippedRunning++;
          if (reason === 'unavailable') skippedUnavailable = true;
          return reason ? null : session;
        }),
      )).filter((session) => session !== null);

      const skipNotesFor = (running: number, pinned: number, attached: number): string[] => {
        const notes: string[] = [];
        if (running > 0)
          notes.push(t('ccAgent.sidebar.archiveAll.skipRunning', { count: running }));
        if (pinned > 0) notes.push(t('ccAgent.sidebar.archiveAll.skipPinned', { count: pinned }));
        if (attached > 0)
          notes.push(t('ccAgent.sidebar.bulkSelection.skipAttached', { count: attached }));
        return notes;
      };
      const skipSep = t('ccAgent.sidebar.archiveAll.skipSeparator');
      const skipNotes = skipNotesFor(skippedRunning, skippedPinned, skippedAttached);
      if (skippedUnavailable) skipNotes.push(t('newChat.takeoverMask.bindingUnavailable'));
      if (!removal && candidates.length === 0) {
        if (unverifiedRemoteMembers > 0) {
          toast.warning(t('ccAgent.sidebar.archiveAll.partialFailure', { ok: 0, fail: unverifiedRemoteMembers }));
        } else if (skippedAttached > 0 || skippedUnavailable) {
          toast.warning(t('ccAgent.sidebar.archiveAll.skipped', { skip: skipNotes.join(skipSep) }));
        } else if (skippedPinned > 0 && skippedRunning > 0) {
          toast.warning(t(`ccAgent.sidebar.${archiveCopy}.allPinnedOrRunning`));
        } else if (skippedPinned > 0) {
          toast.warning(t(`ccAgent.sidebar.${archiveCopy}.allPinned`));
        } else if (skippedRunning > 0) {
          toast.warning(t(`ccAgent.sidebar.${archiveCopy}.allRunning`));
        } else {
          toast.warning(t(`ccAgent.sidebar.${archiveCopy}.empty`));
        }
        return;
      }

      const scheduleWarning = await archiveScheduleWarningMany(t, candidates);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (removal && project) {
        const title = t('ccAgent.sidebar.projectAction.removeFromSidebarConfirmTitle', {
          name: project.displayName,
        });
        const confirmText = t('ccAgent.sidebar.projectAction.removeFromSidebarConfirmAction');
        const keepFiles = t('ccAgent.sidebar.projectAction.removeKeepFiles');
        const activeTasks = t('ccAgent.sidebar.projectAction.removeFromSidebarConfirmDescription', {
          count: projectMembers.length,
        });
        const skippedTasks = skipNotes.length
          ? t('ccAgent.sidebar.projectAction.keepSkippedOnRemove', { skip: skipNotes.join(skipSep) })
          : '';
        if (!candidates.length) {
          const ok = await confirmDialog({
            title,
            description: [activeTasks, skippedTasks, keepFiles].filter(Boolean).join(' '),
            confirmText,
          });
          if (ok && isDataOwnerGenerationCurrent(owner)) await removal.finish();
          return;
        }
        const choice = await removal.confirm({
          title,
          confirmText,
          description: [activeTasks, keepFiles].join(' '),
          checkboxLabel: t('ccAgent.sidebar.projectAction.archiveOnRemove', {
            count: candidates.length,
          }),
          checkedOverrides: {
            description: [
            t('ccAgent.sidebar.projectAction.removedArchived', { count: candidates.length }),
            skippedTasks,
            keepFiles,
            scheduleWarning,
          ].filter(Boolean).join(' '),
            confirmText: t('ccAgent.sidebar.projectAction.removeAndArchive'),
          },
        });
        if (!choice.ok || !isDataOwnerGenerationCurrent(owner)) return;
        if (!choice.checked) {
          await removal.finish();
          return;
        }
      } else {
        const { dirtyCount, gitOperationCount, unverifiedCount } = await summarizeWorktreesForRemoval(
          deviceId ? projectEligible.filter((member) => member.hasWorktree) : candidates,
          'archive',
        );
        const summary = skipNotes.length
          ? t(`ccAgent.sidebar.${archiveCopy}.descriptionWithSkip`, {
              count: candidates.length,
              skip: skipNotes.join(skipSep),
            })
          : t(`ccAgent.sidebar.${archiveCopy}.description`, { count: candidates.length });
        const dirtyWarning = dirtyCount > 0
          ? t('ccAgent.sidebar.bulkSelection.confirmArchive.dirtyWorktreeWarning', { count: dirtyCount })
          : '';
        const gitOperationWarning = gitOperationCount > 0
          ? t('ccAgent.sidebar.bulkSelection.confirmArchive.gitOperationWorktreeWarning', { count: gitOperationCount })
          : '';
        const unverifiedWarning = unverifiedCount > 0
          ? t('ccAgent.sidebar.bulkSelection.confirmArchive.unverifiedWorktreeWarning', { count: unverifiedCount })
          : '';
        const description = [summary, dirtyWarning, gitOperationWarning, unverifiedWarning, scheduleWarning].filter(Boolean).join(' ');
        if (!isDataOwnerGenerationCurrent(owner)) return;
        const ok = await confirmDialog({
          title:
            scope.kind === 'project'
              ? t('ccAgent.sidebar.archiveAll.projectTitle', {
                  name: projectDisplayLabelWithMachine(scope.project),
                })
              : t('ccAgent.sidebar.archiveAll.title'),
          description,
          confirmText: t('ccAgent.sidebar.archiveAll.confirm'),
          cancelText: t('ccAgent.sidebar.archiveAll.cancel'),
        });
        if (!ok) return;
      }

      const failed: string[] = [];
      const succeededIds = new Set<string>();
      const undoEntries: BulkArchiveUndoEntry[] = [];
      let newlyRunning = 0;
      let newlyAttached = 0;
      let newlyPinned = 0;
      for (const s of candidates) {
        try {
          if (!isDataOwnerGenerationCurrent(owner)) return;
          const statusWriteTarget = project ? undefined : await sessionService.resolveStatusWriteTarget(s.id);
          if (!project || checkProjectBinding) {
            const reason = await archiveBlockReason(s);
            if (!isDataOwnerGenerationCurrent(owner)) return;
            if (reason) {
              if (reason === 'attached') newlyAttached++;
              else if (reason === 'unavailable') failed.push(s.id);
              else newlyRunning++;
              continue;
            }
          }
          if (project) {
            const receipt = await applyProject(s.id);
            if (receipt === 'updated') {
              succeededIds.add(s.id);
              if (!removal) {
                if (deviceId) {
                  const synced = remoteProjectsStore
                    .getDeviceSessions(deviceId)
                    .find((row) => row.id === s.id);
                  undoEntries.push({
                    kind: 'remote-project',
                    sessionId: s.id,
                    deviceId,
                    directory: project.workingDir,
                    remoteHostId: project.remoteHostId ?? null,
                    archivedAt: synced?.status === 'archived' ? (synced.archivedAt ?? null) : null,
                  });
                } else {
                  const latest = await sessionService.get(s.id).catch(() => null);
                  if (!isDataOwnerGenerationCurrent(owner)) return;
                  undoEntries.push({
                    kind: 'local-project',
                    sessionId: s.id,
                    directory: project.workingDir,
                    remoteHostId: project.remoteHostId ?? null,
                    archivedAt: latest?.status === 'archived' ? (latest.archivedAt ?? null) : null,
                  });
                }
              }
            }
            else if (receipt === 'attached') newlyAttached++;
            else if (receipt === 'pinned') newlyPinned++;
            else if (receipt === 'running') newlyRunning++;
            else failed.push(s.id);
            continue;
          }
          const current = await sessionService.get(s.id);
          if (
            current.status !== 'active' ||
            current.deviceLinkDeviceId ||
            !belongsToGroup(current)
          ) {
            continue;
          }
          if (current.pinnedAt) {
            newlyPinned++;
            continue;
          }
          if (makerChatStore.getRunningSnapshot().get(s.id)?.isRunning) {
            newlyRunning++;
            continue;
          }
          const archived = await sessionService.setStatus(s.id, 'archived', statusWriteTarget);
          if (!isDataOwnerGenerationCurrent(owner)) return;
          makerChatStore.closeSessionQuery(s.id, undefined, { onlyIfIdle: true });
          succeededIds.add(s.id);
          if (statusWriteTarget?.kind === 'device-link') {
            undoEntries.push({
              kind: 'remote-session',
              sessionId: s.id,
              deviceId: statusWriteTarget.deviceId,
              archivedAt: archived?.archivedAt ?? null,
              pinnedAt: null,
            });
          } else {
            undoEntries.push({
              kind: 'local-session',
              sessionId: s.id,
              expected: buildLocalRestoreIdentity(archived) ?? buildLocalRestoreIdentity(current),
              archivedAt: archived?.archivedAt ?? null,
              pinnedAt: null,
            });
          }
          patchLocal(s.id, { status: 'archived', pinnedAt: null });
          makerChatStore.purgeSession(s.id);
          invalidateSessionScrollBookmark(s.id);
        } catch (err) {
          log.error('[archive all]', err);
          failed.push(s.id);
        }
      }

      if (!deviceId) {
        try {
          await refreshSessions();
        } catch (err) {
          log.error('[archive all] refresh sessions failed', err);
        }
      }
      if (!isDataOwnerGenerationCurrent(owner)) return;

      if (
        viewedSessionId &&
        succeededIds.has(viewedSessionId) &&
        (!deviceId || isSessionRemovalRouteCurrent(viewedSessionId))
      ) {
        navigate('/cc-agent');
      }

      const failedCount = failed.length + unverifiedRemoteMembers;
      const isOwnerCurrent = () => isDataOwnerGenerationCurrent(owner);
      if (failedCount === 0 && succeededIds.size > 0) {
        const message = t('ccAgent.sidebar.archiveAll.archived', { count: succeededIds.size });
        if (!removal && undoEntries.length > 0) {
          showBulkArchiveUndoToast({
            variant: 'success',
            message,
            entries: undoEntries,
            isOwnerCurrent,
            patchLocal,
            refreshSessions,
            t,
          });
        } else {
          toast.success(message);
        }
      } else if (failedCount > 0) {
        const message = t('ccAgent.sidebar.archiveAll.partialFailure', {
          ok: succeededIds.size,
          fail: failedCount,
        });
        if (!removal && undoEntries.length > 0) {
          showBulkArchiveUndoToast({
            variant: 'error',
            message,
            entries: undoEntries,
            isOwnerCurrent,
            patchLocal,
            refreshSessions,
            t,
          });
        } else {
          toast.error(message);
        }
      }
      if (removal && !failed.length && isDataOwnerGenerationCurrent(owner)) await removal.finish();
      const lateSkipNotes = skipNotesFor(newlyRunning, newlyPinned, newlyAttached);
      if (lateSkipNotes.length > 0) {
        toast.warning(
          t('ccAgent.sidebar.archiveAll.skipped', { skip: lateSkipNotes.join(skipSep) }),
        );
      }
    },
    [
      sessions,
      runningSessionIds,
      confirmDialog,
      refreshSessions,
      viewedSessionId,
      navigate,
      patchLocal,
      status,
      t,
    ],
  );
}

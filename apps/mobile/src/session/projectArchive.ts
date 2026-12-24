import type { HomeStatusFilter } from './homeListPriority';
import { isWorktreeChannelNotAllowedError } from './newSessionWorktree';

export const PROJECT_ARCHIVE_CHANNEL = 'local-db:sessions:project-archive' as const;

export type ProjectArchiveBlock = 'pinned' | 'attached' | 'running';
export interface ProjectArchiveMember {
  id: string;
  blocked: ProjectArchiveBlock | null;
  hasWorktree: boolean;
}
export type ProjectArchiveReceipt = 'updated' | 'changed' | ProjectArchiveBlock;
export type ProjectArchiveAction = 'archive' | 'unarchive';

export function projectListState(displayStatus: HomeStatusFilter, searchStatus: HomeStatusFilter) {
  const listStatus = searchStatus === 'all' ? displayStatus : searchStatus;
  const projectBulkArchiveMode: ProjectArchiveAction = listStatus === 'archived' ? 'unarchive' : 'archive';
  return { listStatus, projectBulkArchiveMode };
}

export interface ProjectArchivePreviewSummary {
  eligible: ProjectArchiveMember[];
  skippedPinned: number;
  skippedRunning: number;
  skippedAttached: number;
  dirtyWorktreeCount: number;
}

export interface ProjectArchiveApplySummary {
  succeededIds: string[];
  failedIds: string[];
  skippedRunning: number;
  skippedPinned: number;
  skippedAttached: number;
}

export interface ProjectArchiveApplyOutcome {
  fullyCompleted: boolean;
  succeededCount: number;
  failedCount: number;
  lateSkippedCount: number;
  hasFailures: boolean;
  hasLateSkips: boolean;
}

export function classifyProjectArchiveApplyOutcome(
  result: ProjectArchiveApplySummary,
): ProjectArchiveApplyOutcome {
  const succeededCount = result.succeededIds.length;
  const failedCount = result.failedIds.length;
  const lateSkippedCount =
    result.skippedRunning + result.skippedPinned + result.skippedAttached;
  const hasFailures = failedCount > 0;
  const hasLateSkips = lateSkippedCount > 0;
  return {
    fullyCompleted: succeededCount > 0 && !hasFailures && !hasLateSkips,
    succeededCount,
    failedCount,
    lateSkippedCount,
    hasFailures,
    hasLateSkips,
  };
}

type DeviceInvoke = <T = unknown>(deviceId: string, channel: string, args: unknown[]) => Promise<T>;

function isProjectArchiveMember(value: unknown): value is ProjectArchiveMember {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === 'string'
    && row.id.length > 0
    && (row.blocked === null || row.blocked === 'pinned' || row.blocked === 'attached' || row.blocked === 'running')
    && typeof row.hasWorktree === 'boolean'
  );
}

export async function previewRemoteProjectArchive(input: {
  invoke: DeviceInvoke;
  deviceId: string;
  directory: string;
  action: ProjectArchiveAction;
  isCurrent?: () => boolean;
}): Promise<
  | { ok: true; summary: ProjectArchivePreviewSummary }
  | { ok: false; unsupported?: boolean; error: unknown }
> {
  try {
    const raw = await input.invoke<unknown>(input.deviceId, PROJECT_ARCHIVE_CHANNEL, [
      {
        operation: 'preview',
        directory: input.directory,
        action: input.action,
      },
    ]);
    if (input.isCurrent && !input.isCurrent()) {
      return {
        ok: true,
        summary: {
          eligible: [],
          skippedPinned: 0,
          skippedRunning: 0,
          skippedAttached: 0,
          dirtyWorktreeCount: 0,
        },
      };
    }
    if (!Array.isArray(raw) || !raw.every(isProjectArchiveMember)) {
      return { ok: false, error: new Error('Invalid project archive preview response') };
    }
    const members = raw;
    const eligible = members.filter((m) => m.blocked === null);
    const skippedPinned = members.filter((m) => m.blocked === 'pinned').length;
    const skippedRunning = members.filter((m) => m.blocked === 'running').length;
    const skippedAttached = members.filter((m) => m.blocked === 'attached').length;

    const REMOVAL_PREVIEW_CONCURRENCY = 4;

    let dirtyWorktreeCount = 0;
    if (input.action === 'archive') {
      const worktreeMembers = eligible.filter((m) => m.hasWorktree);
      if (worktreeMembers.length > 0) {
        let nextIndex = 0;
        let removalPreviewUnsupported = false;
        const workerCount = Math.min(REMOVAL_PREVIEW_CONCURRENCY, worktreeMembers.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIndex < worktreeMembers.length) {
              if (removalPreviewUnsupported || (input.isCurrent && !input.isCurrent())) break;
              const member = worktreeMembers[nextIndex++];
              if (!member) break;
              try {
                const preview = await input.invoke<{ hasWorktree?: unknown; dirty?: unknown } | null>(
                  input.deviceId,
                  'worktree:removal-preview',
                  [member.id],
                );
                if (preview?.hasWorktree === true && preview?.dirty === true) {
                  dirtyWorktreeCount += 1;
                }
              } catch (error) {
                if (isWorktreeChannelNotAllowedError(error)) {
                  removalPreviewUnsupported = true;
                  break;
                }
              }
            }
          }),
        );
      }
    }

    return {
      ok: true,
      summary: {
        eligible,
        skippedPinned,
        skippedRunning,
        skippedAttached,
        dirtyWorktreeCount,
      },
    };
  } catch (error) {
    if (isWorktreeChannelNotAllowedError(error)) {
      return { ok: false, unsupported: true, error };
    }
    return { ok: false, error };
  }
}

export async function applyRemoteProjectArchive(input: {
  invoke: DeviceInvoke;
  deviceId: string;
  directory: string;
  action: ProjectArchiveAction;
  members: readonly ProjectArchiveMember[];
  isCurrent?: () => boolean;
  onMemberUpdated?: (sessionId: string, nextStatus: 'active' | 'archived') => void;
}): Promise<ProjectArchiveApplySummary> {
  const succeededIds: string[] = [];
  const failedIds: string[] = [];
  let skippedRunning = 0;
  let skippedPinned = 0;
  let skippedAttached = 0;
  const nextStatus = input.action === 'archive' ? 'archived' : 'active';

  for (const member of input.members) {
    if (input.isCurrent && !input.isCurrent()) break;
    try {
      const receipt = await input.invoke<ProjectArchiveReceipt>(
        input.deviceId,
        PROJECT_ARCHIVE_CHANNEL,
        [
          {
            operation: 'apply',
            directory: input.directory,
            action: input.action,
            sessionId: member.id,
          },
        ],
      );
      if (receipt === 'updated') {
        succeededIds.push(member.id);
        input.onMemberUpdated?.(member.id, nextStatus);
      } else if (receipt === 'running') {
        skippedRunning += 1;
      } else if (receipt === 'pinned') {
        skippedPinned += 1;
      } else if (receipt === 'attached') {
        skippedAttached += 1;
      } else {
        failedIds.push(member.id);
      }
    } catch {
      failedIds.push(member.id);
    }
  }

  return {
    succeededIds,
    failedIds,
    skippedRunning,
    skippedPinned,
    skippedAttached,
  };
}

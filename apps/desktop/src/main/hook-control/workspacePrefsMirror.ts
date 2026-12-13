import type {
  HookPrefsPatch,
  HookPrefsView,
  HookWorkspacePrefs,
} from '../../shared/hookControlIpc.js';
import {
  isWorkspacePrefsMirrorCandidateCurrent,
  listWorkspacePrefs,
  markWorkspacePrefMirrored,
  pinWorkspacePrefForMirrorRetry,
  reconcileWorkspacePrefsForMirror,
  type HookPrefsChannel,
} from './workspacePrefsStore.js';

export interface WorkspacePrefsMirrorDeps {
  getLiveBindingKey(channel: HookPrefsChannel): string | null;
  isMirrorTargetCurrent(channel: HookPrefsChannel, teamId: string | null): boolean;
  getRemoteSnapshotGeneration(channel: HookPrefsChannel): number;
  getRemotePrefs(channel: HookPrefsChannel): Promise<HookPrefsView>;
  setRemotePrefs(
    channel: HookPrefsChannel,
    workspace: string,
    patch: HookPrefsPatch,
    teamId: string | null,
  ): Promise<unknown>;
  onLocalPrefsChanged(channel: HookPrefsChannel, snapshot: {
    before: HookWorkspacePrefs[];
    server: HookWorkspacePrefs[];
  }): void;
  onError(channel: HookPrefsChannel, error: unknown): void;
}

export interface WorkspacePrefsMirror {
  (channel: HookPrefsChannel): Promise<void>;
  invalidateOwnerBoundary(): void;
}

function completePatch(row: HookWorkspacePrefs): HookPrefsPatch {
  return {
    model: row.model,
    effort: row.effort,
    agentKind: row.agentKind,
    permissionMode: row.permissionMode,
  };
}

export function createWorkspacePrefsMirror(
  deps: WorkspacePrefsMirrorDeps,
): WorkspacePrefsMirror {
  const flights = new Map<HookPrefsChannel, Promise<void>>();
  const triggerGenerations = new Map<HookPrefsChannel, number>();
  let ownerBoundaryGeneration = 0;
  const triggerGeneration = (channel: HookPrefsChannel): number =>
    triggerGenerations.get(channel) ?? 0;
  const ownerBoundaryCurrent = (generation: number): boolean =>
    generation === ownerBoundaryGeneration;

  const run = async (channel: HookPrefsChannel, ownerGeneration: number): Promise<void> => {
    while (true) {
      if (!ownerBoundaryCurrent(ownerGeneration)) return;
      const requestedGeneration = triggerGeneration(channel);
      const bindingKey = deps.getLiveBindingKey(channel);
      let snapshotGeneration: number | null = null;
      try {
        if (bindingKey === null) return;
        snapshotGeneration = deps.getRemoteSnapshotGeneration(channel);
        const remote: HookPrefsView = await deps.getRemotePrefs(channel);
        if (!ownerBoundaryCurrent(ownerGeneration)) return;
        if (
          requestedGeneration !== triggerGeneration(channel) ||
          snapshotGeneration !== deps.getRemoteSnapshotGeneration(channel) ||
          bindingKey !== deps.getLiveBindingKey(channel)
        ) {
          continue;
        }
        if (!remote.bound) return;

        let restart = false;
        const currentPrefs = remote.prefs.filter((row) =>
          deps.isMirrorTargetCurrent(channel, row.teamId ?? null),
        );
        const before = listWorkspacePrefs(channel);
        const preservedPrefs = before.filter(
          (row) => !deps.isMirrorTargetCurrent(channel, row.teamId ?? null),
        );
        for (const candidate of reconcileWorkspacePrefsForMirror(channel, [
          ...currentPrefs,
          ...preservedPrefs,
        ])) {
          const teamId = candidate.prefs.teamId ?? null;
          if (
            requestedGeneration !== triggerGeneration(channel) ||
            snapshotGeneration !== deps.getRemoteSnapshotGeneration(channel) ||
            bindingKey !== deps.getLiveBindingKey(channel)
          ) {
            restart = true;
            break;
          }
          if (!deps.isMirrorTargetCurrent(channel, teamId)) continue;
          if (!isWorkspacePrefsMirrorCandidateCurrent(channel, candidate)) continue;
          const row = candidate.prefs;
          await deps.setRemotePrefs(channel, row.workspace, completePatch(row), teamId);
          if (!ownerBoundaryCurrent(ownerGeneration)) return;
          const snapshotChanged =
            snapshotGeneration !== deps.getRemoteSnapshotGeneration(channel);
          if (snapshotChanged) {
            pinWorkspacePrefForMirrorRetry(channel, teamId, row.workspace);
          }
          if (
            requestedGeneration !== triggerGeneration(channel) ||
            snapshotChanged ||
            bindingKey !== deps.getLiveBindingKey(channel)
          ) {
            restart = true;
            break;
          }
          markWorkspacePrefMirrored(channel, teamId, row.workspace, candidate.rev);
        }
        if (
          restart ||
          requestedGeneration !== triggerGeneration(channel) ||
          snapshotGeneration !== deps.getRemoteSnapshotGeneration(channel)
        ) {
          continue;
        }
        deps.onLocalPrefsChanged(channel, { before, server: remote.prefs });
        if (requestedGeneration !== triggerGeneration(channel)) continue;
        return;
      } catch (error) {
        if (!ownerBoundaryCurrent(ownerGeneration)) return;
        if (
          requestedGeneration !== triggerGeneration(channel) ||
          (snapshotGeneration !== null &&
            snapshotGeneration !== deps.getRemoteSnapshotGeneration(channel)) ||
          bindingKey !== deps.getLiveBindingKey(channel)
        ) {
          continue;
        }
        deps.onError(channel, error);
        return;
      }
    }
  };

  return Object.assign(
    (channel: HookPrefsChannel): Promise<void> => {
      triggerGenerations.set(channel, triggerGeneration(channel) + 1);
      const current = flights.get(channel);
      if (current) return current;
      const flight = run(channel, ownerBoundaryGeneration).finally(() => {
        if (flights.get(channel) === flight) flights.delete(channel);
      });
      flights.set(channel, flight);
      return flight;
    },
    {
      invalidateOwnerBoundary(): void {
        ownerBoundaryGeneration += 1;
        triggerGenerations.clear();
        flights.clear();
      },
    },
  );
}

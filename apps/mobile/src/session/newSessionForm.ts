import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  isMobileAuthOwnerCurrent,
  type MobileAuthOwnerGeneration,
} from "@/auth/authOwnerGeneration";
import type { RemoteSerializedAttachment } from "@/session/types";
import {
  DEFAULT_NEW_SESSION_DRAFT,
  sanitizeCustomModelGroupId,
  type NewSessionDraft,
  type NewSessionRemoteAgentPick,
} from "./newSession";
import {
  isPluginEngineEffort,
  isPluginEngineProviderId,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  type MobilePluginEngineSelection,
} from "./pluginEngines";
import { isRemoteTaskSuggestionId } from "./remoteTaskSuggestionsModel";
import { appendComposerPluginTrigger } from "./composerPlugins";
import {
  composerDocumentProjectedText,
  textComposerDocument,
} from "./composerDocument";

export function readNewSessionRouteString(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  if (
    Array.isArray(value) &&
    typeof value[0] === "string" &&
    value[0].length > 0
  )
    return value[0];
  return null;
}

export function createInitialNewSessionDraft(input: {
  initialWorkingDir: string | null;
  visualInitialDraft: string | null;
  routeDraft: unknown;
  suggestion: unknown;
  t: (key: string) => string;
}): NewSessionDraft {
  return {
    ...DEFAULT_NEW_SESSION_DRAFT,
    firstMessage:
      input.visualInitialDraft ??
      readNewSessionRouteString(input.routeDraft) ??
      (isRemoteTaskSuggestionId(input.suggestion)
        ? input.t(
            `devices.list.taskSuggestions.items.${input.suggestion}.prompt`,
          )
        : DEFAULT_NEW_SESSION_DRAFT.firstMessage),
    workspaceKind: input.initialWorkingDir ? "project" : "dialogue",
    workingDir: input.initialWorkingDir ?? "",
  };
}

export type NewSessionSelection = { start: number; end: number };
export type NewSessionRemoteAgentChoice = {
  controlledDeviceId: string;
  pick: NewSessionRemoteAgentPick;
  restored?: true;
} | null;
export type NewSessionPluginEngineChoice = {
  controlledDeviceId: string;
  selection: MobilePluginEngineSelection;
  permissionMode: string | null;
  restored?: true;
  recoveryPending?: true;
} | null;
export type NewSessionModelGroupChoice = {
  controlledDeviceId: string;
  id: string;
  name?: string;
  effort?: string;
  restored?: true;
} | null;

export interface NewSessionDraftRestoreTarget {
  userTouchedWorkspaceRef: RefObject<boolean>;
  userTouchedRuntimeRef: RefObject<boolean>;
  appliedPermissionMemoryRef: RefObject<boolean>;
  runtimeActionSeqRef: RefObject<number>;
  firstMessageRef: RefObject<string>;
  firstMessageSelectionRef: RefObject<NewSessionSelection>;
  attachmentsRef: RefObject<RemoteSerializedAttachment[]>;
  prePlanPermissionModeRef: RefObject<string | null>;
  setRemoteAgentChoice: (choice: NewSessionRemoteAgentChoice) => void;
  setPluginEngineChoice: (choice: NewSessionPluginEngineChoice) => void;
  setModelGroupChoice?: (choice: NewSessionModelGroupChoice) => void;
  setAttachedSourceRouteChoice?: (choice: null) => void;
  setPinnedSourceDeviceId?: (deviceId: string | null) => void;
  setFirstMessage?: (text: string) => void;
  setFirstMessageSelection: (selection: NewSessionSelection) => void;
  setAttachments: (files: RemoteSerializedAttachment[]) => void;
  setPlanModeDraftOn: (enabled: boolean) => void;
  setDraft: (draft: NewSessionDraft) => void;
}

export function restoreNewSessionDraft(
  target: NewSessionDraftRestoreTarget,
  saved: NewSessionDraft,
  files: RemoteSerializedAttachment[],
  plan?: { enabled: boolean; restorePermissionMode: string | null },
  controlledDeviceId?: string,
): void {
  const { agentDeviceId, pluginEngine, modelGroup, ...recovered } = saved;
  const restoredModelGroupId = sanitizeCustomModelGroupId(modelGroup?.id);
  const restoredModelGroupName =
    typeof modelGroup?.name === "string" && modelGroup.name.trim()
      ? modelGroup.name.trim().slice(0, 40)
      : undefined;
  const restoredModelGroupEffort =
    typeof modelGroup?.effort === "string" && modelGroup.effort.trim()
      ? modelGroup.effort.trim().slice(0, 32)
      : undefined;
  const restoredModelGroupChoice: NewSessionModelGroupChoice =
    restoredModelGroupId && controlledDeviceId
      ? {
          controlledDeviceId,
          id: restoredModelGroupId,
          ...(restoredModelGroupName ? { name: restoredModelGroupName } : {}),
          ...(restoredModelGroupEffort ? { effort: restoredModelGroupEffort } : {}),
        }
      : null;
  const pluginProviderId =
    pluginEngine && isPluginEngineProviderId(pluginEngine.providerId)
      ? pluginEngine.providerId
      : null;
  const rawPluginDeviceId =
    pluginEngine?.agentDeviceId === null
      ? null
      : (
          (typeof pluginEngine?.agentDeviceId === "string"
            ? pluginEngine.agentDeviceId.trim()
            : "") ||
          (typeof agentDeviceId === "string" ? agentDeviceId.trim() : "") ||
          null
        );
  const pluginDeviceId =
    rawPluginDeviceId && rawPluginDeviceId !== controlledDeviceId
      ? rawPluginDeviceId
      : null;
  const pluginModelId =
    typeof pluginEngine?.model === "string"
      ? pluginEngine.model.trim() || PLUGIN_ENGINE_DEFAULT_MODEL
      : PLUGIN_ENGINE_DEFAULT_MODEL;
  const pluginPermissionMode =
    typeof pluginEngine?.permissionMode === "string"
      ? pluginEngine.permissionMode.trim() || null
      : null;
  target.setPluginEngineChoice(
    !restoredModelGroupChoice && pluginEngine && pluginProviderId && controlledDeviceId
      ? {
          controlledDeviceId,
          selection: {
            providerId: pluginProviderId,
            modelId: pluginModelId,
            ...(isPluginEngineEffort(pluginEngine.effort)
              ? { effort: pluginEngine.effort }
              : {}),
            ...(pluginDeviceId ? { deviceId: pluginDeviceId } : {}),
          },
          permissionMode: pluginPermissionMode,
          recoveryPending: true,
        }
      : null,
  );
  target.setRemoteAgentChoice(
    !restoredModelGroupChoice && !pluginEngine && agentDeviceId && controlledDeviceId
      ? {
          controlledDeviceId,
          pick: {
            deviceId: agentDeviceId,
            agentKind: saved.agentKind,
            model: saved.model,
            providerId: saved.providerId,
            effort: saved.effort,
            fastMode: saved.fastMode,
          },
        }
      : null,
  );
  target.setModelGroupChoice?.(restoredModelGroupChoice);
  target.setAttachedSourceRouteChoice?.(null);
  target.setPinnedSourceDeviceId?.(null);
  target.userTouchedWorkspaceRef.current = true;
  target.userTouchedRuntimeRef.current = true;
  target.appliedPermissionMemoryRef.current = true;
  target.runtimeActionSeqRef.current += 1;
  target.firstMessageRef.current = recovered.firstMessage;
  const selection = {
    start: recovered.firstMessage.length,
    end: recovered.firstMessage.length,
  };
  target.firstMessageSelectionRef.current = selection;
  target.setFirstMessage?.(recovered.firstMessage);
  target.setFirstMessageSelection(selection);
  target.attachmentsRef.current = files;
  target.setAttachments(files);
  if (plan) {
    target.setPlanModeDraftOn(plan.enabled);
    target.prePlanPermissionModeRef.current = plan.restorePermissionMode;
  }
  target.setDraft(recovered);
}

export function markNewSessionIncomingShare(
  batch: { destination?: string } | null | undefined,
  received: RefObject<boolean>,
): void {
  if (batch?.destination === "new") received.current = true;
}

export function captureNewSessionOwner(
  owner: MobileAuthOwnerGeneration,
  accountId: string,
) {
  return {
    worktreeAccountId: owner.accountId,
    isCurrentOwner: () =>
      owner.accountId === accountId && isMobileAuthOwnerCurrent(owner),
  };
}

export interface NewSessionDraftEditTarget {
  firstMessageRef: RefObject<string>;
  creatingRef: RefObject<boolean>;
  editRecoveredDraft: (patch: { firstMessage: string; selectedSkill?: NewSessionDraft["selectedSkill"] }) => unknown;
  voiceDictionaryLearningTrackerRef: RefObject<{
    inspectDraft(text: string): void;
  } | null>;
  setFirstMessage?: (text: string) => void;
  setDraft: Dispatch<SetStateAction<NewSessionDraft>>;
}

export function patchNewSessionDraft(
  target: NewSessionDraftEditTarget,
  patch: Partial<NewSessionDraft>,
): void {
  if (patch.firstMessage !== undefined) {
    target.firstMessageRef.current = patch.firstMessage;
    if (!target.creatingRef.current) {
      target.editRecoveredDraft({
        firstMessage: patch.firstMessage,
        selectedSkill: patch.selectedSkill,
      });
    }
    target.voiceDictionaryLearningTrackerRef.current?.inspectDraft(
      patch.firstMessage,
    );
    if (target.setFirstMessage) {
      target.setFirstMessage(patch.firstMessage);
      const { firstMessage: _ignored, ...rest } = patch;
      if (Object.keys(rest).length > 0) {
        target.setDraft((current) => ({ ...current, ...rest }));
      }
      return;
    }
  }
  target.setDraft((current) => ({ ...current, ...patch }));
}

export function setNewSessionFirstMessage(
  target: NewSessionDraftEditTarget,
  next: SetStateAction<string>,
): void {
  const value =
    typeof next === "function" ? next(target.firstMessageRef.current) : next;
  target.firstMessageRef.current = value;
  if (!target.creatingRef.current)
    target.editRecoveredDraft({ firstMessage: value });
  if (target.setFirstMessage) {
    target.setFirstMessage(value);
  } else {
    target.setDraft((current) => ({ ...current, firstMessage: value }));
  }
  target.voiceDictionaryLearningTrackerRef.current?.inspectDraft(value);
}

export function appendNewSessionSharedText(
  target: NewSessionDraftEditTarget,
  text: string,
): void {
  setNewSessionFirstMessage(target, (current) =>
    [current, text].filter(Boolean).join("\n\n"),
  );
}

export function openNewSessionPluginPalette(target: {
  firstMessageRef: RefObject<string>;
  patchDraft: (patch: Partial<NewSessionDraft>) => void;
  firstMessageSelectionRef: RefObject<NewSessionSelection>;
  setFirstMessageSelection: (selection: NewSessionSelection) => void;
  focusComposer: () => void;
}): void {
  const next = composerDocumentProjectedText(
    appendComposerPluginTrigger(
      textComposerDocument(target.firstMessageRef.current),
    ),
  );
  target.patchDraft({ firstMessage: next });
  const selection = { start: next.length, end: next.length };
  target.firstMessageSelectionRef.current = selection;
  target.setFirstMessageSelection(selection);
  target.focusComposer();
}

export interface NewSessionVoiceTargetSnapshot {
  key: string;
  worktreeProbing: boolean;
  worktreeBranch: string | null;
  settledWorktreeBranch: string | null;
  explicitWorktreeBranch: string | null;
  checkoutBranch: string | null;
  mainCheckoutBusy: boolean;
  targetPickerOpen: boolean;
}

export function createNewSessionVoiceTargetSnapshot(input: {
  selectedDeviceId: string;
  draft: NewSessionDraft;
  remoteAgentPick: NewSessionRemoteAgentPick | null;
  pluginEnginePick: {
    providerId: string;
    model: string;
    effort: string;
    permissionMode: string;
    agentDeviceId?: string | null;
  } | null;
  boundByokNeedsReselection: boolean;
  effectiveModelGroupId: string | null;
  modelGroupDraftEffort: string | null;
  activeDraftSourceRouteId: string | null;
  sourcePinned: boolean;
  planModeDraftOn: boolean;
  worktreeEnabled: boolean;
  worktreeOnDemand: boolean;
  worktreeEligible: boolean;
  worktreeProbing: boolean;
  worktreeSourceBranch: string;
  settledWorktreeBranch: string | null;
  actualRepoBranch: string;
  hasExplicitWorktreeBranchSelection: boolean;
  checkoutBranch: string | null;
  mainCheckoutBusy: boolean;
  collabDraft: unknown;
  targetPickerOpen: boolean;
}): NewSessionVoiceTargetSnapshot {
  const key = JSON.stringify({
    selectedDeviceId: input.selectedDeviceId,
    agentKind: input.draft.agentKind,
    workspaceKind: input.draft.workspaceKind,
    workingDir: input.draft.workingDir.trim(),
    extraDirs: input.draft.extraDirs ?? [],
    model: input.draft.model.trim(),
    providerId: input.draft.providerId,
    effort: input.draft.effort.trim(),
    permissionMode: input.draft.permissionMode,
    fastMode: input.draft.fastMode,
    agentDeviceId: input.draft.agentDeviceId ?? null,
    selectedSkill: input.draft.selectedSkill ?? null,
    remoteAgentPick: input.remoteAgentPick
      ? {
          deviceId: input.remoteAgentPick.deviceId,
          agentKind: input.remoteAgentPick.agentKind,
          model: input.remoteAgentPick.model,
          providerId: input.remoteAgentPick.providerId,
          effort: input.remoteAgentPick.effort,
          fastMode: input.remoteAgentPick.fastMode,
        }
      : null,
    pluginEnginePick: input.pluginEnginePick
      ? {
          providerId: input.pluginEnginePick.providerId,
          model: input.pluginEnginePick.model,
          effort: input.pluginEnginePick.effort,
          permissionMode: input.pluginEnginePick.permissionMode,
          agentDeviceId: input.pluginEnginePick.agentDeviceId ?? null,
        }
      : null,
    boundByokNeedsReselection: input.boundByokNeedsReselection,
    effectiveModelGroupId: input.effectiveModelGroupId,
    modelGroupDraftEffort: input.modelGroupDraftEffort,
    activeDraftSourceRouteId: input.activeDraftSourceRouteId,
    sourcePinned: input.sourcePinned,
    planModeDraftOn: input.planModeDraftOn,
    worktreeEnabled: input.worktreeEnabled,
    worktreeOnDemand: input.worktreeOnDemand,
    collabDraft: input.collabDraft ?? null,
  });
  return {
    key,
    worktreeProbing: input.worktreeProbing,
    worktreeBranch: input.worktreeEligible
      ? (input.worktreeEnabled ? input.worktreeSourceBranch : input.actualRepoBranch)
      : null,
    settledWorktreeBranch: input.worktreeEnabled ? input.settledWorktreeBranch : null,
    explicitWorktreeBranch: input.hasExplicitWorktreeBranchSelection
      ? input.worktreeSourceBranch
      : null,
    checkoutBranch: input.checkoutBranch,
    mainCheckoutBusy: input.mainCheckoutBusy,
    targetPickerOpen: input.targetPickerOpen,
  };
}

export function hasNewSessionVoiceTargetChanged(
  initial: NewSessionVoiceTargetSnapshot,
  current: NewSessionVoiceTargetSnapshot,
): boolean {
  if (initial.key !== current.key) return true;
  if (current.targetPickerOpen || current.mainCheckoutBusy) return true;
  if (initial.explicitWorktreeBranch !== current.explicitWorktreeBranch) return true;
  if (initial.checkoutBranch !== current.checkoutBranch) return true;
  if (initial.worktreeBranch !== current.worktreeBranch) {
    const settledFromInitialProbe =
      initial.worktreeProbing
      && initial.worktreeBranch === null
      && current.worktreeBranch !== null
      && (initial.settledWorktreeBranch === null || initial.settledWorktreeBranch === current.worktreeBranch);
    if (!settledFromInitialProbe) return true;
  }
  return false;
}

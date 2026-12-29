import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  isMobileAuthOwnerCurrent,
  type MobileAuthOwnerGeneration,
} from "@/auth/authOwnerGeneration";
import type { RemoteSerializedAttachment } from "@/session/types";
import {
  DEFAULT_NEW_SESSION_DRAFT,
  isExpandedModelGroupId,
  sanitizeCustomModelGroupId,
  sanitizeDraftModelGroupId,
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
  setAttachedSourceRouteChoice?: (choice: { controlledDeviceId: string; id: string } | null) => void;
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
  const restoredDraftModelGroupId = sanitizeDraftModelGroupId(modelGroup?.id);
  const restoredModelGroupId = restoredDraftModelGroupId && !isExpandedModelGroupId(restoredDraftModelGroupId)
    ? sanitizeCustomModelGroupId(restoredDraftModelGroupId)
    : null;
  const restoredAttachedSourceRouteId = restoredDraftModelGroupId && isExpandedModelGroupId(restoredDraftModelGroupId)
    ? restoredDraftModelGroupId
    : null;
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
  target.setAttachedSourceRouteChoice?.(
    restoredAttachedSourceRouteId && controlledDeviceId
      ? { controlledDeviceId, id: restoredAttachedSourceRouteId }
      : null,
  );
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

export function isNewSessionIncomingShareReady(input: {
  focused: boolean;
  preferencesLoaded: boolean;
  creating: boolean;
  selectedDeviceId: string;
  targetDeviceId?: string | null;
  deviceSettled: boolean;
  draftSyncPaused: boolean;
  draftHydrated: boolean;
}): boolean {
  if (!input.focused || !input.preferencesLoaded || input.creating) return false;
  if (input.targetDeviceId && input.selectedDeviceId !== input.targetDeviceId) {
    return true;
  }
  if (!input.targetDeviceId && !input.deviceSettled) return false;
  return input.draftSyncPaused || input.draftHydrated;
}

export function isNewSessionIncomingSharePending(input: {
  batch: { id: string } | null | undefined;
  rejectedBatch?: { id: string } | null;
}): boolean {
  return Boolean(input.batch) && input.batch !== input.rejectedBatch;
}

export interface NewSessionDraftEditTarget {
  firstMessageRef: RefObject<string>;
  creatingRef: RefObject<boolean>;
  editRecoveredDraft: (patch: { firstMessage: string; selectedSkill?: NewSessionDraft["selectedSkill"] }) => unknown;
  voiceDictionaryLearningTrackerRef: RefObject<{
    inspectDraft(text: string): void;
  } | null>;
  setFirstMessage?: (text: string) => void;
  syncFirstMessage?: (text: string) => void;
  setDraft: Dispatch<SetStateAction<NewSessionDraft>>;
}

export function patchNewSessionDraft(
  target: NewSessionDraftEditTarget,
  patch: Partial<NewSessionDraft>,
): void {
  if (patch.firstMessage !== undefined) {
    const previousFirstMessage = target.firstMessageRef.current;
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
      if (patch.firstMessage !== previousFirstMessage) {
        target.syncFirstMessage?.(patch.firstMessage);
      }
      return;
    }
    target.setDraft((current) => ({ ...current, ...patch }));
    if (patch.firstMessage !== previousFirstMessage) {
      target.syncFirstMessage?.(patch.firstMessage);
    }
    return;
  }
  target.setDraft((current) => ({ ...current, ...patch }));
}

export function setNewSessionFirstMessage(
  target: NewSessionDraftEditTarget,
  next: SetStateAction<string>,
): void {
  const previousFirstMessage = target.firstMessageRef.current;
  const value =
    typeof next === "function" ? next(previousFirstMessage) : next;
  target.firstMessageRef.current = value;
  if (!target.creatingRef.current)
    target.editRecoveredDraft({ firstMessage: value });
  if (target.setFirstMessage) {
    target.setFirstMessage(value);
  } else {
    target.setDraft((current) => ({ ...current, firstMessage: value }));
  }
  target.voiceDictionaryLearningTrackerRef.current?.inspectDraft(value);
  if (value !== previousFirstMessage) {
    target.syncFirstMessage?.(value);
  }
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

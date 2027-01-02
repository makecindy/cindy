import {
  isValidOrcaWorkerDraft,
  syncCreationOrcaEnable,
  tryBuildCreationOrcaEnable,
  type OrcaWorkerFormValue,
} from './orcaEnableOptions';
import { onDemandWorktreeRequest } from '@cindy/maker-shared/worktree-paths';
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { MobileAuthOwnerGeneration } from "@/auth/authOwnerGeneration";
import type { MobileMakerTransport, MobileOrcaEnableOptions } from "@/device-link/mobileMakerTransport";
import type { MobileSessionRuntimeOptions } from "./agentCapabilities";
import { needsHostCreation, type DurableOutboxRecord } from "./durableOutbox";
import { incomingShareSlotOrder, type PreparedOutboxAttachment, type MobileLocalAttachmentUploadCandidate } from "./mobileLocalAttachmentUpload";
import {
  getCurrentMobileOutboxRecords,
  mobileDurableOutbox,
  retractSubmittedDialogueCreation,
} from "./mobileDurableOutbox";
import { outboxCreationRetryIdentity } from "./cancelledCreationDraft";
import { buildOutboxItem, createOutboxClientId } from "./sessionOutbox";
import type { MobileSessionReference } from "./sessionReferences";
import {
  createNewSessionId,
  holdNewSessionCreationDraft,
} from "./newSessionCreation";
import {
  compensatePrecreatedWorktree,
  type NewSessionDraft,
} from "./newSession";
import {
  holdPrecreatedWorktreeRegistration,
  parseDiscardPrecreatedAck,
  forgetPendingPrecreatedWorktree,
  registerPendingPrecreatedWorktree,
} from "./precreatedWorktreeRecovery";
import { persistNewSessionCreationDraft } from "./persistNewSessionCreationDraft";
import {
  buildWorktreeCreateRequest,
  parseWorktreeCreateResult,
  formatWorktreeCreateFailure,
  isMissingRemoteSessionRow,
} from "./newSessionWorktree";
import type { WorktreeCreateIntentSnapshot } from "./useNewSessionWorktreeSync";
import type { RemoteSerializedAttachment, RemoteSession } from "./types";

export const newSessionCreationPreparationServices = {
  getCurrentMobileOutboxRecords,
  mobileDurableOutbox,
  retractSubmittedDialogueCreation,
  outboxCreationRetryIdentity,
  buildOutboxItem,
  createNewSessionId,
  createOutboxClientId,
  holdNewSessionCreationDraft,
  holdPrecreatedWorktreeRegistration,
  persistNewSessionCreationDraft,
  compensatePrecreatedWorktree,
  parseDiscardPrecreatedAck,
  forgetPendingPrecreatedWorktree,
  registerPendingPrecreatedWorktree,
  buildWorktreeCreateRequest,
  parseWorktreeCreateResult,
  formatWorktreeCreateFailure,
};
export type NewSessionCreationPreparationServices =
  typeof newSessionCreationPreparationServices;

export interface NewSessionCreationPreparationInput {
  effectiveDraft: NewSessionDraft;
  sessionRefs?: readonly MobileSessionReference[];
  outboxRecoveryRef: RefObject<DurableOutboxRecord | null>;
  selectedDeviceId: string;
  selectedDeviceName: string;
  authOwnerAtCreate: MobileAuthOwnerGeneration;
  worktreeAccountId: string;
  creatingWorktree: boolean;
  collabDraft?: OrcaWorkerFormValue | null;
  orcaEnable?: MobileOrcaEnableOptions;
  allowDialogueRecovery?: boolean;
  requiresModelRouteResolution?: boolean;
  worktreeIntent: WorktreeCreateIntentSnapshot;
  isCurrentOwner: () => boolean;
  ensureDeviceAlive: () => boolean;
  isWorktreeCreateIntentCurrent: (
    intent: WorktreeCreateIntentSnapshot,
  ) => boolean;
  runtimeOptions: Pick<MobileSessionRuntimeOptions, "permissionOptions">;
  prePlanPermissionModeRef: RefObject<string | null>;
  planModeCapability: boolean;
  planModeDraftOn: boolean;
  sendAttachments: RemoteSerializedAttachment[];
  attachmentPreviews: Record<string, string>;
  pendingSources?: readonly PreparedOutboxAttachment[];
  attachmentOrder?: readonly number[];
  attachmentEntry?: { sessionId: string; clientId: string; startedAt: number };
  getUploadedSource: (
    id: string,
  ) => MobileLocalAttachmentUploadCandidate | undefined;
  releaseUploadedSources: (ids: string[]) => void;
  maker: {
    getSession: (sessionId: string) => Promise<RemoteSession | null>;
    confirmMissingCreationSession?: MobileMakerTransport["confirmMissingCreationSession"];
    worktree: Pick<
      MobileMakerTransport["worktree"],
      "suggestName" | "create" | "discardPrecreated"
    >;
  };
  t: (key: string) => string;
  setError: (error: string) => void;
  setDraft: Dispatch<SetStateAction<NewSessionDraft>>;
  resolveWorktreeCreateErrorKey: () => string;
  onHoldDurableCreation: (release: () => void) => void;
  onHoldPrecreatedRegistration: (release: () => void) => void;
}

export async function reserveNewSessionCreation(
  input: NewSessionCreationPreparationInput,
  services: NewSessionCreationPreparationServices = newSessionCreationPreparationServices,
) {
  const { effectiveDraft, outboxRecoveryRef, selectedDeviceId, selectedDeviceName, authOwnerAtCreate,
    creatingWorktree, isCurrentOwner, ensureDeviceAlive, runtimeOptions, prePlanPermissionModeRef,
    planModeCapability, planModeDraftOn, sendAttachments, attachmentPreviews, pendingSources = [],
    getUploadedSource, releaseUploadedSources, maker, t, setDraft } = input;
  const { getCurrentMobileOutboxRecords, mobileDurableOutbox, retractSubmittedDialogueCreation,
    outboxCreationRetryIdentity, buildOutboxItem, createNewSessionId, createOutboxClientId,
    holdNewSessionCreationDraft, persistNewSessionCreationDraft } = services;
  const previousRecovery = outboxRecoveryRef.current;
  const recovering = previousRecovery
    ? getCurrentMobileOutboxRecords().find(
        (r) =>
          r.deviceId === previousRecovery.deviceId &&
          r.item.clientId === previousRecovery.item.clientId &&
          r.item.sessionId === previousRecovery.item.sessionId,
      )
    : null;
  if (previousRecovery && !recovering) throw new Error("OUTBOX_STALE_WRITE");
  if (recovering && recovering.deviceId !== selectedDeviceId) {
    throw new Error(t("session.outbox.recoveryTarget"));
  }
  if (
    recovering?.creation?.cancelled &&
    previousRecovery?.creation &&
    effectiveDraft.workingDir === previousRecovery.creation.draft.workingDir &&
    effectiveDraft.workingDir !== recovering.creation.draft.workingDir
  ) {
    outboxRecoveryRef.current = recovering;
    setDraft((current) => ({
      ...current,
      workingDir: recovering.creation!.draft.workingDir,
    }));
    return;
  }
  if (recovering?.creation?.cancelled && input.attachmentEntry?.sessionId === recovering.item.sessionId) {
    throw new Error(t("session.new.worktreeCleanupPending"));
  }
  const recoveryIdentity = recovering
    ? outboxCreationRetryIdentity(recovering, () => input.attachmentEntry?.sessionId ?? createNewSessionId())
    : null;
  const sessionId = recoveryIdentity?.sessionId ?? input.attachmentEntry?.sessionId ?? createNewSessionId();
  if (recovering) {
    let found: RemoteSession | null;
    try {
      found = await maker.getSession(recovering.item.sessionId);
    } catch (error) {
      if (!isMissingRemoteSessionRow(error)
        && !await maker.confirmMissingCreationSession?.(recovering.item.sessionId, error)) throw error;
      found = null;
    }
    if (!isCurrentOwner() || !ensureDeviceAlive()) return;
    const deletedOriginalReplaced = Boolean(
      found
      && found.id === recovering.item.sessionId
      && found.status === "deleted"
      && recovering.creation?.cancelled
      && sessionId !== recovering.item.sessionId,
    );
    if (found && !deletedOriginalReplaced) {
      if (found.id !== recovering.item.sessionId || found.status !== "active") {
        throw new Error(t("session.screen.firstMessageNotSent"));
      }
      const latest = getCurrentMobileOutboxRecords().find(
        (r) => r.deviceId === recovering.deviceId
          && r.item.clientId === recovering.item.clientId
          && r.item.sessionId === recovering.item.sessionId,
      );
      if (latest === recovering && latest.creation && !latest.prepared && !latest.creation.cancelled)
        await mobileDurableOutbox.update(latest, {
          suspended: false,
          state: "queued",
          error: undefined,
          creation: {
            ...latest.creation,
            editReady: undefined,
            ...(found.orcaRole === 'lead' ? { collabApplied: true } : {}),
          },
        });
      throw new Error(t("session.outbox.taskAlreadyCreated"));
    }
  }
  const deviceIdSnapshot = selectedDeviceId;
  const legacyPlanRestore =
    effectiveDraft.permissionMode === "plan"
      ? (() => {
          const fallback =
            runtimeOptions.permissionOptions.find(
              (option) => option.id !== "plan",
            )?.id ?? "ask";
          const remembered = prePlanPermissionModeRef.current;
          return remembered && remembered !== "plan" ? remembered : fallback;
        })()
      : null;
  if (!isCurrentOwner()) return;
  input.onHoldDurableCreation(holdNewSessionCreationDraft(sessionId));
  const firstMessageClientId =
    recovering?.item.clientId ?? input.attachmentEntry?.clientId ?? createOutboxClientId();
  const useDurableCreation = legacyPlanRestore === null;
  if (recovering && !useDurableCreation)
    throw new Error(t("session.outbox.legacyPlanRecovery"));
  let persistSubmittedDialogue: ((draft: NewSessionDraft) => Promise<boolean>) | undefined;
  if (useDurableCreation) {
    const keepEditable = !!(recovering || input.attachmentEntry || input.requiresModelRouteResolution || effectiveDraft.modelGroup);
    const initialOrcaEnable = isValidOrcaWorkerDraft(input.collabDraft)
      ? (input.orcaEnable ?? tryBuildCreationOrcaEnable(input.collabDraft, effectiveDraft.firstMessage))
      : undefined;
    const firstRecord: DurableOutboxRecord = {
      version: 1,
      accountId: authOwnerAtCreate.accountKey,
      deviceId: deviceIdSnapshot,
      ...(recoveryIdentity
        ? { storageSessionId: recoveryIdentity.storageSessionId }
        : {}),
      createdAt: recovering?.createdAt ?? input.attachmentEntry?.startedAt ?? Date.now(),
      state: keepEditable ? "failed" : "queued",
      suspended: keepEditable || creatingWorktree,
      uploads: [],
      creation: {
        draft: effectiveDraft,
        ...(input.collabDraft ? { collabDraft: input.collabDraft } : {}),
        ...(initialOrcaEnable ? { orcaEnable: initialOrcaEnable } : {}),
        deviceName: selectedDeviceName,
        ...(keepEditable ? { editReady: true } : {}),
        ...(creatingWorktree
          ? { originalWorkingDir: effectiveDraft.workingDir }
          : {}),
        planModeArm: planModeCapability && planModeDraftOn,
        restorePermissionMode: legacyPlanRestore,
      },
      item: buildOutboxItem({
        clientId: firstMessageClientId,
        sessionId,
        text: effectiveDraft.firstMessage,
        sessionRefs: input.sessionRefs,
        quotesEncoded: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
        permissionModeAtSend: effectiveDraft.permissionMode,
        ...(effectiveDraft.voiceDictation === true ? { voiceDictation: true } : {}),
        readyAttachments: sendAttachments,
        readyPreviews: sendAttachments.map(
          (a) => attachmentPreviews[a.id] ?? null,
        ),
        attachmentOrder: input.attachmentOrder ?? incomingShareSlotOrder([
          ...sendAttachments.map(a => getUploadedSource(a.id)?.incomingShareOrder),
          ...pendingSources.map(({ source }) => source.incomingShareOrder),
        ]),
        claimedUploads: pendingSources.map(({ localId, source }) => ({
          localId, kind: source.kind, previewUri: source.uri, name: source.name, failed: false,
        })),
      }),
    };
    const save = async (record: DurableOutboxRecord) => {
      const saved = await persistNewSessionCreationDraft({
        record,
        recovering,
        getUploadedSource,
        pendingSources,
        isCurrent: () => isCurrentOwner() && ensureDeviceAlive(),
      });
      if (!saved) return false;
      if (!isCurrentOwner() || !ensureDeviceAlive()) {
        if (needsHostCreation(saved)) {
          await retractSubmittedDialogueCreation(
            {
              accountId: saved.accountId,
              deviceId: saved.deviceId,
              sessionId: saved.item.sessionId,
              clientId: saved.item.clientId,
            },
            { store: mobileDurableOutbox, holdCreation: holdNewSessionCreationDraft },
          );
        }
        return false;
      }
      outboxRecoveryRef.current = saved;
      releaseUploadedSources(sendAttachments.map((a) => a.id));
      return true;
    };
    if (
      input.allowDialogueRecovery &&
      !input.requiresModelRouteResolution &&
      !recovering &&
      !creatingWorktree &&
      effectiveDraft.workspaceKind === "dialogue" &&
      !effectiveDraft.agentDeviceId &&
      !effectiveDraft.pluginEngine &&
      !effectiveDraft.modelGroup &&
      !input.attachmentEntry && !pendingSources.length && sendAttachments.length === 0
    ) {
      persistSubmittedDialogue = (draft) =>
        save({
          ...firstRecord,
          creation: {
            ...firstRecord.creation!,
            draft,
            orcaEnable: syncCreationOrcaEnable({
              collabDraft: firstRecord.creation!.collabDraft,
              firstMessage: draft.firstMessage,
              existingOrcaEnable: firstRecord.creation!.orcaEnable,
              collabApplied: firstRecord.creation!.collabApplied,
            }),
            needsHostCreation: true,
          },
        });
    } else if (!(await save(firstRecord))) return;
  }
  return { sessionId, firstMessageClientId, deviceIdSnapshot, legacyPlanRestore,
    useDurableCreation, persistSubmittedDialogue };
}

export async function prepareNewSessionCreation(
  input: NewSessionCreationPreparationInput,
  services: NewSessionCreationPreparationServices = newSessionCreationPreparationServices,
  reserved?: NonNullable<Awaited<ReturnType<typeof reserveNewSessionCreation>>>,
) {
  const reservation = reserved ?? await reserveNewSessionCreation(input, services);
  if (!reservation) return;
  const { sessionId, useDurableCreation } = reservation;
  const { outboxRecoveryRef, selectedDeviceId, worktreeAccountId, worktreeIntent,
    isCurrentOwner, ensureDeviceAlive, isWorktreeCreateIntentCurrent, maker, setError, t, resolveWorktreeCreateErrorKey } = input;
  const { holdPrecreatedWorktreeRegistration, compensatePrecreatedWorktree, parseDiscardPrecreatedAck,
    forgetPendingPrecreatedWorktree, registerPendingPrecreatedWorktree, buildWorktreeCreateRequest,
    parseWorktreeCreateResult, formatWorktreeCreateFailure, createNewSessionId, mobileDurableOutbox } = services;
  let { effectiveDraft } = input;
  let releasePrecreatedRegistration: (() => void) | null = null;
  let precreatedWorktree:
    | {
        path: string;
        recoveryKey: string;
        originalWorkingDir: string;
        createdAt?: number;
      }
    | undefined;
  const abortIfDeviceSwitched = async (): Promise<boolean> => {
    if (ensureDeviceAlive()) return false;
    if (precreatedWorktree) {
      const pwt = precreatedWorktree;
      await compensatePrecreatedWorktree({
        sessionId,
        recoveryKey: pwt.recoveryKey,
        createdAt: pwt.createdAt ?? Date.now(),
        phase: "precreated",
        discard: () =>
          maker.worktree.discardPrecreated({
            sessionId,
            recoveryKey: pwt.recoveryKey,
          }),
        parseAck: parseDiscardPrecreatedAck,
        forget: () =>
          forgetPendingPrecreatedWorktree(worktreeAccountId, {
            sessionId,
            recoveryKey: pwt.recoveryKey,
            createdAt: pwt.createdAt ?? Date.now(),
          }),
        release: releasePrecreatedRegistration,
      });
    }
    return true;
  };
  if (
    worktreeIntent.applicable &&
    worktreeIntent.enabled &&
    worktreeIntent.eligibility.status === "eligible"
  ) {
    try {
      if (!isCurrentOwner()) return;
      let suggested: string | null = null;
      try {
        suggested = await maker.worktree
          .suggestName(worktreeIntent.eligibility.baseRepo)
          .then((result) => result.name);
      } catch {
        suggested = null;
      }
      if (!isCurrentOwner()) return;
      if (!ensureDeviceAlive()) return;
      if (!isWorktreeCreateIntentCurrent(worktreeIntent)) {
        setError(t(resolveWorktreeCreateErrorKey()));
        return;
      }
      const recoveryKey = createNewSessionId();
      const createdAt = Date.now();
      releasePrecreatedRegistration =
        holdPrecreatedWorktreeRegistration(sessionId);
      input.onHoldPrecreatedRegistration(releasePrecreatedRegistration);
      const reservationRecorded = await registerPendingPrecreatedWorktree(
        worktreeAccountId,
        {
          sessionId,
          deviceId: selectedDeviceId,
          recoveryKey,
          createdAt,
          phase: "reserved",
        },
      );
      if (!isCurrentOwner()) return;
      if (!ensureDeviceAlive()) {
        await forgetPendingPrecreatedWorktree(worktreeAccountId, {
          sessionId,
          recoveryKey,
          createdAt,
        }).catch(() => undefined);
        return;
      }
      if (!reservationRecorded) {
        setError(t("session.new.worktreeRecoveryStateFailed"));
        return;
      }
      if (!isCurrentOwner()) return;
      if (!isWorktreeCreateIntentCurrent(worktreeIntent)) {
        await forgetPendingPrecreatedWorktree(worktreeAccountId, {
          sessionId,
          recoveryKey,
          createdAt,
        });
        setError(t(resolveWorktreeCreateErrorKey()));
        return;
      }
      const createRequest = buildWorktreeCreateRequest({
        ...onDemandWorktreeRequest(worktreeIntent.onDemand === true && !effectiveDraft.pluginEngine, effectiveDraft.agentKind, effectiveDraft.agentDeviceId),
        projectDir: effectiveDraft.workingDir,
        sessionId,
        eligibility: worktreeIntent.eligibility,
        sourceBranch: worktreeIntent.sourceBranch,
        suggestedName: suggested,
        recoveryKey,
      });
      const resp = parseWorktreeCreateResult(
        await maker.worktree.create(createRequest),
        createRequest,
      );
      if (!isCurrentOwner()) return;
      if (!resp) {
        setError(t("session.new.worktreeCleanupPending"));
        return;
      }
      if (!resp.ok) {
        await forgetPendingPrecreatedWorktree(worktreeAccountId, {
          sessionId,
          recoveryKey,
          createdAt,
        });
        if (!isCurrentOwner()) return;
        setError(formatWorktreeCreateFailure(resp.error));
        return;
      }
      precreatedWorktree = {
        path: resp.meta.path,
        recoveryKey,
        originalWorkingDir: effectiveDraft.workingDir,
        createdAt,
      };
      if (await abortIfDeviceSwitched()) return;
      await registerPendingPrecreatedWorktree(worktreeAccountId, {
        sessionId,
        deviceId: selectedDeviceId,
        path: precreatedWorktree.path,
        recoveryKey,
        createdAt,
        phase: "precreated",
      });
      if (!isCurrentOwner()) return;
      if (await abortIfDeviceSwitched()) return;
      effectiveDraft = { ...effectiveDraft, workingDir: resp.meta.path };
    } catch {
      if (!isCurrentOwner()) return;
      setError(t("session.new.worktreeCleanupPending"));
      return;
    }
  }
  if (useDurableCreation && precreatedWorktree) {
    const current = outboxRecoveryRef.current;
    if (!current?.creation || current.item.sessionId !== sessionId)
      throw new Error("OUTBOX_STALE_WRITE");
    const updated = await mobileDurableOutbox.update(current, {
      creation: { ...current.creation, draft: effectiveDraft },
      suspended: !!current.creation.editReady,
    });
    outboxRecoveryRef.current = updated;
    if (!isCurrentOwner() || !ensureDeviceAlive()) return;
  }
  return { ...reservation, effectiveDraft, precreatedWorktree, abortIfDeviceSwitched };
}

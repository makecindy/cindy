import { remoteWorktreeProjectKey, type WorktreeMode } from "@cindy/maker-shared/worktree-paths";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { MobileMakerTransport } from "@/device-link/mobileMakerTransport";
import { withTransientRemoteRetry } from "@/device-link/remoteRetry";
import {
  remoteSessionStore,
  useRemoteNewMakerWorktreePreference,
} from "./remoteSessionStore";
import {
  applyWorktreePreferenceOnHost,
  classifyWorktreePreferenceSeed,
  isWorktreeChannelNotAllowedError,
  shouldBlockNewSessionCreateForWorktree,
  worktreeEligibilityCaptionKey,
  type NewSessionWorktreeEligibility,
} from "./newSessionWorktree";
import type { NewSessionDraft } from "./newSession";

export interface WorktreePreferenceWriteTransaction {
  seq: number;
  deviceId: string;
  enabled: boolean;
  revisionAtStart: number;
  status: "writing" | "reconciling" | "committed";
}

export interface PendingWorktreePreferenceAuthority {
  enabled: boolean;
  revisionAtStart: number;
}

export interface WorktreeCreateIntentSnapshot {
  onDemand?: true;
  applicable: boolean;
  enabled: boolean;
  target: { deviceId: string; workingDir: string };
  eligibility: NewSessionWorktreeEligibility;
  sourceBranch: string;
  branchPreferenceKey: string;
  branchPreferenceSyncKey: string;
}

export interface NewSessionWorktreeSyncInput {
  worktreeModeByProject?: Readonly<Record<string, WorktreeMode>>;
  saveProjectWorktreeMode?: (key: string, mode: WorktreeMode) => void;
  selectedDeviceId: string;
  connectionEpoch: number;
  presenceVersion: number;
  deviceLinkStatus: string;
  deviceLinkStatusRef: RefObject<string>;
  creating: boolean;
  creatingRef: RefObject<boolean>;
  draft: Pick<NewSessionDraft, "workspaceKind" | "workingDir" | "agentKind">;
  maker: Pick<
    MobileMakerTransport,
    "getNewMakerDefaults" | "applyNewMakerWorktreePref"
  >;
  openLink: (deviceId: string) => Promise<unknown>;
  worktreeEligibility: NewSessionWorktreeEligibility;
  worktreeHostSupportsRecoveryKeyDiscard: boolean | null | undefined;
  worktreeBranchPreferenceSaving: boolean;
  worktreeBranchPreferenceReady: boolean;
  worktreeBranchPreferenceReadyKeyRef: RefObject<string | null>;
  worktreeBranchPreferenceError: boolean;
  worktreeBranchPreferenceKey: string;
  worktreeBranchPreferenceSyncKey: string;
  worktreeBranchPreferenceSyncKeyRef: RefObject<string>;
  worktreeBranchPreferenceWriteTargetRef: RefObject<string | null>;
  worktreeBranchPreferenceTransactionRef: RefObject<{
    key: string;
    status: "writing" | "unknown" | "committed";
  } | null>;
  worktreeBranchTargetRef: RefObject<{ deviceId: string; workingDir: string }>;
  worktreeEligibilityRef: RefObject<NewSessionWorktreeEligibility>;
  worktreeSourceBranchRef: RefObject<string>;
  allowDeferred?: boolean;
}

export function useNewSessionWorktreeSync({
  selectedDeviceId,
  worktreeModeByProject,
  saveProjectWorktreeMode,
  connectionEpoch,
  presenceVersion,
  deviceLinkStatus,
  deviceLinkStatusRef,
  creating,
  creatingRef,
  draft,
  maker,
  openLink,
  worktreeEligibility,
  worktreeHostSupportsRecoveryKeyDiscard,
  worktreeBranchPreferenceSaving,
  worktreeBranchPreferenceReady,
  worktreeBranchPreferenceReadyKeyRef,
  worktreeBranchPreferenceError,
  worktreeBranchPreferenceKey,
  worktreeBranchPreferenceSyncKey,
  worktreeBranchPreferenceSyncKeyRef,
  worktreeBranchPreferenceWriteTargetRef,
  worktreeBranchPreferenceTransactionRef,
  worktreeBranchTargetRef,
  worktreeEligibilityRef,
  worktreeSourceBranchRef,
  allowDeferred = false,
}: NewSessionWorktreeSyncInput) {
  const worktreePreference =
    useRemoteNewMakerWorktreePreference(selectedDeviceId);

  const worktreeChoicesRef = useRef(new Map<string, { enabled: boolean; onDemand: boolean }>());

  const [, setWorktreeChoiceVersion] = useState(0);

  const projectKey = draft.workspaceKind === "project" && saveProjectWorktreeMode
    ? remoteWorktreeProjectKey(selectedDeviceId, worktreeEligibility.status === "eligible"
      ? worktreeEligibility.baseRepo : draft.workingDir)
    : null;
  const lastProject = useRef<{ deviceId: string; directory: string; key: string } | null>(null);
  const directory = draft.workingDir.trim();
  const probing = worktreeEligibility.status === "probing" || worktreeEligibility.status === "recovering"
    || worktreeEligibility.status === "detect-failed";
  const pendingMainKey = projectKey && probing && lastProject.current?.deviceId === selectedDeviceId
    && lastProject.current.directory === directory ? lastProject.current.key : null;
  useLayoutEffect(() => {
    if (pendingMainKey) return;
    lastProject.current = projectKey && worktreeEligibility.status === "eligible"
      ? { deviceId: selectedDeviceId, directory, key: projectKey }
      : null;
  }, [directory, pendingMainKey, projectKey, selectedDeviceId, worktreeEligibility.status]);

  const projectMode = pendingMainKey && worktreeModeByProject?.[pendingMainKey] === "main"
    ? "main"
    : projectKey ? worktreeModeByProject?.[projectKey] : undefined;
  const activeChoice = projectMode
    ? { enabled: projectMode !== "main", onDemand: projectMode === "on-demand" }
    : projectKey ? worktreePreference : worktreeChoicesRef.current.get(selectedDeviceId) ?? worktreePreference;
  const worktreeEnabled = activeChoice.enabled;
  const worktreeOnDemand = activeChoice.onDemand === true;
  const worktreeOnDemandRef = useRef(worktreeOnDemand);
  worktreeOnDemandRef.current = worktreeOnDemand;

  const worktreeEnabledRef = useRef(worktreeEnabled);

  worktreeEnabledRef.current = worktreeEnabled;

  const worktreeSeedSeqRef = useRef(0);

  const [worktreeSeedRetryNonce, setWorktreeSeedRetryNonce] = useState(0);

  const worktreePreferenceSyncKeyRef = useRef("");

  const worktreePreferenceWriteSeqRef = useRef(0);

  const worktreePreferenceWriteTargetRef = useRef<string | null>(null);

  const [
    worktreePreferenceSavingDeviceId,
    setWorktreePreferenceSavingDeviceId,
  ] = useState<string | null>(null);

  const worktreePreferenceTransactionRef =
    useRef<WorktreePreferenceWriteTransaction | null>(null);

  const worktreePreferenceRenderedRef = useRef({
    deviceId: selectedDeviceId,
    enabled: worktreeEnabled,
    revision: worktreePreference.revision,
  });

  const worktreePreferenceAuthorityUnknownByDeviceRef = useRef(
    new Map<string, PendingWorktreePreferenceAuthority>(),
  );

  const [, setWorktreePreferenceAuthorityVersion] = useState(0);

  const worktreePreferenceSaving =
    selectedDeviceId != null &&
    (worktreePreferenceSavingDeviceId === selectedDeviceId ||
      worktreePreferenceWriteTargetRef.current === selectedDeviceId);

  const worktreePreferenceAwaitingEcho =
    worktreePreferenceTransactionRef.current?.status === "reconciling";

  const worktreePreferenceSyncKey = selectedDeviceId
    ? `${selectedDeviceId}\u0000${connectionEpoch}\u0000${presenceVersion}`
    : "";

  worktreePreferenceSyncKeyRef.current = worktreePreferenceSyncKey;

  const worktreePreferenceAuthorityUnknown =
    selectedDeviceId != null &&
    worktreePreferenceAuthorityUnknownByDeviceRef.current.has(selectedDeviceId);

  const worktreeApplicable =
    draft.workspaceKind === "project" && draft.workingDir.trim().length > 0;

  const worktreeToggleDisabled =
    creating ||
    worktreePreferenceSaving ||
    (worktreeEligibility.status !== "eligible" && !worktreeEnabled);

  const worktreeCaptionKey =
    worktreeEnabled && worktreeEligibility.status !== "probing"
      ? worktreeEligibilityCaptionKey(worktreeEligibility)
      : null;

  const worktreeCreateBlocked =
    shouldBlockNewSessionCreateForWorktree({
      applicable: worktreeApplicable,
      enabled: worktreeEnabled,
      eligibility: worktreeEligibility,
      preferenceSaving: false,
      allowDeferred,
    }) ||
    (worktreeEnabled &&
      (worktreeBranchPreferenceSaving ||
        (!allowDeferred &&
          worktreeEligibility.status === "eligible" &&
          !worktreeBranchPreferenceReady) ||
        (worktreeBranchPreferenceTransactionRef.current?.key ===
          worktreeBranchPreferenceKey &&
          worktreeBranchPreferenceTransactionRef.current.status ===
            "unknown")));

  const worktreeControlCaptionKey =
    worktreeCaptionKey ??
    (worktreePreferenceAuthorityUnknown
      ? "session.new.worktreeSettingsSyncFailed"
      : null) ??
    (worktreeBranchPreferenceError
      ? "session.new.worktreeBranchSyncFailed"
      : null);

  const resolveWorktreeCreateErrorKey = useCallback(
    () =>
      worktreeEligibilityCaptionKey(worktreeEligibilityRef.current) ??
      (worktreeBranchPreferenceError
        ? "session.new.worktreeBranchSyncFailed"
        : "session.new.worktreeBranchSaving"),
    [worktreeBranchPreferenceError],
  );

  useLayoutEffect(() => {
    worktreePreferenceRenderedRef.current = {
      deviceId: selectedDeviceId,
      enabled: worktreePreference.enabled,
      revision: worktreePreference.revision,
    };
    const transaction = worktreePreferenceTransactionRef.current;
    if (
      !transaction ||
      (transaction.status !== "reconciling" &&
        transaction.status !== "committed") ||
      transaction.deviceId !== selectedDeviceId ||
      worktreePreference.enabled !== transaction.enabled ||
      worktreePreference.revision <= transaction.revisionAtStart
    )
      return;
    worktreeChoicesRef.current.delete(transaction.deviceId);
    worktreePreferenceTransactionRef.current = null;
    if (worktreePreferenceWriteTargetRef.current === transaction.deviceId) {
      worktreePreferenceWriteTargetRef.current = null;
    }
    setWorktreePreferenceSavingDeviceId(null);
  }, [
    selectedDeviceId,
    worktreePreference.enabled,
    worktreePreference.revision,
    worktreePreferenceAwaitingEcho,
  ]);

  useEffect(() => {
    if (!selectedDeviceId) return;
    const transaction = worktreePreferenceTransactionRef.current;
    if (
      transaction?.deviceId === selectedDeviceId &&
      transaction.status === "reconciling" &&
      worktreePreference.revision > transaction.revisionAtStart &&
      worktreePreference.enabled !== transaction.enabled
    ) {
      worktreePreferenceAuthorityUnknownByDeviceRef.current.set(
        selectedDeviceId,
        {
          enabled: transaction.enabled,
          revisionAtStart: transaction.revisionAtStart,
        },
      );
      worktreePreferenceTransactionRef.current = null;
      if (worktreePreferenceWriteTargetRef.current === selectedDeviceId) {
        worktreePreferenceWriteTargetRef.current = null;
      }
      setWorktreePreferenceSavingDeviceId(null);
      setWorktreePreferenceAuthorityVersion((value) => value + 1);
    }
    const pending =
      worktreePreferenceAuthorityUnknownByDeviceRef.current.get(
        selectedDeviceId,
      );
    if (
      !pending ||
      worktreePreference.revision <= pending.revisionAtStart ||
      worktreePreference.enabled !== pending.enabled
    )
      return;
    worktreePreferenceAuthorityUnknownByDeviceRef.current.delete(
      selectedDeviceId,
    );
    setWorktreePreferenceAuthorityVersion((value) => value + 1);
  }, [
    selectedDeviceId,
    worktreePreference.enabled,
    worktreePreference.revision,
    worktreePreferenceAwaitingEcho,
  ]);

  const captureWorktreeCreateIntent =
    useCallback((): WorktreeCreateIntentSnapshot => {
      const target = { ...worktreeBranchTargetRef.current };
      const eligibility = worktreeEligibilityRef.current;
      const branchPreferenceKey =
        target.deviceId && eligibility.status === "eligible"
          ? `${target.deviceId}\u0000${eligibility.baseRepo}`
          : "";
      return {
        applicable:
          target.deviceId.length > 0 && target.workingDir.trim().length > 0,
        enabled: worktreeEnabledRef.current,
        ...(worktreeOnDemandRef.current ? { onDemand: true } : {}),
        target,
        eligibility,
        sourceBranch: worktreeBranchPreferenceReadyKeyRef.current !== null
          && worktreeBranchPreferenceReadyKeyRef.current === worktreeBranchPreferenceSyncKeyRef.current
          ? worktreeSourceBranchRef.current : "",
        branchPreferenceKey,
        branchPreferenceSyncKey: worktreeBranchPreferenceSyncKeyRef.current,
      };
    }, [worktreeBranchPreferenceReadyKeyRef, worktreeBranchPreferenceSyncKeyRef]);

  const isWorktreeCreateIntentCurrent = useCallback(
    (intent: WorktreeCreateIntentSnapshot, defer = false): boolean => {
      if (!intent.applicable) return true;
      const currentTarget = worktreeBranchTargetRef.current;
      if (
        currentTarget.deviceId !== intent.target.deviceId ||
        currentTarget.workingDir.trim() !== intent.target.workingDir.trim()
      )
        return false;
      if (!intent.enabled) return true;
      if (intent.eligibility.status === "ineligible") {
        return worktreeEligibilityRef.current.status === "ineligible";
      }
      if (defer) {
        if (
          intent.eligibility.status === "unsupported" ||
          intent.eligibility.status === "detect-failed"
        ) {
          return false;
        }
        const currentEligibility = worktreeEligibilityRef.current;
        if (
          currentEligibility.status === "unsupported" ||
          currentEligibility.status === "detect-failed"
        ) {
          return false;
        }
        const branchTransaction = worktreeBranchPreferenceTransactionRef.current;
        return (
          worktreeBranchPreferenceWriteTargetRef.current !==
            intent.branchPreferenceKey &&
          !(
            branchTransaction?.key === intent.branchPreferenceKey &&
            (branchTransaction.status === "writing" ||
              branchTransaction.status === "unknown")
          )
        );
      }
      if (deviceLinkStatusRef.current !== "online") return false;
      if (intent.eligibility.status !== "eligible") return false;
      const currentEligibility = worktreeEligibilityRef.current;
      if (
        currentEligibility.status !== "eligible" ||
        currentEligibility.baseRepo !== intent.eligibility.baseRepo
      )
        return false;
      const branchTransaction = worktreeBranchPreferenceTransactionRef.current;
      return (
        worktreeBranchPreferenceReadyKeyRef.current ===
          intent.branchPreferenceSyncKey &&
        worktreeBranchPreferenceSyncKeyRef.current ===
          intent.branchPreferenceSyncKey &&
        worktreeBranchPreferenceWriteTargetRef.current !==
          intent.branchPreferenceKey &&
        !(
          branchTransaction?.key === intent.branchPreferenceKey &&
          (branchTransaction.status === "writing" ||
            branchTransaction.status === "unknown")
        )
      );
    },
    [],
  );

  const worktreeSeedAgentKindRef = useRef(draft.agentKind);

  worktreeSeedAgentKindRef.current = draft.agentKind;

  const worktreeHostSupportsRecoveryKeyDiscardRef = useRef(
    worktreeHostSupportsRecoveryKeyDiscard,
  );

  worktreeHostSupportsRecoveryKeyDiscardRef.current =
    worktreeHostSupportsRecoveryKeyDiscard;

  useEffect(() => {
    const seq = ++worktreeSeedSeqRef.current;
    const syncKey = worktreePreferenceSyncKey;
    if (!selectedDeviceId || !syncKey || deviceLinkStatus !== "online")
      return undefined;
    const preferenceRevisionAtStart =
      remoteSessionStore.getNewMakerWorktreePreference(
        selectedDeviceId,
      ).revision;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRetry = () => {
      if (retryTimer) return;
      retryTimer = setTimeout(() => {
        if (!cancelled) setWorktreeSeedRetryNonce((value) => value + 1);
      }, 1_500);
    };
    void withTransientRemoteRetry(
      async () => {
        await openLink(selectedDeviceId);
        return maker.getNewMakerDefaults(worktreeSeedAgentKindRef.current);
      },
      { maxAttempts: 2 },
    )
      .then((defaults) => {
        if (
          cancelled ||
          seq !== worktreeSeedSeqRef.current ||
          worktreePreferenceSyncKeyRef.current !== syncKey
        )
          return;
        if (
          remoteSessionStore.getNewMakerWorktreePreference(selectedDeviceId)
            .revision !== preferenceRevisionAtStart
        )
          return;
        const classification = classifyWorktreePreferenceSeed(defaults);
        if (classification.status === "ready") {
          remoteSessionStore.setNewMakerWorktreePreference(
            selectedDeviceId,
            classification.enabled,
            defaults?.worktreeMode === "on-demand",
          );
          return;
        }
        if (
          classification.status === "missing" &&
          worktreeHostSupportsRecoveryKeyDiscardRef.current === false
        ) {
          return;
        }
        scheduleRetry();
      })
      .catch((error: unknown) => {
        if (
          cancelled ||
          seq !== worktreeSeedSeqRef.current ||
          worktreePreferenceSyncKeyRef.current !== syncKey
        )
          return;
        if (isWorktreeChannelNotAllowedError(error)) {
          return;
        }
        scheduleRetry();
      });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [
    connectionEpoch,
    deviceLinkStatus,
    presenceVersion,
    selectedDeviceId,
    worktreePreferenceSyncKey,
    worktreeSeedRetryNonce,
    maker,
    openLink,
  ]);

  useEffect(() => {
    if (!worktreePreferenceSavingDeviceId || !worktreePreferenceAwaitingEcho)
      return;
    const transaction = worktreePreferenceTransactionRef.current;
    const timer = setTimeout(() => {
      if (
        !transaction ||
        worktreePreferenceTransactionRef.current !== transaction
      )
        return;
      worktreePreferenceAuthorityUnknownByDeviceRef.current.set(
        transaction.deviceId,
        {
          enabled: transaction.enabled,
          revisionAtStart: transaction.revisionAtStart,
        },
      );
      worktreePreferenceTransactionRef.current = null;
      worktreePreferenceWriteTargetRef.current = null;
      setWorktreePreferenceSavingDeviceId(null);
      setWorktreePreferenceAuthorityVersion((value) => value + 1);
    }, 10_000);
    return () => clearTimeout(timer);
  }, [worktreePreferenceSavingDeviceId, worktreePreferenceAwaitingEcho]);

  const selectWorktreeMode = useCallback((onDemand?: boolean) => {
    if (
      creatingRef.current ||
      !selectedDeviceId ||
      worktreePreferenceSaving ||
      worktreePreferenceWriteTargetRef.current === selectedDeviceId
    )
      return;
    const targetDeviceId = selectedDeviceId;
    const next = onDemand !== undefined || !worktreeEnabledRef.current;
    const deferred = next && onDemand === true;
    worktreeOnDemandRef.current = deferred;
    worktreeEnabledRef.current = next;
    if (projectKey && saveProjectWorktreeMode) {
      const key = !next && pendingMainKey ? pendingMainKey : projectKey;
      saveProjectWorktreeMode(key, !next ? "main" : deferred ? "on-demand" : "immediate");
      return;
    }
    worktreeChoicesRef.current.set(targetDeviceId, { enabled: next, onDemand: deferred });
    setWorktreeChoiceVersion((value) => value + 1);
    worktreeSeedSeqRef.current += 1;
    const preferenceRevisionAtStart =
      remoteSessionStore.getNewMakerWorktreePreference(targetDeviceId).revision;
    const writeSeq = worktreePreferenceWriteSeqRef.current + 1;
    worktreePreferenceWriteSeqRef.current = writeSeq;
    if (
      worktreePreferenceAuthorityUnknownByDeviceRef.current.delete(
        targetDeviceId,
      )
    ) {
      setWorktreePreferenceAuthorityVersion((value) => value + 1);
    }
    const transaction: WorktreePreferenceWriteTransaction = {
      seq: writeSeq,
      deviceId: targetDeviceId,
      enabled: next,
      revisionAtStart: preferenceRevisionAtStart,
      status: "writing",
    };
    const previousTransaction = worktreePreferenceTransactionRef.current;
    if (
      previousTransaction &&
      previousTransaction.deviceId !== targetDeviceId
    ) {
      worktreePreferenceAuthorityUnknownByDeviceRef.current.set(
        previousTransaction.deviceId,
        {
          enabled: previousTransaction.enabled,
          revisionAtStart: previousTransaction.revisionAtStart,
        },
      );
      setWorktreePreferenceAuthorityVersion((value) => value + 1);
    }
    worktreePreferenceTransactionRef.current = transaction;
    worktreePreferenceWriteTargetRef.current = targetDeviceId;
    setWorktreePreferenceSavingDeviceId(targetDeviceId);
    const releaseWrite = () => {
      if (worktreePreferenceWriteSeqRef.current !== writeSeq) return;
      if (worktreePreferenceTransactionRef.current?.seq === writeSeq) {
        worktreePreferenceTransactionRef.current = null;
      }
      if (worktreePreferenceWriteTargetRef.current === targetDeviceId) {
        worktreePreferenceWriteTargetRef.current = null;
      }
      setWorktreePreferenceSavingDeviceId(null);
    };
    const markAuthorityUnknown = () => {
      if (worktreePreferenceWriteSeqRef.current !== writeSeq) return;
      worktreePreferenceAuthorityUnknownByDeviceRef.current.set(
        targetDeviceId,
        {
          enabled: next,
          revisionAtStart: preferenceRevisionAtStart,
        },
      );
      setWorktreePreferenceAuthorityVersion((value) => value + 1);
      releaseWrite();
      setWorktreeSeedRetryNonce((value) => value + 1);
    };
    const armCommittedRender = () => {
      if (worktreePreferenceWriteSeqRef.current !== writeSeq) return;
      transaction.status = "committed";
      const rendered = worktreePreferenceRenderedRef.current;
      if (
        rendered.deviceId === targetDeviceId &&
        rendered.enabled === next &&
        rendered.revision > preferenceRevisionAtStart
      )
        releaseWrite();
    };
    void (async () => {
      try {
        const outcome = await applyWorktreePreferenceOnHost({
          enabled: next,
          apply: deferred
            ? (enabled) => maker.applyNewMakerWorktreePref(enabled, "on-demand")
            : maker.applyNewMakerWorktreePref,
          allowUnsupportedDisableFallback:
            !next && worktreeEligibility.status === "unsupported",
          mirror: (enabled) => {
            if (worktreePreferenceWriteSeqRef.current !== writeSeq) return;
            const current =
              remoteSessionStore.getNewMakerWorktreePreference(targetDeviceId);
            if (current.revision === preferenceRevisionAtStart) {
              remoteSessionStore.setNewMakerWorktreePreference(
                targetDeviceId,
                enabled,
                deferred,
              );
            }
            const accepted =
              remoteSessionStore.getNewMakerWorktreePreference(targetDeviceId);
            if (
              accepted.revision > preferenceRevisionAtStart &&
              accepted.enabled === enabled
            ) {
              armCommittedRender();
            } else {
              markAuthorityUnknown();
            }
          },
        });
        if (worktreePreferenceWriteSeqRef.current !== writeSeq) return;
        if (outcome === "accepted") {
          transaction.status = "reconciling";
          setWorktreeSeedRetryNonce((value) => value + 1);
        }
      } catch (error) {
        if (worktreePreferenceWriteSeqRef.current !== writeSeq) return;
        if (isWorktreeChannelNotAllowedError(error)) {
          releaseWrite();
          return;
        }
        markAuthorityUnknown();
      }
    })();
  }, [
    maker,
    selectedDeviceId,
    projectKey,
    pendingMainKey,
    saveProjectWorktreeMode,
    worktreeEnabled,
    worktreePreferenceSaving,
    worktreeEligibility.status,
  ]);
  const prepareWorktreeCreateIntent = useCallback(
    (
      onError: (key: string) => void,
      defer = allowDeferred,
    ): WorktreeCreateIntentSnapshot | undefined => {
      const intent = captureWorktreeCreateIntent();
      if (!isWorktreeCreateIntentCurrent(intent, defer)) {
        onError(resolveWorktreeCreateErrorKey());
        return undefined;
      }
      return intent;
    },
    [
      allowDeferred,
      captureWorktreeCreateIntent,
      isWorktreeCreateIntentCurrent,
      resolveWorktreeCreateErrorKey,
    ],
  );

  return {
    worktreeEnabled,
    worktreeApplicable,
    worktreeToggleDisabled,
    worktreeCreateBlocked,
    worktreeCaptionKey,
    worktreeControlCaptionKey,
    resolveWorktreeCreateErrorKey,
    captureWorktreeCreateIntent,
    isWorktreeCreateIntentCurrent,
    toggleWorktree: () => selectWorktreeMode(),
    selectWorktreeMode,
    worktreeOnDemand,
    worktreePreferenceSaving,
    worktreePreferenceAuthorityUnknown,
    prepareWorktreeCreateIntent,
  };
}

import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import {
  supportsRemoteDesktopPrivacyStart,
  type ClipboardSyncIntent,
  type RemoteDesktopCapabilities,
  type RemoteDesktopLease,
  type RemoteDesktopRequest,
} from "@cindy/device-link";
import { remotePresentation } from "../../modules/cindy-remote-presentation/src";
import type { transferClipboardContent } from "./clipboardTransfer";
import { useRemoteDesktopPreference } from "./useLockOnExitPreference";
import {
  ClipboardSync,
  type ClipboardSyncBaseline,
  type LocalClipboardReadCache,
} from "./clipboardSync";
import {
  clipboardSyncErrorCode,
  clipboardSyncFailure,
} from "./clipboardSyncFailure";

const localReadCache: LocalClipboardReadCache = {};
const CLIPBOARD_POLL_MS = 1000;

export function useRemoteDesktopSafety(
  deviceId: string,
  lease: RemoteDesktopLease | null,
  connected: boolean,
  focused: boolean,
  caps: RemoteDesktopCapabilities | null,
  request: <T>(
    message: RemoteDesktopRequest,
    preSend?: () => void,
  ) => Promise<T>,
  lockOnExit = false,
  singleWindow = false,
  viewOnly = false,
  viewOnlyRef?: { readonly current: boolean },
) {
  const [privacy, setPrivacy, privacyLoaded, readPrivacy] = useRemoteDesktopPreference(
    deviceId,
    "privacy-screen",
    true,
  );
  const protectedDesktop = !singleWindow && caps?.platform === "win32";
  const requirePrivacy = useCallback(
    async (host: RemoteDesktopCapabilities) =>
      !singleWindow && host.platform === "win32" && (await readPrivacy()),
    [singleWindow, readPrivacy],
  );
  const [hostMute, setHostMute, hostMuteLoaded] = useRemoteDesktopPreference(
    deviceId,
    "host-mute",
    false,
  );
  const [privacyNotice, setPrivacyNotice] = useState<string | null>(null);
  const [hostMuteNotice, setHostMuteNotice] = useState<string | null>(null);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [privacyActive, setPrivacyActive] = useState(false);
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) =>
      setForeground(state === "active"),
    );
    return () => listener.remove();
  }, []);
  const isViewOnly = () => viewOnlyRef?.current ?? viewOnly;
  const latest = useRef({ lease, focused, connected, viewOnly });
  latest.current = { lease, focused, connected, viewOnly: isViewOnly() };
  const syncSupported =
    caps?.clipboardSync === true &&
    !!remotePresentation?.clipboardVersion &&
    !!remotePresentation?.syncClipboard &&
    !!remotePresentation?.readClipboard;
  const syncBaseline = useRef<{
    deviceId: string;
    value: ClipboardSyncBaseline;
  }>({
    deviceId,
    value: { local: "", remote: "" },
  });
  const hostEnabledLease = useRef<string | null>(null);
  const localPermissionDenied = useRef(false);
  const manualDepth = useRef(0);
  const inFlightTick = useRef<Promise<void>>(Promise.resolve());
  const triggerSync = useRef<
    ((intent?: ClipboardSyncIntent) => Promise<void>) | null
  >(null);
  const resumeSync = useRef<(() => void) | null>(null);
  const cancelPollTimer = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (syncBaseline.current.deviceId !== deviceId)
      syncBaseline.current = { deviceId, value: { local: "", remote: "" } };
    localPermissionDenied.current = false;
    setClipboardNotice(null);
  }, [deviceId]);
  useEffect(() => {
    if (!viewOnly) return;
    syncBaseline.current.value = { local: "", remote: "" };
    const enabledLease = hostEnabledLease.current;
    if (!enabledLease) return;
    hostEnabledLease.current = null;
    void request({
      op: "clipboardSync",
      lease: enabledLease,
      enabled: false,
    }).catch(() => {});
  }, [viewOnly, request]);
  useEffect(() => {
    if (!lease?.controlling || !connected || !syncSupported)
      hostEnabledLease.current = null;
    else if (
      hostEnabledLease.current &&
      hostEnabledLease.current !== lease.lease
    )
      hostEnabledLease.current = null;
  }, [lease?.lease, lease?.controlling, connected, syncSupported]);
  useEffect(() => {
    setPrivacyActive(false);
    setPrivacyNotice(null);
    if (protectedDesktop) return;
    if (
      !lease?.controlling ||
      !connected ||
      !privacyLoaded ||
      !caps?.privacyScreen
    )
      return;
    let current = true;
    const check = () => {
      if (!current) throw new Error("DESKTOP_LEASE_EXPIRED");
    };
    void request<{ enabled: boolean }>(
      { op: "privacyScreen", lease: lease.lease, enabled: privacy, lockOnExit },
      check,
    )
      .then((result) => {
        if (current) setPrivacyActive(result.enabled);
      })
      .catch((error) => {
        if (current)
          setPrivacyNotice(
            clipboardSyncErrorCode(error) === "DESKTOP_ACCESSIBILITY_REQUIRED"
              ? "privacyPermissionRequired"
              : "privacyFailed",
          );
      });
    return () => {
      current = false;
    };
  }, [
    lease?.lease,
    lease?.controlling,
    connected,
    privacy,
    privacyLoaded,
    protectedDesktop,
    lockOnExit,
    caps?.privacyScreen,
    request,
  ]);
  useEffect(() => {
    setHostMuteNotice(null);
    if (
      !lease?.controlling ||
      !connected ||
      !hostMuteLoaded ||
      caps?.hostMute !== true
    )
      return;
    let current = true;
    void request({
      op: "hostMute",
      lease: lease.lease,
      enabled: hostMute,
    })
      .then(() => {
        if (current) setHostMuteNotice(null);
      })
      .catch(() => {
        if (current) setHostMuteNotice("hostMuteFailed");
      });
    return () => {
      current = false;
    };
  }, [
    lease?.lease,
    lease?.controlling,
    connected,
    hostMute,
    hostMuteLoaded,
    caps?.hostMute,
    request,
  ]);
  useEffect(() => {
    if (
      !lease ||
      !connected ||
      !lease.controlling ||
      isViewOnly() ||
      !focused ||
      !foreground ||
      !syncSupported
    )
      return;
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const valid = () =>
      current &&
      manualDepth.current === 0 &&
      latest.current.lease?.lease === lease.lease &&
      latest.current.lease.controlling &&
      !isViewOnly() &&
      latest.current.connected &&
      latest.current.focused &&
      AppState.currentState === "active";
    const check = () => {
      if (!valid()) throw new Error("DESKTOP_LEASE_EXPIRED");
    };
    const guardedRequest = <T>(message: RemoteDesktopRequest) =>
      request<T>(message, check);
    const engine = new ClipboardSync(
      {
        lease: lease.lease,
        current: valid,
        inline: caps?.clipboardInline === true,
        remotePlatform: caps?.platform,
        localReadCache,
        trace: (stage, code) => {
          console.debug("[clipboard-sync] progress", { stage, code });
          if (!valid()) return;
          if (stage === "content-skipped" && code === "CLIPBOARD_TOO_LONG")
            setClipboardNotice("clipboardSyncTooLarge");
          else if (stage === "permission-denied") {
            localPermissionDenied.current = true;
            setClipboardNotice("clipboardSyncPermission");
          } else if (stage === "phone-read-complete") {
            localPermissionDenied.current = false;
            setClipboardNotice((value) =>
              value === "clipboardSyncPermission" ? null : value,
            );
          } else if (stage === "phone-to-computer-complete") {
            localPermissionDenied.current = false;
            setClipboardNotice(null);
          } else if (
            stage === "computer-to-phone-complete" ||
            stage === "unchanged-content" ||
            stage === "content-cleared" ||
            stage === "content-empty"
          )
            setClipboardNotice((value) =>
              value === "clipboardSyncPermission" &&
              localPermissionDenied.current
                ? value
                : null,
            );
        },
        request: guardedRequest,
        localVersion: () => remotePresentation!.clipboardVersion!(),
        readLocal: () => remotePresentation!.readClipboard!(),
        writeLocal: (json, version) => {
          check();
          return remotePresentation!.syncClipboard!(json, version);
        },
        localEmptyIsCleared: Platform.OS === "ios",
        remoteClear: caps?.clipboardClear === true,
      },
      syncBaseline.current.value,
    );
    let failures = 0;
    let tickQueue: Promise<void> = Promise.resolve();
    const clearScheduled = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const schedule = (delay: number) => {
      clearScheduled();
      if (valid()) timer = setTimeout(() => void enqueue(), delay);
    };
    const run = async (intent?: ClipboardSyncIntent) => {
      clearScheduled();
      if (!valid()) return;
      try {
        if (hostEnabledLease.current !== lease.lease) {
          await guardedRequest({
            op: "clipboardSync",
            lease: lease.lease,
            enabled: true,
          });
          check();
          hostEnabledLease.current = lease.lease;
        }
        await engine.tick(intent);
        if (valid())
          setClipboardNotice((value) =>
            value === "clipboardSyncFailed" ||
            (!localPermissionDenied.current &&
              value === "clipboardSyncPermission")
              ? null
              : value,
          );
        failures = 0;
        schedule(CLIPBOARD_POLL_MS);
      } catch (error) {
        if (!valid()) return;
        const failure = clipboardSyncFailure(error, failures);
        if (!failure.transient) failures++;
        if (failure.code === "DESKTOP_CLIPBOARD_UNAVAILABLE")
          hostEnabledLease.current = null;
        console.debug("[clipboard-sync] failed", {
          stage:
            hostEnabledLease.current === lease.lease ? "transfer" : "enable",
          code: failure.code,
        });
        if (failure.notice) setClipboardNotice(failure.notice);
        else if (failure.code === "DESKTOP_CLIPBOARD_UNAVAILABLE")
          setClipboardNotice((value) =>
            value === "clipboardSyncFailed" ||
            value === "clipboardSyncPermission"
              ? null
              : value,
          );
        if (failure.delay !== null) schedule(failure.delay);
      }
    };
    const enqueue = (intent?: ClipboardSyncIntent) => {
      clearScheduled();
      const next = tickQueue.then(() => run(intent));
      tickQueue = next.catch(() => {});
      inFlightTick.current = tickQueue;
      return next;
    };
    cancelPollTimer.current = clearScheduled;
    triggerSync.current = (intent?: ClipboardSyncIntent) => {
      failures = 0;
      return enqueue(intent);
    };
    resumeSync.current = () => {
      if (valid()) void enqueue();
    };
    void enqueue();
    return () => {
      current = false;
      clearScheduled();
      if (cancelPollTimer.current === clearScheduled)
        cancelPollTimer.current = null;
      triggerSync.current = null;
      resumeSync.current = null;
    };
  }, [
    deviceId,
    lease?.lease,
    lease?.controlling,
    viewOnly,
    connected,
    focused,
    foreground,
    syncSupported,
    caps?.clipboardInline,
    caps?.platform,
    caps?.clipboardClear,
    request,
  ]);
  const syncClipboardNow = useCallback(async (intent?: ClipboardSyncIntent) => {
    await triggerSync.current?.(intent);
  }, []);
  const withClipboardSyncPaused = useCallback(
    async (work: () => Promise<Awaited<ReturnType<typeof transferClipboardContent>> | void>) => {
      const baseline = syncBaseline.current;
      manualDepth.current++;
      cancelPollTimer.current?.();
      try {
        await inFlightTick.current;
        const digests = await work();
        if (baseline !== syncBaseline.current) return;
        localPermissionDenied.current = false;
        setClipboardNotice((value) =>
          value === "clipboardSyncPermission" ? null : value,
        );
        Object.assign(baseline.value, {
          local: digests?.local ?? "",
          remote: digests ? baseline.value.remote : "",
          localDigest: digests?.localDigest,
          remoteDigest: digests?.remoteDigest,
          remoteEchoDigest: digests?.remoteEchoDigest,
          localWritten: undefined,
          remoteWritten: undefined,
          localDenied: undefined,
          localConcealed: undefined,
          syncedCopy: undefined,
          initial: digests ? "manual-paste" : undefined,
        });
      } finally {
        manualDepth.current = Math.max(0, manualDepth.current - 1);
        if (manualDepth.current === 0) resumeSync.current?.();
      }
    },
    [],
  );
  return {
    privacy,
    requirePrivacy,
    privacyActive: protectedDesktop ? lease?.privacyActive === true : privacyActive,
    privacyAvailable: privacyLoaded && (protectedDesktop
      ? supportsRemoteDesktopPrivacyStart(caps)
      : caps?.privacyScreen === true),
    onPrivacy: setPrivacy,
    clipboardSyncSupported: syncSupported,
    syncClipboardNow,
    withClipboardSyncPaused,
    hostMute,
    hostMuteAvailable: hostMuteLoaded && caps?.hostMute === true,
    onHostMute: setHostMute,
    safetyNotice: privacyNotice ?? hostMuteNotice ?? clipboardNotice,
  };
}

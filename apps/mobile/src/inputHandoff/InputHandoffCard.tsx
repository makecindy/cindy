import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, View, useWindowDimensions } from "react-native";
import { AppWindow, Globe, Lock, QrCode, SquareTerminal } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import type {
  InputHandoffAction,
  InputHandoffSnapshot,
  InputHandoffValues,
} from "@cindy/device-link";
import {
  inputHandoffHeldElsewhere,
  inputHandoffStepKey,
  isInputHandoffDeviceCode,
} from "@cindy/device-link";
import { useAuth } from "@/auth/AuthContext";
import { Text } from "@/components/AppText";
import {
  MainWindowActionButton,
  MainWindowActionGroup,
  type MainWindowAction,
} from "@/components/MobilePrimitives";
import { useRemoteDeviceIdentity } from "@/session/remoteSessionStore";
import { iconSize, iconStroke, useTheme, useThemedStyles } from "@/theme";
import { useGuardedPush } from "@/utils/useGuardedPush";
import {
  InputHandoffPictureStep,
  rememberInputHandoffPictureOpened,
} from "./InputHandoffPictureStep";
import { InputHandoffDeviceCode } from "./InputHandoffDeviceCode";
import { InputHandoffQrCode } from "./InputHandoffQrCode";
import { InputHandoffSheet } from "./InputHandoffSheet";
import { inputHandoffWarnings, type InputHandoffQrSheet } from "./inputHandoffSheetModel";
import {
  copyInputHandoffQr,
  openInputHandoffQrLink,
  shareInputHandoffQr,
} from "./inputHandoffQrActions";
import { useInputHandoffQr } from "./useInputHandoffQr";
import { makeInputHandoffStyles } from "./inputHandoffStyles";
import {
  changedInputHandoffValues,
  inputHandoffPlace,
  inputHandoffPlaceKind,
  inputHandoffSheetHasContent,
} from "./inputHandoffNative";
import { useInputHandoffSubmit } from "./useInputHandoffSubmit";

type Decision = "done" | "cancel" | "stay" | "refresh" | "claim" | "picture";

export function InputHandoffCard({
  deviceId,
  snapshot,
  decisionBusy,
  onDecision,
  onQuietDecision,
}: {
  deviceId: string;
  snapshot: InputHandoffSnapshot;
  decisionBusy: boolean;
  onDecision(decision: Record<string, unknown>): void;
  onQuietDecision?(decision: Record<string, unknown>): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeInputHandoffStyles);
  const { colors } = useTheme();
  const handoff = useInputHandoffSubmit(deviceId);
  const selfDeviceId = useAuth().deviceId;
  const heldElsewhere = inputHandoffHeldElsewhere(snapshot, {
    deviceId: selfDeviceId,
  });
  const stepKey = inputHandoffStepKey(snapshot);
  const [fieldEpoch, setFieldEpoch] = useState(0);
  const started = useRef(false);
  const [draft, setDraft] = useState<InputHandoffValues>({});
  const [sending, setSending] = useState(false);
  const [acceptedStep, setAcceptedStep] = useState<{ key: string; revision: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheetWanted, setSheetWanted] = useState(false);
  useEffect(() => {
    if (snapshot.accountVerification) setSheetWanted(true);
  }, [snapshot.requestId, snapshot.accountVerification]);
  const [formFor, setFormFor] = useState<string | null>(null);
  const push = useGuardedPush();
  const devices = useRemoteDeviceIdentity();
  useEffect(() => {
    setDraft({});
    setError(null);
    started.current = false;
  }, [stepKey]);
  useEffect(() => {
    if (snapshot.terminal) setSheetWanted(false);
  }, [snapshot.terminal]);
  const change = (id: string, value: string) => {
    if (!started.current) {
      started.current = true;
      if (!snapshot.holder)
        onQuietDecision?.({
          kind: "input_handoff",
          action: "claim",
          expectedRevision: snapshot.revision,
        });
    }
    setDraft((d) => ({ ...d, [id]: value }));
  };

  const retryRequested = snapshot.phase === "ready" && !!snapshot.failure &&
    acceptedStep !== null && snapshot.revision > acceptedStep.revision;
  const awaitingNextStep = acceptedStep?.key === stepKey && !retryRequested;
  const busy = decisionBusy || sending;
  const decide = (action: Decision) => {
    if (action === "picture")
      rememberInputHandoffPictureOpened(snapshot.requestId);
    onDecision({
      kind: "input_handoff",
      action,
      expectedRevision: snapshot.revision,
    });
  };
  const submit = async (action: InputHandoffAction) => {
    if (busy || awaitingNextStep || snapshot.remoteInput !== true) return;
    setSending(true);
    setError(null);
    const values = changedInputHandoffValues(snapshot, draft);
    try {
      await handoff.submit(snapshot, {
        expectedRevision: snapshot.revision,
        values,
        action,
      });
      setAcceptedStep({ key: stepKey, revision: snapshot.revision });
      setDraft({});
      setFieldEpoch((n) => n + 1);
    } catch (e) {
      setError(
        e instanceof Error && e.message === "INPUT_HANDOFF_STALE"
          ? t("interaction.inputHandoff.error.stale")
          : t("interaction.inputHandoff.error.submit"),
      );
    } finally {
      setSending(false);
    }
  };

  const sheetContent = !awaitingNextStep && inputHandoffSheetHasContent(snapshot, heldElsewhere);
  const qrScan = snapshot.qr === "scan" && snapshot.picture === true;
  const [qrNotice, setQrNotice] = useState<string | null>(null);
  const qrView = useInputHandoffQr({
    snapshot,
    active: sheetWanted && sheetContent && qrScan,
    openPicture: handoff.openPicture,
    onError: (kind) => setError(kind ? t(`interaction.inputHandoff.error.${kind}`) : null),
  });
  useEffect(() => setQrNotice(null), [snapshot.revision]);
  const { width, height } = useWindowDimensions();
  const qrSideLimit = Platform.OS === "ios" && Platform.isPad ? Math.min(260, Math.floor(height * 0.4)) : 260;
  const qrSide = Math.max(0, Math.min(qrSideLimit, width - 96));
  const qrSheet: InputHandoffQrSheet | null = qrScan
    ? {
        view: qrView,
        ...(snapshot.accountVerification ? { verification: { refresh: () => decide("refresh"), cancel: () => decide("cancel") } } : {}),
        notice: qrNotice,
        onOpen: () => {
          const qr = qrView.picture?.qr;
          if (qr)
            void openInputHandoffQrLink(qr).then((ok) => {
              if (!ok) setQrNotice(t("interaction.inputHandoff.qr.openFailed"));
            });
        },
        onShare: () => {
          const picture = qrView.picture;
          if (picture)
            void shareInputHandoffQr(picture).then((ok) => {
              if (!ok) setQrNotice(t("interaction.inputHandoff.qr.shareFailed"));
            });
        },
        onCopy: () => {
          const qr = qrView.picture?.qr;
          if (qr)
            void copyInputHandoffQr(qr).then((ok) =>
              setQrNotice(t(ok ? "interaction.inputHandoff.qr.copied" : "interaction.inputHandoff.qr.copyFailed")),
            );
        },
      }
    : null;
  const openLiveView =
    snapshot.liveView && !snapshot.terminal
      ? () => {
          setSheetWanted(false);
          if (!snapshot.holder)
            onQuietDecision?.({
              kind: "input_handoff",
              action: "claim",
              expectedRevision: snapshot.revision,
            });
          push({
            pathname: "/devices/desktop/[deviceId]",
            params: {
              deviceId,
              deviceName:
                devices.find((device) => device.deviceId === deviceId)?.name ||
                deviceId,
              handoff: snapshot.requestId,
            },
          });
        }
      : undefined;
  const skip: MainWindowAction = {
    label: t("interaction.inputHandoff.action.skip"),
    disabled: busy,
    tone: "secondary",
    testID: "interaction.inputHandoff.skip",
    onPress: () => decide("cancel"),
  };
  const handBack: MainWindowAction = {
    label: t("interaction.inputHandoff.action.done"),
    disabled: busy,
    tone: "primary",
    onPress: () => decide("done"),
  };

  let status: string | null = null;
  let spinner = false;
  let actions: MainWindowAction[] = [];
  if (snapshot.terminal) {
    status = t(
      (snapshot.phase === "failed" ||
        snapshot.failure === "nothing_to_fill") &&
        snapshot.failure
        ? `interaction.inputHandoff.failure.${snapshot.failure}`
        : `interaction.inputHandoff.terminal.${snapshot.phase}`,
    );
  } else if (awaitingNextStep && snapshot.phase === "ready") {
    status = t("interaction.inputHandoff.phase.working");
    spinner = true;
    actions = [skip];
  } else if (snapshot.phase === "ready" && heldElsewhere) {
    status = t("interaction.inputHandoff.holder.elsewhere", {
      device: holderLabel(snapshot, t),
    });
    actions = [
      skip,
      {
        label: t("interaction.inputHandoff.action.claim"),
        disabled: busy,
        tone: "primary",
        onPress: () => {
          setSheetWanted(true);
          decide("claim");
        },
      },
    ];
  } else if (snapshot.phase === "ready" && snapshot.qr === "scanned") {
    spinner = true;
    status = t("interaction.inputHandoff.qr.scanned");
    actions = [skip, handBack];
  } else if (
    snapshot.phase === "ready" &&
    snapshot.directSignIn &&
    !snapshot.preferRemoteForm &&
    openLiveView &&
    formFor !== snapshot.requestId
  ) {
    status = t("interaction.inputHandoff.directSignIn.hint");
    actions = [
      skip,
      {
        label: t("interaction.inputHandoff.action.openRemoteDesktop"),
        disabled: busy,
        tone: "primary",
        testID: "interaction.inputHandoff.openRemoteDesktop",
        onPress: openLiveView,
      },
    ];
  } else if (snapshot.phase === "ready" && sheetContent) {
    actions = [
      skip,
      {
        label: t(qrScan ? "interaction.inputHandoff.action.scan" : "interaction.inputHandoff.action.fill"),
        disabled: busy,
        tone: "primary",
        testID: "interaction.inputHandoff.fill",
        onPress: () => setSheetWanted(true),
      },
    ];
  } else if (snapshot.phase === "ready") {
    status =
      inputHandoffWarnings(snapshot, t)[0] ??
      t("interaction.inputHandoff.nothingLeft");
    actions = [skip, handBack];
  } else if (snapshot.phase === "finishing") {
    actions = [
      {
        label: t("interaction.inputHandoff.action.stay"),
        disabled: busy,
        tone: "secondary",
        onPress: () => decide("stay"),
      },
      handBack,
    ];
  } else {
    spinner = true;
    status = t(
      snapshot.phase === "working"
        ? "interaction.inputHandoff.phase.working"
        : "interaction.inputHandoff.phase.reading",
    );
    actions = [skip];
  }
  const below = Boolean(status) || snapshot.phase === "finishing";

  const place = inputHandoffPlace(snapshot.source);
  const kind = inputHandoffPlaceKind(snapshot);
  const Icon = snapshot.qr
    ? QrCode
    : kind === "web"
      ? Globe
      : kind === "terminal"
        ? SquareTerminal
        : AppWindow;
  return (
    <View style={styles.strip} testID="interaction.inputHandoff.strip">
      <View style={styles.stripRow}>
        <View style={styles.stripIcon}>
          <Icon
            color={colors.textPrimary}
            size={iconSize.lg}
            strokeWidth={iconStroke.regular}
          />
        </View>
        <View style={styles.stripText}>
          <Text numberOfLines={2} style={styles.label}>
            {snapshot.purpose}
          </Text>
          <View style={styles.place}>
            {place.secure ? (
              <Lock
                color={colors.textSecondary}
                size={iconSize.xs}
                strokeWidth={iconStroke.regular}
              />
            ) : null}
            <Text numberOfLines={1} style={styles.placeText}>
              {place.label}
            </Text>
          </View>
        </View>
        {actions.length > 0 && !below ? (
          <View style={styles.stripActions}>
            {actions.map((action) => (
              <MainWindowActionButton
                key={action.label}
                density="compact"
                action={action}
              />
            ))}
          </View>
        ) : null}
      </View>
      {snapshot.phase === "finishing" ? (
        <FinishingText until={snapshot.finishingUntil} style={styles.body} />
      ) : null}
      {status ? (
        <View style={styles.stripStatus}>
          {spinner ? <ActivityIndicator color={colors.textSecondary} /> : null}
          <Text style={[styles.body, styles.stripStatusText]}>{status}</Text>
        </View>
      ) : null}
      {error && !sheetWanted ? <Text style={styles.error}>{error}</Text> : null}
      {actions.length > 0 && below ? (
        <MainWindowActionGroup density="compact" primaryActions={actions} />
      ) : null}
      {snapshot.phase === "ready" &&
      snapshot.directSignIn &&
      !snapshot.preferRemoteForm &&
      openLiveView &&
      sheetContent &&
      formFor !== snapshot.requestId ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setFormFor(snapshot.requestId)}
          style={styles.quietLink}
          testID="interaction.inputHandoff.useForm"
        >
          <Text style={styles.meta}>{t("interaction.inputHandoff.action.useForm")}</Text>
        </Pressable>
      ) : null}
      {openLiveView && !sheetContent ? (
        <Pressable
          accessibilityRole="button"
          onPress={openLiveView}
          style={styles.quietLink}
          testID="interaction.inputHandoff.liveView"
        >
          <Text style={styles.meta}>
            {t("interaction.inputHandoff.action.liveView")}
          </Text>
        </Pressable>
      ) : null}
      <InputHandoffSheet
        visible={sheetWanted && sheetContent}
        snapshot={snapshot}
        stepKey={`${stepKey}#${fieldEpoch}`}
        draft={draft}
        busy={busy}
        error={error}
        qr={qrSheet}
        embedded={
          !(sheetWanted && sheetContent) ? null : qrScan ? (
            <InputHandoffQrCode view={qrView} side={qrSide} onOpen={snapshot.accountVerification ? qrSheet?.onOpen : undefined} />
          ) : snapshot.picture ? (
            <InputHandoffPictureStep
              key={`${snapshot.requestId}:${snapshot.revision}`}
              snapshot={snapshot}
              busy={busy}
              openPicture={handoff.openPicture}
              onDecide={decide}
              onError={setError}
            />
          ) : isInputHandoffDeviceCode(snapshot.deviceCode) ? (
            <InputHandoffDeviceCode snapshot={snapshot} />
          ) : null
        }
        onChange={change}
        onSubmit={() => void submit({ kind: "submit" })}
        onDone={() => {
          setSheetWanted(false);
          decide("done");
        }}
        onPicture={() => decide("picture")}
        onLiveView={openLiveView}
        onClose={() => setSheetWanted(false)}
      />
    </View>
  );
}

function holderLabel(
  snapshot: InputHandoffSnapshot,
  t: (key: string) => string,
): string {
  const holder = snapshot.holder;
  if (holder?.local) return t("interaction.inputHandoff.holder.host");
  if (holder?.name) return holder.name;
  return t(
    holder?.platform === "mobile"
      ? "interaction.inputHandoff.holder.phone"
      : "interaction.inputHandoff.holder.otherDevice",
  );
}

function FinishingText({ until, style }: { until?: number; style: object }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [until]);
  const seconds = until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0;
  return (
    <Text style={style}>
      {until
        ? t("interaction.inputHandoff.phase.finishing", { count: seconds })
        : t("interaction.inputHandoff.phase.finishingNow")}
    </Text>
  );
}

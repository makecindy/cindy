import { receiveMobilePluginOauthLoopback } from "./pluginOauthLoopbackNative";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { useIsFocused } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { PLUGIN_OAUTH_CHANNEL } from "@cindy/device-link";
import { useTranslation } from "react-i18next";
import { Text, TextInput } from "@/components/AppText";
import { useAuth } from "@/auth/AuthContext";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from "@/auth/authOwnerGeneration";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import { beginBackgroundWork } from "@/notifications/backgroundWork";
import {
  beginBoundedConnectionWork,
  OUTBOX_BACKGROUND_SEND_BUDGET_MS,
} from "@/session/outboxBackgroundSend";
import { SheetModal } from "@/session/SheetModal";
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { type MobilePluginSetupAction } from "./pluginSetupActions";
import type { authenticateMobilePluginOauth } from "./pluginOauthClient";
import { openMobilePluginOauthSession } from "./pluginOauthSession";
import { pluginOauthPlatformCrypto } from "./pluginOauthPlatformCrypto";
import { createCopiedCodeClipboard } from "./copiedCodeClipboard";
import { runMobilePluginAuthorization } from "./pluginAuthorizationController";

export default function PluginSetupNativeForm({
  initialAction,
  retryAction,
  stepUnfinished,
  requestRevision,
  requestIdentity,
  deviceId,
  disabled,
  onClosed,
}: {
  initialAction: MobilePluginSetupAction;
  retryAction?: MobilePluginSetupAction;
  stepUnfinished: boolean;
  requestRevision: unknown;
  requestIdentity: string;
  deviceId: string;
  disabled: boolean;
  onClosed(): void;
}) {
  const { t } = useTranslation(),
    { colors } = useTheme(),
    styles = useThemedStyles(makeStyles);
  const auth = useAuth(),
    link = useDeviceLink(deviceId),
    focused = useIsFocused();
  const initialIdentity = useRef(requestIdentity).current;
  const owner = useRef(getMobileAuthOwner()).current,
    alive = useRef(true),
    lock = useRef(false),
    operation = useRef(0);
  const release = useRef<(() => void) | undefined>(undefined);
  const [disconnected, setDisconnected] = useState(false);
  const [lostReply, setLostReply] = useState(false);
  const [codeClipboard] = useState(createCopiedCodeClipboard);
  const live = useRef({ focused, epoch: link.connectionEpoch, status: link.status });
  live.current = { focused, epoch: link.connectionEpoch, status: link.status };
  const [selected, setSelected] = useState<MobilePluginSetupAction | undefined>(
      initialAction,
    ),
    [secret, setSecret] = useState(""),
    [host, setHost] = useState("");
  const [busy, setBusy] = useState(false),
    [browser, setBrowser] = useState<{ url: string; code?: string }>();
  useEffect(
    () => () => {
      alive.current = false;
      release.current?.();
      operation.current++;
      void codeClipboard.clear();
    },
    [],
  );
  const clear = () => {
    setSecret("");
    setHost("");
  };
  const close = () => {
    release.current?.();
    operation.current++;
    clear();
    setSelected(undefined);
    setBrowser(undefined);
    void codeClipboard.clear();
    onClosed();
  };
  useEffect(() => {
    if (
      requestIdentity !== initialIdentity ||
      (!lock.current &&
        !(disconnected && stepUnfinished && isMobileAuthOwnerCurrent(owner)) &&
        requestRevision !== initialAction.action.expectedRevision)
    )
      close();
  }, [requestIdentity, requestRevision, disconnected && !busy, busy, stepUnfinished]);
  const submit = async (action: MobilePluginSetupAction) => {
    if (
      lock.current ||
      disabled ||
      !auth.deviceId ||
      !isMobileAuthOwnerCurrent(owner) ||
      requestRevision !== action.action.expectedRevision ||
      !live.current.focused ||
      AppState.currentState !== "active"
    )
      return;
    lock.current = true;
    setBusy(true);
    setLostReply(false);
    const generation = ++operation.current,
      epoch = link.connectionEpoch;
    const connectionChanged = () => (link.getConnectionEpoch?.(deviceId) ?? live.current.epoch) !== epoch;
    const assertCurrent = () => {
      if (
        !alive.current ||
        generation !== operation.current ||
        !isMobileAuthOwnerCurrent(owner) ||
        !live.current.focused ||
        connectionChanged()
      )
        throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
    };
    const hold = (expiresAt: number) => {
      if (!link.holdBackgroundConnection) return;
      const previous = release.current;
      const end = beginBoundedConnectionWork(link.holdBackgroundConnection, beginBackgroundWork, Math.max(0, expiresAt - Date.now()));
      if (Platform.OS !== "ios") release.current = end;
      else {
        let limit: ReturnType<typeof setTimeout> | undefined;
        const subscription = AppState.addEventListener("change", (state) => {
          if (state !== "active" && state !== "background") return;
          clearTimeout(limit);
          if (state === "background") limit = setTimeout(end, OUTBOX_BACKGROUND_SEND_BUDGET_MS);
        });
        release.current = () => {
          clearTimeout(limit);
          subscription.remove();
          end();
        };
      }
      previous?.();
    };
    const invoke = (raw: unknown, cleanup = false) =>
      link.invoke(deviceId, PLUGIN_OAUTH_CHANNEL, [raw], {
        preSend: () => {
          if (cleanup) {
            if (
              !isMobileAuthOwnerCurrent(owner) ||
              connectionChanged()
            )
              throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
          } else assertCurrent();
          if (!cleanup && AppState.currentState !== "active")
            throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
        },
      });
    let client:
      Awaited<ReturnType<typeof authenticateMobilePluginOauth>> | undefined;
    try {
      client = await openMobilePluginOauthSession({
        deviceId,
        peer: auth.deviceId,
        owner,
        ghostId: action.ghostId,
        action: action.action,
        invoke,
        assertCurrent,
      });
      await runMobilePluginAuthorization({
        crypto: pluginOauthPlatformCrypto,
        action: action.action,
        kind: action.kind,
        invoke: client.request,
        assertCurrent,
        secretPresentation: action.secret,
        connectionPresentation: action.connection,
        ...(action.kind === "secret" ? { inputSecret: secret } : {}),
        ...(action.kind === "connection"
          ? { inputConnection: { host, token: secret } }
          : {}),
        clearInput: clear,
        receiveLoopback: async (request, expiresAt, signal) => {
          assertCurrent();
          const accepted = await new Promise<boolean>((resolve) => Alert.alert(
            t("plugins.connectAccount"), new URL(request.url).hostname,
            [{ text: t("plugins.cancel"), style: "cancel", onPress: () => resolve(false) }, { text: t("plugins.open"), onPress: () => resolve(true) }],
            { cancelable: false },
          ));
          assertCurrent();
          if (!accepted || Date.now() >= expiresAt) throw new Error("PLUGIN_OAUTH_CLOSED");
          hold(expiresAt);
          return receiveMobilePluginOauthLoopback(request, expiresAt, assertCurrent, signal);
        },
        isForeground: () => AppState.currentState === "active",
        pause: async () => {
          await new Promise((resolve) => setTimeout(resolve, 600));
          while (AppState.currentState !== "active") {
            assertCurrent();
            await new Promise((resolve) => setTimeout(resolve, 600));
          }
        },
        showAuthorization: async (url, code, expiresAt) => {
          assertCurrent();
          if (Date.now() >= expiresAt)
            throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
          setBrowser({ url, code });
          const accepted = await new Promise<boolean>((resolve) =>
            Alert.alert(
              t("plugins.connectAccount"),
              new URL(url).hostname + (code ? "\n" + code : ""),
              [
                {
                  text: t("plugins.cancel"),
                  style: "cancel",
                  onPress: () => resolve(false),
                },
                { text: t("plugins.open"), onPress: () => resolve(true) },
              ],
              { cancelable: false },
            ),
          );
          assertCurrent();
          if (!accepted) throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
          hold(expiresAt);
          await WebBrowser.openBrowserAsync(url, { showTitle: true });
          assertCurrent();
        },
      });
      assertCurrent();
      setSelected(undefined);
      setBrowser(undefined);
      onClosed();
    } catch (e) {
      clear();
      if (
        alive.current &&
        isMobileAuthOwnerCurrent(owner) &&
        generation === operation.current
      ) {
        if (action.kind === "oauth" && (connectionChanged() || live.current.status !== "online")) {
          setLostReply(true);
          return setDisconnected(true);
        }
        const identityChanged =
          e instanceof Error &&
          e.message === "PLUGIN_AUTHORIZATION_IDENTITY_CHANGED";
        const computerCallback =
          e instanceof Error &&
          ["PLUGIN_AUTHORIZATION_COMPUTER_CALLBACK", "PLUGIN_OAUTH_CALLBACK_UNSUPPORTED"].includes(e.message);
        const updateRequired = e instanceof Error && e.message === "PLUGIN_OAUTH_UPDATE_REQUIRED";
        Alert.alert(
          identityChanged
            ? t("plugins.identityChanged")
            : computerCallback
              ? t("plugins.computerAuthorization")
              : t("plugins.actionFailed"),
          identityChanged
            ? t("plugins.identityChangedHint")
            : computerCallback
              ? t("plugins.computerAuthorizationHint")
              : updateRequired ? t("plugins.oauthUpdateRequired") : t("plugins.authorizationCheckHint"),
        );
      }
    } finally {
      release.current?.();
      client?.dispose();
      void codeClipboard.clear();
      lock.current = false;
      if (alive.current) {
        setBusy(false);
        setBrowser(undefined);
      }
    }
  };
  useEffect(() => {
    if (initialAction.kind === "oauth") void submit(initialAction);
  }, []);
  const submission = selected?.kind === "oauth" ? retryAction : selected;
  return (
    <View>
      <SheetModal
        visible={!!selected}
        onRequestClose={close}
        onBackdropPress={() => {}}
        keyboardAvoiding
      >
        <View style={styles.sheet}>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.content}
          >
            <Text style={styles.title}>
              {selected?.secret?.ghostName ??
                selected?.connection?.ghostName ??
                t("plugins.connectAccount")}
            </Text>
            <Text style={styles.body}>{submission?.title ?? selected?.title}</Text>
            {selected?.secret?.intro || selected?.connection?.intro ? (
              <Text style={styles.hint}>
                {selected.secret?.intro ?? selected.connection?.intro}
              </Text>
            ) : null}
            {selected?.kind === "secret" ? (
              <>
                <Text style={styles.hint}>{selected.secret?.description}</Text>
                <Text style={styles.body}>{selected.secret?.fieldLabel}</Text>
                <TextInput
                  accessibilityLabel={selected.secret?.fieldLabel}
                  value={secret}
                  onChangeText={setSecret}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="none"
                  autoComplete="off"
                  editable={!busy}
                  maxLength={selected.secret?.maxLength}
                  style={styles.input}
                />
                <Text style={styles.hint}>
                  {selected.secret?.fieldDescription}
                </Text>
              </>
            ) : null}
            {selected?.kind === "connection" ? (
              <>
                <Text style={styles.hint}>
                  {selected.connection?.description}
                </Text>
                <TextInput
                  accessibilityLabel={t("plugins.connectionHost")}
                  placeholder={t("plugins.connectionHost")}
                  placeholderTextColor={colors.textPlaceholder}
                  value={host}
                  onChangeText={setHost}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!busy}
                  maxLength={512}
                  style={styles.input}
                />
                <TextInput
                  accessibilityLabel={t("plugins.connectionToken")}
                  placeholder={t("plugins.connectionToken")}
                  placeholderTextColor={colors.textPlaceholder}
                  value={secret}
                  onChangeText={setSecret}
                  secureTextEntry
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="none"
                  autoComplete="off"
                  editable={!busy}
                  maxLength={4096}
                  style={styles.input}
                />
              </>
            ) : null}
            {browser ? (
              <>
                <Text style={styles.hint}>{new URL(browser.url).hostname}</Text>
                {browser.code ? (
                  <Pressable
                    style={styles.row}
                    accessibilityRole="button"
                    onPress={() => {
                      void codeClipboard.copy(browser.code!).catch(() => {});
                    }}
                  >
                    <Text style={styles.body}>
                      {browser.code} · {t("plugins.copyCode")}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            ) : null}
            {lostReply && !busy ? <Text style={styles.hint}>{t("plugins.authorizationDisconnected")}</Text> : null}
            {busy ? (
              <View style={styles.row}>
                <ActivityIndicator color={colors.textSecondary} />
                <Text style={styles.hint}>
                  {t("plugins.waitingAuthorization")}
                </Text>
              </View>
            ) : null}
            <View style={styles.buttons}>
              <Pressable
                accessibilityRole="button"
                style={styles.button}
                onPress={close}
              >
                <Text style={styles.body}>{t("plugins.cancel")}</Text>
              </Pressable>
              {selected?.kind !== "oauth" || (disconnected && !busy) ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={
                    busy ||
                    (selected?.kind === "oauth"
                      ? disabled || link.status !== "online" || !retryAction
                      : !secret.trim()) ||
                    (selected?.kind === "connection" && !host.trim())
                  }
                  style={[styles.button, styles.primary]}
                  onPress={() => {
                    if (submission) void submit(submission);
                  }}
                >
                  <Text style={styles.ctaText}>
                    {selected?.kind === "oauth" ? t("plugins.retry") : t("plugins.saveConfiguration")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </ScrollView>
        </View>
      </SheetModal>
    </View>
  );
}
const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    row: {
      minHeight: 44,
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      paddingVertical: spacing.sm,
    },
    sheet: {
      backgroundColor: colors.surfaceElevated,
      borderTopLeftRadius: radius.container,
      borderTopRightRadius: radius.container,
      maxHeight: "90%",
    },
    content: { padding: spacing.lg, gap: spacing.md },
    title: {
      fontSize: typeScale.title,
      lineHeight: lineHeight.title,
      fontWeight: fontWeight.semibold,
      color: colors.textPrimary,
    },
    body: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
      color: colors.textPrimary,
    },
    hint: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      color: colors.textTertiary,
    },
    input: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      color: colors.textPrimary,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      borderRadius: radius.control,
      paddingHorizontal: spacing.md,
      minHeight: 44,
    },
    buttons: { flexDirection: "row", gap: spacing.sm },
    button: {
      minHeight: 44,
      paddingHorizontal: spacing.md,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      borderRadius: radius.control,
    },
    primary: { backgroundColor: colors.cta },
    ctaText: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
      color: colors.ctaText,
    },
  });

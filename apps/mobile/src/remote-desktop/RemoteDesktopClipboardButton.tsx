import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import { ClipboardList, ClipboardPaste, Check } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { clipboardSyncErrorCode } from "@cindy/device-link";
import {
  NativePullDownMenu,
  usesNativePullDownMenu,
} from "@/platform/chrome/NativePullDownMenu";
import { Text } from "@/components/AppText";
import { MainWindowActionButton } from "@/components/MobilePrimitives";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import {
  useTheme,
  radius,
  iconSize,
  iconStroke,
  lineHeight,
  spacing,
  typeScale,
} from "@/theme";

export function RemoteDesktopClipboardButton({
  enabled,
  supported,
  autoSync = false,
  transfer,
  tint,
}: {
  tint?: string;
  enabled: boolean;
  supported: boolean;
  autoSync?: boolean;
  transfer(action: "copy" | "paste"): Promise<void>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const iconColor = tint ?? colors.textPrimary;
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const loadingVisible = useRef(false);
  const loadingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [done, setDone] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (loadingTimer.current) clearTimeout(loadingTimer.current);
    };
  }, []);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 1800);
    return () => clearTimeout(timer);
  }, [done]);
  const run = async (action: string) => {
    if (
      !enabled ||
      pending.current ||
      (action !== "copy" && action !== "paste")
    )
      return;
    if (!supported) {
      Alert.alert(
        t("remoteDesktop.clipboard"),
        t("remoteDesktop.clipboardUpgrade"),
      );
      return;
    }
    pending.current = true;
    setBusy(true);
    setDone(false);
    loadingTimer.current = setTimeout(() => {
      if (!mounted.current || !pending.current) return;
      loadingVisible.current = true;
      setLoading(true);
    }, 400);
    try {
      await transfer(action);
      if (mounted.current) setDone(true);
    } catch (error) {
      const code = clipboardSyncErrorCode(error);
      console.warn("[remote-clipboard] transfer failed", { action, code });
      if (mounted.current) {
        const message = t(
          code === "CLIPBOARD_UPGRADE"
            ? "remoteDesktop.clipboardUpgrade"
            : code === "CLIPBOARD_UNSUPPORTED"
              ? "remoteDesktop.clipboardUnsupported"
              : code === "CLIPBOARD_EMPTY"
                ? "remoteDesktop.clipboardEmpty"
                : code === "CLIPBOARD_TOO_LONG"
                  ? "remoteDesktop.clipboardTooLong"
                  : code !== "CLIPBOARD_NOT_ALLOWED" &&
                      /PERMISSION|DENIED|NOT_ALLOWED/.test(code)
                    ? "remoteDesktop.clipboardSyncPermission"
                    : action === "copy"
                      ? "remoteDesktop.clipboardCopyFailed"
                      : "remoteDesktop.clipboardPasteFailed",
        );
        if (loadingVisible.current) setFailure(message);
        else Alert.alert(t("remoteDesktop.clipboard"), message);
      }
    } finally {
      pending.current = false;
      if (loadingTimer.current) clearTimeout(loadingTimer.current);
      loadingTimer.current = null;
      loadingVisible.current = false;
      if (mounted.current) {
        setBusy(false);
        setLoading(false);
      }
    }
  };
  const actions = [
    {
      id: "copy",
      title: t("remoteDesktop.copyToPhone"),
      image: "doc.on.doc",
      disabled: !enabled || busy,
    },
    {
      id: "paste",
      title: t("remoteDesktop.pasteFromPhone"),
      image: "doc.on.clipboard",
      disabled: !enabled || busy,
    },
  ];
  const buttonBody = busy ? (
    <ActivityIndicator size="small" color={iconColor} />
  ) : done ? (
    <View accessibilityLabel={t("remoteDesktop.clipboardDone")}>
      <Check
        size={iconSize.action}
        strokeWidth={iconStroke.regular}
        color={iconColor}
      />
    </View>
  ) : autoSync ? (
    <ClipboardPaste
      size={iconSize.action}
      strokeWidth={iconStroke.regular}
      color={iconColor}
    />
  ) : (
    <ClipboardList
      size={iconSize.action}
      strokeWidth={iconStroke.regular}
      color={iconColor}
    />
  );
  return (
    <>
      {autoSync ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("remoteDesktop.pasteFromPhone")}
          accessibilityState={{ disabled: !enabled || busy, busy }}
          disabled={!enabled || busy}
          onPress={() => {
            void run("paste");
          }}
          style={({ pressed }) => [
            styles.button,
            !enabled && styles.disabled,
            pressed && mobileInteractionStyles.pressed,
          ]}
        >
          {buttonBody}
        </Pressable>
      ) : (
        <NativePullDownMenu
          actions={actions}
          disabled={!enabled || busy}
          onAction={(action) => {
            void run(action);
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("remoteDesktop.clipboard")}
            accessibilityState={{ disabled: !enabled || busy, busy }}
            disabled={!enabled || busy}
            onPress={
              usesNativePullDownMenu()
                ? undefined
                : () =>
                    Alert.alert(t("remoteDesktop.clipboard"), undefined, [
                      ...actions.map((action) => ({
                        text: action.title,
                        onPress: () => {
                          void run(action.id);
                        },
                      })),
                      { text: t("remoteDesktop.close"), style: "cancel" },
                    ])
            }
            style={({ pressed }) => [
              styles.button,
              !enabled && styles.disabled,
              pressed && mobileInteractionStyles.pressed,
            ]}
          >
            {buttonBody}
          </Pressable>
        </NativePullDownMenu>
      )}
      <Modal
        transparent
        animationType="none"
        visible={loading || failure !== null}
        onRequestClose={() => {
          if (!pending.current) setFailure(null);
        }}
        supportedOrientations={["portrait", "landscape"]}
        statusBarTranslucent
      >
        <View style={[styles.backdrop, { backgroundColor: colors.overlay }]}>
          <View
            accessibilityViewIsModal
            accessibilityLiveRegion="polite"
            accessibilityState={{ busy: loading }}
            style={[
              styles.loadingCard,
              {
                backgroundColor: colors.surfaceElevated,
                borderColor: colors.border,
              },
            ]}
          >
            {loading && (
              <ActivityIndicator size="large" color={colors.textPrimary} />
            )}
            <Text style={[styles.loadingText, { color: colors.textPrimary }]}>
              {failure ?? t("remoteDesktop.clipboardTransferring")}
            </Text>
            {failure !== null && (
              <MainWindowActionButton
                action={{
                  label: t("remoteDesktop.close"),
                  onPress: () => setFailure(null),
                }}
                style={styles.dismiss}
              />
            )}
          </View>
        </View>
      </Modal>
    </>
  );
}
const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    padding: spacing.lg,
  },
  loadingCard: {
    width: 280,
    maxWidth: "100%",
    alignItems: "center",
    gap: spacing.md,
    padding: spacing.lg,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
  },
  loadingText: {
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    textAlign: "center",
  },
  dismiss: { alignSelf: "stretch" },
  button: {
    width: 44,
    height: 44,
    borderRadius: radius.pill,
    justifyContent: "center",
    alignItems: "center",
  },
  disabled: { opacity: 0.4 },
});

import { useRef } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import { useTranslation } from "react-i18next";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  PluginNativeIntent as Intent,
  PluginPageFetchResult,
} from "@cindy/device-link";
import { SheetModal } from "@/session/SheetModal";
import { Text } from "@/components/AppText";
import { HtmlWebsiteBrowser } from "@/session/HtmlWebsiteBrowser";
import { PluginWebPreview } from "./PluginWebPreview";
import type { PreviewReader } from "./pluginPreviewTransfer";
import { PluginScheduleDraft } from "./PluginScheduleDraft";
import { PluginMediaViewer } from "./PluginMediaViewer";
import {
  fontWeight,
  lineHeight,
  spacing,
  typeScale,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";

export function PluginNativeIntent({
  intent,
  deviceId,
  onClose,
  readPreview,
  readMedia,
  reconnecting = false,
  pushRefreshActive = true,
  minimized,
  onMinimize,
}: {
  intent: Intent;
  deviceId: string;
  onClose(): void;
  readPreview: PreviewReader;
  reconnecting?: boolean;
  readMedia(path: string, offset: number): Promise<PluginPageFetchResult>;
  pushRefreshActive?: boolean;
  minimized?: boolean;
  onMinimize?(): void;
}) {
  const { t } = useTranslation(),
    styles = useThemedStyles(makeStyles),
    insets = useSafeAreaInsets();
  const closed = useRef(Promise.resolve()).current;
  const local =
    intent.kind === "preview" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(new URL(intent.url).hostname);
  if (intent.kind === "schedule")
    return (
      <PluginScheduleDraft
        intent={intent}
        deviceId={deviceId}
        onClose={onClose}
        pushRefreshActive={pushRefreshActive}
      />
    );
  if (intent.kind === "media")
    return (
      <PluginMediaViewer intent={intent} read={readMedia} onClose={onClose} />
    );
  if (intent.kind !== "preview")
    return (
      <SheetModal visible onRequestClose={onClose} onBackdropPress={() => {}}>
        <View style={styles.fallback}>
          <Text style={styles.body}>{intent.ghostName}</Text>
          <Text style={styles.hint}>{t("plugins.unsupportedOperation")}</Text>
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={onClose}
          >
            <Text style={styles.body}>{t("plugins.returnToPlugin")}</Text>
          </Pressable>
        </View>
      </SheetModal>
    );
  const cover = reconnecting ? <View style={styles.cover} accessibilityViewIsModal><ActivityIndicator /></View> : null;
  if (local) return (
    <PluginWebPreview key={intent.id} intent={intent} deviceId={deviceId} read={readPreview} onClose={onClose} cover={cover}
      minimized={minimized} onMinimize={onMinimize} />
  );
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View
        style={[
          styles.root,
          {
            paddingTop: insets.top,
            paddingBottom: insets.bottom,
            paddingLeft: insets.left,
            paddingRight: insets.right,
          },
        ]}
      >
        <View style={styles.header}>
          <Text style={styles.body}>{intent.ghostName}</Text>
          <Pressable
            accessibilityRole="button"
            style={styles.button}
            onPress={onClose}
          >
            <Text style={styles.body}>{t("plugins.returnToPlugin")}</Text>
          </Pressable>
        </View>
        <HtmlWebsiteBrowser
          visit={{ url: intent.url, snapshotClosed: closed }}
          insets={{ top: 0, bottom: 44, left: 0, right: 0 }}
          chrome={{ top: 0, bottom: 0, left: 0, right: 0, standalone: true, onClose }}
          onReturn={onClose}
        />
        {cover}
      </View>
    </Modal>
  );
}
const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    cover: { ...StyleSheet.absoluteFill, backgroundColor: colors.surface, justifyContent: 'center' },
    fallback: { padding: spacing.lg, backgroundColor: colors.surfaceElevated },
    root: { flex: 1, backgroundColor: colors.surface },
    header: {
      minHeight: 44,
      paddingHorizontal: spacing.md,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      gap: spacing.sm,
    },
    button: { minHeight: 44, paddingVertical: spacing.sm },
    body: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
      color: colors.textPrimary,
    },
    hint: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
      padding: spacing.md,
    },
  });

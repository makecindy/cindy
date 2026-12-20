import { TaskTagsPanel } from "./TaskTags";
import { SessionContextHeader } from "./SessionContextHeader";
import { SessionActionSheetFrame } from "./SessionActionSheetFrame";
import type { RemoteSession } from "./types";
import { Fragment, useEffect, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import {
  Archive,
  Clock,
  ArchiveRestore,
  Folder,
  GitFork,
  Link2,
  Mail,
  MailOpen,
  Pencil,
  Sparkles,
  Pin,
  PinOff,
  Trash2,
  type LucideIcon,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { BlurBackdrop } from "@/session/BlurBackdrop";
import {
  buildSessionActionMenu,
  type SessionSwipeAction,
} from "@/session/swipeRowRegistry";
import {
  iconSize,
  iconStroke,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
} from "@/theme/tokens";

const ACTION_ICONS: Record<SessionSwipeAction, LucideIcon> = {
  archive: Archive,
  snooze: Clock,
  wake: Clock,
  delete: Trash2,
  markRead: MailOpen,
  markUnread: Mail,
  pin: Pin,
  rename: Pencil,
  aiRename: Sparkles,
  fork: GitFork,
  restore: ArchiveRestore,
  unpin: PinOff,
};

export function SessionActionSheet({
  session,
  inboxMode = false,
  allowAiRename,
  allowFork,
  allowMarkUnread,
  allowMarkRead,
  copyLink,
  onAction,
  onMove,
  onOpenSharing,
  sharingOnly = false,
  onClose,
  onClosed,
  pinnedAt,
  status,
  visible,
}: {
  session?: RemoteSession | null;
  inboxMode?: boolean;
  allowAiRename?: boolean;
  allowFork?: boolean;
  allowMarkUnread?: boolean;
  allowMarkRead?: boolean;
  copyLink?: { label: string; onPress(): void };
  onAction(action: SessionSwipeAction): void;
  onMove?(): void;
  onOpenSharing?(): void;
  sharingOnly?: boolean;
  onClose(): void;
  onClosed?(): void;
  pinnedAt: string | null | undefined;
  status?: string | null;
  visible: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const [tagsExpanded, setTagsExpanded] = useState(false);
  useEffect(() => {
    if (!visible) setTagsExpanded(false);
  }, [visible]);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const nativeSheet = Platform.OS === "android";
  const menu = sharingOnly ? [] : buildSessionActionMenu(pinnedAt, status, inboxMode ? session ?? undefined : undefined, allowAiRename, allowFork, allowMarkUnread, allowMarkRead);

  return (
    <SessionActionSheetFrame
      visible={visible}
      onClose={onClose}
      onClosed={onClosed}
    >
      <View style={[styles.actionCard, nativeSheet && styles.nativeCard]}>
        {!nativeSheet && (
          <BlurBackdrop
            intensity={32}
            overlayColor={colors.sheetActionSurface}
          />
        )}
        {session && !tagsExpanded && <SessionContextHeader session={session} />}
        {!tagsExpanded &&
          menu
            .filter(
              (item) =>
                !item.destructive &&
                item.action !== "archive" &&
                item.action !== "restore",
            )
            .map((item) => {
              const IconComponent = ACTION_ICONS[item.action];
              const color = item.destructive
                ? colors.destructive
                : colors.textPrimary;
              return (
                <Fragment key={item.action}>
                  {copyLink && (item.action === "pin" || item.action === "unpin") ? (
                    <Pressable accessibilityRole="button" accessibilityLabel={copyLink.label}
                      onPress={copyLink.onPress} style={({ pressed }) => [styles.actionRow, pressed && styles.pressed]}
                      testID="home.sessionActions.copyLink">
                      <Link2 color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
                      <Text style={styles.actionLabel}>{copyLink.label}</Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityLabel={item.label}
                    accessibilityRole="button"
                    onPress={() => onAction(item.action)}
                    style={({ pressed }) => [
                      styles.actionRow,
                      pressed && styles.pressed,
                    ]}
                    testID={`home.sessionActions.${item.action}`}
                  >
                    <IconComponent
                      color={color}
                      size={iconSize.lg}
                      strokeWidth={iconStroke.regular}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.actionLabel,
                        item.destructive && styles.actionLabelDanger,
                      ]}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                </Fragment>
              );
            })}
        {!tagsExpanded && onMove ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t('session.menu.moveToProject')}
            onPress={onMove} style={({ pressed }) => [styles.actionRow, pressed && styles.pressed]}
            testID="home.sessionActions.move">
            <Folder color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
            <Text style={styles.actionLabel}>{t('session.menu.moveToProject')}</Text>
          </Pressable>
        ) : null}
        {!tagsExpanded && onOpenSharing ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t('sharedTask.title')}
            onPress={onOpenSharing} style={({ pressed }) => [styles.actionRow, pressed && styles.pressed]}
            testID="session.sharingButton">
            <Link2 color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
            <Text style={styles.actionLabel}>{t('sharedTask.title')}</Text>
          </Pressable>
        ) : null}
        {visible && session && !sharingOnly && (
          <TaskTagsPanel
            key={`${session.canonicalDeviceId ?? session.deviceLinkDeviceId}:${session.id}`}
            session={session}
            expanded={tagsExpanded}
            onExpandedChange={setTagsExpanded}
          />
        )}
        {!tagsExpanded &&
          menu
            .filter(
              (item) =>
                item.destructive ||
                item.action === "archive" ||
                item.action === "restore",
            )
            .map((item) => {
              const IconComponent = ACTION_ICONS[item.action];
              const color = item.destructive
                ? colors.destructive
                : colors.textPrimary;
              return (
                <Pressable
                  accessibilityLabel={item.label}
                  accessibilityRole="button"
                  key={item.action}
                  onPress={() => onAction(item.action)}
                  style={({ pressed }) => [
                    styles.actionRow,
                    pressed && styles.pressed,
                  ]}
                  testID={`home.sessionActions.${item.action}`}
                >
                  <IconComponent
                    color={color}
                    size={iconSize.lg}
                    strokeWidth={iconStroke.regular}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.actionLabel,
                      item.destructive && styles.actionLabelDanger,
                    ]}
                  >
                    {item.label}
                  </Text>
                </Pressable>
              );
            })}
      </View>
      <Pressable
        accessibilityLabel={t("session.common.cancel")}
        accessibilityRole="button"
        onPress={onClose}
        style={({ pressed }) => [
          styles.cancelCard,
          nativeSheet && styles.nativeCancel,
          pressed && styles.pressed,
        ]}
        testID="home.sessionActions.cancel"
      >
        {!nativeSheet && (
          <BlurBackdrop
            intensity={32}
            overlayColor={colors.sheetActionSurface}
          />
        )}
        <Text style={styles.cancelText}>{t("session.common.cancel")}</Text>
      </Pressable>
    </SessionActionSheetFrame>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    nativeCard: {
      borderWidth: 0,
    },
    nativeCancel: {
      backgroundColor: colors.surfaceChip,
      borderWidth: 0,
      borderRadius: radius.pill,
    },
    actionCard: {
      backgroundColor: "transparent",
      borderColor: colors.sheetActionBorder,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: "hidden",
    },
    actionRow: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.md,
      minHeight: 54,
      paddingHorizontal: spacing.lg,
    },
    actionLabel: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
    },
    actionLabelDanger: {
      color: colors.destructive,
    },
    cancelCard: {
      alignItems: "center",
      backgroundColor: "transparent",
      borderColor: colors.sheetActionBorder,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      justifyContent: "center",
      minHeight: 54,
    },
    cancelText: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.bodySmall,
    },
    pressed: {
      opacity: 0.72,
    },
  });

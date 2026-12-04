/**
 * RemoteDesktopAiActionBar —— Mobile 远程桌面视图的「AI 快捷介入动作条」（纯 JS/TS，零冷更）。
 *
 * 1. 「截当前画面发给当前任务」：通过同账号 thumbnail 通道抓当前帧，复用 composerAttachmentInbox
 *    标注/图片通路交接给关联任务。严禁在敏感 input-handoff 密码输入态下启用抓帧，守住不留痕红线。
 * 2. 「人工操作完成，交还给 Agent」：一键向关联任务投递明确的继续信号并回到任务页。
 */
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Camera, CheckCircle2, Lock } from 'lucide-react-native';
import {
  REMOTE_DESKTOP_THUMBNAIL_CHANNEL,
  parseRemoteDesktopThumbnailResponse,
  type RemoteDesktopThumbnailScreenTarget,
} from '@cindy/device-link';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import {
  queueComposerAnnotationSubmission,
  queueRemoteDesktopHandBack,
} from '@/session/composerAttachmentInbox';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

export interface MobileRemoteDesktopAiActionBarProps {
  deviceId: string;
  sessionId: string;
  accountKey: string;
  ready: boolean;
  /** True while this viewer screen is currently focused/foreground. Leaving discards late captures. */
  active?: boolean;
  /** Active display ID currently viewed on the host; forwarded so multi-monitor captures match what the user sees. */
  displayId?: string;
  /** Active plugin live screen currently viewed; forwarded so plugin captures never fall back to host desktop. */
  screen?: RemoteDesktopThumbnailScreenTarget;
  /** True when opened from a sensitive input-handoff request or host reports active password handoff. */
  sensitiveHandoffActive: boolean;
  invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>;
  onReturnToTask: () => void;
  onNotice?: (message: string) => void;
}

export function RemoteDesktopAiActionBar({
  deviceId,
  sessionId,
  accountKey,
  ready,
  active = true,
  displayId,
  screen,
  sensitiveHandoffActive,
  invoke,
  onReturnToTask,
  onNotice,
}: MobileRemoteDesktopAiActionBarProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [busyAction, setBusyAction] = useState<'frame' | 'handBack' | null>(null);

  const screenKey = screen
    ? `${screen.plugin}|${screen.id}|${screen.pluginIdentity ?? ''}`
    : '';
  const scopeRef = useRef({
    mounted: true,
    active,
    accountKey,
    sessionId,
    deviceId,
  });
  scopeRef.current = {
    mounted: scopeRef.current.mounted,
    active,
    accountKey,
    sessionId,
    deviceId,
  };
  const actionGenRef = useRef(0);

  useEffect(() => {
    actionGenRef.current += 1;
    setBusyAction(null);
  }, [accountKey, sessionId, deviceId, active]);

  useEffect(() => {
    scopeRef.current.mounted = true;
    return () => {
      scopeRef.current.mounted = false;
      actionGenRef.current += 1;
    };
  }, []);

  const captureDisabled = !ready || !active || sensitiveHandoffActive || busyAction !== null;
  const handBackDisabled = !ready || !active || busyAction !== null;

  const isStillCurrent = (
    originGen: number,
    originAccountKey: string,
    originSessionId: string,
    originDeviceId: string,
  ): boolean => {
    const cur = scopeRef.current;
    return (
      cur.mounted &&
      cur.active &&
      actionGenRef.current === originGen &&
      cur.accountKey === originAccountKey &&
      cur.sessionId === originSessionId &&
      cur.deviceId === originDeviceId
    );
  };

  const handleSendFrame = async () => {
    if (captureDisabled) {
      if (sensitiveHandoffActive) {
        onNotice?.(t('remoteDesktop.aiBar.captureBlockedSensitive'));
      }
      return;
    }
    const originGen = actionGenRef.current;
    const originAccountKey = accountKey;
    const originSessionId = sessionId;
    const originDeviceId = deviceId;
    const originDisplayId = displayId;
    const originScreen = screen ? { ...screen } : undefined;
    setBusyAction('frame');
    try {
      const raw = await invoke(originDeviceId, REMOTE_DESKTOP_THUMBNAIL_CHANNEL, [
        {
          version: 1,
          maxWidth: 640,
          format: 'jpeg',
          ...(originScreen
            ? { screen: originScreen }
            : originDisplayId
              ? { displayId: originDisplayId }
              : {}),
        },
      ]);
      // Discard late results if the user switched account, changed task, or left the viewer.
      if (!isStillCurrent(originGen, originAccountKey, originSessionId, originDeviceId)) {
        return;
      }
      const parsed = parseRemoteDesktopThumbnailResponse(raw);
      if (parsed?.status === 'sensitive-handoff' || parsed?.attention?.activeHandoffPassword) {
        onNotice?.(t('remoteDesktop.aiBar.captureBlockedSensitive'));
        return;
      }
      if (!parsed || parsed.status !== 'ok') {
        onNotice?.(t('remoteDesktop.aiBar.captureFailed'));
        return;
      }
      queueComposerAnnotationSubmission(originSessionId, {
        displayUri: `data:image/${parsed.format};base64,${parsed.dataBase64}`,
        strokes: [],
        mimeType: `image/${parsed.format}`,
        naturalWidth: parsed.width,
        naturalHeight: parsed.height,
        accountKey: originAccountKey,
      });
      if (isStillCurrent(originGen, originAccountKey, originSessionId, originDeviceId)) {
        onReturnToTask();
      }
    } catch {
      if (isStillCurrent(originGen, originAccountKey, originSessionId, originDeviceId)) {
        onNotice?.(t('remoteDesktop.aiBar.captureFailed'));
      }
    } finally {
      if (
        scopeRef.current.mounted &&
        actionGenRef.current === originGen &&
        scopeRef.current.accountKey === originAccountKey
      ) {
        setBusyAction(null);
      }
    }
  };

  const handleHandBack = () => {
    if (handBackDisabled) return;
    const originGen = actionGenRef.current;
    const originAccountKey = accountKey;
    const originSessionId = sessionId;
    const originDeviceId = deviceId;
    setBusyAction('handBack');
    try {
      if (!isStillCurrent(originGen, originAccountKey, originSessionId, originDeviceId)) {
        return;
      }
      queueRemoteDesktopHandBack(originSessionId, {
        accountKey: originAccountKey,
        text: t('remoteDesktop.aiBar.handBackPrompt'),
      });
      if (isStillCurrent(originGen, originAccountKey, originSessionId, originDeviceId)) {
        onReturnToTask();
      }
    } finally {
      if (scopeRef.current.mounted && actionGenRef.current === originGen) {
        setBusyAction(null);
      }
    }
  };
  void screenKey;

  return (
    <View style={styles.bar} testID="remoteDesktop.aiActionBar">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          sensitiveHandoffActive
            ? t('remoteDesktop.aiBar.captureBlockedSensitive')
            : t('remoteDesktop.aiBar.sendFrame')
        }
        accessibilityState={{ disabled: captureDisabled }}
        disabled={captureDisabled}
        onPress={() => void handleSendFrame()}
        style={({ pressed }) => [
          styles.secondaryButton,
          captureDisabled && styles.disabled,
          pressed && !captureDisabled && mobileInteractionStyles.pressed,
        ]}
        testID="remoteDesktop.aiSendFrame"
      >
        {busyAction === 'frame' ? (
          <ActivityIndicator color={colors.textPrimary} size="small" />
        ) : sensitiveHandoffActive ? (
          <Lock color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        ) : (
          <Camera color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        )}
        <Text numberOfLines={1} style={[styles.secondaryLabel, captureDisabled && styles.disabledLabel]}>
          {t('remoteDesktop.aiBar.sendFrame')}
        </Text>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('remoteDesktop.aiBar.handBack')}
        accessibilityState={{ disabled: handBackDisabled }}
        disabled={handBackDisabled}
        onPress={handleHandBack}
        style={({ pressed }) => [
          styles.primaryButton,
          handBackDisabled && styles.disabled,
          pressed && !handBackDisabled && mobileInteractionStyles.pressed,
        ]}
        testID="remoteDesktop.aiHandBack"
      >
        <CheckCircle2 color={colors.ctaText} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        <Text numberOfLines={1} style={styles.primaryLabel}>
          {t('remoteDesktop.aiBar.handBack')}
        </Text>
      </Pressable>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    bar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
      borderRadius: radius.pill,
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      maxWidth: '94%',
    },
    secondaryButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      minHeight: 36,
      borderRadius: radius.pill,
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      flexShrink: 1,
    },
    primaryButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      minHeight: 36,
      borderRadius: radius.pill,
      backgroundColor: colors.cta,
      flexShrink: 1,
    },
    secondaryLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
      flexShrink: 1,
    },
    primaryLabel: {
      color: colors.ctaText,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
      flexShrink: 1,
    },
    disabled: {
      opacity: 0.5,
    },
    disabledLabel: {
      color: colors.textTertiary,
    },
  });

/**
 * DeviceIconEditorSheet —— 移动端设备图标编辑器（一期：本地化，按账号持久化）。
 * ---------------------------------------------------------------------------
 * 能力与桌面 DeviceIconEditorDialog 对齐：
 *   1. 恢复默认（自动硬件形态识别 / 官方云主机 Cindy / OS 平台标志）；
 *   2. 39 套精选预设图标网格（硬件形态 / Linux 发行版 / 系统标志 / 场景角色）；
 *   3. 从相册选图，端侧裁切缩放为 48×48 PNG 缩略图。
 */

import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Reanimated, { cubicBezier, Easing, withTiming } from 'react-native-reanimated';
import { ImagePlus, RotateCcw } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  DEVICE_PRESET_ICON_IDS,
  isDeviceCustomImage,
  resolveAutoDevicePreset,
  type DeviceCustomIcon,
} from '@cindy/maker-shared/device-icons';
import { Text } from '@/components/AppText';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { playHaptic } from '@/platform/haptics';
import { FormSheet } from '@/session/FormSheet';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, motionDuration, motionEasing, radius, spacing, textStyles } from '@/theme/tokens';
import { MobileDeviceIcon } from './MobileDeviceIcon';
import {
  currentMobileDeviceIconAccountKey,
  hydrateMobileDeviceIcons,
  isOfficialCloudDevice,
  setMobileDeviceCustomIcon,
} from './mobileDeviceIconStore';

export interface MobileDeviceIconEditorTarget {
  deviceId: string;
  name: string;
  platform: string | null;
  isMobile?: boolean;
  isCloudHost?: boolean;
  modelLabel?: string | null;
  osVersion?: string | null;
  app?: string | null;
}

/** 网格每列的最小宽度:44pt 触控格 + 两侧呼吸;列数随面板宽度取整,格子均分整行。 */
const GRID_MIN_COLUMN_WIDTH = 52;
const GRID_DEFAULT_COLUMNS = 7;
const GRID_MIN_COLUMNS = 5;

const HERO_SWAP_SCALE = 0.86;
const heroEnterEasing = Easing.bezier(...motionEasing.out);
const heroExitEasing = Easing.bezier(...motionEasing.in);
const SELECTION_EASING = cubicBezier(...motionEasing.out);

// 预览大图换图标:旧图标原地淡出略缩,新图标由略小处落定,两者交叠成一次交叉淡化。
function heroEnter() {
  'worklet';
  const config = { duration: motionDuration.base, easing: heroEnterEasing };
  return {
    initialValues: { opacity: 0, transform: [{ scale: HERO_SWAP_SCALE }] },
    animations: {
      opacity: withTiming(1, config),
      transform: [{ scale: withTiming(1, config) }],
    },
  };
}

function heroExit() {
  'worklet';
  const config = { duration: motionDuration.exit, easing: heroExitEasing };
  return {
    initialValues: { opacity: 1, transform: [{ scale: 1 }] },
    animations: {
      opacity: withTiming(0, config),
      transform: [{ scale: withTiming(HERO_SWAP_SCALE, config) }],
    },
  };
}

function iconChoiceKey(value: DeviceCustomIcon | null): string {
  return value === null ? 'default' : isDeviceCustomImage(value) ? 'custom' : value;
}

export function DeviceIconEditorSheet({
  target,
  visible,
  onClose,
}: {
  target: MobileDeviceIconEditorTarget | null;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [initial, setInitial] = useState<DeviceCustomIcon | null>(null);
  const [loadedTarget, setLoadedTarget] = useState<string | null>(null);
  const [icon, setIcon] = useState<DeviceCustomIcon | null>(null);
  const [uploadedImage, setUploadedImage] = useState<DeviceCustomIcon | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [columns, setColumns] = useState(GRID_DEFAULT_COLUMNS);
  const motion = useReduceMotionEnabled() === false;
  const mounted = useRef(true);
  const accountKey = currentMobileDeviceIconAccountKey();
  const deviceId = target?.deviceId;
  const targetKey = JSON.stringify([accountKey, deviceId]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!visible || !deviceId) return;
    let active = true;
    void hydrateMobileDeviceIcons(accountKey).then((icons) => {
      if (!active) return;
      const saved = icons[deviceId] ?? null;
      setInitial(saved);
      setIcon(saved);
      setUploadedImage(isDeviceCustomImage(saved) ? saved : null);
      setError('');
      setLoadedTarget(targetKey);
    });
    return () => {
      active = false;
      setLoadedTarget(null);
    };
  }, [accountKey, deviceId, targetKey, visible]);

  if (!target) return null;

  const isCloudHost = target.isCloudHost ?? isOfficialCloudDevice(target.deviceId);
  const autoPreset = resolveAutoDevicePreset({
    platform: target.platform,
    isMobile: target.isMobile,
    isCloudHost,
    modelLabel: target.modelLabel,
    osVersion: target.osVersion,
    name: target.name,
    app: target.app,
  });

  const ready = loadedTarget === targetKey;
  const changed = ready && icon !== initial;
  const currentSelectionLabel =
    icon === null
      ? isCloudHost
        ? t('devices.management.iconEditor.defaultCloudHint')
        : autoPreset
          ? t('devices.management.iconEditor.defaultDetectedHint', {
              label: t(`devices.management.iconEditor.presets.${autoPreset}`),
            })
          : t('devices.management.iconEditor.defaultPlatformHint')
      : isDeviceCustomImage(icon)
        ? t('devices.management.iconEditor.ownImage')
        : t(`devices.management.iconEditor.presets.${icon}`);

  const choices: Array<{ value: DeviceCustomIcon | null; label: string }> = [
    { value: null, label: t('devices.management.iconEditor.default') },
    ...(uploadedImage
      ? [{ value: uploadedImage, label: t('devices.management.iconEditor.ownImage') }]
      : []),
    ...DEVICE_PRESET_ICON_IDS.map((preset) => ({
      value: preset,
      label: t(`devices.management.iconEditor.presets.${preset}`),
    })),
  ];

  const pickCustomImage = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const picker = await import('expo-image-picker');
      const result = await picker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 1,
      });
      if (result.canceled || !result.assets[0]) return;
      const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator');
      const { File } = await import('expo-file-system');
      const context = ImageManipulator.manipulate(result.assets[0].uri);
      context.resize({ width: 48, height: 48 });
      let rendered: Awaited<ReturnType<typeof context.renderAsync>> | undefined;
      try {
        rendered = await context.renderAsync();
        const saved = await rendered.saveAsync({
          format: SaveFormat.PNG,
          base64: true,
        });
        try {
          new File(saved.uri).delete();
        } catch {
          // Best-effort temp cleanup.
        }
        const dataUrl = saved.base64 ? `data:image/png;base64,${saved.base64}` : '';
        if (!isDeviceCustomImage(dataUrl)) {
          throw new Error('invalid device icon thumbnail');
        }
        if (mounted.current) {
          setUploadedImage(dataUrl);
          setIcon(dataUrl);
        }
      } finally {
        rendered?.release();
        context.release();
      }
    } catch {
      if (mounted.current) setError(t('devices.management.iconEditor.imageError'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const chooseIcon = (value: DeviceCustomIcon | null) => {
    if (value === icon) return;
    playHaptic('selection');
    setIcon(value);
  };

  const handleSave = async () => {
    if (busy || !changed) return;
    setBusy(true);
    setError('');
    try {
      const applied = await setMobileDeviceCustomIcon(target.deviceId, icon, accountKey);
      if (!mounted.current) return;
      if (applied) onClose();
      else setError(t('devices.management.iconEditor.saveError'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <FormSheet
      visible={visible}
      title={t('devices.management.iconEditor.title')}
      onClose={() => {
        if (!busy) onClose();
      }}
      preventDismiss={busy}
      leadingAction={{
        label: t('devices.management.iconEditor.cancel'),
        onPress: onClose,
        disabled: busy,
      }}
      trailingAction={{
        label: t('devices.management.iconEditor.save'),
        onPress: () => void handleSave(),
        busy,
        disabled: busy || !changed,
      }}
    >
      {ready && <View style={styles.container}>
        <View style={styles.hero}>
          <View style={styles.heroTile}>
            <Reanimated.View
              key={iconChoiceKey(icon)}
              entering={motion ? heroEnter : undefined}
              exiting={motion ? heroExit : undefined}
              style={styles.heroIcon}
            >
              <MobileDeviceIcon
                deviceId={target.deviceId}
                platform={target.platform}
                isMobile={target.isMobile}
                isCloudHost={isCloudHost}
                modelLabel={target.modelLabel}
                osVersion={target.osVersion}
                name={target.name}
                app={target.app}
                iconOverride={icon}
                size={iconSize.hero}
                color={colors.textPrimary}
              />
            </Reanimated.View>
          </View>
          <View style={styles.heroCopy}>
            <Text numberOfLines={1} style={styles.deviceName}>
              {target.name}
            </Text>
            <Text numberOfLines={2} style={styles.selectionHint}>
              {currentSelectionLabel}
            </Text>
          </View>
        </View>

        <View style={styles.section}>
          <Text style={styles.sectionLabel}>
            {t('devices.management.iconEditor.sectionLabel')}
          </Text>
          <View
            accessibilityRole="radiogroup"
            onLayout={(event) => {
              const width = event.nativeEvent.layout.width - spacing.sm * 2;
              const next = Math.max(GRID_MIN_COLUMNS, Math.floor(width / GRID_MIN_COLUMN_WIDTH));
              if (Number.isFinite(next) && next !== columns) setColumns(next);
            }}
            style={styles.grid}
          >
            {choices.map(({ value, label }) => {
              const selected = icon === value;
              return (
                <Pressable
                  key={value ?? 'default'}
                  accessibilityLabel={label}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  disabled={busy}
                  onPress={() => chooseIcon(value)}
                  style={({ pressed }) => [
                    styles.choiceCell,
                    { width: `${100 / columns}%` },
                    pressed && styles.pressed,
                  ]}
                  testID={`deviceIconEditor.choice.${iconChoiceKey(value)}`}
                >
                  {/* 选中底:常驻挂载,选中时缩放淡入;切换选中时旧格淡出、新格落定。 */}
                  <Reanimated.View
                    pointerEvents="none"
                    style={[
                      styles.choiceSelection,
                      {
                        opacity: selected ? 1 : 0,
                        transform: [{ scale: selected ? 1 : 0.9 }],
                        transitionProperty: ['opacity', 'transform'],
                        transitionDuration: motion ? motionDuration.fast : 0,
                        transitionTimingFunction: SELECTION_EASING,
                      },
                    ]}
                  />
                  {value === null ? (
                    <RotateCcw
                      size={iconSize.lg}
                      strokeWidth={iconStroke.thin}
                      color={selected ? colors.textPrimary : colors.textSecondary}
                    />
                  ) : (
                    <MobileDeviceIcon
                      deviceId={target.deviceId}
                      platform={target.platform}
                      isMobile={target.isMobile}
                      isCloudHost={isCloudHost}
                      modelLabel={target.modelLabel}
                      osVersion={target.osVersion}
                      name={target.name}
                      app={target.app}
                      iconOverride={value}
                      size={iconSize.action}
                      color={selected ? colors.textPrimary : colors.textSecondary}
                    />
                  )}
                </Pressable>
              );
            })}
          </View>
        </View>

        <Pressable
          accessibilityLabel={t('devices.management.iconEditor.ownImage')}
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void pickCustomImage()}
          style={({ pressed }) => [styles.uploadButton, pressed && styles.pressed]}
          testID="deviceIconEditor.pickImage"
        >
          <ImagePlus size={iconSize.md} strokeWidth={iconStroke.regular} color={colors.textPrimary} />
          <Text style={styles.uploadButtonText}>
            {t('devices.management.iconEditor.ownImage')}
          </Text>
        </Pressable>

        {error ? (
          <Text accessibilityRole="alert" style={styles.errorText}>
            {error}
          </Text>
        ) : null}
      </View>}
    </FormSheet>
  );
}

const HERO_TILE_SIZE = 88;
const CHOICE_TILE_SIZE = 44;

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      gap: spacing.xl,
      paddingBottom: spacing.lg,
    },
    hero: {
      alignItems: 'center',
      gap: spacing.md,
      paddingTop: spacing.sm,
    },
    heroTile: {
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.container,
      height: HERO_TILE_SIZE,
      width: HERO_TILE_SIZE,
    },
    heroIcon: {
      alignItems: 'center',
      bottom: 0,
      justifyContent: 'center',
      left: 0,
      position: 'absolute',
      right: 0,
      top: 0,
    },
    heroCopy: {
      alignItems: 'center',
      alignSelf: 'stretch',
      gap: 2,
    },
    deviceName: {
      ...textStyles.bodyLarge,
      color: colors.textPrimary,
      fontWeight: fontWeight.semibold,
      textAlign: 'center',
    },
    selectionHint: {
      ...textStyles.footnote,
      color: colors.textTertiary,
      fontWeight: fontWeight.regular,
      textAlign: 'center',
    },
    section: {
      gap: spacing.sm,
    },
    sectionLabel: {
      ...textStyles.footnote,
      color: colors.textSecondary,
      fontWeight: fontWeight.medium,
      paddingHorizontal: spacing.xs,
    },
    grid: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      flexWrap: 'wrap',
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
      rowGap: spacing.xs,
    },
    choiceCell: {
      alignItems: 'center',
      height: CHOICE_TILE_SIZE,
      justifyContent: 'center',
    },
    choiceSelection: {
      backgroundColor: colors.surfaceChip,
      borderColor: colors.textPrimary,
      borderRadius: radius.control,
      borderWidth: 1.5,
      height: CHOICE_TILE_SIZE,
      position: 'absolute',
      width: CHOICE_TILE_SIZE,
    },
    uploadButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.lg,
    },
    uploadButtonText: {
      ...textStyles.bodySmall,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    errorText: {
      ...textStyles.footnote,
      color: colors.errorText,
      fontWeight: fontWeight.regular,
      textAlign: 'center',
    },
    pressed: {
      opacity: 0.72,
    },
  });

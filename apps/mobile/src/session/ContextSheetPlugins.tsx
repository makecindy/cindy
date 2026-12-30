import { useEffect, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import { Plug, RotateCcw } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
} from '@/device-link/selfHostedRelayRouting';
import { ContextSheetGroup, ContextSheetRow } from './ContextSheet';
import { detectComposerPluginTrigger, filterComposerPlugins } from './composerPlugins';
import { coldStartRelayKey } from './mobileColdStartCache';
import {
  readCachedComposerPluginCommands,
  type ComposerPlugin,
} from './remoteComposerPlugins';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

interface PluginCatalogOptions {
  deviceId?: string;
  workingDir?: string;
  enabled: boolean;
}

function useComposerPluginCatalog({ deviceId, workingDir, enabled }: PluginCatalogOptions) {
  const { accountGeneration } = useAuth();
  const { openLink } = useDeviceLinkActions();
  const { connectionEpoch } = useDeviceLinkPeerConnection(deviceId);
  const maker = useMobileMakerTransport(deviceId ?? '');
  const owner = getMobileAuthOwner();
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGen = getSelfHostedRelayRouteGeneration();
  const scope = JSON.stringify([accountGeneration, relayKey, relayGen, deviceId, workingDir ?? '', connectionEpoch]);
  const [retry, setRetry] = useState(0);
  const readSeed = (): ComposerPlugin[] | null => (
    deviceId && !owner.switching
      ? readCachedComposerPluginCommands(deviceId, workingDir, owner)
      : null
  );
  const [result, setResult] = useState<{ scope: string; plugins: ComposerPlugin[]; loading: boolean; failed: boolean } | undefined>(() => {
    const seeded = enabled ? readSeed() : null;
    return seeded ? { scope, plugins: seeded, loading: false, failed: false } : undefined;
  });

  useEffect(() => {
    if (!enabled || !deviceId) return;
    let cancelled = false;
    const ownerAtStart = getMobileAuthOwner();
    const relayKeyAtStart = coldStartRelayKey(getActiveSelfHostedRelay());
    const relayGenAtStart = getSelfHostedRelayRouteGeneration();
    const current = () => (
      !cancelled
      && isMobileAuthOwnerCurrent(ownerAtStart)
      && coldStartRelayKey(getActiveSelfHostedRelay()) === relayKeyAtStart
      && getSelfHostedRelayRouteGeneration() === relayGenAtStart
    );
    const seeded = !ownerAtStart.switching
      ? readCachedComposerPluginCommands(deviceId, workingDir, ownerAtStart)
      : null;
    setResult((previous) => {
      if (previous?.scope === scope && !previous.failed) return previous;
      if (seeded) return { scope, plugins: seeded, loading: false, failed: false };
      return { scope, plugins: [], loading: true, failed: false };
    });
    void openLink(deviceId).then(() => {
      if (!current()) return null;
      return maker.listComposerPlugins(workingDir);
    }).then((plugins) => {
      if (plugins && current()) setResult({ scope, plugins, loading: false, failed: false });
    }).catch(() => {
      if (current()) setResult({ scope, plugins: [], loading: false, failed: true });
    });
    return () => { cancelled = true; };
  }, [deviceId, enabled, maker, openLink, retry, scope, workingDir]);

  const currentResult = result?.scope === scope
    ? result
    : (() => {
        const seeded = enabled ? readSeed() : null;
        return seeded ? { scope, plugins: seeded, loading: false, failed: false } : undefined;
      })();

  return { current: currentResult, reload: () => setRetry((value) => value + 1) };
}

export function ContextSheetPlugins({ disabled, onOpen, testID }: {
  disabled?: boolean;
  onOpen: () => void;
  testID: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <ContextSheetGroup label={t('session.common.plugins')}>
      <ContextSheetRow
        disabled={disabled}
        icon={<Plug color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
        label={t('session.common.plugins')}
        dismissBeforePress
        onPress={onOpen}
        testID={testID + '.entry'}
        trailing="chevron"
      />
    </ContextSheetGroup>
  );
}

export function ComposerPluginPalette({ deviceId, workingDir, draft, disabled, horizontalInset = 0, maxHeight, onSelect, testID }: {
  deviceId?: string;
  workingDir?: string;
  draft: string;
  disabled?: boolean;
  horizontalInset?: number;
  maxHeight?: number;
  onSelect: (plugin: ComposerPlugin, roster: ComposerPlugin[]) => void;
  testID: string;
}) {
  const styles = useThemedStyles(makePluginPaletteStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const trigger = detectComposerPluginTrigger(draft);
  const { current, reload } = useComposerPluginCatalog({ deviceId, workingDir, enabled: trigger !== null });
  if (!trigger) return null;
  const visiblePlugins = current ? filterComposerPlugins(current.plugins, trigger.query) : [];
  const icon = <Plug color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />;
  let status: ReactNode = null;
  if (!deviceId) status = <TextStatus text={t('session.common.pluginsChooseDevice')} styles={styles} />;
  else if (current?.failed) status = (
    <Pressable
      accessibilityLabel={t('session.common.pluginsReload')}
      accessibilityRole="button"
      onPress={reload}
      style={({ pressed }) => [styles.statusRow, pressed && styles.rowPressed]}
      testID={testID + '.retry'}
    >
      <RotateCcw color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
      <TextStatus text={t('session.common.pluginsReload')} styles={styles} />
    </Pressable>
  );
  else if (!current || current.loading) status = <View style={styles.statusRow}><ActivityIndicator color={colors.textSecondary} /><TextStatus text={t('session.common.pluginsLoading')} styles={styles} /></View>;
  else if (current.plugins.length === 0) status = <TextStatus text={t('session.common.pluginsEmpty')} styles={styles} />;
  else if (visiblePlugins.length === 0) status = <TextStatus text={t('session.common.noMatchingCommands')} styles={styles} />;
  return (
    <View style={[styles.panel, { marginHorizontal: horizontalInset }, maxHeight != null && { maxHeight }]} testID={testID}>
      {status ?? <ScrollView keyboardShouldPersistTaps="handled" nestedScrollEnabled>
        {visiblePlugins.map((plugin) => (
          <Pressable
            accessibilityLabel={t('session.common.insertCommand', { name: plugin.manifest.name })}
            accessibilityRole="button"
            disabled={disabled}
            key={plugin.manifest.id}
            onPress={() => onSelect(plugin, current!.plugins)}
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed, disabled && styles.rowDisabled]}
            testID={testID + '.' + plugin.manifest.id}
          >
            {plugin.iconDataUrl ? <Image contentFit="contain" source={{ uri: plugin.iconDataUrl }} style={styles.icon} /> : icon}
            <Text style={styles.primary} numberOfLines={1}>{plugin.manifest.name}</Text>
          </Pressable>
        ))}
      </ScrollView>}
    </View>
  );
}

function TextStatus({ text, styles }: { text: string; styles: ReturnType<typeof makePluginPaletteStyles> }) {
  return <Text style={styles.statusText}>{text}</Text>;
}

function makePluginPaletteStyles(colors: ThemeColors) {
  return StyleSheet.create({
    panel: { backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderRadius: radius.container, borderWidth: StyleSheet.hairlineWidth, flexShrink: 1, marginTop: spacing.sm, maxHeight: 260, padding: spacing.sm },
    row: { alignItems: 'center', borderRadius: radius.control, flexDirection: 'row', gap: spacing.sm, minHeight: 44, paddingHorizontal: spacing.md },
    rowPressed: { backgroundColor: colors.surfaceChip },
    rowDisabled: { opacity: 0.5 },
    icon: { height: iconSize.lg, width: iconSize.lg },
    primary: { flex: 1, minWidth: 0, color: colors.textPrimary, fontSize: typeScale.body, fontWeight: fontWeight.medium, lineHeight: lineHeight.body },
    statusRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm, minHeight: 44, paddingHorizontal: spacing.md },
    statusText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  });
}

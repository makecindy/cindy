import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import { Plug, RotateCcw } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { ContextSheetGroup, ContextSheetRow } from './ContextSheet';
import { detectComposerPluginTrigger, filterComposerPlugins } from './composerPlugins';
import {
  subscribeComposerPluginCatalogInvalidation,
  type ComposerPlugin,
  type ComposerPluginCatalogInvalidationEvent,
} from './remoteComposerPlugins';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

export const COMPOSER_PLUGIN_CATALOG_REUSE_MS = 5 * 60_000;
export const COMPOSER_PLUGIN_CATALOG_SOFT_REFRESH_MS = 60_000;
const MAX_CACHED_PLUGIN_CATALOGS = 16;
const STALE_CATALOG_LOAD = new Error('Stale composer plugin catalog');

const catalogCache = new Map<string, { deviceId: string; plugins: ComposerPlugin[]; cachedAt: number }>();
const inflightCatalogLoads = new Map<string, { deviceId: string; globalGen: number; generation: number; connectionEpoch: number; maker: unknown; request: Promise<ComposerPlugin[]> }>();
const deviceGenerations = new Map<string, number>();
const activeCatalogListeners = new Set<(event: ComposerPluginCatalogInvalidationEvent) => void>();
let globalCatalogGeneration = 0;

function bumpDeviceGeneration(deviceId: string): void {
  const next = (deviceGenerations.get(deviceId) ?? 0) + 1;
  deviceGenerations.delete(deviceId);
  deviceGenerations.set(deviceId, next);
  while (deviceGenerations.size > 256) deviceGenerations.delete(deviceGenerations.keys().next().value!);
}

function readCachedCatalog(scope: string) {
  const entry = catalogCache.get(scope);
  if (!entry) return undefined;
  catalogCache.delete(scope);
  catalogCache.set(scope, entry);
  return entry;
}

subscribeComposerPluginCatalogInvalidation((event) => {
  if (event.kind === 'clear-all') {
    globalCatalogGeneration += 1;
    catalogCache.clear();
    inflightCatalogLoads.clear();
    deviceGenerations.clear();
  } else if (event.deviceId === undefined) {
    globalCatalogGeneration += 1;
    catalogCache.clear();
    inflightCatalogLoads.clear();
  } else {
    bumpDeviceGeneration(event.deviceId);
    for (const [scope, entry] of [...catalogCache.entries()]) if (entry.deviceId === event.deviceId) catalogCache.delete(scope);
    for (const [scope, entry] of [...inflightCatalogLoads.entries()]) if (entry.deviceId === event.deviceId) inflightCatalogLoads.delete(scope);
  }
  for (const listener of activeCatalogListeners) {
    try { listener(event); } catch {}
  }
});

function loadPluginCatalog(
  scope: string, deviceId: string, workingDir: string | undefined, connectionEpoch: number,
  owner: MobileAuthOwnerGeneration, openLink: (deviceId: string) => Promise<unknown>,
  maker: ReturnType<typeof useMobileMakerTransport>,
): Promise<ComposerPlugin[]> {
  const globalGen = globalCatalogGeneration;
  const generation = deviceGenerations.get(deviceId) ?? 0;
  const pending = inflightCatalogLoads.get(scope);
  if (pending && pending.globalGen === globalGen && pending.generation === generation && pending.connectionEpoch === connectionEpoch && pending.maker === maker) return pending.request;
  const stale = () => !isMobileAuthOwnerCurrent(owner) || globalCatalogGeneration !== globalGen || (deviceGenerations.get(deviceId) ?? 0) !== generation;
  const request = openLink(deviceId)
    .then(() => { if (stale()) throw STALE_CATALOG_LOAD; return maker.listComposerPlugins(workingDir); })
    .then((plugins) => {
      if (stale()) throw STALE_CATALOG_LOAD;
      catalogCache.delete(scope);
      catalogCache.set(scope, { deviceId, plugins, cachedAt: Date.now() });
      while (catalogCache.size > MAX_CACHED_PLUGIN_CATALOGS) catalogCache.delete(catalogCache.keys().next().value!);
      return plugins;
    })
    .catch((error: unknown) => { throw stale() ? STALE_CATALOG_LOAD : error; })
    .finally(() => { if (inflightCatalogLoads.get(scope)?.request === request) inflightCatalogLoads.delete(scope); });
  inflightCatalogLoads.set(scope, { deviceId, globalGen, generation, connectionEpoch, maker, request });
  return request;
}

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
  const scope = JSON.stringify([owner.accountKey, owner.generation, accountGeneration, deviceId ?? '', workingDir ?? '']);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const deviceIdRef = useRef(deviceId);
  deviceIdRef.current = deviceId;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [refresh, setRefresh] = useState({ count: 0, force: false });
  const [result, setResult] = useState<{ scope: string; plugins: ComposerPlugin[]; loading: boolean; failed: boolean }>();
  const reload = useCallback(() => setRefresh((value) => ({ count: value.count + 1, force: true })), []);

  useEffect(() => {
    const listener = (event: ComposerPluginCatalogInvalidationEvent) => {
      if (event.kind === 'clear-all') { setResult(undefined); return; }
      if (event.deviceId && event.deviceId !== deviceIdRef.current) return;
      if (event.kind === 'evict') {
        setResult(enabledRef.current ? { scope: scopeRef.current, plugins: [], loading: false, failed: true } : undefined);
        return;
      }
      if (!enabledRef.current) setResult(undefined);
      if (enabledRef.current && deviceIdRef.current) setRefresh((value) => ({ count: value.count + 1, force: true }));
    };
    activeCatalogListeners.add(listener);
    return () => { activeCatalogListeners.delete(listener); };
  }, []);

  const lastActiveScopeRef = useRef<string | null>(null);
  const handledRefreshRef = useRef(0);
  useEffect(() => {
    if (!enabled || !deviceId) return;
    let cancelled = false;
    const capturedOwner = getMobileAuthOwner();
    const isCurrent = () => !cancelled && isMobileAuthOwnerCurrent(capturedOwner);
    const firstOpen = lastActiveScopeRef.current !== scope;
    lastActiveScopeRef.current = scope;
    const force = refresh.force && handledRefreshRef.current !== refresh.count;
    handledRefreshRef.current = refresh.count;
    const cached = readCachedCatalog(scope);
    if (cached) {
      setResult({ scope, plugins: cached.plugins, loading: false, failed: false });
      const ttlMs = firstOpen ? COMPOSER_PLUGIN_CATALOG_REUSE_MS : COMPOSER_PLUGIN_CATALOG_SOFT_REFRESH_MS;
      const age = Date.now() - cached.cachedAt;
      if (!force && age >= 0 && age < ttlMs) return;
    } else {
      setResult((previous) => previous?.scope === scope && !previous.failed ? previous : { scope, plugins: [], loading: true, failed: false });
    }
    void loadPluginCatalog(scope, deviceId, workingDir, connectionEpoch, capturedOwner, openLink, maker)
      .then((plugins) => { if (isCurrent()) setResult({ scope, plugins, loading: false, failed: false }); })
      .catch((error: unknown) => {
        if (error === STALE_CATALOG_LOAD || !isCurrent()) return;
        catalogCache.delete(scope);
        setResult({ scope, plugins: [], loading: false, failed: true });
      });
    return () => { cancelled = true; };
  }, [connectionEpoch, deviceId, enabled, maker, openLink, refresh, scope, workingDir]);

  const cachedForScope = deviceId && enabled ? readCachedCatalog(scope) : undefined;
  const current = result?.scope === scope
    ? result
    : cachedForScope ? { scope, plugins: cachedForScope.plugins, loading: false, failed: false } : undefined;
  return { current, reload };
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

export function ComposerPluginPalette({ deviceId, workingDir, draft, enabled, visible, disabled, horizontalInset = 0, maxHeight, onSelect, testID }: {
  deviceId?: string;
  workingDir?: string;
  draft: string;
  enabled: boolean;
  visible: boolean;
  disabled?: boolean;
  horizontalInset?: number;
  maxHeight?: number;
  onSelect: (plugin: ComposerPlugin, roster: ComposerPlugin[]) => void;
  testID: string;
}) {
  const styles = useThemedStyles(makePluginPaletteStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { current, reload } = useComposerPluginCatalog({ deviceId, workingDir, enabled });
  if (!visible) return null;
  const trigger = detectComposerPluginTrigger(draft);
  const visiblePlugins = current ? filterComposerPlugins(current.plugins, trigger?.query ?? '') : [];
  const icon = <Plug color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />;
  let status: ReactNode = null;
  if (!deviceId) status = <TextStatus text={t('session.common.pluginsChooseDevice')} styles={styles} />;
  else if (current?.failed) status = <Pressable onPress={reload} style={styles.statusRow} testID={testID + '.retry'}><RotateCcw color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} /><TextStatus text={t('session.common.pluginsReload')} styles={styles} /></Pressable>;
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

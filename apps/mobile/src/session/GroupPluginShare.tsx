import { useEffect, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, AppState, Image, Linking, Pressable, StyleSheet, View } from 'react-native';
import { ChevronRight, Puzzle } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useRouter } from 'expo-router';
import { groupPluginLink, groupPluginSummary, groupPluginSummaryReference, organizationPluginPreviews, type GroupPluginPreview } from '@cindy/maker-shared/botGroupChat';
import type { VisiblePluginSummary } from '@cindy/plugin-protocol';
import { Text } from '@/components/AppText';
import { useDeviceLinkStatus } from '@/device-link/deviceLinkStateStore';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { groupPluginPage, readGroupPluginPreview, readOrganizationGroupPreviews } from '@/plugins/groupPluginShare';
import { pluginMarketIconUri } from '@/plugins/pluginMarketCatalog';
import { fontWeight, iconSize, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { ContextSheetChoiceRow, ContextSheetGroup, ContextSheetRow, ContextSheetTextField } from './ContextSheet';
import { presentNativeInformationalAlert } from './nativeInformationalAlert';

const readOrganizationPreview = organizationPluginPreviews();

export function useGroupPluginSummary(text: string) {
  const { t } = useTranslation();
  const ref = groupPluginSummaryReference(text);
  const preview = useGroupPluginPreview(ref ?? '', !!ref);
  return groupPluginSummary(text, t('plugins.title'), preview?.plugin ? preview.url : undefined);
}

export function useGroupPluginPreview(body: string, enabled: boolean, active = true) {
  const link = enabled ? groupPluginLink(body) : null;
  const url = link?.organizationPluginId ? undefined : link?.url;
  const [result, setResult] = useState<{ url: string; plugin: GroupPluginPreview }>();
  useEffect(() => {
    if (!active || !url) return;
    let live = true;
    void readGroupPluginPreview(url).then(plugin => { if (live) setResult(plugin ? { url, plugin } : undefined); });
    return () => { live = false; };
  }, [url, active]);
  if (link?.organizationPluginId) return { ...link, plugin: null };
  return link && result && result.url === url ? { ...link, plugin: result.plugin } : null;
}

function OrganizationPluginCard({ id, interactive, active }: { id: string; interactive: boolean; active: boolean }) {
  const { t } = useTranslation();
  const { apiFetch } = useAuth();
  const styles = useThemedStyles(makeStyles);
  const owner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  const [result, setResult] = useState<{ owner: typeof owner; plugin: GroupPluginPreview | null | undefined }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!active) return;
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      if (owner.switching) return;
      void readOrganizationPreview(owner, id, ids => readOrganizationGroupPreviews(ids, apiFetch)).then(plugin => {
        if (request === revision && isMobileAuthOwnerCurrent(owner)) setResult({ owner, plugin });
      });
    };
    refresh();
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') refresh(); });
    return () => { revision++; subscription.remove(); };
  }, [apiFetch, id, owner, active, retry]);
  if (!result || result.owner !== owner) return <View style={[styles.card, styles.placeholder]} />;
  if (result.plugin === undefined) return <Pressable testID="botGroup.pluginRetry" accessibilityRole="button" disabled={!interactive}
    onPress={event => { event.stopPropagation(); setResult(undefined); setRetry(value => value + 1); }}>
    <Text style={styles.secondary}>{t('groupChat.composer.organizationPlugins')} · {t('plugins.retry')}</Text>
  </Pressable>;
  if (!result.plugin) return <Text style={styles.secondary} testID="botGroup.pluginDenied">{t('groupChat.composer.organizationPluginDenied')}</Text>;
  return <PluginCard plugin={result.plugin} interactive={interactive} />;
}

export function GroupPluginCard({ plugin, organizationPluginId, url, interactive, active }: {
  plugin: GroupPluginPreview | null; organizationPluginId?: string; url: string; interactive: boolean; active: boolean;
}) {
  if (organizationPluginId) return <OrganizationPluginCard key={organizationPluginId} id={organizationPluginId} active={active} interactive={active && interactive} />;
  return plugin ? <PluginCard plugin={plugin} url={url} interactive={active && interactive} /> : null;
}

function PluginCard({ plugin, url, interactive }: { plugin: GroupPluginPreview; url?: string; interactive: boolean }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const status = useDeviceLinkStatus();
  return <Pressable testID="botGroup.pluginCard" accessibilityRole="button" disabled={!interactive}
    accessibilityLabel={plugin.name + ' · ' + t('groupChat.composer.pluginDetails')}
    onPress={event => {
      event.stopPropagation();
      if (!url) router.push({ pathname: '/plugins', params: { sharedOrganizationPlugin: plugin.pluginId } });
      else if (status === 'online') router.push({ pathname: '/plugins', params: { sharedPlugin: plugin.pluginId, sharedPluginShareId: url.slice(-32) } });
      else void Linking.openURL(url).catch(() => presentNativeInformationalAlert(t('plugins.settingsLinkUnavailable')));
    }} style={styles.card}>
    <View style={styles.body}>
      <View style={styles.icon}>{plugin.icon ? <Image source={{ uri: plugin.icon }} style={styles.image} resizeMode="contain" />
        : <Puzzle color={colors.textSecondary} size={iconSize.lg} />}</View>
      <View style={styles.copy}>
        <Text numberOfLines={1} style={styles.name}>{plugin.name}</Text>
        {plugin.description ? <Text numberOfLines={2} style={styles.secondary}>{plugin.description}</Text> : null}
      </View>
    </View>
    <View style={styles.footer}>
      <Text style={[styles.secondary, styles.copy]} numberOfLines={1}>Cindy · {t(url ? 'plugins.title' : 'groupChat.composer.organizationPlugins')}</Text>
      <Text style={styles.secondary}>{t('groupChat.composer.pluginDetails')}</Text>
      <ChevronRight size={iconSize.sm} color={colors.textSecondary} />
    </View>
  </Pressable>;
}

export function GroupPluginPicker({ onPick }: { onPick(item: VisiblePluginSummary): void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { apiFetch } = useAuth();
  const [scope, setScope] = useState<'public' | 'organization'>('public');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<VisiblePluginSummary[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [request, setRequest] = useState<{ cursor: string | null }>({ cursor: null });
  const [state, setState] = useState<'busy' | 'ready' | 'error'>('busy');
  useEffect(() => {
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const page = await groupPluginPage(query, request.cursor, scope, apiFetch);
        if (!current) return;
        setItems(old => request.cursor ? [...old, ...page.items] : page.items);
        setNext(page.nextCursor);
        setState('ready');
      } catch { if (current) setState('error'); }
    }, query && !request.cursor ? 200 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [scope, query, request]);
  const search = t(scope === 'organization' ? 'groupChat.composer.searchOrganizationPlugins' : 'groupChat.composer.searchPlugins');
  return <>
    <ContextSheetChoiceRow label={t('groupChat.composer.sendPlugin')} testID="botGroup.pluginScope" value={scope}
      options={[{ id: 'public', label: t('groupChat.composer.publicPlugins') }, { id: 'organization', label: t('groupChat.composer.organizationPlugins') }]}
      onChange={value => {
        if (scope === value) return;
        setScope(value); setQuery(''); setItems([]); setNext(null); setState('busy'); setRequest({ cursor: null });
      }} />
    <ContextSheetTextField testID="botGroup.pluginSearch" autoFocus value={query} placeholder={search} accessibilityLabel={search}
      onChange={value => { setQuery(value); setItems([]); setNext(null); setState('busy'); setRequest({ cursor: null }); }} />
    <ContextSheetGroup label="">
      {items.map(item => {
        const uri = pluginMarketIconUri(item.currentRelease, 'thumbnailUrl') ?? pluginMarketIconUri(item.currentRelease);
        return <ContextSheetRow key={item.id} label={item.name} value={item.author ?? undefined}
          icon={uri ? <Image source={{ uri }} style={styles.thumb} /> : <Puzzle color={colors.textSecondary} size={iconSize.lg} />}
          onPress={() => onPick(item)} />;
      })}
      {state === 'busy' ? <ActivityIndicator color={colors.textSecondary} />
        : state === 'error' || next ? <ContextSheetRow label={t(state === 'error' ? 'plugins.retry' : 'groupChat.composer.morePlugins')}
          onPress={() => { setState('busy'); setRequest({ cursor: state === 'error' ? request.cursor : next }); }} />
          : !items.length ? <Text style={styles.secondary}>{t('groupChat.composer.noPlugins')}</Text> : null}
    </ContextSheetGroup>
  </>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  placeholder: { height: 112 },
  card: { width: 276, maxWidth: '100%', backgroundColor: colors.surfaceElevated, borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, marginVertical: spacing.xs },
  body: { flexDirection: 'row', padding: spacing.md, gap: spacing.md },
  icon: { width: 44, height: 44, borderRadius: radius.control, overflow: 'hidden', backgroundColor: colors.surfaceChip,
    justifyContent: 'center', alignItems: 'center' },
  image: { width: 44, height: 44 },
  thumb: { width: 26, height: 26, borderRadius: radius.control },
  copy: { flex: 1, gap: spacing.xs, minWidth: 0 },
  name: { color: colors.textPrimary, fontSize: typeScale.body, fontWeight: fontWeight.medium },
  secondary: { color: colors.textSecondary, fontSize: typeScale.caption },
  footer: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingHorizontal: spacing.md, paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
});

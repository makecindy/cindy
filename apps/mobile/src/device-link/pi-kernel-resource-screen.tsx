import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { getRemoteResource, invokeRemoteResourceAction, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { MainWindowActionButton, MainWindowEmptyState } from '@/components/MobilePrimitives';
import { Text, TextInput } from '@/components/AppText';
import { SimpleStackHeader, simpleScreenSafeAreaEdges } from '@/platform/chrome';
import { goBackGuarded } from '@/utils/backGuard';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

function first(value: string | string[] | undefined): string { return Array.isArray(value) ? value[0] ?? '' : value ?? ''; }

/** Dedicated cloud Host Pi management screen; forms are intentionally scoped to this resource. */
export function PiKernelResourceScreen() {
  const params = useLocalSearchParams<{ deviceId?: string; deviceName?: string; title?: string }>();
  const deviceId = first(params.deviceId);
  const deviceName = first(params.deviceName);
  const title = first(params.title);
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const { invoke, status, openLink } = useDeviceLink();
  const host = useMemo<RemoteResourceHostTarget>(() => ({ deviceId, deviceName }), [deviceId, deviceName]);
  const [version, setVersion] = useState('');
  const [source, setSource] = useState<'official' | 'upstream'>('official');
  const [resource, setResource] = useState<Awaited<ReturnType<typeof getRemoteResource>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(async () => {
    if (!deviceId || status !== 'online') return;
    setError(null);
    try {
      await openLink(deviceId);
      const next = await getRemoteResource(invoke, host, { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' }, i18n.language, ['form']);
      setResource(next);
    } catch { setError(t('deviceLink.piKernel.readFailed')); }
  }, [deviceId, host, i18n.language, invoke, openLink, status, t]);
  useEffect(() => { void read(); }, [read]);
  const state = (resource?.blocks?.find((block) => block.id === 'state')?.data as { state?: { currentVersion?: string | null; restartRequired?: boolean; error?: string; official?: { release?: { version?: string } | null }; upstream?: { release?: { version?: string } | null }; operation?: unknown } } | undefined)?.state;
  const chooseSource = (next: 'official' | 'upstream') => {
    setSource(next);
    const checked = next === 'official' ? state?.official?.release?.version : state?.upstream?.release?.version;
    if (checked) setVersion(checked);
  };
  const install = async () => {
    if (busy || !/^\d+\.\d+\.\d+$/.test(version) || status !== 'online') return;
    setBusy(true); setError(null);
    try {
      await invokeRemoteResourceAction(invoke, host, { collectionId: 'pi-kernel', resourceRef: { collectionId: 'pi-kernel', kind: 'pi-kernel', id: 'host' }, actionId: 'install', input: { source, version } }, i18n.language);
      await read();
    } catch { setError(t('deviceLink.piKernel.installFailed')); }
    finally { setBusy(false); }
  };
  const check = async () => {
    if (busy || status !== 'online') return;
    setBusy(true); setError(null);
    try {
      await invokeRemoteResourceAction(invoke, host, { collectionId: 'pi-kernel', actionId: 'check' }, i18n.language);
      await read();
    } catch { setError(t('deviceLink.piKernel.checkFailed')); }
    finally { setBusy(false); }
  };
  return (
    <SafeAreaView edges={simpleScreenSafeAreaEdges()} style={styles.safeArea}>
      <SimpleStackHeader backTestID="piKernel.back" onBack={() => goBackGuarded(router)} subtitle={deviceName} title={title || t('deviceLink.piKernel.title')} />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {status !== 'online' ? <MainWindowEmptyState copy={t('deviceLink.piKernel.offline')} title={t('deviceLink.piKernel.title')} /> : null}
        {status === 'online' && !resource && !error ? <View style={styles.center}><ActivityIndicator color={colors.textSecondary} /><Text style={styles.muted}>{t('devices.resources.resolving')}</Text></View> : null}
        {error ? <MainWindowEmptyState copy={error} title={t('deviceLink.piKernel.readFailed')}><MainWindowActionButton action={{ label: t('devices.resources.retry'), onPress: () => void read(), testID: 'piKernel.retry' }} /></MainWindowEmptyState> : null}
        {resource ? (
          <View style={styles.card} testID="piKernel.card">
            <Text style={styles.heading}>{t('deviceLink.piKernel.statusTitle')}</Text>
            <Text style={styles.status}>{state?.currentVersion ? t('deviceLink.piKernel.current', { version: state.currentVersion }) : t('deviceLink.piKernel.notInstalled')}</Text>
            {state?.error === 'selection-invalid' ? <Text style={styles.muted}>{t('deviceLink.piKernel.selectionInvalid')}</Text> : null}
            {state?.restartRequired ? <Text style={styles.muted}>{t('deviceLink.piKernel.restartRequired')}</Text> : null}
            <Text style={styles.muted}>{t('deviceLink.piKernel.official')}: {state?.official?.release?.version ?? '—'}</Text>
            <Text style={styles.muted}>{t('deviceLink.piKernel.upstream')}: {state?.upstream?.release?.version ?? '—'}</Text>
            <MainWindowActionButton action={{ busy, label: t('deviceLink.piKernel.check'), onPress: () => void check(), testID: 'piKernel.check' }} />
            <Text style={styles.label}>{t('deviceLink.piKernel.source')}</Text>
            <View style={styles.sourceRow}>
              <MainWindowActionButton action={{ label: t('deviceLink.piKernel.official'), onPress: () => chooseSource('official'), testID: 'piKernel.source.official' }} />
              <MainWindowActionButton action={{ label: t('deviceLink.piKernel.upstream'), onPress: () => chooseSource('upstream'), testID: 'piKernel.source.upstream' }} />
            </View>
            <Text style={styles.label}>{t('deviceLink.piKernel.version')}</Text>
            <TextInput autoCapitalize="none" autoCorrect={false} editable={!busy} keyboardType="numbers-and-punctuation" onChangeText={setVersion} placeholder={t('deviceLink.piKernel.versionPlaceholder')} placeholderTextColor={colors.textPlaceholder} style={styles.input} value={version} />
            <MainWindowActionButton action={{ busy, label: t('deviceLink.piKernel.install'), onPress: () => void install(), testID: 'piKernel.install' }} />
          </View>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { backgroundColor: colors.surface, flex: 1 },
  content: { gap: spacing.lg, padding: spacing.xl },
  center: { alignItems: 'center', gap: spacing.md, paddingVertical: spacing.xl },
  card: { backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderRadius: radius.container, borderWidth: 1, gap: spacing.md, padding: spacing.lg },
  heading: { color: colors.textPrimary, fontSize: typeScale.title, fontWeight: fontWeight.semibold, lineHeight: lineHeight.title },
  status: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body },
  muted: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  label: { color: colors.textSecondary, fontSize: typeScale.footnote, fontWeight: fontWeight.medium, lineHeight: lineHeight.caption },
  input: { backgroundColor: colors.surface, borderColor: colors.border, borderRadius: radius.control, borderWidth: 1, color: colors.textPrimary, fontSize: typeScale.body, minHeight: 44, paddingHorizontal: spacing.md },
  sourceRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
});

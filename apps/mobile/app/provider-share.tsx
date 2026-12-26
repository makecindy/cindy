import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useIsFocused, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Laptop } from 'lucide-react-native';

import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import {
  getPendingProviderShareLink,
  getProviderShareLinkIntentSequence,
  subscribeProviderShareLinkIntent,
  takeProviderShareLinkIntent,
} from '@/device-link/providerShareLinkIntent';
import { getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute, waitForSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import {
  SimpleStackHeader,
  simpleScrollInsetProps,
  simpleScrollScreenSafeAreaEdges,
} from '@/platform/chrome/SimpleStackHeader';
import { useProviderShareInvitation } from '@/provider-share/useProviderShareInvitation';
import { writeClipboardText } from '@/session/messageActions';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';

export default function ProviderShareLinkScreen() {
  const router = useRouter();
  const focused = useIsFocused();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const pending = useSyncExternalStore(subscribeProviderShareLinkIntent, getPendingProviderShareLink);
  const sequence = useSyncExternalStore(subscribeProviderShareLinkIntent, getProviderShareLinkIntentSequence);
  const owner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  const relay = useSyncExternalStore(subscribeSelfHostedRelayRoute, getSelfHostedRelayRouteGeneration);
  const [intent, setIntent] = useState<{ link: string; sequence: number; generation: number; relay: number }>();

  useEffect(() => {
    if (!focused || !owner.accountKey || owner.switching) return;
    let cancelled = false;
    void waitForSelfHostedRelayRoute().then(() => {
      if (cancelled || getMobileAuthOwner() !== owner || getProviderShareLinkIntentSequence() !== sequence) return;
      const next = takeProviderShareLinkIntent();
      if (next) setIntent(next.link ? {
        link: next.link, sequence, generation: owner.generation, relay: getSelfHostedRelayRouteGeneration(),
      } : undefined);
    });
    return () => { cancelled = true; };
  }, [focused, sequence, owner]);

  const current = intent && intent.sequence === sequence && intent.generation === owner.generation && intent.relay === relay;
  return (
    <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.screen} testID="providerShare.screen">
      <SimpleStackHeader
        scrollEdge
        title={t('providerShare.link.title')}
        backTestID="providerShare.back"
        onBack={() => goBackGuarded(router)}
      />
      <ScrollView {...simpleScrollInsetProps} contentContainerStyle={styles.content}>
        <View style={styles.icon}>
          <Laptop size={iconSize.xl} color={colors.textSecondary} />
        </View>
        {current ? <Invitation key={`${intent.sequence}:${intent.generation}:${intent.relay}`} {...intent} focused={focused} /> : (
          <>
            <Text style={styles.body}>{t(!owner.accountKey ? 'providerShare.link.login'
              : pending ? 'shared.syncing' : 'providerShare.link.invalid')}</Text>
            {!owner.accountKey && pending && <CopyLink key={sequence} link={pending} />}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function Invitation({ link, sequence, relay, focused }: { link: string; sequence: number; relay: number; focused: boolean }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const router = useRouter();
  const { view, select, accept, retry } = useProviderShareInvitation(link, sequence, relay, focused);
  const statusText = view.kind === 'loading' || view.kind === 'preview' || view.kind === 'accepting' || view.kind === 'choose'
    ? undefined
    : view.kind === 'approved' || view.kind === 'member'
      ? t(`providerShare.link.${view.kind}`, { device: view.computer.name })
      : view.kind === 'pending' ? t('providerShare.link.pending', { code: view.code })
      : view.kind === 'failed' ? t('providerShare.manage.loadFailed')
      : t(`providerShare.link.${view.kind}`);
  const lastStatus = useRef(statusText);
  useEffect(() => {
    if (lastStatus.current === statusText) return;
    lastStatus.current = statusText;
    if (statusText && focused && Platform.OS === 'ios') {
      AccessibilityInfo.announceForAccessibilityWithOptions(statusText, { queue: true });
    }
  }, [focused, statusText]);
  if (view.kind === 'preview' || view.kind === 'accepting') {
    return <>
      <Text accessibilityRole="header" style={styles.heading}>
        {t('providerShare.link.heading', { owner: view.owner, provider: view.provider })}
      </Text>
      <Text style={styles.body}>{t('providerShare.link.body', { device: view.computer.name })}</Text>
      <Text style={styles.note}>{t('providerShare.link.note')}</Text>
      <MainWindowActionButton action={{
        label: t('providerShare.link.accept'), tone: 'primary', busy: view.kind === 'accepting',
        onPress: accept, testID: 'providerShare.accept',
      }} />
    </>;
  }
  if (view.kind === 'choose') {
    return <>
      <Text accessibilityRole="header" style={styles.heading}>{t('providerShare.link.choose')}</Text>
      {view.computers.map(computer => (
        <MainWindowActionButton key={computer.deviceId} action={{
          label: computer.name, onPress: () => select(computer), tone: 'secondary',
        }} />
      ))}
    </>;
  }
  if (view.kind === 'loading') return <Text style={styles.body}>{t('shared.syncing')}</Text>;
  const recoverable = view.kind === 'offline' || view.kind === 'update' || view.kind === 'failed';
  return <>
    <Text accessibilityLiveRegion="polite" style={styles.body}>{statusText}</Text>
    {recoverable ? (
      <View style={styles.actions}>
        <MainWindowActionButton action={{ label: t('devices.management.retry'), tone: 'primary', onPress: retry }} />
        <CopyLink link={link} />
      </View>
    ) : <MainWindowActionButton action={{ label: t('shared.back'), onPress: () => goBackGuarded(router) }} />}
  </>;
}

function CopyLink({ link }: { link: string }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [notice, setNotice] = useState<'copied' | 'copyFailed' | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function copy() {
    try {
      await writeClipboardText(link);
      if (mounted.current) setNotice('copied');
    } catch {
      if (mounted.current) setNotice('copyFailed');
    }
  }

  return <>
    <MainWindowActionButton action={{
      label: t('providerShare.link.copy'), tone: 'secondary', onPress: () => { void copy(); }, testID: 'providerShare.copyLink',
    }} />
    {notice && <Text accessibilityLiveRegion="polite" style={styles.note}>
      {t(notice === 'copied' ? 'providerShare.link.copied' : 'providerShare.link.copyFailed')}
    </Text>}
  </>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { backgroundColor: colors.surface, flex: 1 },
  content: { alignItems: 'flex-start', gap: spacing.md, padding: spacing.lg, paddingTop: spacing.xl },
  icon: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 48,
    justifyContent: 'center',
    marginBottom: spacing.xs,
    width: 48,
  },
  heading: {
    color: colors.textPrimary,
    fontSize: typeScale.title,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.title,
  },
  body: {
    color: colors.textSecondary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.bodySmall,
  },
  note: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  actions: { alignItems: 'flex-start', gap: spacing.sm, marginTop: spacing.sm },
});

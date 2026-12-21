import React, { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ActivityIndicator, Alert, AppState, Image, Platform, Pressable, StyleSheet, View } from 'react-native';
import { Play, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  readRecapConnections,
  type RecapSource,
  type ConnectionCounts,
} from '@cindy/maker-shared/recap-connections';
import { isScopedPeer } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { useDeviceLinkAvailabilityState } from '@/device-link/deviceLinkStateStore';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import { useTheme } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { canInviteToRecap, recapSeason } from '@cindy/maker-shared/recap-invitation';
import { aggregate } from './history';
import { digest, refreshLibrary, type PhoneLibrary } from './library';

const Studio = lazy(() => import('./Studio'));
const closed = new Set<string>();
const key = 'devices.recap.';

type Props = { gift?: boolean; device?: string; refresh?: number };
export function RecapTicket(props: Props) {
  const { isAuthenticated, accountGeneration, user } = useAuth();
  const route = useSyncExternalStore(subscribeSelfHostedRelayRoute, getSelfHostedRelayRouteGeneration);
  const auth = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  if (!user?.id || auth.accountId !== user.id || !isAuthenticated || Platform.OS === 'web') return null;
  const owner = digest(JSON.stringify([auth.accountKey, coldStartRelayKey(getActiveSelfHostedRelay())]));
  return (
    <AccountTicket
      key={JSON.stringify([owner, accountGeneration, route, props.device])}
      {...props}
      owner={owner}
      generation={accountGeneration}
      route={route}
    />
  );
}

function AccountTicket({
  owner,
  generation,
  route,
  gift,
  device,
  refresh,
}: Props & { owner: string; generation: number; route: number }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { invoke, readDeviceList } = useDeviceLinkActions();
  const availability = useDeviceLinkAvailabilityState();
  const [now, setNow] = useState(() => new Date());
  const year = recapSeason(now);
  const invitation = gift && year ? 'recap.' + owner + '.' + year : null;
  const [show, setShow] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState<PhoneLibrary | null>(null);
  const [busy, setBusy] = useState(true);
  const [opening, setOpening] = useState(false);
  const [open, setOpen] = useState<{
    history: ReturnType<typeof aggregate>;
    year: number;
    partial: boolean;
    single: boolean;
    connections?: ConnectionCounts;
  } | null>(null);
  const mounted = useRef(true);
  const visible = !gift || (!!invitation && invitation === show);
  useEffect(() => {
    mounted.current = true;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') setNow(new Date());
    });
    return () => {
      mounted.current = false;
      subscription.remove();
    };
  }, []);
  useEffect(() => {
    if (!invitation || closed.has(invitation)) return;
    let live = true;
    void AsyncStorage.getItem(invitation)
      .then((value) => {
        if (live && !value && !closed.has(invitation)) setShow(invitation);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [invitation]);
  useEffect(() => {
    if (!visible || open) return;
    let live = true;
    setBusy(true);
    void refreshLibrary(owner, generation, route, availability, {
      list: () => readDeviceList({ fresh: true }),
      request: (id, args) => invoke(id, 'maker:usage:device-rows', args),
    })
      .then((data) => {
        if (live) setReady(data);
      })
      .catch(() => {
        if (live) setReady({ partial: true, snapshots: [], online: [] });
      })
      .finally(() => {
        if (live) setBusy(false);
      });
    return () => {
      live = false;
    };
  }, [owner, generation, route, availability, visible, now, attempt, invoke, readDeviceList, refresh, open]);

  function dismiss() {
    if (!invitation) return;
    closed.add(invitation);
    setShow(null);
    void AsyncStorage.setItem(invitation, '1').catch(() => undefined);
  }
  const today = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('-');
  const history = React.useMemo(
    () =>
      aggregate(
        (ready?.snapshots ?? []).filter((s) => !device || s.id === digest(device)),
        today,
      ),
    [ready, device, today],
  );
  const years = history.days.map((d) => Number(d.day.slice(0, 4)));
  const target = year && years.includes(year) ? year : Math.max(...years);
  const days = years.filter((y) => y === target).length;
  async function watch() {
    if (!ready || opening || busy) return;
    if (!days) {
      setAttempt((n) => n + 1);
      return;
    }
    setOpening(true);
    const auth = getMobileAuthOwner();
    const live = () =>
      mounted.current &&
      isMobileAuthOwnerCurrent(auth) &&
      getSelfHostedRelayRouteGeneration() === route;
    if (years.includes(2026)) {
      const accepted = await new Promise<boolean>((resolve) => {
        Alert.alert(
          t(key + 'watch', { year: 2026 }),
          t(key + 'consentDescription', {
            source: device ? t(key + 'single') : t('devices.usageAllComputers'),
          }),
          [
            { text: t('shared.cancel'), style: 'cancel', onPress: () => resolve(false) },
            { text: t(key + 'consentAgree'), onPress: () => resolve(true) },
          ],
          { cancelable: true, onDismiss: () => resolve(false) },
        );
      });
      if (!accepted || !live()) {
        if (mounted.current) setOpening(false);
        return;
      }
    }
    const ids = ready.online.filter((id) => !isScopedPeer(id) && (!device || device === id));
    const sources = ids.map((id): RecapSource => ({
      catalog: () => invoke(id, 'maker:provider:list', []),
      engines: () => invoke(id, 'maker:list-plugin-engines', []),
      accounts: (providerId) =>
        invoke(id, 'maker:subscription-accounts', [{ action: 'read', providerId }]),
    }));
    const { counts, partial } = await readRecapConnections(sources, live);
    if (!live()) {
      if (mounted.current) setOpening(false);
      return;
    }
    setOpening(false);
    setOpen({
      history,
      year: target,
      single: !!device,
      partial: ready.partial || partial,
      connections: counts,
    });
    dismiss();
  }
  if (open)
    return (
      <Suspense fallback={<ActivityIndicator color={colors.textSecondary} />}>
        <Studio {...open} close={() => setOpen(null)} />
      </Suspense>
    );
  if (!visible || (gift && (target !== year || busy || !canInviteToRecap(days)))) return null;
  const heading = days ? t(key + (gift ? 'invite' : 'watch'), { year: target }) : t(key + 'title');
  const caption = busy
    ? t('shared.syncing')
    : !days
      ? t(key + (ready?.partial ? 'connect' : 'empty'))
      : ready?.partial
        ? t(key + 'partial')
        : days === 1
          ? t(key + 'oneDay')
          : t(key + 'daysTogether', { days });
  return (
    <View
      style={[
        s.ticket,
        { backgroundColor: colors.surfaceElevated, borderColor: colors.border },
        gift && s.gift,
      ]}
    >
      <Pressable
        accessibilityRole="button"
        testID={gift ? 'home.yearRecap' : 'usage.yearRecap'}
        disabled={busy || opening}
        onPress={watch}
        style={({ pressed }) => [s.action, pressed && { opacity: 0.65 }]}
      >
        <Image source={require('../../assets/recap-cat.png')} style={s.cat} resizeMode="contain" />
        <View style={s.caption}>
          <Text style={[s.title, { color: colors.textPrimary }]}>{heading}</Text>
          <Text style={[s.sub, { color: colors.textSecondary }]}>
            {!gift && days > 0 && !busy ? (device ? t(key + 'single') : t('devices.usageAllComputers')) + ' · ' : ''}
            {caption}
          </Text>
        </View>
        <View style={[s.stub, { borderColor: colors.borderStrong }]}>
          {opening || busy ? (
            <ActivityIndicator color={colors.textSecondary} />
          ) : days ? (
            <View style={[s.play, { backgroundColor: colors.cta }]}>
              <Play size={iconSize.sm} fill={colors.ctaText} color={colors.ctaText} />
            </View>
          ) : !busy ? (
            <Text style={{ color: colors.textSecondary }}>{t(key + 'retry')}</Text>
          ) : null}
        </View>
      </Pressable>
      {gift && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('shared.closePanel')}
          disabled={opening}
          onPress={dismiss}
          style={s.close}
        >
          <X size={iconSize.md} color={colors.textSecondary} />
        </Pressable>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  ticket: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
  },
  gift: { marginHorizontal: spacing.lg, marginVertical: spacing.sm },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    padding: spacing.sm,
    gap: spacing.sm,
    minHeight: 76,
  },
  cat: { width: 64, height: 52 },
  caption: { flex: 1, gap: spacing.xs },
  title: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.semibold },
  sub: { fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  stub: {
    borderLeftWidth: 1,
    borderStyle: 'dashed',
    paddingLeft: spacing.md,
    paddingRight: spacing.xs,
    minHeight: 44,
    justifyContent: 'center',
  },
  play: { width: 32, height: 32, borderRadius: radius.pill, alignItems: 'center', justifyContent: 'center' },
  close: { alignItems: 'center', justifyContent: 'center', width: 44, height: 44 },
});

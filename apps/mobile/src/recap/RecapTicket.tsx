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
import { digest, refreshLibrary } from './library';
import { useUsageWidgetStore } from '@/widgets/UsageDashboard';

const Studio = lazy(() => import('./Studio'));
const closed = new Set<string>();
const key = 'devices.recap.';

type Props = { gift?: boolean; device?: string };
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
}: Props & { owner: string; generation: number; route: number }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { invoke, readDeviceList } = useDeviceLinkActions();
  const availability = useDeviceLinkAvailabilityState();
  const [now, setNow] = useState(() => new Date());
  const year = recapSeason(now);
  const invitation = gift && year ? 'recap.' + owner + '.' + year : null;
  const [show, setShow] = useState<string | null>(null);
  const usage = useUsageWidgetStore();
  const request = useRef<AbortController | null>(null);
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
      request.current?.abort();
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
  const dates = new Set<string>();
  for (const [id, state] of Object.entries(usage?.states ?? {})) {
    if ((device && device !== id) || state.kind !== 'snapshot') continue;
    const { scope, days, daily, recapActiveDays } = state.snapshot.usage;
    for (const day of recapActiveDays ?? []) if (day <= today) dates.add(day);
    if (device && scope === 'all') continue;
    days.forEach((day, index) => {
      if (recapActiveDays && Number(day.slice(0, 4)) === year) return;
      if (day <= today && daily[index]?.tokens.some((tokens) => tokens > 0)) dates.add(day);
    });
  }
  const years = Array.from(dates, (day) => Number(day.slice(0, 4)));
  const target = year && years.includes(year) ? year : Math.max(...years);
  const days = years.filter((y) => y === target).length;
  const partial = availability.status !== 'online' ||
    !!usage?.computers.some(({ id }) => (!device || id === device) && usage.states[id]?.kind !== 'snapshot');
  async function watch() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const auth = getMobileAuthOwner();
    const live = () =>
      mounted.current && !signal.aborted &&
      isMobileAuthOwnerCurrent(auth) &&
      getSelfHostedRelayRouteGeneration() === route;
    const options = {
      cancelWhileQueued: signal,
      preSend: () => { if (!live()) throw new Error('Recap request expired'); },
    };
    setOpening(true);
    try {
      const accepted = await new Promise<boolean>((resolve) => {
        Alert.alert(
          days ? t(key + 'watch', { year: target }) : t(key + 'title'),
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
      if (!accepted || !live()) return;
      const ready = await refreshLibrary(owner, generation, route, availability, {
        list: () => readDeviceList({ fresh: true }),
        request: (id, args) => invoke(id, 'maker:usage:device-rows', args, options),
        device,
        current: live,
      });
      if (!live()) return;
      const history = aggregate(ready.snapshots, today);
      const actualYears = history.days.map((day) => Number(day.day.slice(0, 4)));
      const recapYear = year && actualYears.includes(year) ? year : Math.max(...actualYears);
      if (!Number.isFinite(recapYear)) return;
      const sources = ready.online.filter((id) => !isScopedPeer(id)).map((id): RecapSource => ({
        catalog: () => invoke(id, 'maker:provider:list', [], options),
        engines: () => invoke(id, 'maker:list-plugin-engines', [], options),
        accounts: (providerId) =>
          invoke(id, 'maker:subscription-accounts', [{ action: 'read', providerId }], options),
      }));
      const { counts, partial: missing } = await readRecapConnections(sources, live);
      if (!live()) return;
      setOpen({ history, year: recapYear, single: !!device, partial: ready.partial || missing, connections: counts });
      dismiss();
    } catch {
      return;
    } finally {
      if (request.current === controller) request.current = null;
      if (mounted.current) setOpening(false);
    }
  }
  if (open)
    return (
      <Suspense fallback={<ActivityIndicator color={colors.textSecondary} />}>
        <Studio {...open} close={() => setOpen(null)} />
      </Suspense>
    );
  if (!visible || (gift && (target !== year || !canInviteToRecap(days)))) return null;
  const heading = days ? t(key + (gift ? 'invite' : 'watch'), { year: target }) : t(key + 'title');
  const caption = opening
    ? t('shared.syncing')
    : !days
      ? t(key + (partial ? 'connect' : 'empty'))
      : partial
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
        disabled={opening}
        onPress={watch}
        style={({ pressed }) => [s.action, pressed && { opacity: 0.65 }]}
      >
        <Image source={require('../../assets/recap-cat.png')} style={s.cat} resizeMode="contain" />
        <View style={s.caption}>
          <Text style={[s.title, { color: colors.textPrimary }]}>{heading}</Text>
          <Text style={[s.sub, { color: colors.textSecondary }]}>
            {!gift && days > 0 && !opening ? (device ? t(key + 'single') : t('devices.usageAllComputers')) + ' · ' : ''}
            {caption}
          </Text>
        </View>
        <View style={[s.stub, { borderColor: colors.borderStrong }]}>
          {opening ? (
            <ActivityIndicator color={colors.textSecondary} />
          ) : days ? (
            <View style={[s.play, { backgroundColor: colors.cta }]}>
              <Play size={iconSize.sm} fill={colors.ctaText} color={colors.ctaText} />
            </View>
          ) : (
            <Text style={{ color: colors.textSecondary }}>{t(key + 'retry')}</Text>
          )}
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

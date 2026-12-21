import React, { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ActivityIndicator, AppState, Image, Linking, Modal, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Check, Play, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { isScopedPeer, type DeviceView } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import { BUILD_AUTH_REGION } from '@/config/env';
import { useTheme } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { gunzipBase64OffThread } from '@/utils/gunzipOffThread';
import { recapSeason } from '@cindy/maker-shared/recap-invitation';
import {
  aggregateRecapUsage, decodeRecapRows, isRecapDay, parseRecapConsent, readRecapSources,
  recapConsent, recapConsentCovers, recapConsentKey, recapThroughDay, RECAP_PRIVACY_NOTICE,
  RECAP_ROWS_CHANNEL, RECAP_START, RECAP_YEAR,
} from '@cindy/maker-shared/recap-usage';
import { isRecapComputer } from './history';
import { digest } from './library';

const Studio = lazy(() => import('./Studio'));
const closed = new Set<string>();
const revoked = new Map<string, Set<() => void>>();
const key = 'devices.recap.';

type Props = { gift?: boolean; device?: string; refresh?: number };
export function RecapTicket(props: Props) {
  const { isAuthenticated, accountGeneration, user, deviceId } = useAuth();
  const route = useSyncExternalStore(subscribeSelfHostedRelayRoute, getSelfHostedRelayRouteGeneration);
  const auth = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner);
  if (!user?.id || !deviceId || auth.accountId !== user.id || !isAuthenticated || Platform.OS === 'web') return null;
  const owner = digest(JSON.stringify([auth.accountKey, coldStartRelayKey(getActiveSelfHostedRelay())]));
  return <AccountTicket key={JSON.stringify([owner, deviceId, accountGeneration, route, props.device])}
    {...props} owner={owner} receiver={deviceId} route={route} />;
}

function AccountTicket({ owner, receiver, route, gift, device }: Props & { owner: string; receiver: string; route: number }) {
  const { t } = useTranslation();
  const tr = (name: string, options?: Record<string, unknown>) => t(key + 'consent.' + name, options);
  const { colors } = useTheme();
  const { invoke, readDeviceList, onUserClose } = useDeviceLinkActions();
  const [now, setNow] = useState(() => new Date());
  const invitation = gift && recapSeason(now) === RECAP_YEAR ? 'recap.' + owner + '.' + RECAP_YEAR : null;
  const [show, setShow] = useState<string | null>(null);
  const [panel, setPanel] = useState<'choose' | 'notice' | 'manage' | null>(null);
  const [sources, setSources] = useState<DeviceView[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [receipt, setReceipt] = useState<ReturnType<typeof parseRecapConsent>>(null);
  const [today, setToday] = useState(recapThroughDay);
  const [status, setStatus] = useState<'list' | 'reading' | 'idle' | 'failed' | 'empty'>('idle');
  const [studio, setStudio] = useState<{ history: ReturnType<typeof aggregateRecapUsage>; partial: boolean; single: boolean; source: string }>();
  const attempt = useRef(0);
  const queued = useRef<AbortController | null>(null);
  const receiptKey = recapConsentKey(owner, receiver);
  const invalidate = () => {
    attempt.current++;
    queued.current?.abort();
    queued.current = null;
  };
  const close = () => {
    invalidate();
    setPanel(null);
    setStudio(undefined);
  };
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') setNow(new Date());
    });
    return () => {
      invalidate();
      sub.remove();
    };
  }, []);
  useEffect(() => {
    let listeners = revoked.get(receiptKey);
    if (!listeners) revoked.set(receiptKey, listeners = new Set());
    listeners.add(close);
    return () => {
      listeners.delete(close);
      if (!listeners.size) revoked.delete(receiptKey);
    };
  }, [receiptKey]);
  useEffect(() => {
    if (!invitation || closed.has(invitation)) return;
    let live = true;
    void AsyncStorage.getItem(invitation).then((value) => {
      if (live && !value && !closed.has(invitation)) setShow(invitation);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [invitation]);
  useEffect(() => {
    if (!panel && !studio) return;
    const unsubscribe = selected.map((id) => onUserClose?.(id, close));
    const stopRevocation = revokedDevicesStore.subscribe(() => {
      if (selected.some((id) => revokedDevicesStore.has(id))) close();
    });
    return () => { stopRevocation(); unsubscribe.forEach((dispose) => dispose?.()); };
  }, [onUserClose, panel, selected, studio]);

  function dismiss() {
    if (!invitation) return;
    closed.add(invitation);
    setShow(null);
    void AsyncStorage.setItem(invitation, '1').catch(() => undefined);
  }

  function begin() {
    const next = ++attempt.current;
    const auth = getMobileAuthOwner();
    return () => next === attempt.current && isMobileAuthOwnerCurrent(auth) && getSelfHostedRelayRouteGeneration() === route;
  }

  async function showPicker() {
    const current = begin();
    setPanel('choose');
    setToday(recapThroughDay());
    setSources([]);
    setSelected([]);
    setReceipt(null);
    setStatus('list');
    const [roster, storage] = await Promise.allSettled([readDeviceList({ fresh: true }), AsyncStorage.getItem(receiptKey)]);
    if (!current()) return;
    if (storage.status === 'fulfilled') {
      const saved = parseRecapConsent(storage.value);
      if (storage.value && !saved) await AsyncStorage.removeItem(receiptKey).catch(() => undefined);
      if (!current()) return;
      setReceipt(saved);
    }
    if (roster.status === 'rejected' || roster.value.stale || roster.value.partial || storage.status === 'rejected') {
      setStatus('failed');
      return;
    }
    const candidates = roster.value.devices.filter((source) => isRecapComputer(source) &&
      !isScopedPeer(source.deviceId) && !revokedDevicesStore.has(source.deviceId) &&
      (!device || source.deviceId === device));
    setSources(candidates);
    setSelected(candidates.map((source) => source.deviceId));
    setStatus(candidates.length ? 'idle' : 'failed');
  }

  const saved = recapConsentCovers(receipt, selected);
  const throughDay = saved && receipt ? receipt.throughDay : today;
  const reading = status === 'reading';
  const notice = RECAP_PRIVACY_NOTICE[BUILD_AUTH_REGION];

  async function generate() {
    if (!selected.length || queued.current || !isRecapDay(throughDay)) return;
    const current = begin();
    const request = new AbortController();
    queued.current = request;
    setStatus('reading');
    if (!saved) {
      const grant = recapConsent(selected, throughDay);
      try {
        await AsyncStorage.setItem(receiptKey, JSON.stringify(grant));
      } catch {
        if (current()) { queued.current = null; setStatus('failed'); }
        return;
      }
      if (!current()) return;
      setReceipt(grant);
    }
    const results = await readRecapSources(sources.filter((source) => selected.includes(source.deviceId)), current, async (source) => {
      if (!source.online || revokedDevicesStore.has(source.deviceId)) throw new Error('Unavailable recap source');
      const response = await invoke(source.deviceId, RECAP_ROWS_CHANNEL, [throughDay], {
        cancelWhileQueued: request.signal,
        noResultCache: true,
        preSend: () => { if (!current()) throw new Error('Closed recap'); },
      });
      if (!current()) throw new Error('Closed recap');
      return decodeRecapRows(response, throughDay, gunzipBase64OffThread);
    });
    if (!current()) return;
    queued.current = null;
    const history = aggregateRecapUsage(results.rows, throughDay);
    if (!history.days.length) {
      setStatus(results.partial ? 'failed' : 'empty');
      return;
    }
    setStatus('idle');
    setPanel(null);
    setStudio({ history, partial: results.partial, single: selected.length === 1,
      source: selected.length === 1 ? t(key + 'single') : tr('computers', { number: selected.length }), });
    dismiss();
  }

  async function withdraw() {
    invalidate();
    try {
      await AsyncStorage.removeItem(receiptKey);
    } catch {
      setStatus('failed');
      return;
    }
    setReceipt(null);
    for (const notify of revoked.get(receiptKey) ?? []) notify();
  }

  if (studio) return (
    <Suspense fallback={<ActivityIndicator color={colors.textSecondary} />}>
      <Studio {...studio} year={RECAP_YEAR} close={close} manage={() => { setStudio(undefined); setPanel('manage'); }} />
    </Suspense>
  );
  if (!panel && ((gift && (!invitation || invitation !== show)) || !isRecapDay(recapThroughDay(now)))) return null;
  return (
    <>
      <View style={[s.ticket, { backgroundColor: colors.surfaceElevated, borderColor: colors.border }, gift && s.gift]}>
        <Pressable accessibilityRole="button" testID={gift ? 'home.yearRecap' : 'usage.yearRecap'} onPress={() => void showPicker()}
          style={({ pressed }) => [s.action, pressed && { opacity: 0.65 }]}>
          <Image source={require('../../assets/recap-cat.png')} style={s.cat} resizeMode="contain" />
          <View style={s.caption}>
            <Text style={[s.title, { color: colors.textPrimary }]}>{t(key + (gift ? 'invite' : 'watch'), { year: RECAP_YEAR })}</Text>
          </View>
          <View style={[s.stub, { borderColor: colors.borderStrong }]}>
            <View style={[s.play, { backgroundColor: colors.cta }]}><Play size={iconSize.sm} fill={colors.ctaText} color={colors.ctaText} /></View>
          </View>
        </Pressable>
        {gift && <Pressable accessibilityRole="button" accessibilityLabel={t('shared.closePanel')} onPress={dismiss} style={s.close}>
          <X size={iconSize.md} color={colors.textSecondary} />
        </Pressable>}
      </View>
      {panel && <Modal visible onRequestClose={close}>
        <SafeAreaView style={[s.screen, { backgroundColor: colors.surface }]} accessibilityViewIsModal>
          <View style={s.actions}>
            <Text accessibilityRole="header" accessibilityLanguage={panel === 'notice' ? notice.language : undefined}
              style={[s.title, { flex: 1, color: colors.textPrimary }]}>
              {panel === 'notice' ? notice.title : panel === 'manage' ? tr('manage') : t(key + 'watch', { year: RECAP_YEAR })}
            </Text>
            <Pressable accessibilityRole="button" accessibilityLabel={t('shared.closePanel')} onPress={close} style={s.close}>
              <X size={iconSize.md} color={colors.textPrimary} />
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={s.panel}>
            {panel === 'notice' ? <>
              <Text accessibilityLanguage={notice.language} style={{ color: colors.textSecondary }}>{notice.dates}</Text>
              {[notice.usage, notice.transfer, notice.retention, notice.contact].map((paragraph) => (
                <Text key={paragraph} accessibilityLanguage={notice.language} style={{ color: colors.textPrimary }}>{paragraph}</Text>
              ))}
              <MainWindowActionButton action={{ label: notice.policy, onPress: () => void Linking.openURL(notice.policyUrl).catch(() => setStatus('failed')) }} />
              <MainWindowActionButton action={{ label: tr('back'), onPress: () => setPanel('choose') }} />
            </> : panel === 'manage' ? <>
              <Text style={{ color: colors.textPrimary }}>{tr('manageDescription')}</Text>
              <MainWindowActionButton action={{ label: tr('withdraw'), disabled: !receipt, onPress: () => void withdraw() }} />
              <MainWindowActionButton action={{ label: tr('back'), onPress: () => setPanel('choose') }} />
            </> : <>
              <Text style={{ color: colors.textPrimary }}>{tr('remote')}</Text>
              <Text style={{ color: colors.textSecondary }}>{RECAP_START} – {throughDay}</Text>
              {sources.length > 0 && <Text style={[s.title, { color: colors.textPrimary }]}>
                {tr('source')} · {tr('computers', { number: selected.length })}
              </Text>}
              {sources.map((source) => {
                const checked = selected.includes(source.deviceId);
                return <Pressable key={source.deviceId} accessibilityRole="checkbox" accessibilityState={{ checked, disabled: reading || sources.length === 1 }}
                  style={s.device} disabled={reading || sources.length === 1} onPress={() => {
                    setSelected((previous) => checked ? previous.filter((id) => id !== source.deviceId) : [...previous, source.deviceId]);
                    setStatus('idle');
                  }}>
                  {checked ? <Check size={iconSize.md} color={colors.textPrimary} /> : <View style={[s.mark, { borderColor: colors.borderStrong }]} />}
                  <Text style={{ flex: 1, color: colors.textPrimary }}>{source.name}{!source.online ? ' · ' + tr('offline') : ''}</Text>
                </Pressable>;
              })}
              <MainWindowActionButton action={{ label: tr('notice'), disabled: reading, onPress: () => setPanel('notice') }} />
              {receipt && <MainWindowActionButton action={{ label: tr('manage'), onPress: () => { invalidate(); setStatus('idle'); setPanel('manage'); } }} />}
              <View style={s.actions}>
                <MainWindowActionButton grow action={{ label: tr('later'), onPress: close }} />
                <MainWindowActionButton grow numberOfLines={2} action={{ tone: 'primary', label: tr(saved ? 'generate' : 'agree'),
                  disabled: !selected.length, busy: reading, onPress: () => void generate() }} />
              </View>
            </>}
            {status !== 'idle' && <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>
              {tr(status === 'failed' ? 'unavailable' : status === 'empty' ? 'empty' : 'loading')}
            </Text>}
          </ScrollView>
        </SafeAreaView>
      </Modal>}
    </>
  );
}
const s = StyleSheet.create({
  screen: { flex: 1, padding: spacing.lg },
  panel: { gap: spacing.md, paddingVertical: spacing.md },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: spacing.sm },
  device: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', minHeight: 44 },
  mark: { width: iconSize.md, height: iconSize.md, borderWidth: 1, borderRadius: radius.control },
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

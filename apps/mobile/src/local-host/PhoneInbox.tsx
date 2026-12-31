import { useIsFocused } from 'expo-router';
import { randomUUID } from 'expo-crypto';
import { useEffect, useRef, useState } from 'react';
import { Alert, AppState, Pressable, ScrollView, View } from 'react-native';
import type { DeviceView } from '@cindy/device-link';
import { useTranslation } from 'react-i18next';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { Text } from '@/components/AppText';
import { useTheme, spacing, radius, textStyles } from '@/theme';
import { usePhoneHost } from './PhoneHost';
import { createInbox, inboxDevices, type Offer } from './inbox';
import type { PhoneTask } from './tasks';

export function PhoneInbox({ onOpen }: { onOpen(task: PhoneTask): void }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const link = useDeviceLinkActions();
  const host = usePhoneHost();
  const focused = useIsFocused();
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [selected, setSelected] = useState<DeviceView>();
  const [jobs, setJobs] = useState<Offer[]>([]);
  const [failure, setFailure] = useState(false);
  const mounted = useRef(false);
  const latest = useRef(host);
  latest.current = host;
  const attempted = useRef(new Set<string>());
  const [revision, reload] = useState(0);

  useEffect(() => {
    if (!focused) return;
    mounted.current = true;
    let busy = false;
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 15000;
    async function refresh() {
      if (busy || stale || AppState.currentState !== 'active') return;
      clearTimeout(timer);
      busy = true;
      try {
        if (!selected) {
          const result = await link.readDeviceList();
          if (!stale) {
            const available = inboxDevices(result.devices);
            setDevices(available);
            if (!available.length) { setFailure(true); return; }
          }
        } else {
          const next = await createInbox(link, selected.deviceId).list();
          if (!stale) {
            setJobs(next);
            const local = latest.current;
            const pending = local?.tasks.find(item => item.source?.deviceId === selected.deviceId &&
              !item.source.acknowledged && !attempted.current.has(item.id));
            if (local && !local.running && pending) {
              attempted.current.add(pending.id);
              await local.retryReceipt(pending);
            }
          }
        }
        delay = 15000;
        if (!stale) setFailure(false);
      } catch {
        delay = Math.min(120000, delay * 2);
        if (!stale) setFailure(true);
      } finally {
        busy = false;
        if (!stale && selected) timer = setTimeout(refresh, delay);
      }
    }
    const sub = AppState.addEventListener('change', state => { if (state === 'active') void refresh(); });
    void refresh();
    return () => {
      stale = true;
      mounted.current = false;
      clearTimeout(timer);
      sub.remove();
    };
  }, [selected, revision, link, focused]);

  function choose(job: Offer) {
    if (!selected || !host || host.running || host.sendingReceipt) return;
    const deviceId = selected.deviceId;
    const inbox = createInbox(link, deviceId);
    const previous = host.tasks.find(item => item.source?.deviceId === deviceId && item.source.jobId === job.id);
    if (previous) return onOpen(previous);
    if (job.state === 'accepted') {
      Alert.alert(t('home.phone.interrupted'), job.message, [
        { text: t('shared.cancel'), style: 'cancel' },
        { text: t('home.phone.reportFailed'), onPress: () => {
          if (mounted.current) void inbox.report(job.id, null).then(() => reload(x => x + 1), () => setFailure(true));
        } },
      ]);
      return;
    }
    Alert.alert(t('home.phone.share', { device: selected.name }), job.message, [
      { text: t('shared.cancel'), style: 'cancel' },
      { text: t('interaction.panel.continue'), onPress: () => {
        if (!mounted.current) return;
        const task = { id: randomUUID(), turns: [], source: { deviceId, jobId: job.id } };
        void host.send(task, job.message);
        onOpen(task);
      } },
    ]);
  }

  return <ScrollView contentContainerStyle={{ padding: spacing.lg, gap: spacing.lg }}>
    <Text style={[textStyles.subtitle, { color: colors.textPrimary }]}>{t('home.phone.inbox')}</Text>
    <Text style={[textStyles.bodySmall, { color: colors.textSecondary }]}>{t('home.phone.devices')}</Text>
    {devices.map(device => <Pressable key={device.deviceId} accessibilityRole="button" onPress={() => {
      if (device.deviceId === selected?.deviceId) reload(x => x + 1);
      else { setSelected(device); setJobs([]); setFailure(false); }
    }} style={{ borderRadius: radius.container, padding: spacing.lg, backgroundColor: selected?.deviceId === device.deviceId ? colors.cta : colors.surfaceChip }}>
      <Text style={[textStyles.body, { color: selected?.deviceId === device.deviceId ? colors.ctaText : colors.textPrimary }]}>{device.name}</Text>
    </Pressable>)}
    {failure ? <Pressable onPress={() => reload(x => x + 1)}>
      <Text style={{ color: colors.statusError }}>{t('home.phone.offline')} · {t('session.screen.retry')}</Text>
    </Pressable> : selected && !jobs.length && <Text style={{ color: colors.textSecondary }}>
      {t('home.phone.wait', { device: selected.name })}</Text>}
    {selected && jobs.map(job => <View key={job.id} style={{ gap: spacing.md }}>
      <Text style={[textStyles.body, { color: colors.textPrimary }]}>{job.message}</Text>
      <View style={{ flexDirection: 'row', gap: spacing.xl }}>
        <Pressable disabled={!!host?.running || host?.sendingReceipt} onPress={() => choose(job)}>
          <Text style={{ color: colors.textPrimary }}>{job.state === 'accepted' ? t('home.phone.accepted') : t('interaction.panel.continue')}</Text>
        </Pressable>
        {job.state === 'queued' && <Pressable onPress={() => {
          void createInbox(link, selected.deviceId).decline(job.id).then(() => reload(x => x + 1), () => setFailure(true));
        }}><Text style={{ color: colors.statusError }}>{t('shared.cancel')}</Text></Pressable>}
      </View>
    </View>)}
  </ScrollView>;
}

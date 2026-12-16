import * as React from 'react';
import { AppState, Pressable, Text, View } from 'react-native';
import {
  readSessionMenuAccountUsage as read,
  type SessionMenuAccountUsage,
} from './readSessionMenuAccountUsage';
import { companionQuotaRows } from '@cindy/maker-shared/codex-usage-buckets';
import { useTranslation } from 'react-i18next';
type Args = Parameters<typeof read>;
export function BuddyQuotaBar({
  session,
  reader,
  provider,
  label,
  color,
}: {
  color: string;
  session: Args[0];
  reader: Args[1] | null;
  provider: Args[2];
  label: Args[3];
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = React.useState(false);
  const [data, setData] = React.useState<{ reader: Args[1]; value: SessionMenuAccountUsage } | null>(null);
  const latest = React.useRef(session);
  latest.current = session;
  React.useEffect(() => {
    setData(null);
    if (!reader) return;
    let active = true,
      busy = false;
    async function refresh() {
      if (!reader || busy || AppState.currentState === 'background') return;
      busy = true;
      try {
        const value = await read(latest.current, reader, provider, label, true);
        if (active) setData({ reader, value });
      } catch {
        if (active) setData(null);
      } finally {
        busy = false;
      }
    }
    void refresh();
    const timer = setInterval(refresh, 30000);
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') void refresh();
    });
    return () => {
      active = false;
      clearInterval(timer);
      sub.remove();
    };
  }, [reader, provider, label]);
  const [, tick] = React.useReducer((n) => n + 1, 0);
  React.useEffect(() => {
    const id = setInterval(tick, 15000);
    return () => clearInterval(id);
  }, []);
  const value = data && data.reader === reader ? data.value : null;
  const windows =
    value?.windows
      .slice()
      .sort((a, b) => Number(b.id.startsWith('model:')) - Number(a.id.startsWith('model:'))) ?? [];
  const rows = companionQuotaRows(windows, value?.updatedAt).map((row) => ({
    ...row,
    label:
      row.minutes === 300
        ? t('session.menu.usage.hours', { count: 5 })
        : t('providerShare.manage.computers.quota.week'),
  }));
  const style = { color, fontSize: 12 };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      onPress={() => setOpen(!open)}
      style={{ paddingHorizontal: 12, paddingVertical: 6, minHeight: 32 }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Text style={[style, { flexGrow: 1, flexShrink: 1, minWidth: 64 }]} numberOfLines={1}>
          {label || session.model || t('models.pluginEngines.defaultModel')}
        </Text>
        <Text style={style}>{t('devices.management.liveStatus.freeShort')}</Text>
        {rows.map((row) => (
          <Text key={row.minutes} style={style}>
            {row.label} {row.remaining === null ? '—' : row.remaining + '%'}
          </Text>
        ))}
        <Text style={style}>{open ? '▴' : '▾'}</Text>
      </View>
      {open &&
        rows.map((row) => (
          <Text key={row.minutes} style={style}>
            {row.label}{' '}
            {row.resetMs === null
              ? '—'
              : t('session.presentation.controls.rateLimit.resetsAt', {
                  time: new Date(row.resetMs).toLocaleString(i18n.language, {
                    month: 'numeric',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  }),
                })}
          </Text>
        ))}
    </Pressable>
  );
}

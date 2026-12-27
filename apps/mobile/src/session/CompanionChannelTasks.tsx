import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import { isTeammateChannelTask } from '@cindy/maker-shared/live-task-priority';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { lineHeight, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { useRemoteHomeSessions } from './remoteSessionStore';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';
import type { RemoteSession } from './types';

type Result<T> = { result?: { ok: boolean; value?: T } };
type Connection = {
  id: string;
  botId: string;
  channel: string;
  service?: string;
  identity?: { username?: string | null };
  archivedTaskRows?: Record<string, number>;
};
type Lane = { sessionId: string; name: string | null; chatId: string | null; kind: string };
type LanesPayload = { connectionId?: string; lanes: Lane[]; archivedSessionIds?: string[] };
const client = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [] };
function request(op: string, botId?: string, args?: Record<string, unknown>) {
  return [{ client, collectionId: 'teammates', actionId: 'management:settings',
    ...(botId ? { resourceRef: { collectionId: 'teammates', kind: 'bot', id: botId } } : {}),
    input: { v: 1, op, ...(args ? { args } : {}) } }];
}

function requiresHostUpgrade(error: unknown): boolean {
  const transportCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : '';
  const code = typeof transportCode === 'string' && transportCode !== 'IPC_ERROR' ? transportCode
    : /^(?:Error invoking remote method '[^']+': Error: )?\[([A-Z0-9_]+)\]/.exec(message)?.[1];
  return code === 'UNSUPPORTED_CAPABILITY' || code === 'CHANNEL_NOT_ALLOWED' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
}

function formatChannelPlatform(channel: string, t: (key: string, opts?: Record<string, unknown>) => string): string {
  const normalized = channel.trim().toLowerCase();
  if (normalized === 'slack') return 'Slack';
  if (normalized === 'imessage') return 'iMessage';
  if (normalized === 'x') return 'X';
  if (!normalized || normalized === 'other') return t('devices.companionProfile.channels');
  return t(`devices.companionProfile.channelPlatforms.${normalized}`, { defaultValue: channel });
}

export function CompanionChannelTasks({ deviceId, deviceName, botId, online, onOpenTask }: {
  deviceId: string; deviceName: string; botId: string; online: boolean; onOpenTask(id: string): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [settledByConnection, setSettledByConnection] = useState<Record<string, readonly string[]>>({});
  const homeSessions = useRemoteHomeSessions();
  const caps = useRemoteCompanionQuery<Result<{ ops: string[] }>>(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, request('caps'), { enabled: online });
  const supported = caps.value?.result?.ok && ['channels.im.list', 'channels.im.listLanes'].every(op => caps.value?.result?.value?.ops?.includes(op));
  const connections = useRemoteCompanionQuery<Result<{ connections: Connection[] }>>(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, request('channels.im.list', botId), { enabled: online && !!supported });
  const rows = useMemo(
    () => connections.value?.result?.value?.connections?.filter(row => row.botId === botId) ?? [],
    [botId, connections.value],
  );
  const expandedConnection = rows.find(row => row.id === expanded) ?? null;
  const lanes = useRemoteCompanionQuery<Result<LanesPayload>>(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, request('channels.im.listLanes', botId, { id: expanded }), { enabled: online && !!supported && !!expandedConnection });

  useEffect(() => {
    setExpanded(null);
    setSettledByConnection({});
  }, [botId, deviceId]);

  useEffect(() => {
    const activeIds = new Set(rows.map(row => row.id));
    setSettledByConnection(previous => {
      const keys = Object.keys(previous);
      if (keys.every(id => activeIds.has(id))) return previous;
      const next: Record<string, readonly string[]> = {};
      for (const id of keys) {
        if (activeIds.has(id)) next[id] = previous[id];
      }
      return next;
    });
  }, [rows]);

  const expandedPayload = lanes.value?.result?.ok ? lanes.value.result.value : null;
  const expandedFailed = lanes.error || lanes.value?.result?.ok === false;
  const expandedConnectionId = expandedConnection?.id ?? null;
  useEffect(() => {
    if (!expandedConnectionId) return;
    if (expandedPayload) {
      if (expandedPayload.connectionId && expandedPayload.connectionId !== expandedConnectionId) return;
      const coveredIds = Array.from(new Set([
        ...expandedPayload.lanes.map(lane => lane.sessionId),
        ...(expandedPayload.archivedSessionIds ?? []),
      ]));
      setSettledByConnection(previous => {
        const existing = previous[expandedConnectionId];
        if (existing && existing.length === coveredIds.length && existing.every((id, index) => id === coveredIds[index])) {
          return previous;
        }
        return { ...previous, [expandedConnectionId]: coveredIds };
      });
      return;
    }
    if (expandedFailed) {
      setSettledByConnection(previous => (
        Object.hasOwn(previous, expandedConnectionId)
          ? previous
          : { ...previous, [expandedConnectionId]: [] }
      ));
    }
  }, [expandedConnectionId, expandedFailed, expandedPayload]);

  const channelSessionsByPlatform = useMemo(() => {
    const grouped = new Map<string, RemoteSession[]>();
    const matched = homeSessions
      .filter(session =>
        session.deviceLinkDeviceId === deviceId
        && session.status === 'active'
        && isTeammateChannelTask(session)
        && session.companion?.id === botId,
      )
      .sort((a, b) => Date.parse(getSessionListActivityAt(b) ?? '') - Date.parse(getSessionListActivityAt(a) ?? ''));
    for (const session of matched) {
      const key = session.companion?.channel?.trim().toLowerCase() || 'other';
      const bucket = grouped.get(key);
      if (bucket) bucket.push(session);
      else grouped.set(key, [session]);
    }
    return grouped;
  }, [botId, deviceId, homeSessions]);

  const connectionsByPlatform = useMemo(() => {
    const grouped = new Map<string, Connection[]>();
    for (const row of rows) {
      const key = row.channel.trim().toLowerCase();
      const bucket = grouped.get(key);
      if (bucket) bucket.push(row);
      else grouped.set(key, [row]);
    }
    return grouped;
  }, [rows]);

  const standaloneGroups = useMemo(() => {
    const groups: Array<{ id: string; channel: string; sessions: RemoteSession[] }> = [];
    for (const [channel, sessions] of channelSessionsByPlatform.entries()) {
      const platformConnections = connectionsByPlatform.get(channel) ?? [];
      if (platformConnections.length === 0) {
        groups.push({ id: `channel:${channel}`, channel, sessions });
        continue;
      }
      if (!platformConnections.every(conn => Object.hasOwn(settledByConnection, conn.id))) continue;
      const coveredIds = new Set<string>();
      for (const conn of platformConnections) {
        for (const id of settledByConnection[conn.id] ?? []) coveredIds.add(id);
        for (const id of Object.keys(conn.archivedTaskRows ?? {})) coveredIds.add(id);
      }
      const remaining = sessions.filter(session => !coveredIds.has(session.id));
      if (remaining.length > 0) {
        groups.push({ id: `channel:${channel}`, channel, sessions: remaining });
      }
    }
    return groups;
  }, [channelSessionsByPlatform, connectionsByPlatform, settledByConnection]);

  const unsupported = caps.error && requiresHostUpgrade(caps.cause) || caps.value?.result?.ok === true && !supported;
  const failed = caps.error || caps.value?.result?.ok === false || connections.error || connections.value?.result?.ok === false;
  const connectionsLoading = online && !unsupported && !failed && !connections.value;
  const visibleStandaloneGroups = connectionsLoading ? [] : standaloneGroups;
  const retry = () => { caps.refresh(); connections.refresh(); lanes.refresh(); };
  const hasAny = rows.length > 0 || visibleStandaloneGroups.length > 0;
  return <View style={styles.content}>
    {!online ? <Text style={styles.note}>{t('devices.resources.hostOffline')}</Text>
      : unsupported ? <Text style={styles.note}>{t('devices.companionProfile.hostUpgrade', { deviceName })}</Text> : failed ? <>
      <Text style={styles.note}>{t('devices.companionProfile.readFailed')}</Text>
      <MainWindowActionButton action={{ label: t('devices.resources.retry'), onPress: retry }} />
    </> : connectionsLoading ? <Text style={styles.note}>{t('devices.resources.loading')}</Text>
      : !hasAny ? <Text style={styles.note}>{t('devices.companionProfile.channelsEmpty')}</Text> : null}
    {rows.map(row => <View key={row.id} style={styles.content}>
      <MainWindowActionButton action={{ label: `${t(`devices.companionProfile.channelPlatforms.${row.service === 'lark' ? 'lark' : row.channel}`, { defaultValue: row.channel })}${row.identity?.username ? ` · ${row.identity.username}` : ''}`, onPress: () => setExpanded(expanded === row.id ? null : row.id) }} />
      {expanded === row.id ? lanes.error || lanes.value?.result?.ok === false ? <>
        <Text style={styles.note}>{t('devices.companionProfile.readFailed')}</Text>
        <MainWindowActionButton action={{ label: t('devices.resources.retry'), onPress: lanes.refresh }} />
      </> : !lanes.value ? <Text style={styles.note}>{t('devices.resources.loading')}</Text>
        : lanes.value.result?.value?.lanes?.length ? lanes.value.result.value.lanes.map(lane => <MainWindowActionButton key={lane.sessionId} action={{
          label: lane.name || lane.chatId || t('devices.companions.openTask'), onPress: () => onOpenTask(lane.sessionId),
        }} />) : <Text style={styles.note}>{t('devices.companionProfile.channelTasksEmpty')}</Text> : null}
    </View>)}
    {visibleStandaloneGroups.map(group => <View key={group.id} style={styles.content}>
      <MainWindowActionButton action={{ label: formatChannelPlatform(group.channel, t), onPress: () => setExpanded(expanded === group.id ? null : group.id) }} />
      {expanded === group.id ? group.sessions.map(session => <MainWindowActionButton key={session.id} action={{
        label: session.title?.trim() || t('devices.companions.openTask'), onPress: () => onOpenTask(session.id),
      }} />) : null}
    </View>)}
  </View>;
}
const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { gap: spacing.md },
  note: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});

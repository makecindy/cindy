import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, RefreshControl, ScrollView, Share, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useIsFocused, useLocalSearchParams, useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import { MainWindowActionButton, StatusDot } from '@/components/MobilePrimitives';
import { MobileUserAvatar } from '@/components/MobileUserAvatar';
import { useDeviceProviders } from '@/device-link/useDeviceProviders';
import {
  SimpleStackHeader,
  simpleScrollInsetProps,
  simpleScrollScreenSafeAreaEdges,
} from '@/platform/chrome/SimpleStackHeader';
import { writeClipboardText } from '@/session/messageActions';
import { ModelQuotaBar } from '@/session/ModelQuotaBar';
import { ActionInfoRow, SettingsGroup, useSettingsRowStyles } from '@/session/SettingsGroupRows';
import { formatQuotaResetCountdown, formatSessionUsageMoney } from '@/session/sessionUsagePresentation';
import { monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';

import type {
  ShareGroupMember,
  ShareManagementErrorCode,
  ShareManagementMember,
  ShareManagementRequest,
  ShareManagementUnusedLink,
  ShareQuotaAccount,
  ShareQuotaWindow,
} from './providerShareManagement';
import { isPluginEngineProviderId } from '@/session/pluginEngineIdentity';
import {
  formatShareExpiry,
  pluginEngineShareLinkGate,
  providerHasGroup,
  shareLinkGate,
  shareMemberStatus,
  sharesClaudeLoginEmail,
  type ShareLinkGate,
} from './providerShareManagementPresentation';
import { useDevicePluginEngines } from './useDevicePluginEngines';
import {
  SHARE_HOST_QUOTA_KEY,
  useProviderShareDetail,
  type ShareDecisionNotice,
  type ShareQuotaReading,
} from './useProviderShareDetail';

export default function ProviderShareDetailScreen() {
  const { accountGeneration } = useAuth();
  const params = useLocalSearchParams<{ deviceId: string; providerId: string; label?: string; deviceName?: string }>();
  return (
    <ProviderShareDetailContent
      key={`${accountGeneration}:${params.deviceId}:${params.providerId}`}
      deviceId={params.deviceId}
      deviceName={params.deviceName ?? ''}
      label={params.label ?? ''}
      providerId={params.providerId}
    />
  );
}

function relativeTime(timestampMs: number, nowMs: number, t: TFunction): string {
  const minutes = Math.max(0, Math.floor((nowMs - timestampMs) / 60_000));
  if (minutes < 1) return t('devices.presentation.sessionList.time.justNow');
  if (minutes < 60) return t('devices.presentation.sessionList.time.minutesAgo', { count: minutes });
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? t('devices.presentation.sessionList.time.hoursAgo', { count: hours })
    : t('devices.presentation.sessionList.time.daysAgo', { count: Math.floor(hours / 24) });
}

function noticeText(notice: ShareDecisionNotice, provider: string, t: TFunction): string {
  switch (notice.kind) {
    case 'approved':
      return t('providerShare.manage.pending.approved', { name: notice.name, provider });
    case 'rejected':
      return t('providerShare.manage.pending.rejected', { name: notice.name });
    case 'paused':
      return t('providerShare.manage.members.paused', { name: notice.name });
    case 'resumed':
      return t('providerShare.manage.members.resumed', { name: notice.name });
    case 'removed':
      return t('providerShare.manage.members.removed', { name: notice.name });
    case 'link-revoked':
      return t('providerShare.manage.link.revoked');
    case 'gone':
      return t('providerShare.manage.pending.gone');
    case 'uncertain':
      return t('providerShare.manage.pending.uncertain');
    case 'needs-update':
      return t('providerShare.manage.needsUpdate');
    default:
      return t('providerShare.manage.pending.failed');
  }
}

function readErrorText(code: ShareManagementErrorCode, t: TFunction): string {
  if (code === 'needs-update') return t('providerShare.manage.needsUpdate');
  if (code === 'offline') return t('providerShare.manage.offline');
  if (code === 'not-ready') return t('providerShare.manage.notReady');
  return t('providerShare.manage.loadFailed');
}

function gateText(gate: Exclude<ShareLinkGate, 'ready' | 'checking'>, t: TFunction): string {
  if (gate === 'invocation-off') return t('providerShare.manage.link.gateInvocation');
  if (gate === 'disconnected') return t('providerShare.manage.computers.status.unavailable.disconnected');
  if (gate === 'unsupported') return t('providerShare.manage.link.gateUnsupported');
  return t('providerShare.manage.link.gateMissing');
}

function ProviderShareDetailContent({ deviceId, deviceName, label, providerId }: {
  deviceId: string;
  deviceName: string;
  label: string;
  providerId: string;
}) {
  const router = useRouter();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const focused = useIsFocused();
  const pluginEngineProvider = isPluginEngineProviderId(providerId);
  const detail = useProviderShareDetail({ active: focused, deviceId, providerId });
  const catalog = useDeviceProviders(deviceId, focused, undefined, undefined, !pluginEngineProvider);
  const pluginCatalog = useDevicePluginEngines(deviceId, focused, pluginEngineProvider);
  const provider = !pluginEngineProvider && catalog.ready
    ? catalog.providers.find((entry) => entry.id === providerId)
    : undefined;
  const pluginEngine = pluginEngineProvider && pluginCatalog.ready
    ? pluginCatalog.engines.find((entry) => entry.providerId === providerId)
    : undefined;
  const catalogFailed = pluginEngineProvider
    ? (!pluginCatalog.ready && pluginCatalog.error !== null)
    : (!catalog.ready && catalog.error !== null);
  const gate = pluginEngineProvider
    ? pluginEngineShareLinkGate({ catalogReady: pluginCatalog.ready, engine: pluginEngine })
    : shareLinkGate({ catalogReady: catalog.ready, provider });
  const providerLabel = detail.share?.providerLabel || (pluginEngineProvider ? pluginEngine?.name : provider?.name) || label;
  const [pulling, setPulling] = useState(false);
  const [copyNotice, setCopyNotice] = useState<'copied' | 'copyFailed' | null>(null);
  const { refresh } = detail;
  const { refresh: refreshPluginEngines } = pluginCatalog;
  const pull = useCallback(() => {
    setPulling(true);
    if (pluginEngineProvider) refreshPluginEngines();
    void refresh().finally(() => setPulling(false));
  }, [pluginEngineProvider, refresh, refreshPluginEngines]);

  const link = detail.link.status === 'ready' ? detail.link.link : null;
  const remainingMs = link ? link.expiresAtMs - detail.now : 0;
  const linkLive = link !== null && remainingMs > 0;
  useEffect(() => { setCopyNotice(null); }, [link?.linkId]);

  const copy = useCallback(async () => {
    if (!link) return;
    try {
      await writeClipboardText(link.link);
      setCopyNotice('copied');
    } catch {
      setCopyNotice('copyFailed');
    }
  }, [link]);
  const send = useCallback(() => {
    if (link) void Share.share({ message: link.link }).catch(() => undefined);
  }, [link]);

  const requests = detail.share?.requests ?? [];
  const members = detail.share?.members ?? [];
  const unusedLinks = (detail.share?.links ?? []).filter((entry) => entry.expiresAtMs > detail.now);
  const writing = detail.deciding !== null || detail.link.status === 'creating'
    || detail.revokingLinkId !== null || detail.updatingMemberId !== null;
  const confirmRemoveMember = useCallback((member: ShareManagementMember) => {
    const memberName = member.note || member.displayName;
    Alert.alert(
      t('providerShare.manage.members.removeConfirmTitle', { name: memberName }),
      t('providerShare.manage.members.removeConfirmBody', { name: memberName, provider: providerLabel }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('providerShare.manage.members.removeConfirm'),
          style: 'destructive',
          onPress: () => detail.setMember(member, 'remove'),
        },
      ],
    );
  }, [detail, providerLabel, t]);
  const grouped = detail.group !== null ? detail.group.grouped : (!pluginEngineProvider && providerHasGroup(provider));
  const approvalReady = pluginEngineProvider
    ? (pluginEngine !== undefined
      && pluginEngine.availability.state !== 'unavailable'
      && pluginEngine.remoteUse?.shareSupported === true)
    : provider !== undefined;
  const claudeEmail = !pluginEngineProvider && sharesClaudeLoginEmail(provider);
  const approvalBlockedText = catalogFailed
    ? t('providerShare.manage.loadFailed')
    : gate === 'checking'
      ? t('providerShare.manage.pending.checking')
      : gate === 'unsupported' || gate === 'disconnected'
        ? gateText(gate, t)
        : t('providerShare.manage.link.gateMissing');

  const computers: ShareGroupMember[] | null = detail.group === null
    ? null
    : detail.group.grouped
      ? detail.group.members
      : null;

  return (
    <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.screen} testID="providerShareDetail.screen">
      <SimpleStackHeader
        scrollEdge
        title={providerLabel}
        backTestID="providerShareDetail.back"
        onBack={() => goBackGuarded(router)}
      />
      <ScrollView
        {...simpleScrollInsetProps}
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={pulling} onRefresh={pull} tintColor={colors.textSecondary} />}
        testID="providerShareDetail.scroll"
      >
        {detail.notice ? (
          <Text accessibilityLiveRegion="polite" style={styles.note} testID="providerShareDetail.notice">
            {noticeText(detail.notice, providerLabel, t)}
          </Text>
        ) : null}

        {requests.length > 0 ? (
          <SettingsGroup
            footer={t('providerShare.manage.pending.pairingHint')}
            messages={[
              approvalReady ? null : {
                text: approvalBlockedText,
                testID: 'providerShareDetail.approvalBlocked',
              },
            ]}
            testID="providerShareDetail.pending"
            title={t('providerShare.manage.pending.title')}
          >
            {requests.map((request) => (
              <PendingRequestRow
                key={request.requestId}
                approvalReady={approvalReady}
                claudeEmail={claudeEmail}
                deciding={detail.deciding?.requestId === request.requestId ? detail.deciding.decision : null}
                disabled={writing}
                grouped={grouped}
                now={Date.now()}
                onDecide={detail.decide}
                provider={providerLabel}
                request={request}
              />
            ))}
          </SettingsGroup>
        ) : null}

        {linkLive && link ? (
          <SettingsGroup
            footer={t('providerShare.manage.link.footer')}
            messages={[copyNotice ? { text: t(`providerShare.manage.link.${copyNotice}`), testID: 'providerShareDetail.copyNotice' } : null]}
            testID="providerShareDetail.link"
            title={t('providerShare.manage.link.title')}
          >
            <View style={styles.block}>
              <Text selectable numberOfLines={3} style={styles.linkText} testID="providerShareDetail.linkText">{link.link}</Text>
              <Text style={styles.detailLine} testID="providerShareDetail.countdown">
                {`${t('providerShare.manage.link.oneTime')} · ${formatShareExpiry(remainingMs, t)}`}
              </Text>
              <View style={styles.actions}>
                <MainWindowActionButton
                  action={{ label: t('providerShare.manage.link.send'), onPress: send, testID: 'providerShareDetail.sendLink' }}
                  grow
                />
                <MainWindowActionButton
                  action={{
                    label: t('providerShare.manage.link.copy'),
                    onPress: () => { void copy(); },
                    testID: 'providerShareDetail.copyLink',
                    tone: 'primary',
                  }}
                  grow
                />
              </View>
            </View>
          </SettingsGroup>
        ) : gate === 'ready' ? (
          <SettingsGroup
            footer={t('providerShare.manage.link.footer')}
            messages={[
              link ? { text: t('providerShare.manage.link.expired'), testID: 'providerShareDetail.linkExpired' } : null,
              detail.link.status === 'error'
                ? {
                    text: detail.link.code === 'needs-update'
                      ? t('providerShare.manage.link.needsUpdate')
                      : detail.link.code === 'offline'
                        ? t('providerShare.manage.offline')
                        : detail.link.code === 'not-ready'
                          ? t('providerShare.manage.notReady')
                          : t('providerShare.manage.link.failed'),
                    testID: 'providerShareDetail.linkError',
                  }
                : null,
            ]}
            testID="providerShareDetail.link"
            title={t('providerShare.manage.link.title')}
          >
            <ActionInfoRow
              accessibilityLabel={t(link ? 'providerShare.manage.link.regenerate' : 'providerShare.manage.link.create')}
              chevron={false}
              disabled={writing}
              label={t(detail.link.status === 'creating'
                ? 'providerShare.manage.link.generating'
                : link ? 'providerShare.manage.link.regenerate' : 'providerShare.manage.link.create')}
              onPress={detail.createLink}
              testID="providerShareDetail.createLink"
            />
          </SettingsGroup>
        ) : catalogFailed ? (
          <Text style={styles.note} testID="providerShareDetail.linkGate">{t('providerShare.manage.loadFailed')}</Text>
        ) : gate === 'checking' ? (
          <View style={styles.waiting}>
            <ActivityIndicator color={colors.textSecondary} size="small" />
            <Text style={styles.note}>{t('providerShare.manage.link.checking')}</Text>
          </View>
        ) : (
          <Text style={styles.note} testID="providerShareDetail.linkGate">{gateText(gate, t)}</Text>
        )}

        {unusedLinks.length > 0 ? (
          <SettingsGroup
            testID="providerShareDetail.unusedLinks"
            title={t('providerShare.manage.link.unusedTitle')}
          >
            {unusedLinks.map((entry) => (
              <UnusedLinkRow
                key={entry.linkId}
                disabled={writing}
                link={entry}
                now={detail.now}
                onRevoke={detail.revokeLink}
                revoking={detail.revokingLinkId === entry.linkId}
              />
            ))}
          </SettingsGroup>
        ) : null}

        {detail.group !== null ? (
          <SettingsGroup
            footer={t('providerShare.manage.computers.footer')}
            messages={[detail.groupError ? { text: readErrorText(detail.groupError, t) } : null]}
            testID="providerShareDetail.computers"
            title={t('providerShare.manage.computers.title')}
          >
            {computers
              ? computers.map((member) => (
                  <ComputerRow
                    key={member.key}
                    member={member}
                    now={Date.now()}
                    reading={member.quotaTarget ? detail.quotas[member.key] : undefined}
                  />
                ))
              : (
                  <View style={styles.block} testID="providerShareDetail.host">
                    {deviceName ? <Text style={styles.computerName}>{deviceName}</Text> : null}
                    <QuotaBlock now={Date.now()} reading={detail.quotas[SHARE_HOST_QUOTA_KEY]} />
                  </View>
                )}
          </SettingsGroup>
        ) : detail.groupError ? (
          <Text style={styles.note}>{readErrorText(detail.groupError, t)}</Text>
        ) : null}

        {members.length > 0 ? (
          <SettingsGroup
            footer={t('providerShare.manage.members.footer')}
            messages={[detail.sharesError ? { text: readErrorText(detail.sharesError, t) } : null]}
            testID="providerShareDetail.members"
            title={t('providerShare.manage.members.title')}
          >
            {members.map((member) => (
              <MemberRow
                key={member.memberId}
                busy={detail.updatingMemberId === member.memberId}
                disabled={writing}
                member={member}
                onRemove={() => confirmRemoveMember(member)}
                onTogglePause={() => detail.setMember(member, member.status === 'paused' ? 'resume' : 'pause')}
              />
            ))}
          </SettingsGroup>
        ) : detail.sharesError ? (
          <Text accessibilityLiveRegion="polite" style={styles.note} testID="providerShareDetail.sharesError">
            {readErrorText(detail.sharesError, t)}
          </Text>
        ) : detail.sharesLoaded ? (
          <Text style={styles.note} testID="providerShareDetail.noMembers">{t('providerShare.manage.members.empty')}</Text>
        ) : (
          <ActivityIndicator color={colors.textSecondary} style={styles.loading} />
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function PendingRequestRow({ approvalReady, claudeEmail, deciding, disabled, grouped, now, onDecide, provider, request }: {
  approvalReady: boolean;
  claudeEmail: boolean;
  deciding: 'approve' | 'reject' | null;
  disabled: boolean;
  grouped: boolean;
  now: number;
  onDecide(request: ShareManagementRequest, decision: 'approve' | 'reject'): void;
  provider: string;
  request: ShareManagementRequest;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const name = request.displayName;
  return (
    <View style={styles.block} testID={`providerShareDetail.request.${request.requestId}`}>
      <View style={styles.person}>
        <MobileUserAvatar imageUrl={request.avatarUrl} name={name} size="compact" />
        <View style={styles.personText}>
          <Text style={styles.personName}>{t('providerShare.manage.pending.heading', { name, provider })}</Text>
          <Text style={styles.detailLine}>
            {t('providerShare.manage.pending.requestedAt', { time: relativeTime(request.createdAtMs, now, t) })}
          </Text>
        </View>
      </View>
      <View style={styles.codeBlock}>
        <Text style={styles.sectionLabel}>{t('providerShare.manage.pending.pairingLabel')}</Text>
        <Text
          accessibilityLabel={t('providerShare.manage.pending.pairingAria', { digits: request.pairingCode.split('').join(' ') })}
          selectable
          style={styles.pairingCode}
          testID={`providerShareDetail.pairingCode.${request.requestId}`}
        >
          {request.pairingCode}
        </Text>
      </View>
      <Text style={styles.detailLine}>
        {t(grouped ? 'providerShare.manage.pending.calloutGroup' : 'providerShare.manage.pending.callout', { name, provider })}
      </Text>
      {claudeEmail ? (
        <Text style={styles.detailLine} testID={`providerShareDetail.claudeEmail.${request.requestId}`}>
          {t('providerShare.manage.pending.calloutClaudeEmail', { name })}
        </Text>
      ) : null}
      <Text style={styles.detailLine}>{t('providerShare.manage.pending.calloutUnknown')}</Text>
      <View style={styles.actions}>
        <MainWindowActionButton
          action={{
            busy: deciding === 'reject',
            disabled: disabled && deciding !== 'reject',
            label: t('providerShare.manage.pending.reject'),
            onPress: () => onDecide(request, 'reject'),
            testID: `providerShareDetail.reject.${request.requestId}`,
          }}
          grow
        />
        <MainWindowActionButton
          action={{
            busy: deciding === 'approve',
            disabled: !approvalReady || (disabled && deciding !== 'approve'),
            label: t('providerShare.manage.pending.approve'),
            onPress: () => onDecide(request, 'approve'),
            testID: `providerShareDetail.approve.${request.requestId}`,
            tone: 'primary',
          }}
          grow
        />
      </View>
    </View>
  );
}

function ComputerRow({ member, now, reading }: {
  member: ShareGroupMember;
  now: number;
  reading: ShareQuotaReading | undefined;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const rowStyles = useSettingsRowStyles();
  const status = shareMemberStatus(member, now);
  const computer = member.kind === 'share'
    ? member.ownerName
      ? t('providerShare.manage.computers.shareComputer', { name: member.ownerName })
      : t('providerShare.manage.computers.shareComputerUnknown')
    : member.label;
  const reset = status.resetAtMs ? formatQuotaResetCountdown(status.resetAtMs / 1000, now, t) : null;
  const statusText = t(`providerShare.manage.computers.${status.key}`, status.count === undefined ? undefined : { count: status.count });
  return (
    <View style={styles.block} testID={`providerShareDetail.computer.${member.key}`}>
      <View style={rowStyles.rowLine}>
        <StatusDot tone={status.tone} />
        <Text style={rowStyles.rowLabel}>{member.providerName ? `${computer} · ${member.providerName}` : computer}</Text>
        <Text numberOfLines={2} style={rowStyles.rowValue}>
          {reset ? `${statusText} · ${t('models.unified.quotaResetIn', { duration: reset })}` : statusText}
        </Text>
      </View>
      {member.quotaTarget ? <QuotaBlock now={now} reading={reading} /> : null}
    </View>
  );
}

function quotaStateText(state: Exclude<ShareQuotaAccount['state'], 'ready'>, t: TFunction): string {
  if (state === 'needs-update') return t('providerShare.manage.computers.quota.needsUpdate');
  return t(`providerShare.manage.computers.quota.${state}`);
}

function QuotaBlock({ now, reading }: { now: number; reading: ShareQuotaReading | undefined }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  if (!reading || reading.status === 'loading') {
    return <Text style={styles.detailLine}>{t('providerShare.manage.computers.quota.loading')}</Text>;
  }
  if (reading.status === 'error') {
    return (
      <Text style={styles.detailLine}>
        {reading.code === 'needs-update'
          ? t('providerShare.manage.computers.quota.needsUpdate')
          : reading.code === 'offline'
            ? t('providerShare.manage.computers.quota.offline')
            : t('providerShare.manage.computers.quota.unavailable')}
      </Text>
    );
  }
  const several = reading.accounts.length > 1;
  return (
    <View style={styles.quota}>
      {reading.accounts.map((account, index) => (
        <View key={index} style={styles.quotaAccount}>
          {several ? (
            <Text style={styles.sectionLabel}>{t('providerShare.manage.computers.quota.account', { number: index + 1 })}</Text>
          ) : null}
          {account.state !== 'ready' ? (
            <Text style={styles.detailLine}>{quotaStateText(account.state, t)}</Text>
          ) : account.windows.length === 0 && !account.balance ? (
            <Text style={styles.detailLine}>{t('providerShare.manage.computers.quota.none')}</Text>
          ) : (
            <>
              {account.windows.map((window, position) => (
                <QuotaWindowLine key={`${window.kind}:${window.label ?? ''}:${position}`} now={now} window={window} />
              ))}
              {account.balance ? (
                <View style={styles.quotaLine}>
                  <Text style={styles.quotaLabel}>{t('session.menu.usage.balance')}</Text>
                  <Text style={styles.quotaValue}>
                    {formatSessionUsageMoney({
                      amount: account.balance.remaining,
                      currency: account.balance.currency,
                      approximate: false,
                      kind: 'actual-cost',
                    })}
                  </Text>
                </View>
              ) : null}
            </>
          )}
        </View>
      ))}
    </View>
  );
}

function QuotaWindowLine({ now, window }: { now: number; window: ShareQuotaWindow }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const label = window.kind === 'scoped' && window.label
    ? window.label
    : t(`providerShare.manage.computers.quota.${window.kind}`);
  const remaining = t('session.menu.usage.remaining', { percent: Math.round(window.remainingPercent) });
  const reset = window.resetsAtMs
    ? formatQuotaResetCountdown(window.resetsAtMs / 1000, now, t, window.windowMinutes)
    : null;
  return (
    <View style={styles.quotaWindow}>
      <View style={styles.quotaLine}>
        <Text style={styles.quotaLabel}>{label}</Text>
        <Text style={styles.quotaValue}>{remaining}</Text>
      </View>
      <ModelQuotaBar label={`${label}, ${remaining}`} remaining={window.remainingPercent} style={styles.quotaBar} />
      {reset ? <Text style={styles.metadata}>{t('models.unified.quotaResetIn', { duration: reset })}</Text> : null}
    </View>
  );
}

function UnusedLinkRow({ disabled, link, now, onRevoke, revoking }: {
  disabled: boolean;
  link: ShareManagementUnusedLink;
  now: number;
  onRevoke: (linkId: string) => void;
  revoking: boolean;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.block} testID={`providerShareDetail.unusedLink.${link.linkId}`}>
      <View style={styles.unusedLinkLine}>
        <View style={styles.personText}>
          <Text style={styles.personName}>
            {t('providerShare.manage.link.createdAt', { time: relativeTime(link.createdAtMs, now, t) })}
          </Text>
          <Text style={styles.detailLine}>
            {`${t('providerShare.manage.link.oneTime')} · ${formatShareExpiry(link.expiresAtMs - now, t)}`}
          </Text>
        </View>
        <MainWindowActionButton
          action={{
            busy: revoking,
            disabled,
            label: t('providerShare.manage.link.revoke'),
            onPress: () => onRevoke(link.linkId),
            testID: `providerShareDetail.revokeLink.${link.linkId}`,
          }}
        />
      </View>
    </View>
  );
}

function MemberRow({ busy, disabled, member, onRemove, onTogglePause }: {
  busy: boolean;
  disabled: boolean;
  member: ShareManagementMember;
  onRemove: () => void;
  onTogglePause: () => void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const rowStyles = useSettingsRowStyles();
  const status = member.status === 'paused'
    ? t('providerShare.manage.members.statusPaused')
    : member.runningTasks > 0
      ? t('providerShare.manage.members.statusRunning', { count: member.runningTasks })
      : t('providerShare.manage.members.statusActive');
  const name = member.note || member.displayName;
  const paused = member.status === 'paused';
  return (
    <View
      style={styles.block}
      testID={`providerShareDetail.member.${member.memberId}`}
    >
      <View accessible accessibilityLabel={`${name}, ${status}`} style={rowStyles.rowLine}>
        <MobileUserAvatar imageUrl={member.avatarUrl} name={member.displayName} size="compact" />
        <Text style={rowStyles.rowLabel}>{name}</Text>
        <Text numberOfLines={2} style={rowStyles.rowValue}>{status}</Text>
      </View>
      <View style={styles.actions}>
        <MainWindowActionButton
          action={{
            busy,
            disabled,
            label: t(paused ? 'providerShare.manage.members.resume' : 'providerShare.manage.members.pause'),
            onPress: onTogglePause,
            testID: `providerShareDetail.toggleMember.${member.memberId}`,
          }}
          grow
        />
        <MainWindowActionButton
          action={{
            disabled,
            label: t('providerShare.manage.members.remove'),
            onPress: onRemove,
            testID: `providerShareDetail.removeMember.${member.memberId}`,
          }}
          grow
        />
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { backgroundColor: colors.surface, flex: 1 },
  content: { gap: spacing.lg, padding: spacing.lg },
  loading: { paddingVertical: spacing.lg },
  block: { gap: spacing.md, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  note: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.md,
  },
  detailLine: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typeScale.footnote,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  metadata: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  sectionLabel: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.caption,
  },
  person: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  personText: { flex: 1, gap: spacing.xs, minWidth: 0 },
  personName: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
  computerName: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
  codeBlock: { gap: spacing.xs },
  pairingCode: {
    color: colors.textPrimary,
    fontFamily: monoFont,
    fontSize: typeScale.largeTitle,
    fontWeight: fontWeight.semibold,
    letterSpacing: spacing.sm,
    lineHeight: lineHeight.largeTitle,
  },
  linkText: {
    color: colors.textPrimary,
    fontFamily: monoFont,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.bodySmall,
  },
  actions: { flexDirection: 'row', gap: spacing.sm },
  unusedLinkLine: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  waiting: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  quota: { gap: spacing.md },
  quotaAccount: { gap: spacing.sm },
  quotaWindow: { gap: spacing.xs },
  quotaLine: { alignItems: 'center', flexDirection: 'row', gap: spacing.md, justifyContent: 'space-between' },
  quotaLabel: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  quotaValue: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  quotaBar: { alignSelf: 'stretch', width: '100%' },
});

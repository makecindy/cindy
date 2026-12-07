import Constants from 'expo-constants';
import { useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { Alert, Platform } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { AUTH_API_BASE_URL, AUTH_REGION } from '@/config/env';
import { AgentNetSettingsGroup } from '@/device-link/AgentNetSettingsGroup';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { buildMobileDeviceName } from '@/device-link/mobileDeviceIdentity';
import { useRelayAccountOffers } from '@/device-link/relayAccountDirectory';
import { RELAY_JOIN_ROUTE, startRelayAccountJoin } from '@/device-link/relayJoinIntent';
import { clearSelfHostedRelay, useSelfHostedRelay } from '@/device-link/selfHostedRelay';
import { buildMobileSettingsOverview } from '@/settings/mobileSettings';
import { SettingsSubpage } from '@/settings/SettingsSubpage';
import { ActionInfoRow, InfoRow, SettingsGroup } from '@/session/SettingsGroupRows';
import { useSettingsDeviceDirectory } from '@/session/settingsDeviceDirectory';
import { useGuardedPush } from '@/utils/useGuardedPush';

/** 连接：中转服务、Agent-Net 与这台手机在电脑授权列表里的名称。 */
export default function ConnectionSettingsScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const push = useGuardedPush();
  const auth = useAuth();
  const { status, connectionIssue } = useDeviceLink();
  // 中转服务:官方中转或自建中转(docs/self-hosted-relay-plan.md §5.3)。
  const selfHostedRelay = useSelfHostedRelay();
  // 同账号电脑正在用的中转:不用链接,点一下确认就加入(§5.4)。
  const accountRelays = useRelayAccountOffers().filter((offer) => offer.relayId !== selfHostedRelay?.relayId);
  const [relaySwitching, setRelaySwitching] = useState(false);
  const [relayMessage, setRelayMessage] = useState<string | null>(null);
  const { selfDeviceName } = useSettingsDeviceDirectory();
  const deviceName = selfDeviceName ?? buildMobileDeviceName({
    constantsDeviceName: Constants.deviceName,
    platform: Platform.OS,
  });
  const aboutSection = useMemo(
    () => buildMobileSettingsOverview({
      authBaseUrl: AUTH_API_BASE_URL,
      authRegion: AUTH_REGION,
      deviceId: auth.deviceId,
      deviceName,
      platform: Platform.OS,
      relayStatus: status,
      userEmail: auth.user?.email,
      userId: auth.user?.id,
      userName: auth.user?.name,
    }).sections.find((section) => section.id === 'about'),
    // t 依赖:buildMobileSettingsOverview 内部走 i18n.t,语言切换时重建展示模型。
    [auth.deviceId, auth.user?.email, auth.user?.id, auth.user?.name, deviceName, status, t],
  );

  // 切回官方中转:先确认(之后要再用这个中转得在电脑上重新加入);删掉本机设置与凭证,
  // 连接随路由变化重建。不会自动切回,只在用户确认后执行。
  const switchToOfficialRelay = useCallback(async () => {
    if (relaySwitching) return;
    setRelaySwitching(true);
    setRelayMessage(null);
    try {
      await clearSelfHostedRelay();
    } catch {
      setRelayMessage(t('relay.settings.switchFailed'));
    } finally {
      setRelaySwitching(false);
    }
  }, [relaySwitching, t]);

  const requestSwitchToOfficialRelay = useCallback(() => {
    if (!selfHostedRelay || relaySwitching) return;
    Alert.alert(
      t('relay.settings.confirmTitle'),
      t('relay.settings.confirmBody', { name: selfHostedRelay.name }),
      [
        { text: t('devices.common.cancel'), style: 'cancel' },
        { text: t('relay.settings.confirmAction'), style: 'destructive', onPress: () => void switchToOfficialRelay() },
      ],
    );
  }, [relaySwitching, selfHostedRelay, switchToOfficialRelay, t]);

  const requestJoinAccountRelay = useCallback((offer: (typeof accountRelays)[number]) => {
    if (relaySwitching) return;
    Alert.alert(
      t('relay.settings.accountSwitchTitle', { name: offer.name }),
      [
        t('relay.settings.accountSwitchBody', { device: offer.ownerDeviceName }),
        selfHostedRelay ? t('relay.join.switchNote', { current: selfHostedRelay.name }) : '',
      ].filter(Boolean).join('\n\n'),
      [
        { text: t('devices.common.cancel'), style: 'cancel' },
        {
          text: t('relay.settings.accountSwitchAction'),
          onPress: () => {
            startRelayAccountJoin(offer);
            router.push(RELAY_JOIN_ROUTE);
          },
        },
      ],
    );
  }, [relaySwitching, router, selfHostedRelay, t]);

  // 自建中转下:被用户移出 / 中转停用(4410)或中转凭证被拒(401),以及本机凭证缺失,
  // 都要在这里给出原因,并配「切回官方中转」。
  // 只走 V2 的网络(别人分享来的中转)本来就没有旧版凭证。
  const relayIssueMessage = !selfHostedRelay
    ? null
    : selfHostedRelay.credential === null && !selfHostedRelay.agentNetOnly
      ? t('relay.settings.credentialMissingHint')
      : status !== 'online' && (connectionIssue?.kind === 'device-removed' || connectionIssue?.kind === 'auth-failed')
        ? t('relay.settings.removedHint')
        : null;

  return (
    <SettingsSubpage testID="settings.connection" title={t('settings.connection.title')}>
      {/* 中转服务:当前走官方中转还是自建中转;自建时提供「切回官方中转」。
          同账号电脑正在用的中转列在这里,点一下确认就加入;别人分享的中转用相机扫码打开加入页,这里不放扫码入口。 */}
      <SettingsGroup
        footer={selfHostedRelay?.shared
          ? t('relay.settings.sharedHint', { address: selfHostedRelay.baseUrl })
          : selfHostedRelay
            ? t('relay.settings.selfHostedHint', { address: selfHostedRelay.baseUrl })
            : t('relay.settings.officialHint')}
        messages={[
          relayIssueMessage ? { text: relayIssueMessage, testID: 'settings.relay.issue' } : null,
          relayMessage ? { text: relayMessage, testID: 'settings.relay.message' } : null,
        ]}
        testID="settings.relay"
        title={t('relay.settings.sectionTitle')}
      >
        <InfoRow
          key="relay-current"
          label={t('relay.settings.currentLabel')}
          testID="settings.relay.current"
          value={selfHostedRelay
            ? selfHostedRelay.shared?.ownerName
              ? t('relay.settings.sharedCurrent', { name: selfHostedRelay.name, owner: selfHostedRelay.shared.ownerName })
              : selfHostedRelay.name
            : t('relay.settings.official')}
        />
        {accountRelays.map((offer) => (
          <ActionInfoRow
            accessibilityLabel={t('relay.settings.accountSwitchTitle', { name: offer.name })}
            disabled={relaySwitching}
            key={`relay-account-${offer.ownerDeviceId}-${offer.relayId}`}
            label={offer.name}
            onPress={() => requestJoinAccountRelay(offer)}
            testID={`settings.relay.account.${offer.relayId}`}
            value={offer.kind === 'shared'
              ? t(offer.sharedBy ? 'relay.settings.accountSharedBy' : 'relay.settings.accountSharedOn',
                { device: offer.ownerDeviceName, owner: offer.sharedBy ?? '' })
              : t('relay.settings.accountManagedOn', { device: offer.ownerDeviceName })}
          />
        ))}
        {selfHostedRelay ? (
          <ActionInfoRow
            accessibilityLabel={t('relay.settings.switchToOfficial')}
            chevron={false}
            disabled={relaySwitching}
            key="relay-switch-official"
            label={t('relay.settings.switchToOfficial')}
            onPress={requestSwitchToOfficialRelay}
            testID="settings.relay.switchToOfficial"
          />
        ) : null}
      </SettingsGroup>

      <AgentNetSettingsGroup deviceName={deviceName} />

      {/* 关于这台手机:名称显示在电脑的授权列表中,可在二级页修改。 */}
      {aboutSection ? (
        <SettingsGroup footer={aboutSection.footer} title={aboutSection.title}>
          {aboutSection.rows.map((row) => (
            row.id === 'about.deviceName' ? (
              <ActionInfoRow
                accessibilityLabel={t('settings.about.editAccessibility', { label: row.label })}
                key={row.id}
                label={row.label}
                onPress={() => push('/settings/device-name')}
                testID="settings.selfDeviceNameRow"
                value={row.value}
              />
            ) : (
              <InfoRow key={row.id} label={row.label} testID={`settings.row.${row.id}`} value={row.value} />
            )
          ))}
        </SettingsGroup>
      ) : null}
    </SettingsSubpage>
  );
}

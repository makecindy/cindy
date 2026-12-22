import Constants from 'expo-constants';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { CircleAlert, CircleCheck, Server } from 'lucide-react-native';
import {
  acceptRelayDeviceCert,
  createRelayJoinIdentity,
  createRelaySigningKey,
  fetchRelayInfo,
  isRelayLinkForOtherAccount,
  RelayJoinError,
  submitRelayPairRequest,
  waitForRelayApproval,
  type RelayAccountOffer,
  type RelayInfo,
  type RelayJoinErrorCode,
  type RelayJoinLink,
  type RelaySigningKey,
} from '@cindy/device-link';

import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useChatClient } from '@/chat/useChatServer';
import {
  RelayAccountJoinError,
  requestRelayAccountInvite,
  type RelayAccountJoinErrorCode,
} from '@/device-link/relayAccountDirectory';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { APP_BINARY_VERSION } from '@/config/env';
import { buildMobileDeviceName } from '@/device-link/mobileDeviceIdentity';
import { mobileRelayAuthCrypto } from '@/device-link/relayAuthCrypto';
import { joinMobileAgentNetNetwork, prepareMobileAgentNetPairing } from '@/device-link/agentNetPairing';
import { ensureMobileAgentNetIdentity } from '@/device-link/agentNetIdentity';
import { clearRelayJoinIntent, usePendingRelayJoinIntent } from '@/device-link/relayJoinIntent';
import { createRelayJoinFetch, saveSelfHostedRelay, useSelfHostedRelay } from '@/device-link/selfHostedRelay';
import {
  SimpleStackHeader,
  simpleScrollInsetProps,
  simpleScrollScreenSafeAreaEdges,
} from '@/platform/chrome/SimpleStackHeader';
import { monoFont, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';

const REQUEST_TIMEOUT_MS = 12_000;
const APPROVAL_POLL_TIMEOUT_MS = 35_000;

type JoinErrorCode = RelayJoinErrorCode | RelayAccountJoinErrorCode | 'SAVE_FAILED';

type Phase =
  | { kind: 'idle' }
  | { kind: 'requesting' }
  | { kind: 'probing' }
  | { kind: 'ready'; info: RelayInfo }
  | { kind: 'submitting'; info: RelayInfo }
  | { kind: 'waiting'; info: RelayInfo; verifyCode: string }
  | { kind: 'joined'; info: RelayInfo }
  | { kind: 'failed'; info: RelayInfo | null; code: JoinErrorCode; retry: 'request' | 'probe' | 'join' | null };

const ERROR_MESSAGE_KEYS: Record<JoinErrorCode, string> = {
  UNREACHABLE: 'relay.errors.unreachable',
  NOT_A_RELAY: 'relay.errors.notRelay',
  INCOMPATIBLE: 'relay.errors.incompatible',
  ACCOUNT_MISMATCH: 'relay.errors.accountMismatch',
  CODE_INVALID: 'relay.errors.codeInvalid',
  RATE_LIMITED: 'relay.errors.rateLimited',
  REJECTED: 'relay.errors.rejected',
  EXPIRED: 'relay.errors.expired',
  OWNER_MISMATCH: 'relay.errors.ownerMismatch',
  CANCELLED: 'relay.join.cancelled',
  FAILED: 'relay.errors.failed',
  SAVE_FAILED: 'relay.errors.saveFailed',
  OWNER_UNAVAILABLE: 'relay.errors.ownerUnavailable',
  RELAY_UNAVAILABLE: 'relay.errors.relayUnavailable',
  ACCOUNT_DIRECTORY_UNAVAILABLE: 'relay.errors.accountDirectoryUnavailable',
};

const RETRYABLE_BEFORE_SUBMIT: ReadonlySet<JoinErrorCode> = new Set(['UNREACHABLE', 'RATE_LIMITED', 'FAILED']);

function joinErrorCode(error: unknown): JoinErrorCode {
  return error instanceof RelayJoinError || error instanceof RelayAccountJoinError ? error.code : 'FAILED';
}

function errorMessageKey(code: JoinErrorCode, link: RelayJoinLink | null): string {
  if (code === 'UNREACHABLE' && link?.baseUrl.startsWith('http:')) return 'relay.errors.insecureUnreachable';
  return ERROR_MESSAGE_KEYS[code];
}

export default function RelayJoinScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const auth = useAuth();
  const currentRelay = useSelfHostedRelay();
  const intent = usePendingRelayJoinIntent();
  const chat = useChatClient();
  const [link, setLink] = useState<RelayJoinLink | null>(() => intent?.link ?? null);
  const [account, setAccount] = useState<RelayAccountOffer | null>(() => intent?.account ?? null);
  const presetKeyRef = useRef<RelaySigningKey | null>(null);
  const intentIdRef = useRef(intent?.id ?? 0);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const abortRef = useRef<AbortController | null>(null);
  const mobileDeviceName = buildMobileDeviceName({ constantsDeviceName: Constants.deviceName, platform: Platform.OS });

  const restartFlow = useCallback((): AbortController => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    return controller;
  }, []);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    if (!intent || intent.id === intentIdRef.current) return;
    intentIdRef.current = intent.id;
    abortRef.current?.abort();
    setLink(intent.link);
    setAccount(intent.account ?? null);
    presetKeyRef.current = null;
    setPhase({ kind: 'idle' });
  }, [intent]);

  const requestInvite = useCallback(async (offer: RelayAccountOffer) => {
    const deviceId = auth.deviceId;
    if (!deviceId) {
      setPhase({ kind: 'failed', info: null, code: 'FAILED', retry: 'request' });
      return;
    }
    const controller = restartFlow();
    setPhase({ kind: 'requesting' });
    try {
      await fetchRelayInfo(createRelayJoinFetch(8_000), offer.baseUrl, controller.signal).catch((error: unknown) => {
        if (controller.signal.aborted) throw error;
        const code = joinErrorCode(error);
        throw code === 'UNREACHABLE' && offer.kind === 'host' ? new RelayAccountJoinError('OWNER_UNAVAILABLE') : error;
      });
      if (controller.signal.aborted) return;
      const key = createRelaySigningKey(mobileRelayAuthCrypto);
      const next = await requestRelayAccountInvite({
        request: chat.request, offer, deviceId, deviceName: mobileDeviceName,
        platform: Platform.OS === 'android' ? 'android' : 'ios', publicKey: key.publicKey, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      presetKeyRef.current = key;
      setLink(next);
      setPhase({ kind: 'idle' });
    } catch (error) {
      if (!controller.signal.aborted) setPhase({ kind: 'failed', info: null, code: joinErrorCode(error), retry: 'request' });
    }
  }, [auth.deviceId, chat.request, mobileDeviceName, restartFlow]);

  const probe = useCallback(async (target: RelayJoinLink) => {
    const controller = restartFlow();
    setPhase({ kind: 'probing' });
    try {
      const info = await fetchRelayInfo(createRelayJoinFetch(REQUEST_TIMEOUT_MS), target.baseUrl, controller.signal);
      if (!controller.signal.aborted) setPhase({ kind: 'ready', info });
    } catch (error) {
      if (!controller.signal.aborted) {
        setPhase({ kind: 'failed', info: null, code: joinErrorCode(error), retry: 'probe' });
      }
    }
  }, [restartFlow]);

  const signedIn = auth.isAuthenticated;
  const forOtherAccount = Boolean(link && !account && auth.user?.id && isRelayLinkForOtherAccount(mobileRelayAuthCrypto, link, auth.user.id));
  useEffect(() => {
    if (!signedIn || phase.kind !== 'idle' || forOtherAccount) return;
    if (link) void probe(link);
    else if (account) void requestInvite(account);
  }, [account, forOtherAccount, link, phase.kind, probe, requestInvite, signedIn]);

  const join = useCallback(async (info: RelayInfo) => {
    if (!link) return;
    const owner = getMobileAuthOwner();
    const accountUserId = auth.user?.id;
    const deviceId = auth.deviceId;
    if (!owner.accountKey || owner.switching || !accountUserId || !deviceId) {
      setPhase({ kind: 'failed', info, code: 'FAILED', retry: 'join' });
      return;
    }
    const controller = restartFlow();
    setPhase({ kind: 'submitting', info });
    let codeSubmitted = false;
    try {
      if (!link.code) {
        const seed = presetKeyRef.current?.seed ?? createRelaySigningKey(mobileRelayAuthCrypto).seed;
        const name = account?.name ?? info.name;
        const membership = await joinMobileAgentNetNetwork({
          owner, link, deviceId, seed, name: mobileDeviceName, signal: controller.signal,
          onWaiting: (verifyCode) => {
            codeSubmitted = true;
            clearRelayJoinIntent();
            if (!controller.signal.aborted) setPhase({ kind: 'waiting', info, verifyCode });
          },
        });
        try {
          await saveSelfHostedRelay({
            owner, relayId: link.relayId!, name, baseUrl: link.baseUrl, deviceId, ownerPublicKey: link.ownerPublicKey,
            credential: '', seed, agentNet: membership, shared: { ownerName: account?.sharedBy ?? null },
          });
        } catch {
          if (!controller.signal.aborted) setPhase({ kind: 'failed', info, code: 'SAVE_FAILED', retry: null });
          return;
        }
        if (!controller.signal.aborted) setPhase({ kind: 'joined', info: { ...info, name } });
        return;
      }
      const identity = createRelayJoinIdentity(mobileRelayAuthCrypto, link, info.relayId, deviceId, presetKeyRef.current ?? undefined);
      const agentNet = await prepareMobileAgentNetPairing({
        owner, link, relayId: info.relayId, deviceId, seed: identity.seed, signingKey: identity.publicKey,
        name: buildMobileDeviceName({ constantsDeviceName: Constants.deviceName, platform: Platform.OS }),
        signal: controller.signal,
      });
      const request = await submitRelayPairRequest(
        createRelayJoinFetch(REQUEST_TIMEOUT_MS),
        link,
        {
          deviceId,
          deviceName: buildMobileDeviceName({ constantsDeviceName: Constants.deviceName, platform: Platform.OS }),
          platform: Platform.OS === 'android' ? 'android' : 'ios',
          appVersion: APP_BINARY_VERSION || Constants.expoConfig?.version || '',
          accountUserId,
          publicKey: identity.publicKey,
          proof: identity.proof,
        },
        controller.signal,
      );
      codeSubmitted = true;
      clearRelayJoinIntent();
      if (controller.signal.aborted) return;
      setPhase({ kind: 'waiting', info, verifyCode: request.verifyCode });
      const approved = await waitForRelayApproval(
        createRelayJoinFetch(APPROVAL_POLL_TIMEOUT_MS),
        link,
        request,
        { signal: controller.signal },
      );
      acceptRelayDeviceCert(mobileRelayAuthCrypto, link, {
        relayId: info.relayId,
        deviceId,
        publicKey: identity.publicKey,
        cert: approved.cert,
      });
      try {
        await saveSelfHostedRelay({
          owner,
          relayId: info.relayId,
          name: info.name,
          baseUrl: link.baseUrl,
          deviceId,
          ownerPublicKey: link.ownerPublicKey,
          credential: approved.credential,
          seed: identity.seed,
          ...(agentNet ? { agentNet } : {}),
        });
      } catch {
        if (!controller.signal.aborted) setPhase({ kind: 'failed', info, code: 'SAVE_FAILED', retry: null });
        return;
      }
      if (agentNet) {
        void ensureMobileAgentNetIdentity({ deviceId,
          deviceName: buildMobileDeviceName({ constantsDeviceName: Constants.deviceName, platform: Platform.OS }),
          getAccessToken: auth.getAccessToken }).catch(() => undefined);
      }
      if (!controller.signal.aborted) setPhase({ kind: 'joined', info });
    } catch (error) {
      if (controller.signal.aborted) return;
      const code = joinErrorCode(error);
      setPhase({
        kind: 'failed',
        info,
        code,
        retry: !codeSubmitted && RETRYABLE_BEFORE_SUBMIT.has(code) ? 'join' : null,
      });
    }
  }, [account, auth.deviceId, auth.user?.id, link, mobileDeviceName, restartFlow]);

  useEffect(() => {
    if (!account || phase.kind !== 'ready') return;
    const target = account.kind === 'shared' ? link?.relayId : phase.info.relayId;
    if (target !== account.relayId) setPhase({ kind: 'failed', info: phase.info, code: 'RELAY_UNAVAILABLE', retry: null });
    else void join(phase.info);
  }, [account, join, link?.relayId, phase]);

  const cancelWaiting = useCallback(() => {
    if (phase.kind !== 'waiting') return;
    setPhase({ kind: 'failed', info: phase.info, code: 'CANCELLED', retry: null });
    abortRef.current?.abort();
  }, [phase]);

  const leave = useCallback(() => {
    abortRef.current?.abort();
    goBackGuarded(router);
  }, [router]);

  const retry = useCallback(() => {
    if (phase.kind !== 'failed') return;
    if (phase.retry === 'request' && account) {
      setLink(null);
      presetKeyRef.current = null;
      void requestInvite(account);
    } else if (!link) {
      return;
    } else if (phase.retry === 'probe') void probe(link);
    else if (phase.retry === 'join' && phase.info) void join(phase.info);
  }, [account, join, link, phase, probe, requestInvite]);

  const switchNote = currentRelay && link && currentRelay.baseUrl !== link.baseUrl
    ? t('relay.join.switchNote', { current: currentRelay.name })
    : null;

  const device = account?.ownerDeviceName ?? '';
  const otherAccountLink = forOtherAccount;
  let content: ReactNode;
  if (!link && !account) {
    content = (
      <Notice
        icon={<CircleAlert size={iconSize.xl} color={colors.textSecondary} />}
        message={t('relay.join.invalidLink')}
        action={{ label: t('relay.join.done'), onPress: leave, testID: 'relayJoin.done' }}
      />
    );
  } else if (!signedIn) {
    content = (
      <Notice
        icon={<Server size={iconSize.xl} color={colors.textSecondary} />}
        message={t('relay.join.signedOut')}
        action={{ label: t('relay.join.signIn'), onPress: () => router.replace('/login'), testID: 'relayJoin.signIn', primary: true }}
      />
    );
  } else if (otherAccountLink) {
    content = (
      <Notice
        icon={<Server size={iconSize.xl} color={colors.textSecondary} />}
        message={t('relay.join.openOnComputer')}
        action={{ label: t('relay.join.done'), onPress: leave, testID: 'relayJoin.done' }}
      />
    );
  } else if (account && phase.kind !== 'failed' && phase.kind !== 'joined') {
    content = (
      <>
        <AccountRelayIdentity offer={account} />
        <View style={styles.waitingRow} testID="relayJoin.accountWaiting">
          <ActivityIndicator color={colors.textSecondary} size="small" />
          <Text accessibilityLiveRegion="polite" style={styles.note}>
            {t(phase.kind === 'requesting' || phase.kind === 'idle' ? 'relay.join.accountRequesting' : 'relay.join.accountWaiting', { device })}
          </Text>
        </View>
        {switchNote ? <Text style={styles.note}>{switchNote}</Text> : null}
        <View style={styles.actions}>
          <MainWindowActionButton action={{ label: t('relay.join.cancel'), onPress: leave, testID: 'relayJoin.cancel' }} />
        </View>
      </>
    );
  } else if (phase.kind === 'failed') {
    content = (
      <>
        {phase.info && link ? <RelayIdentity info={phase.info} baseUrl={link.baseUrl} /> : account ? <AccountRelayIdentity offer={account} /> : null}
        <Notice
          icon={phase.info || account ? null : <CircleAlert size={iconSize.xl} color={colors.textSecondary} />}
          message={t(errorMessageKey(phase.code, link), { device })}
          action={phase.retry
            ? { label: t('relay.join.retry'), onPress: retry, testID: 'relayJoin.retry', primary: true }
            : { label: t('relay.join.done'), onPress: leave, testID: 'relayJoin.done' }}
        />
      </>
    );
  } else if (!link) {
    content = null;
  } else if (phase.kind === 'idle' || phase.kind === 'probing' || phase.kind === 'requesting') {
    content = (
      <View style={styles.loading} testID="relayJoin.checking">
        <ActivityIndicator color={colors.textSecondary} />
        <Text style={styles.note}>{t('relay.join.checking')}</Text>
      </View>
    );
  } else if (phase.kind === 'ready' || phase.kind === 'submitting') {
    content = (
      <>
        <RelayIdentity info={phase.info} baseUrl={link.baseUrl} />
        <Text style={styles.body}>{t('relay.join.body')}</Text>
        {switchNote ? <Text style={styles.note}>{switchNote}</Text> : null}
        <View style={styles.actions}>
          <MainWindowActionButton
            action={{
              label: t('relay.join.action'),
              tone: 'primary',
              busy: phase.kind === 'submitting',
              onPress: () => { void join(phase.info); },
              testID: 'relayJoin.join',
            }}
          />
        </View>
      </>
    );
  } else if (phase.kind === 'waiting') {
    content = (
      <>
        <RelayIdentity info={phase.info} baseUrl={link.baseUrl} />
        <View style={styles.codeBlock}>
          <Text style={styles.sectionLabel}>{t('relay.join.pairingCodeLabel')}</Text>
          <Text
            accessibilityLabel={`${t('relay.join.pairingCodeLabel')} ${phase.verifyCode.split('').join(' ')}`}
            selectable
            style={styles.pairingCode}
            testID="relayJoin.pairingCode"
          >
            {phase.verifyCode}
          </Text>
        </View>
        <Text style={styles.body}>{t('relay.join.verifyHint')}</Text>
        <View style={styles.waitingRow}>
          <ActivityIndicator color={colors.textSecondary} size="small" />
          <Text accessibilityLiveRegion="polite" style={styles.note}>{t('relay.join.waiting')}</Text>
        </View>
        <View style={styles.actions}>
          <MainWindowActionButton
            action={{ label: t('relay.join.cancel'), onPress: cancelWaiting, testID: 'relayJoin.cancel' }}
          />
        </View>
      </>
    );
  } else {
    content = (
      <Notice
        icon={<CircleCheck size={iconSize.xl} color={colors.textSecondary} />}
        heading={t('relay.join.joinedTitle')}
        message={t('relay.join.joinedBody', { name: phase.info.name })}
        action={{ label: t('relay.join.done'), onPress: () => router.replace('/'), testID: 'relayJoin.done', primary: true }}
      />
    );
  }

  return (
    <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.screen} testID="relayJoin.screen">
      <SimpleStackHeader
        scrollEdge
        title={t('relay.join.title')}
        backTestID="relayJoin.back"
        onBack={leave}
      />
      <ScrollView {...simpleScrollInsetProps} contentContainerStyle={styles.content}>
        {content}
      </ScrollView>
    </SafeAreaView>
  );
}

function RelayIdentity({ info, baseUrl }: { info: RelayInfo; baseUrl: string }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.identity}>
      <View style={styles.icon}>
        <Server size={iconSize.xl} color={colors.textSecondary} />
      </View>
      <Text accessibilityRole="header" style={styles.heading}>{info.name}</Text>
      <Text selectable style={styles.note} testID="relayJoin.address">{baseUrl}</Text>
    </View>
  );
}

function AccountRelayIdentity({ offer }: { offer: RelayAccountOffer }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.identity}>
      <View style={styles.icon}>
        <Server size={iconSize.xl} color={colors.textSecondary} />
      </View>
      <Text accessibilityRole="header" style={styles.heading}>{offer.name}</Text>
      <Text selectable style={styles.note} testID="relayJoin.address">{offer.baseUrl}</Text>
      <Text style={styles.note}>{t('relay.settings.accountManagedOn', { device: offer.ownerDeviceName })}</Text>
    </View>
  );
}

function Notice({
  icon,
  heading,
  message,
  action,
}: {
  icon?: ReactNode;
  heading?: string;
  message: string;
  action: { label: string; onPress: () => void; testID: string; primary?: boolean };
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <>
      {icon ? <View style={styles.icon}>{icon}</View> : null}
      {heading ? <Text accessibilityRole="header" style={styles.heading}>{heading}</Text> : null}
      <Text accessibilityLiveRegion="polite" style={styles.body}>{message}</Text>
      <View style={styles.actions}>
        <MainWindowActionButton
          action={{
            label: action.label,
            tone: action.primary ? 'primary' : 'secondary',
            onPress: action.onPress,
            testID: action.testID,
          }}
        />
      </View>
    </>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { backgroundColor: colors.surface, flex: 1 },
  content: { alignItems: 'flex-start', gap: spacing.md, padding: spacing.lg, paddingTop: spacing.xl },
  identity: { alignItems: 'flex-start', gap: spacing.xs },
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
  sectionLabel: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.caption,
  },
  codeBlock: {
    alignSelf: 'stretch',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  pairingCode: {
    color: colors.textPrimary,
    fontFamily: monoFont,
    fontSize: typeScale.largeTitle,
    fontWeight: fontWeight.semibold,
    letterSpacing: spacing.sm,
    lineHeight: lineHeight.largeTitle,
  },
  loading: { alignItems: 'center', alignSelf: 'stretch', gap: spacing.sm, paddingVertical: spacing.xl },
  waitingRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  actions: { alignItems: 'flex-start', gap: spacing.sm, marginTop: spacing.sm },
});

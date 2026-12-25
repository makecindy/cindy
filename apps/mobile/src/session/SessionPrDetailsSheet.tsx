import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  PrDetailsCache, prApprovalState, prCheckElapsedMs, prCommentSummary, prDetailCheckCounts,
  prDetailsSignature, prNumberLabel, prStatusKey, sessionPrUrl, type PrDetails,
} from '@cindy/maker-shared';
import { useAuth } from '@/auth/AuthContext';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { CompanionSheet } from './CompanionSheet';
import type { HomeSessionPrInfo } from './homeSessionPrStore';
import { coldStartRelayKey } from './mobileColdStartCache';
import { formatLocalizedSeconds } from './sessionDurationFormat';
import { okStatus, prChecksSegments } from './sessionPrStripModel';

const MAX_PEEK_ENTRIES = 64;
let cache = new PrDetailsCache();
const prDetailsPeekCache = new Map<string, PrDetails>();

export function clearSessionPrDetailsCache(): void {
  cache = new PrDetailsCache();
  prDetailsPeekCache.clear();
}

function setPeekEntry(key: string, details: PrDetails): void {
  prDetailsPeekCache.delete(key);
  prDetailsPeekCache.set(key, details);
  while (prDetailsPeekCache.size > MAX_PEEK_ENTRIES) {
    const oldest = prDetailsPeekCache.keys().next().value;
    if (oldest === undefined) return;
    prDetailsPeekCache.delete(oldest);
  }
}

export function peekSessionPrDetails(key: string): PrDetails | null {
  const entry = prDetailsPeekCache.get(key);
  if (!entry) return null;
  prDetailsPeekCache.delete(key);
  prDetailsPeekCache.set(key, entry);
  return entry;
}

subscribeMobileAuthOwner(() => {
  clearSessionPrDetailsCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearSessionPrDetailsCache();
});

type DetailsProps = {
  row: HomeSessionPrInfo;
  deviceId?: string;
  visible: boolean;
  onOpen(url: string, failedMessage: string): void;
};

export function SessionPrDetailsSheet({ onClose, onClosed, ...props }: DetailsProps & { onClose(): void; onClosed(): void }) {
  const { row, visible } = props;
  const repo = row.ref.owner + '/' + row.ref.repo + ' ' + prNumberLabel(row.ref);
  return (
    <CompanionSheet visible={visible} onClose={onClose} onClosed={onClosed} title={repo} contentScrolls>
      <SessionPrDetailsBody {...props} />
    </CompanionSheet>
  );
}

export function SessionPrDetailsBody({ row, deviceId, visible, onOpen }: DetailsProps) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { accountGeneration } = useAuth();
  const link = useDeviceLink();
  const status = okStatus(row.status);
  const github = row.ref.provider !== 'gitlab';
  const online = !!deviceId && !isSharedTaskPeer(deviceId) && link.status === 'online'
    && link.getPresenceAvailability(deviceId) !== false;
  const owner = getMobileAuthOwner();
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const scope = JSON.stringify([
    owner.accountKey,
    owner.generation,
    relayKey,
    relayGeneration,
    accountGeneration,
    deviceId,
  ]);
  const key = JSON.stringify([scope, prStatusKey(row.ref), prDetailsSignature(status)]);
  const [loaded, setLoaded] = useState<{ key: string; details: PrDetails } | undefined>(() => {
    const seeded = peekSessionPrDetails(key);
    return seeded ? { key, details: seeded } : undefined;
  });
  useEffect(() => {
    if (!visible || !online || !github || !deviceId || !status) return;
    let active = true;
    const ownerAtStart = getMobileAuthOwner();
    const relayKeyAtStart = coldStartRelayKey(getActiveSelfHostedRelay());
    const relayGenAtStart = getSelfHostedRelayRouteGeneration();
    void cache.read(scope, row.ref, status, args =>
      link.invoke(deviceId, 'git-context:github-read', [{ method: 'get_pr_details', args }])
    ).then(details => {
      if (
        !isMobileAuthOwnerCurrent(ownerAtStart)
        || ownerAtStart.switching
        || coldStartRelayKey(getActiveSelfHostedRelay()) !== relayKeyAtStart
        || getSelfHostedRelayRouteGeneration() !== relayGenAtStart
      ) return;
      setPeekEntry(key, details);
      if (active) setLoaded({ key, details });
    });
    return () => { active = false; };
  }, [visible, online, github, deviceId, scope, row.ref, status, link.invoke, key]);
  const details = online
    ? (loaded?.key === key ? loaded.details : peekSessionPrDetails(key))
    : null;
  const checks = details?.checks;
  const counts = github ? prDetailCheckCounts(details, status?.checks) : status?.checks;
  const reviewers = details?.reviewers;
  const decision = status && github ? prApprovalState(status, reviewers ?? null) : null;
  const comments = status && prCommentSummary(status);
  const unresolved = comments?.unresolved ?? 0;
  const total = comments?.total ?? null;
  const running = visible && checks?.some(c => c.state === 'running' && c.startedAt !== undefined);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const open = (url: string) => onOpen(url, t('devices.glance.openFailed'));
  return (
      <View style={styles.body}>
        {!!status?.title && <Text style={styles.title}>{status.title}</Text>}
        <Text style={styles.secondary}>{status ? t('session.githubPrs.status.' + status.status) : t('session.githubPrs.statusUnavailable')}
          {status?.conflicts && (status.status === 'open' || status.status === 'draft') ? ' · ' + t('plugins.prStatus.mergeConflict') : ''}
        </Text>
        {!!status?.branch && <Text style={styles.secondary}>{[status.branch, status.baseBranch].filter(Boolean).join(' → ')}</Text>}
        <Pressable accessibilityRole="link" onPress={() => open(sessionPrUrl(row.ref))} style={styles.linkRow} testID="session.prDetails.open">
          <Text style={styles.link}>{t('session.githubPrs.details.openProvider', { provider: github ? 'GitHub' : 'GitLab' })}</Text>
        </Pressable>
        {(status?.checks || !!checks?.length) && (
          <View style={styles.section}>
            <Text style={styles.heading}>
              {t('session.githubPrs.details.checks')} · {counts?.total ?? checks?.length}
              {github && !!checks?.length && !!counts?.failed && (
                <> · {counts.failed} {t('session.githubPrs.details.notPassed')}</>
              )}
            </Text>
            {checks?.length ? checks.map(check => {
              const elapsed = prCheckElapsedMs(check, now);
              const label = t('session.githubPrs.details.' + check.state);
              const url = check.url;
              const body = <>
                <Text style={url ? styles.link : styles.name}>{check.name}</Text>
                <Text style={styles.secondary}>{label}{elapsed !== null ? ' · ' + formatLocalizedSeconds(elapsed / 1000) : ''}</Text>
              </>;
              return url
                ? <Pressable key={check.id} accessibilityRole="link" onPress={() => open(url)} style={styles.check}>{body}</Pressable>
                : <View key={check.id} style={styles.check}>{body}</View>;
            }) : prChecksSegments(status?.checks).map(segment => (
              <Text key={segment.kind} style={styles.secondary}>
                {segment.count} {github && segment.kind === 'failed'
                  ? t('session.githubPrs.details.notPassed')
                  : t('plugins.prStatus.checks' + segment.kind[0]!.toUpperCase() + segment.kind.slice(1))}
              </Text>
            ))}
          </View>
        )}
        {(total !== null || unresolved > 0) && (
          <View style={styles.section}>
            <Text style={styles.heading}>{t('session.githubPrs.details.comments')}</Text>
            <Text style={styles.secondary}>{[total, unresolved > 0 ? t('session.githubPrs.details.unresolvedCount', { count: unresolved }) : null].filter(v => v !== null).join(' · ')}</Text>
          </View>
        )}
        {decision && (
          <View style={styles.section}>
            <Text style={styles.heading}>{t('session.githubPrs.details.approvals')} · {t('session.githubPrs.details.' + decision)}</Text>
            {reviewers?.map(reviewer => <Text key={reviewer.login} style={styles.secondary}>{reviewer.login} · {t('session.githubPrs.details.' + reviewer.verdict)}</Text>)}
          </View>
        )}
      </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  body: { gap: spacing.sm, paddingVertical: spacing.md },
  title: { fontSize: typeScale.headline, lineHeight: lineHeight.headline, fontWeight: fontWeight.semibold, color: colors.textPrimary },
  heading: { fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold, color: colors.textPrimary, fontVariant: ['tabular-nums'] },
  secondary: { color: colors.textSecondary, fontVariant: ['tabular-nums'] },
  section: { gap: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border, paddingTop: spacing.md },
  name: { color: colors.textPrimary },
  link: { color: colors.textPrimary, textDecorationLine: 'underline' },
  linkRow: { minHeight: 44, justifyContent: 'center' },
  check: { minHeight: 44, justifyContent: 'center', gap: spacing.xs },
});

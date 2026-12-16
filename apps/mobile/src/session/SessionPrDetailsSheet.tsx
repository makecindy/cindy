import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  PrDetailsCache, prApprovalState, prCheckElapsedMs, prCommentSummary, prDetailsSignature, prNumberLabel,
  prStatusKey, sessionPrUrl, type PrDetails,
} from '@cindy/maker-shared';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { CompanionSheet } from './CompanionSheet';
import type { HomeSessionPrInfo } from './homeSessionPrStore';
import { formatLocalizedSeconds } from './sessionDurationFormat';
import { okStatus, prChecksSegments } from './sessionPrStripModel';

const cache = new PrDetailsCache();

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
  const scope = JSON.stringify([accountGeneration, deviceId]);
  const key = JSON.stringify([scope, prStatusKey(row.ref), prDetailsSignature(status)]);
  const [loaded, setLoaded] = useState<{ key: string; details: PrDetails }>();
  useEffect(() => {
    if (!visible || !online || !github || !deviceId || !status) return;
    let active = true;
    void cache.read(scope, row.ref, status, args =>
      link.invoke(deviceId, 'git-context:github-read', [{ method: 'get_pr_details', args }])
    ).then(details => { if (active) setLoaded({ key, details }); });
    return () => { active = false; };
  }, [visible, online, github, deviceId, scope, row.ref, status, link.invoke, key]);
  const details = online && loaded?.key === key ? loaded.details : null;
  const checks = details?.checks;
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
            <Text style={styles.heading}>{t('session.githubPrs.details.checks')} · {checks?.length || status?.checks?.total}</Text>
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
              <Text key={segment.kind} style={styles.secondary}>{segment.count} {t('plugins.prStatus.checks' + segment.kind[0]!.toUpperCase() + segment.kind.slice(1))}</Text>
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

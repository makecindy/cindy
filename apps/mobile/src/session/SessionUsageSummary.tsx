import { Pressable, StyleSheet, View } from "react-native";
import { ChevronRight } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import {
  iconSize,
  iconStroke,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
} from "@/theme/tokens";
import type { RemoteSession } from "./types";
import type { useSessionMenuUsage } from "./useSessionMenuUsage";
import { isSubscriptionUsageSource } from "./readSessionMenuAccountUsage";
import {
  accountUsageRows,
  formatSessionUsageMoney,
  sessionUsageAmounts,
} from "./sessionUsagePresentation";
import { formatModelShortLabel } from "./messageActions";
import { UsageCostDetails } from './UsageCostDetails';
import { EXPIRING_ROWS, sortExpiring } from '@cindy/maker-shared/mixed-balance';
import { summarizePoolExpiring } from '@cindy/maker-shared/quota-pool-math';
import { quotaLevelFromRemaining } from '@cindy/maker-shared/quota-level';
import { formatCapacityTokens } from '@cindy/maker-shared/subscription-capacity';
import type { MobileMixedBalance } from './mobileMixedBalance';
import { ModelQuotaBar } from './ModelQuotaBar';
import { QuotaLeftPie } from './QuotaLeftPie';
import { formatQuotaResetCountdown } from './sessionUsagePresentation';

/**
 * 用量卡上的模型名:优先调用方从模型目录解析出的展示名;目录里找不到时把原始 id
 * 去掉路由前缀(如 `anthropic/`)再走与降级提示行同口径的短标签;都不行才回退原始 id。
 */
export function sessionUsageModelLabel(
  model: string | null | undefined,
  modelLabel?: string | null,
): string {
  const explicit = modelLabel?.trim();
  if (explicit) return explicit;
  const raw = model?.trim() ?? "";
  if (!raw) return "";
  const withoutRoutePrefix = raw.replace(/^[a-z0-9][a-z0-9.-]*\//i, "");
  return formatModelShortLabel(withoutRoutePrefix) || raw;
}

export function SessionUsageSummary({
  session,
  usage,
  contextUsage,
  onPress,
  detail = false,
  translucent = false,
  providerName,
  modelLabel,
  mixed = null,
}: {
  session: RemoteSession;
  usage: ReturnType<typeof useSessionMenuUsage>;
  contextUsage: unknown;
  onPress?: () => void;
  detail?: boolean;
  translucent?: boolean;
  providerName?: string;
  /** 模型目录里的用户可读展示名;缺席时按 sessionUsageModelLabel 兜底。 */
  modelLabel?: string | null;
  /**
   * 任务选的是一条路由或一个有几个账号的供应商时它的混合余额(useSessionMixedBalance)：外面只写它一共剩多少，
   * 不再写任务此刻落在的那一个账号；详情里再列出正在用的账号、快过期的额度和全部来源。
   */
  mixed?: MobileMixedBalance | null;
}) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const amounts = sessionUsageAmounts(session, usage.estimate, usage.estimateAmounts);
  const account = usage.account;
  const source = account?.source;
  const sourceLabel = providerName?.trim() || (
    !account?.accountOnly &&
    source &&
    source !== "api" && source !== "plugin" &&
    source !== "unavailable"
      ? t(`session.menu.usage.source.${source}`)
      : null);
  // Overall and model-specific limits both constrain the task; never hide an exhausted one.
  const rows = accountUsageRows(account, t, i18n.language);
  const rawContext =
    contextUsage && typeof contextUsage === "object"
      ? (contextUsage as Record<string, unknown>)
      : {};
  // Session counters are live pushes; an earlier detail read must not freeze this summary.
  const contextTokens = [
    session.contextTokens,
    rawContext.totalTokens,
    rawContext.contextTokens,
  ].find(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0,
  );
  const contextWindow = [
    session.contextWindow,
    rawContext.rawMaxTokens,
    rawContext.maxTokens,
    rawContext.maxContextTokens,
    rawContext.contextWindow,
  ].find(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value) && value > 0,
  );
  const context =
    typeof contextTokens === "number" && typeof contextWindow === "number"
      ? `${Math.round(Math.min(100, Math.max(0, (contextTokens / contextWindow) * 100)))}%`
      : t("session.menu.usage.unavailable");
  const amountText = amounts.total
    ? formatSessionUsageMoney(amounts.total)
    : amounts.mixed
      ? t("session.menu.usage.seeDetails")
      : usage.loading
        ? t("session.menu.reading")
        : usage.estimateFailed
          ? t("session.menu.usage.unavailable")
          : t("session.menu.noSessionSpend");
  const caption =
    amounts.mixed || (!amounts.total && account?.accountOnly)
      ? t("session.menu.usage.taskUsage")
      : amounts.total?.kind === "value-estimate" ||
          (!amounts.total && isSubscriptionUsageSource(source))
        ? t("session.menu.usage.taskValue")
        : t("session.menu.usage.taskCost");
  const mixedLeft = mixed?.left ?? null;
  const mixedLevel = mixedLeft === null ? "normal" : quotaLevelFromRemaining(mixedLeft);
  const mixedPool = mixed?.pool ?? null;
  const mixedCycleLeft = mixedPool?.cycleRemainingPercent ?? null;
  const hasLockedCycle = Boolean(
    mixedPool?.shortThrottled && mixedLeft !== null && mixedCycleLeft !== null && mixedCycleLeft > mixedLeft + 1,
  );
  const mixedTokensText =
    mixedPool?.totalUsableTokens != null && mixedPool.totalFullTokens != null
      ? t("models.unified.mixed.tokensRemaining", {
          remaining: formatCapacityTokens(mixedPool.totalUsableTokens),
          total: formatCapacityTokens(mixedPool.totalFullTokens),
        })
      : mixedPool?.totalRemainingTokens != null
        ? t("models.unified.mixed.tokensRemainingPartial", {
            remaining: formatCapacityTokens(mixedPool.totalRemainingTokens),
          })
        : null;
  const recovery = mixedPool?.recovery ?? null;
  const recoveryWaves = recovery?.waves.slice(0, 2) ?? [];
  const expiring = mixed ? sortExpiring(mixed.expiring) : [];
  const expiringSummary = summarizePoolExpiring(expiring, mixedPool);
  const expiringPie = expiringSummary?.poolPercent ?? null;
  const expiringTotalText =
    expiringSummary !== null && mixedPool !== null && (mixedPool.measuredMemberCount >= 2 || expiringSummary.tokens !== null)
      ? expiringSummary.tokens !== null
        ? t("models.unified.mixed.expiringTotalTokens", {
            percent: expiringSummary.poolPercent,
            tokens: formatCapacityTokens(expiringSummary.tokens),
          })
        : t("models.unified.mixed.expiringTotal", { percent: expiringSummary.poolPercent })
      : null;
  const expiringMore = expiring.length - Math.min(expiring.length, EXPIRING_ROWS);
  const nowMs = Date.now();
  const recoveryCadenceParts: string[] = [];
  if (recovery) {
    if (recovery.cadence.staggeredWavesPerCycle >= 2 && recovery.cadence.averageWaveIntervalMs !== null) {
      const interval = formatQuotaResetCountdown(
        Math.round((nowMs + recovery.cadence.averageWaveIntervalMs) / 1000),
        nowMs,
        t,
      );
      if (interval) {
        recoveryCadenceParts.push(
          t("models.unified.mixed.recoveryCadenceStaggered", {
            count: recovery.cadence.staggeredWavesPerCycle,
            interval,
          }),
        );
      }
    }
    const hasUnlockWave = recovery.waves.some((wave) => wave.kind === "unlock");
    if (
      recovery.cadence.shortIntervalMinutes !== null
      && recovery.cadence.shortIntervalMinutes > 0
      && (recovery.cadence.shortTypicalTokens !== null || hasUnlockWave)
    ) {
      const hours = Math.max(1, Math.round(recovery.cadence.shortIntervalMinutes / 60));
      recoveryCadenceParts.push(
        recovery.cadence.shortTypicalTokens !== null
          ? t("models.unified.mixed.recoveryCadenceShortTokens", {
              hours,
              tokens: formatCapacityTokens(recovery.cadence.shortTypicalTokens),
            })
          : t("models.unified.mixed.recoveryCadenceShort", { hours }),
      );
    }
  }
  const poolMemberByKey = new Map((mixedPool?.members ?? []).map((member) => [member.id, member]));
  const poolMemberByName = new Map((mixedPool?.members ?? []).map((member) => [member.name, member]));
  const showEstimatedWeightNote =
    mixedPool !== null
    && mixedPool.hasWeightedCapacity
    && mixedPool.calibrationCoverage !== "full";
  const outerNextWave = recovery?.nextWave ?? null;
  const outerRecoveryText =
    !detail
    && mixedLeft !== null
    && outerNextWave !== null
    && outerNextWave.deltaPercent >= 5
    && (mixedPool?.shortThrottled === true || mixedLeft <= 30)
      ? (() => {
          const duration = formatQuotaResetCountdown(Math.round(outerNextWave.atMs / 1000), nowMs, t);
          if (!duration) return null;
          return t(
            outerNextWave.kind === "unlock"
              ? "models.unified.mixed.recoveryUnlockShort"
              : "models.unified.mixed.recoveryRefillShort",
            { duration, percent: outerNextWave.deltaPercent },
          );
        })()
      : null;
  const mixedRow = mixed && mixedLeft !== null ? (
    <View style={styles.quotaRow} testID="session.usage.mixed">
      <View style={styles.row}>
        <Text style={styles.label}>{mixed.name}</Text>
        <View style={styles.inline}>
          <Text style={[styles.value, mixedLevel === "warn" && styles.quotaWarn, mixedLevel === "crit" && styles.quotaCrit]}>
            {t("session.menu.usage.remaining", { percent: mixedLeft })}
          </Text>
          {expiringPie !== null ? (
            <>
              <QuotaLeftPie percent={expiringPie} testID="session.usage.mixed.expiring" />
              <Text style={styles.label}>{t("models.unified.mixed.expiringShort")}</Text>
            </>
          ) : null}
        </View>
      </View>
      {outerRecoveryText ? (
        <Text style={styles.note} testID="session.usage.mixed.outerRecovery">
          {outerRecoveryText}
        </Text>
      ) : null}
      {detail && (mixedTokensText || hasLockedCycle) ? (
        <View style={styles.row}>
          <Text style={styles.note}>{mixedTokensText ?? ""}</Text>
          {hasLockedCycle ? (
            <Text style={styles.note}>{t("models.unified.mixed.cycleRemaining", { percent: mixedCycleLeft })}</Text>
          ) : null}
        </View>
      ) : null}
      {detail && hasLockedCycle ? (
        <ModelQuotaBar
          remaining={mixedLeft}
          cycleRemaining={mixedCycleLeft}
          label={mixed.name}
          style={styles.detailBar}
          testID="session.usage.mixed.bar"
        />
      ) : null}
    </View>
  ) : null;
  const usedMembers = mixed?.members.filter((member) => !member.off && member.left !== null) ?? [];
  const memberNotes = (mixed?.members ?? [])
    .filter((member) => member.off || member.left === null)
    .map((member) => t("models.unified.mixed.memberNote", {
      name: member.name,
      note: t(member.off ? "models.unified.mixed.off" : "models.unified.mixed.unreadable"),
    }));
  const stale =
    usage.accountFailed ||
    (account?.updatedAt != null && Date.now() - account.updatedAt > 5 * 60_000);
  const content = (
    <>
      <View style={styles.heading}>
        <Text style={styles.source} numberOfLines={2}>
          {sessionUsageModelLabel(session.model, modelLabel)}{sourceLabel ? ` · ${sourceLabel}` : ""}
          {account?.plan && !account.accountOnly ? ` · ${account.plan}` : ""}
        </Text>
      </View>
      {mixedRow}
      {mixedRow && detail && expiring.length > 0 ? (
        <View style={styles.quotaRow} testID="session.usage.mixed.expiringBlock">
          <View style={styles.row}>
            <Text style={styles.value}>{t("models.unified.mixed.expiringTitle", { count: expiring.length })}</Text>
            {expiringTotalText ? <Text style={styles.note}>{expiringTotalText}</Text> : null}
          </View>
          {expiring.slice(0, EXPIRING_ROWS).map((item) => (
            <View key={item.key} style={styles.row}>
              <Text style={styles.label} numberOfLines={1}>{item.name}</Text>
              <View style={styles.inline}>
                <QuotaLeftPie percent={item.remaining} />
                <Text style={styles.value}>{item.remaining}%</Text>
                <Text style={[styles.value, item.level === "crit" ? styles.quotaCrit : styles.quotaWarn]}>
                  {t("models.unified.quotaResetIn", { duration: formatQuotaResetCountdown(item.resetsAt, nowMs, t) ?? t("models.unified.quotaResetSoon") })}
                </Text>
              </View>
            </View>
          ))}
          <Text style={styles.note}>
            {[expiringMore > 0 ? t("models.unified.mixed.expiringMore", { count: expiringMore }) : null, t("models.unified.mixed.expiringHint")]
              .filter(Boolean).join(" · ")}
          </Text>
        </View>
      ) : null}
      {mixedRow && detail && (recoveryWaves.length > 0 || recoveryCadenceParts.length > 0) ? (
        <View style={styles.quotaRow} testID="session.usage.mixed.recovery">
          <Text style={styles.label}>{t("models.unified.mixed.recoveryTitle")}</Text>
          {recoveryWaves.map((wave, index) => {
            const duration = formatQuotaResetCountdown(Math.round(wave.atMs / 1000), nowMs, t) ?? t("models.unified.quotaResetSoon");
            const kindText = t(
              wave.kind === "unlock"
                ? "models.unified.mixed.recoveryKindUnlock"
                : "models.unified.mixed.recoveryKindRefill",
            );
            const waveTokens =
              wave.deltaTokens !== null
                ? t("models.unified.mixed.recoveryWaveTokens", { tokens: formatCapacityTokens(wave.deltaTokens) })
                : null;
            return (
              <View key={`${wave.atMs}-${wave.kind}-${index}`} style={styles.row}>
                <Text style={styles.label} numberOfLines={1}>
                  {duration} · {waveTokens ? `${waveTokens} · ${kindText}` : kindText}
                </Text>
                <Text style={styles.value}>+{wave.deltaPercent}%</Text>
              </View>
            );
          })}
          {recoveryCadenceParts.length > 0 ? (
            <Text style={styles.note}>{recoveryCadenceParts.join(" · ")}</Text>
          ) : null}
        </View>
      ) : null}
      {mixedRow && detail && rows.length > 0 ? <Text style={styles.label}>{t("models.unified.mixed.current")}</Text> : null}
      {(mixedRow && !detail ? [] : rows).map((row, index) => (
        <View key={index} style={styles.quotaRow}>
          <View style={styles.row}>
            <Text style={styles.label}>{row.label}</Text>
            <Text style={[styles.value, row.level === "warn" && styles.quotaWarn, row.level === "crit" && styles.quotaCrit]}>
              {row.value}
            </Text>
          </View>
          {row.detail ? <Text style={styles.note}>{row.detail}</Text> : null}
        </View>
      ))}
      {mixedRow && detail && (usedMembers.length >= 2 || memberNotes.length > 0) ? (
        <View style={styles.quotaRow} testID="session.usage.mixed.sources">
          <Text style={styles.label}>{t("models.unified.mixed.sources")}</Text>
          {usedMembers.map((member) => {
            const level = quotaLevelFromRemaining(member.left!);
            const poolMember = poolMemberByKey.get(member.key) ?? poolMemberByName.get(member.name) ?? null;
            const shareText =
              mixedPool?.hasWeightedCapacity && poolMember && poolMember.sharePercent > 0
                ? ` · ${t("models.unified.mixed.memberShare", { percent: poolMember.sharePercent })}`
                : "";
            const memberCycle =
              poolMember?.cycleRemainingPercent != null && poolMember.cycleRemainingPercent > member.left! + 1
                ? poolMember.cycleRemainingPercent
                : null;
            return (
              <View key={member.key} style={styles.row}>
                <Text style={styles.label} numberOfLines={1}>{member.name}{shareText}</Text>
                <View style={styles.inline}>
                  {memberCycle !== null ? (
                    <ModelQuotaBar
                      remaining={member.left!}
                      cycleRemaining={memberCycle}
                      label={member.name}
                      style={styles.memberBar}
                      testID={`session.usage.mixed.source.${member.key}.bar`}
                    />
                  ) : null}
                  <Text style={[styles.value, level === "warn" && styles.quotaWarn, level === "crit" && styles.quotaCrit]}>{member.left}%</Text>
                </View>
              </View>
            );
          })}
          {memberNotes.length > 0 ? <Text style={styles.note}>{memberNotes.join(" · ")}</Text> : null}
          {showEstimatedWeightNote ? <Text style={styles.note}>{t("models.unified.mixed.weightingEstimatedNote")}</Text> : null}
        </View>
      ) : null}
      {!mixedRow && rows.length === 0 && source !== "api" ? (
        <Text style={styles.note}>
          {usage.loading && !usage.accountFailed
            ? t("session.menu.reading")
            : t("session.menu.usage.quotaUnavailable")}
        </Text>
      ) : null}
      {account?.updatedAt != null && stale ? (
        <Text style={styles.note}>
          {t("session.menu.usage.lastUpdated", {
            time: new Date(account.updatedAt).toLocaleString(i18n.language, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            }),
          })}
        </Text>
      ) : null}
      <View style={styles.metrics}>
        <View style={styles.metric}>
          <Text style={styles.label}>{caption}</Text>
          <Text style={styles.value}>{amountText}</Text>
        </View>
        {!detail ? (
          <View style={styles.metric}>
            <Text style={styles.label}>{t("session.menu.contextLabel")}</Text>
            <Text style={styles.value}>{context}</Text>
          </View>
        ) : null}
      </View>
      {usage.estimateFailed && amounts.total ? (
        <Text style={styles.note}>
          {t("session.menu.usage.valueUnavailable")}
        </Text>
      ) : null}
      {detail ? (
        <>
          <UsageCostDetails rows={usage.costBreakdown} />
          {amounts.actual && amounts.actual.amount > 0 ? (
            <View style={styles.row}>
              <Text style={styles.label}>
                {t("session.menu.usage.actualCost")}
              </Text>
              <Text style={styles.value}>
                {amounts.actualAmounts.map(formatSessionUsageMoney).join(" · ")}
              </Text>
            </View>
          ) : null}
          {amounts.estimate && amounts.estimate.amount > 0 ? (
            <View style={styles.row}>
              <Text style={styles.label}>
                {t("session.menu.usage.estimatedValue")}
              </Text>
              <Text style={styles.value}>
                {amounts.estimates.map(formatSessionUsageMoney).join(" · ")}
              </Text>
            </View>
          ) : null}
          {amounts.estimate && amounts.estimate.amount > 0 ? (
            <Text style={styles.note}>
              {t("session.menu.usage.valueExplanation")}
            </Text>
          ) : null}
          {typeof session.totalTokenUsage === "number" ? (
            <View style={styles.row}>
              <Text style={styles.label}>
                {t("session.menu.usage.totalTokens")}
              </Text>
              <Text style={styles.value}>
                {session.totalTokenUsage.toLocaleString(i18n.language)}
              </Text>
            </View>
          ) : null}
        </>
      ) : null}
    </>
  );
  return onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("session.menu.sessionInfo")}
      onPress={onPress}
      style={({ pressed }) => [
        styles.container,
        translucent && styles.translucent,
        styles.entry,
        pressed && styles.pressed,
      ]}
      testID="session.menuUsageRow"
    >
      <View style={styles.entryContent}>{content}</View>
      <ChevronRight
        accessible={false}
        color={colors.textTertiary}
        size={iconSize.md}
        strokeWidth={iconStroke.regular}
      />
    </Pressable>
  ) : (
    <View style={[styles.container, translucent && styles.translucent]} testID="session.usageDetails">
      {content}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      gap: spacing.sm,
      padding: spacing.md,
      borderRadius: radius.container,
      backgroundColor: colors.sheetActionSurface,
      borderColor: colors.sheetActionBorder,
      borderWidth: StyleSheet.hairlineWidth,
      minHeight: 44,
    },
    translucent: { backgroundColor: colors.surfaceTranslucent, borderWidth: 0 },
    entry: { flexDirection: "row", alignItems: "center" },
    entryContent: { flex: 1, minWidth: 0, gap: spacing.sm },
    heading: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
    source: {
      flex: 1,
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    quotaRow: { gap: spacing.xs },
    inline: { flexDirection: "row", alignItems: "center", gap: spacing.xs, flexShrink: 1 },
    row: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      alignItems: "center",
      gap: spacing.xs,
    },
    label: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    value: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      flexShrink: 1,
    },
    // 成句说明:§3「说明、提示」档 13/18 · 400 · textSecondary。
    note: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    metrics: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      paddingTop: spacing.sm,
      flexDirection: "row",
      flexWrap: "wrap",
      gap: spacing.md,
    },
    metric: { flexGrow: 1, flexBasis: 0, minWidth: 100, gap: spacing.xs },
    quotaWarn: { color: colors.quotaBarWarn },
    quotaCrit: { color: colors.quotaBarCrit },
    detailBar: { width: "100%", height: 5 },
    memberBar: { width: 40, height: 4 },
    pressed: { opacity: 0.72 },
  });

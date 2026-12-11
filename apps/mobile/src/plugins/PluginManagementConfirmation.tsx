import { Pressable, ScrollView, StyleSheet, View, useWindowDimensions, type ScrollViewInstance } from "react-native";
import { useTranslation } from "react-i18next";
import { SheetModal } from "@/session/SheetModal";
import { Text } from "@/components/AppText";
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import {
  usePluginConsent,
  type PluginManagementConfirmationProps,
} from "./usePluginConsent";
import { useEffect, useRef, useState } from "react";
import { ScrollFade, ScrollThumb, useScrollOverflow } from "@/components/ScrollOverflow";
import { useConsentAnswerGate } from "./consentAnswerGate";
import { CONSENT_FADE_HEIGHT, CONSENT_SIDE_BY_SIDE_MIN_WIDTH, pluginConsentPresentation } from "./pluginConsentPresentation";
export function PluginManagementConfirmation(
  props: PluginManagementConfirmationProps,
) {
  const { t } = useTranslation(),
    styles = useThemedStyles(makeStyles), { colors } = useTheme();
  const { consent, visible, answer } = usePluginConsent(props);
  const info = consent ? pluginConsentPresentation(consent, t, props.deviceName, props.controller.consentAllowance?.() ?? undefined) : undefined;
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const requestId = consent?.requestId ?? null;
  const gate = useConsentAnswerGate({ requestId, allowBlocked: info?.allowBlocked === true });
  const [reviewedFor, setReviewedFor] = useState<string | null>(null);
  const reviewed = requestId !== null && reviewedFor === requestId;
  const allowReady = reviewed && info?.allowBlocked !== true;
  const list = useScrollOverflow();
  const listRef = useRef<ScrollViewInstance>(null);
  useEffect(() => { listRef.current?.scrollTo({ y: 0, animated: false }); }, [reviewed, requestId]);
  const stacked = fontScale > 1.2 && windowWidth < CONSENT_SIDE_BY_SIDE_MIN_WIDTH;
  const summary = info?.highRisk ? (
    <View testID="plugins.management.highRisk" style={styles.highRisk}>
      <Text testID="plugins.management.highRiskTitle" style={styles.highRiskTitle}>{info.highRisk.title}</Text>
      <View style={styles.highRiskLines}>
        {info.highRisk.lines.map((line, index) => <Text key={index} style={styles.highRiskBody}>{line}</Text>)}
      </View>
    </View>
  ) : null;
  const fade = (testID: string) => <ScrollFade testID={testID} color={colors.surfaceElevated} height={FADE_HEIGHT} />;
  const answerable = props.active && !props.state.busy && !props.state.answerHeld && props.state.online;
  const answerButton = (kind: "allow" | "review" | "reviewed" | "reject") => {
    const prominent = kind !== "reject";
    const unavailable = !answerable || kind === "reviewed" || (kind === "allow" && !allowReady);
    return (
      <Pressable
        key={kind === "reviewed" ? "review" : kind}
        testID={"plugins.management." + kind}
        accessibilityRole="button"
        disabled={unavailable}
        accessibilityState={{ disabled: unavailable }}
        onPress={() => {
          if (kind === "reject") { answer(false); return; }
          if (kind === "review") { if (gate.review()) setReviewedFor(requestId); return; }
          if (kind === "allow" && gate.allow()) answer(true);
        }}
        style={[styles.button, (stacked || kind === "allow") && styles.stackedButton, prominent && styles.primary,
          prominent && unavailable && styles.unavailable]}
      >
        <Text style={[styles.label, styles.buttonLabel, prominent && styles.primaryText]}>
          {(kind === "allow" ? info?.allowLabel : undefined) ?? t("plugins.management." + (kind === "reviewed" ? "review" : kind))}
        </Text>
      </Pressable>
    );
  };
  return (
    <SheetModal
      nativePresentation
      visible={visible}
      onRequestClose={() => answer(false)}
      onBackdropPress={() => answer(false)}
    >
      <View key={requestId ?? "none"} style={styles.sheet} testID="plugins.managementConfirmation">
        <View testID="plugins.management.listArea" style={styles.listArea}>
          <ScrollView ref={listRef} contentContainerStyle={[styles.content, list.thumbGutter]} testID="plugins.management.list" showsVerticalScrollIndicator={false}
            accessibilityHint={t("plugins.management.scrollHint")}
            onLayout={list.onLayout}
            onContentSizeChange={list.onContentSizeChange}
            onScroll={list.onScroll}
            scrollEventThrottle={64}>
            {reviewed ? (
              <View testID="plugins.management.reviewLead" style={styles.identity}>
                {[info?.origin, info?.repository, info?.originSourceChanged, info?.sourceChanged, info?.trust].filter(Boolean).map((text, index) => (
                  <Text key={"review" + index} style={styles.lead}>{text}</Text>
                ))}
              </View>
            ) : null}
            {reviewed ? summary : null}
            <View testID="plugins.management.identity" style={[styles.identity, reviewed && styles.reviewedIdentity]}>
              <Text style={styles.title}>
                {t("plugins.notice.title.confirmation")}
              </Text>
              <Text style={styles.title}>{info?.title}</Text>
              {[info?.device, ...(reviewed ? [] : [info?.origin, info?.repository, info?.originSourceChanged, info?.sourceChanged, info?.trust])]
                .filter(Boolean)
                .map((text, index) => (
                  <Text key={"lead" + index} style={styles.lead}>
                    {text}
                  </Text>
                ))}
            </View>
            {reviewed ? null : summary}
            {[info?.sourceNotice, info?.version, info?.identity]
              .filter(Boolean)
              .map((text, index) => (
                <Text key={"note" + index} style={styles.body}>
                  {text}
                </Text>
              ))}
            {info?.permissions.map((permission, index) => (
              <View key={index} style={styles.permission}>
                <Text style={styles.label}>{permission.title}</Text>
                {permission.detail ? (
                  <Text style={styles.body}>{permission.detail}</Text>
                ) : null}
              </View>
            ))}
            {[info?.unchanged, info?.oauth].filter(Boolean).map((text, index) => (
              <Text key={index} style={styles.body}>
                {text}
              </Text>
            ))}
          </ScrollView>
          {list.more ? fade("plugins.management.listFade") : null}
          <ScrollThumb overflow={list} testID="plugins.management.listThumb" />
        </View>
        <View testID="plugins.management.actions" style={styles.footer}>
          {answerButton("allow")}
          <View testID="plugins.management.answerRow" style={[styles.actions, stacked && styles.stackedActions]}>
            {answerButton("reject")}
            {answerButton(reviewed ? "reviewed" : "review")}
          </View>
        </View>
      </View>
    </SheetModal>
  );
}
const FADE_HEIGHT = CONSENT_FADE_HEIGHT;
const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    sheet: {
      height: "85%",
      maxHeight: "85%",
      backgroundColor: c.surfaceElevated,
      borderTopLeftRadius: radius.container,
      borderTopRightRadius: radius.container,
      padding: spacing.lg + spacing.xs,
    },
    content: { gap: spacing.md, paddingBottom: spacing.md },
    identity: { gap: spacing.md },
    permission: { gap: spacing.xs },
    title: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.semibold,
      color: c.textPrimary,
    },
    label: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
      color: c.textPrimary,
    },
    body: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      color: c.textSecondary,
    },
    lead: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      color: c.textPrimary,
    },
    highRisk: {
      gap: spacing.xs,
      paddingTop: spacing.md,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: c.border,
    },
    highRiskTitle: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.semibold,
      color: c.textPrimary,
    },
    highRiskLines: { gap: spacing.xs },
    highRiskBody: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      color: c.textPrimary,
    },
    footer: { gap: spacing.sm },
    actions: { flexDirection: "row", gap: spacing.sm },
    stackedActions: { flexDirection: "column-reverse" },
    stackedButton: { flex: 0, paddingVertical: spacing.sm },
    listArea: { flexShrink: 1, flexGrow: 1 },
    reviewedIdentity: { paddingTop: spacing.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border },
    unavailable: { opacity: 0.5 },
    button: {
      flex: 1,
      minHeight: 44,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      backgroundColor: c.surfaceChip,
    },
    primary: { backgroundColor: c.cta },
    primaryText: { color: c.ctaText },
    buttonLabel: { textAlign: "center" },
  });

import { Button, Divider, Overlay, Rectangle, ScrollView, Text, VStack, HStack } from "@expo/ui/swift-ui";
import {
  accessibilityHidden,
  accessibilityHint,
  buttonStyle,
  disabled,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  id as viewId,
  onGeometryChange,
  opacity,
  padding,
  scrollIndicators,
  tint,
  useScrollGeometryChange,
} from "@expo/ui/swift-ui/modifiers";
import { useTranslation } from "react-i18next";
import { ComposerSheet } from "@/session/ComposerSheet";
import { spacing, useTheme } from "@/theme";
import {
  usePluginConsent,
  type PluginManagementConfirmationProps,
} from "./usePluginConsent";
import { useState } from "react";
import { useConsentSheetSizes } from "./useConsentSheetSizes";
import { useConsentAnswerGate } from "./consentAnswerGate";
import { useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CONSENT_FADE_HEIGHT, CONSENT_SIDE_BY_SIDE_MIN_WIDTH, consentLayoutKey, consentSummaryFadeAllowed, planConsentSheet,
  pluginConsentPresentation } from "./pluginConsentPresentation";
export function PluginManagementConfirmation(
  props: PluginManagementConfirmationProps,
) {
  const { t } = useTranslation(),
    { colors } = useTheme();
  const { consent, visible, answer } = usePluginConsent(props);
  const info = consent ? pluginConsentPresentation(consent, t, props.deviceName, props.controller.consentAllowance?.() ?? undefined) : undefined;
  const { height: windowHeight, width: windowWidth, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const layoutKey = consentLayoutKey(consent?.requestId, { width: windowWidth, height: windowHeight, fontScale });
  const layout = useConsentSheetSizes(layoutKey);
  const sizes = layout.sizes;
  const measure = (key: "identity" | "heading" | "actions") => (frame: { height: number }) => {
    if (frame.height > 0) layout.report(key, frame.height);
  };
  const measureLine = (index: number) => (size: { height: number }) => {
    if (size.height > 0) layout.reportLine(index, size.height);
  };
  const forRequest = (name: string) => viewId(name + ":" + (layoutKey ?? ""));
  const sheetHeader = Math.ceil(64 * Math.min(Math.max(fontScale, 1), 2)) + 10;
  const [more, setMore] = useState({ list: false, summary: false });
  const watchMore = (key: keyof typeof more) => (geometry: { contentOffsetY: number; containerHeight: number; contentHeight: number }) => {
    const next = geometry.contentHeight > geometry.containerHeight + 1 && geometry.contentOffsetY + geometry.containerHeight < geometry.contentHeight - 2;
    setMore((current) => current[key] === next ? current : { ...current, [key]: next });
  };
  const listGeometry = useScrollGeometryChange(watchMore("list"));
  const summaryGeometry = useScrollGeometryChange(watchMore("summary"));
  const fade = (testID: string, shown: boolean) => (
    <Rectangle testID={testID} modifiers={[
      foregroundStyle({ type: "linearGradient", colors: ["transparent", colors.surfaceElevated], startPoint: { x: 0.5, y: 0 }, endPoint: { x: 0.5, y: 1 } }),
      frame({ height: CONSENT_FADE_HEIGHT }), opacity(shown ? 1 : 0), accessibilityHidden(true),
    ]} />
  );
  const lineCount = info?.highRisk?.lines.length ?? 0;
  const available = (actions: number) => Math.floor(windowHeight - insets.top - sheetHeader) - spacing.sm * 2
    - spacing.sm * 3 - spacing.xs - 12 - insets.bottom - actions;
  const plan = planConsentSheet({
    available: available(sizes.actions), identity: sizes.identity, heading: sizes.heading,
    lines: Array.from({ length: lineCount }, (_, index) => sizes.lines[index] ?? 0) , gap: spacing.xs,
  });
  const requestId = consent?.requestId ?? null;
  const gate = useConsentAnswerGate({ requestId, allowBlocked: info?.allowBlocked === true });
  const [reviewedFor, setReviewedFor] = useState<string | null>(null);
  const reviewed = requestId !== null && reviewedFor === requestId;
  const landscape = windowWidth > windowHeight;
  const compact = plan.mode === "compact" || reviewed || landscape;
  const allowReady = reviewed && info?.allowBlocked !== true;
  const [summaryContent, setSummaryContent] = useState<{ for: string | null; height: number }>({ for: null, height: 0 });
  const summaryHeight = summaryContent.for === layoutKey ? summaryContent.height : 0;
  const stacked = fontScale > 1.2 && windowWidth < CONSENT_SIDE_BY_SIDE_MIN_WIDTH;
  const body = (text?: string, lead = false) =>
    text ? (
      <Text
        modifiers={[
          font({ textStyle: "footnote" }),
          foregroundStyle(lead ? colors.textPrimary : colors.textSecondary),
          fixedSize({ horizontal: false, vertical: true }),
        ]}
      >
        {text}
      </Text>
    ) : null;
  const answerable = props.active && !props.state.busy && !props.state.answerHeld && props.state.online;
  const answerButton = (kind: "allow" | "review" | "reviewed" | "reject") => {
    const prominent = kind !== "reject";
    return (
      <Button
        key={kind === "reviewed" ? "review" : kind}
        testID={"plugins.management." + kind}
        onPress={() => {
          if (kind === "reject") { answer(false); return; }
          if (kind === "review") {
            if (gate.review()) setReviewedFor(requestId);
            return;
          }
          if (kind === "allow" && gate.allow()) answer(true);
        }}
        modifiers={[
          buttonStyle(prominent ? "borderedProminent" : "bordered"),
          ...(prominent ? [tint(colors.cta), foregroundStyle(colors.ctaText)] : []),
          disabled(!answerable || kind === "reviewed" || (kind === "allow" && !allowReady)),
          frame({ maxWidth: Infinity, minHeight: 44 }),
        ]}
      >
        <Text
          modifiers={[
            font({ textStyle: "subheadline", weight: "medium" }),
            ...(prominent ? [foregroundStyle(colors.ctaText)] : []),
            fixedSize({ horizontal: false, vertical: true }),
          ]}
        >
          {(kind === "allow" ? info?.allowLabel : undefined) ?? t("plugins.management." + (kind === "reviewed" ? "review" : kind))}
        </Text>
      </Button>
    );
  };
  const reviewSlot = answerButton(reviewed ? "reviewed" : "review");
  const summaryHeading = info?.highRisk ? (
    <Text
      testID="plugins.management.highRiskTitle"
      modifiers={[
        font({ textStyle: "subheadline", weight: "semibold" }),
        foregroundStyle(colors.textPrimary),
        fixedSize({ horizontal: false, vertical: true }),
        forRequest("plugins.management.highRiskTitle"),
        onGeometryChange(measure("heading")),
      ]}
    >
      {info.highRisk.title}
    </Text>
  ) : null;
  const summaryItems = info?.highRisk?.lines.map((line, index) => (
    <Text
      key={index}
      modifiers={[
        font({ textStyle: "footnote" }),
        foregroundStyle(colors.textPrimary),
        fixedSize({ horizontal: false, vertical: true }),
        onGeometryChange(measureLine(index)),
      ]}
    >
      {line}
    </Text>
  ));
  return (
    <ComposerSheet
      visible={visible}
      onClose={() => answer(false)}
      title={compact ? "" : t("plugins.notice.title.confirmation")}
      nativeContent
      nativeContentModifiers={[...(listGeometry ? [listGeometry] : []), accessibilityHint(t("plugins.management.scrollHint")),
        forRequest(reviewed ? "plugins.management.reviewed" : "plugins.management.list")]}
      nativeContentOverlay={fade("plugins.management.listFade", more.list)}
      largeOnly={!!info?.highRisk || !!info?.originSourceChanged || fontScale >= 1.35}
      testID="plugins.managementConfirmation"
      footer={
        <VStack alignment="leading" spacing={spacing.sm} modifiers={[fixedSize({ horizontal: false, vertical: true })]}>
          {!compact && info?.highRisk ? <Divider /> : null}
          {!compact && info?.highRisk ? (
            <VStack testID="plugins.management.highRisk" alignment="leading" spacing={spacing.xs}>
              {summaryHeading}
              <Overlay alignment="bottom">
                <ScrollView testID="plugins.management.highRiskScroll"
                  modifiers={[forRequest("plugins.management.highRiskScroll"),
                    frame({ height: plan.mode === "regular" ? Math.min(plan.summaryLines, summaryHeight || plan.summaryLines) : undefined }),
                    scrollIndicators("visible"), accessibilityHint(t("plugins.management.scrollHint")),
                    ...(summaryGeometry ? [summaryGeometry] : [])]}>
                  <VStack alignment="leading" spacing={spacing.xs}
                    modifiers={[frame({ maxWidth: Infinity, alignment: "leading" }),
                      onGeometryChange((size) => { if (size.height > 0) setSummaryContent({ for: layoutKey, height: size.height }); })]}>
                    {summaryItems}
                  </VStack>
                </ScrollView>
                <Overlay.Content>{fade("plugins.management.highRiskFade", more.summary && consentSummaryFadeAllowed(plan))}</Overlay.Content>
              </Overlay>
            </VStack>
          ) : null}
          <VStack testID="plugins.management.actions" spacing={spacing.sm} modifiers={[forRequest("plugins.management.actions"), onGeometryChange(measure("actions"))]}>
            {answerButton("allow")}
            {stacked ? (
              <VStack testID="plugins.management.answerRow" spacing={spacing.sm}>{reviewSlot}{answerButton("reject")}</VStack>
            ) : (
              <HStack testID="plugins.management.answerRow" spacing={spacing.md}>{answerButton("reject")}{reviewSlot}</HStack>
            )}
          </VStack>
        </VStack>
      }
    >
      <VStack
        alignment="leading"
        spacing={spacing.md}
        modifiers={[padding({ vertical: spacing.sm })]}
      >
        {reviewed ? (
          <VStack testID="plugins.management.reviewLead" alignment="leading" spacing={spacing.md}>
            {body(info?.origin, true)}
            {body(info?.repository, true)}
            {body(info?.originSourceChanged, true)}
            {body(info?.sourceChanged, true)}
            {body(info?.trust, true)}
          </VStack>
        ) : null}
        {reviewed && info?.highRisk ? <Divider /> : null}
        {reviewed && info?.highRisk ? (
          <VStack testID="plugins.management.highRisk" alignment="leading" spacing={spacing.xs}>
            {summaryHeading}
            {summaryItems}
          </VStack>
        ) : null}
        {reviewed ? <Divider /> : null}
        <VStack testID="plugins.management.identity" alignment="leading" spacing={spacing.md}
          modifiers={[onGeometryChange(measure("identity"))]}>
          {compact ? (
            <Text testID="plugins.management.sheetTitle" modifiers={[font({ textStyle: "headline" }), foregroundStyle(colors.textPrimary),
              fixedSize({ horizontal: false, vertical: true })]}>
              {t("plugins.notice.title.confirmation")}
            </Text>
          ) : null}
          <Text
            modifiers={[
              font({ textStyle: "headline" }),
              foregroundStyle(colors.textPrimary),
            ]}
          >
            {info?.title ?? ""}
          </Text>
          {body(info?.device, true)}
          {reviewed ? null : body(info?.origin, true)}
          {reviewed ? null : body(info?.repository, true)}
          {reviewed ? null : body(info?.originSourceChanged, true)}
          {reviewed ? null : body(info?.sourceChanged, true)}
          {reviewed ? null : body(info?.trust, true)}
        </VStack>
        {compact && !reviewed && info?.highRisk ? <Divider /> : null}
        {compact && !reviewed && info?.highRisk ? (
          <VStack testID="plugins.management.highRisk" alignment="leading" spacing={spacing.xs}>
            {summaryHeading}
            {summaryItems}
          </VStack>
        ) : null}
        {body(info?.sourceNotice)}
        {body(info?.version)}
        {body(info?.identity)}
        {info?.permissions.map((permission, index) => (
          <VStack key={index} alignment="leading" spacing={spacing.xs}>
            <Text
              modifiers={[
                font({ textStyle: "subheadline", weight: "medium" }),
                foregroundStyle(colors.textPrimary),
                fixedSize({ horizontal: false, vertical: true }),
              ]}
            >
              {permission.title}
            </Text>
            {body(permission.detail)}
          </VStack>
        ))}
        {body(info?.unchanged)}
        {body(info?.oauth)}
      </VStack>
    </ComposerSheet>
  );
}

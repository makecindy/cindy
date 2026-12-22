import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useTranslation } from "react-i18next";
import { SheetModal } from "@/session/SheetModal";
import { Text } from "@/components/AppText";
import { fontWeight, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import { ScrollFade, ScrollThumb, useScrollOverflow } from "@/components/ScrollOverflow";
import { CONSENT_FADE_HEIGHT } from "./pluginConsentPresentation";
import { samePluginSlotHolder, type PluginSlotEntry, type PluginSlotHolder } from "./pluginManagementSlot";
import { PLUGIN_NOT_OPENED_TEXT } from "./pluginOperationOpens";
import { pluginConclusionSettled, retryPluginCheckReadback, stopPluginConclusion, tellPluginConclusion, type PluginCheckConclusion, type PluginPendingCheck } from "./usePluginManagement";

export interface PluginOperationLine {
  key: string;
  entry: PluginSlotEntry;
  who: PluginSlotHolder;
  check?: PluginPendingCheck;
  concluded?: PluginCheckConclusion["readback"];
}
const KIND: Record<PluginSlotEntry, string> = {
  "market-install": "marketInstall", update: "update", uninstall: "uninstall", "page-approval": "pageApproval",
  enable: "enable", "task-settings": "taskSettings",
};

export function PluginPendingChecksSheet({ visible, lines, conclusions, isOnline, listed, onDecide, onClose, onShowInstalled }: {
  visible: boolean;
  lines: PluginOperationLine[];
  conclusions: PluginCheckConclusion[];
  isOnline(deviceId: string): boolean;
  listed(deviceId: string): boolean;
  onDecide(operationId: string): boolean;
  onClose(): void;
  onShowInstalled(who: PluginSlotHolder): void;
}) {
  const { t } = useTranslation(), styles = useThemedStyles(makeStyles), { colors } = useTheme();
  const listArea = useScrollOverflow();
  const seen = useRef(new Map<string, PluginOperationLine>());
  const [blocked, setBlocked] = useState<string[]>([]);
  const settledSeen = useRef(new Set<string>());
  if (!visible) seen.current.clear();
  useEffect(() => {
    if (!visible) { setBlocked([]); return; }
    return () => { for (const operationId of settledSeen.current) tellPluginConclusion(operationId); settledSeen.current.clear(); };
  }, [visible]);
  for (const line of lines) seen.current.set(line.key, line);
  for (const [key, line] of [...seen.current]) {
    if (key.startsWith("slot:") && !lines.includes(line) && lines.some((other) => other.check && samePluginSlotHolder(other.who, line.who))) seen.current.delete(key);
  }
  const shown = [...seen.current.values()];
  const live = new Set(lines.filter((line) => !line.concluded).map((line) => line.key));
  const status = (line: PluginOperationLine) => {
    const check = line.check;
    if (!check) return t("plugins.checks.status.preparing");
    if (!isOnline(line.who.deviceId)) return t("plugins.checks.status.offline", { device: line.who.deviceName });
    if (check.awaitingYou) return t("plugins.checks.status.awaitingYou");
    if (check.unprovable) return t("plugins.checks.status.unprovable." + KIND[line.entry] + "."
      + (!check.unprovable.present ? "absent" : check.unprovable.pagesApproved === undefined ? "present"
        : check.unprovable.pagesApproved ? "approved" : "notApproved"));
    if (check.state.busy && check.state.outcome === "unknown") return t("plugins.checks.status.checking");
    if (check.recordMissing) return t("plugins.checks.status.recordMissing");
    if (check.waiting || check.state.outcome === "unknown") return t("plugins.checks.status.waiting");
    return t(check.state.outcome === "confirmation" ? "plugins.checks.status.confirmation" : "plugins.checks.status.running");
  };
  const installedEntry = (deviceId: string) => listed(deviceId) ? { showInstalled: true } : { unlisted: true };
  const ended = (line: PluginOperationLine): { text: string; readAgain?: string; stop?: string; unlisted?: boolean; showInstalled?: boolean } => {
    const operationId = line.check?.operationId ?? (line.concluded ? line.key : undefined);
    const conclusion = operationId ? conclusions.find((item) => item.operationId === operationId) : undefined;
    if (!conclusion) return { text: t(line.check ? "plugins.checks.result.untracked" : "plugins.checks.result.ended") };
    if (pluginConclusionSettled(conclusion)) settledSeen.current.add(conclusion.operationId);
    if (conclusion.result === "notInstalled") return { text: t("plugins.market.unconfirmedNotInstalled") };
    if (conclusion.result === "mismatch") return { text: t("plugins.market.unconfirmedMismatch"), ...installedEntry(conclusion.who.deviceId) };
    if (conclusion.result === "legacy") return { text: t("plugins.market.unconfirmedLegacy"), ...installedEntry(conclusion.who.deviceId) };
    if (conclusion.result !== "succeeded" && conclusion.result !== "installed") return { text: t("plugins.checks.result." + conclusion.result) };
    if (conclusion.entry === "uninstall") return { text: t("plugins.checks.result.uninstalled") };
    const done = t("plugins.checks.result." + conclusion.result);
    if (conclusion.told && conclusion.readback === "failed") return { text: t("plugins.checks.result.untracked") };
    switch (conclusion.readback) {
      case "verified": return { text: done, ...installedEntry(conclusion.who.deviceId) };
      case "pending": return conclusion.told ? { text: done } : { text: t("plugins.checks.result.readingBack"), stop: conclusion.operationId };
      case "unconfirmed": return { text: t(PLUGIN_NOT_OPENED_TEXT.unconfirmed), ...installedEntry(conclusion.who.deviceId) };
      case "gone": return { text: t(PLUGIN_NOT_OPENED_TEXT.gone) };
      case "legacy": return { text: t(PLUGIN_NOT_OPENED_TEXT.legacy), ...installedEntry(conclusion.who.deviceId) };
      case "failed": return { text: t("plugins.checks.result.succeededUnread"), readAgain: conclusion.operationId, stop: conclusion.operationId };
      default: return { text: done };
    }
  };
  return (
    <SheetModal nativePresentation visible={visible} onRequestClose={onClose} onBackdropPress={onClose}>
      {visible ? <View style={styles.sheet} testID="plugins.checks">
        <Text style={styles.title} accessibilityRole="header">{t(live.size ? "plugins.checks.title" : "plugins.checks.titleEnded")}</Text>
        <View style={styles.listArea}>
        <ScrollView contentContainerStyle={[styles.list, listArea.thumbGutter]} showsVerticalScrollIndicator={false} testID="plugins.checks.list"
          onLayout={listArea.onLayout} onContentSizeChange={listArea.onContentSizeChange} onScroll={listArea.onScroll} scrollEventThrottle={64}>
          {shown.map((line) => {
            const check = live.has(line.key) ? line.check : undefined;
            const online = isOnline(line.who.deviceId);
            const over = !live.has(line.key) ? ended(line) : undefined;
            return (
              <View key={line.key} testID={"plugins.checks.item." + (line.check?.operationId ?? line.key)} style={styles.item}>
                <Text style={styles.name}>{line.who.name}</Text>
                <Text style={styles.meta}>{line.who.deviceName + " · " + t("plugins.checks.kind." + KIND[line.entry])}</Text>
                <Text testID="plugins.checks.status" style={styles.status}>{over ? over.text : status(line)}</Text>
                {check ? (
                  <>
                    <View style={styles.actions}>
                      {check.awaitingYou ? (
                        <Pressable testID="plugins.checks.decide" accessibilityRole="button" disabled={!online || check.state.busy}
                          accessibilityState={{ disabled: !online || check.state.busy }}
                          onPress={() => { if (!onDecide(check.operationId)) setBlocked((current) => [...current, check.operationId]); }}
                          style={[styles.button, styles.primary, (!online || check.state.busy) && styles.unavailable]}>
                          <Text style={[styles.label, styles.primaryText]}>{t("plugins.checks.decide")}</Text>
                        </Pressable>
                      ) : check.unprovable ? null : (
                        <Pressable testID="plugins.checks.verify" accessibilityRole="button"
                          disabled={!online || check.state.busy}
                          accessibilityState={{ disabled: !online || check.state.busy }}
                          onPress={() => { void check.verify(); }}
                          style={[styles.button, styles.primary, (!online || check.state.busy) && styles.unavailable]}>
                          <Text style={[styles.label, styles.primaryText]}>{t("plugins.management.checkResult")}</Text>
                        </Pressable>
                      )}
                      <Pressable testID="plugins.checks.stop" accessibilityRole="button" disabled={!check.canStop}
                        accessibilityState={{ disabled: !check.canStop }}
                        onPress={() => { check.stop(); }}
                        style={[styles.button, !check.canStop && styles.unavailable]}>
                        <Text style={styles.label}>{t("plugins.checks.stop")}</Text>
                      </Pressable>
                    </View>
                    {blocked.includes(check.operationId) && check.awaitingYou
                      ? <Text testID="plugins.checks.decideBlocked" style={styles.status}>{t("plugins.checks.decideBlocked")}</Text> : null}
                    <Text style={styles.hint}>{t("plugins.checks.stopHint")}</Text>
                  </>
                ) : over?.showInstalled ? (
                  <View style={styles.actions}>
                    <Pressable testID="plugins.checks.showInstalled" accessibilityRole="button" onPress={() => onShowInstalled(line.who)}
                      style={styles.button}>
                      <Text style={styles.label}>{t("plugins.checks.showInstalled")}</Text>
                    </Pressable>
                  </View>
                ) : over?.readAgain || over?.stop ? (
                  <View style={styles.actions}>
                    {over.readAgain ? (
                      <Pressable testID="plugins.checks.readAgain" accessibilityRole="button" disabled={!online}
                        accessibilityState={{ disabled: !online }}
                        onPress={() => retryPluginCheckReadback(over.readAgain!)} style={[styles.button, styles.primary, !online && styles.unavailable]}>
                        <Text style={[styles.label, styles.primaryText]}>{t("plugins.checks.readAgain")}</Text>
                      </Pressable>
                    ) : null}
                    <Pressable testID="plugins.checks.stop" accessibilityRole="button"
                      onPress={() => stopPluginConclusion(over.stop!)} style={styles.button}>
                      <Text style={styles.label}>{t("plugins.checks.stop")}</Text>
                    </Pressable>
                  </View>
                ) : null}
                {!check && over?.readAgain && !online ? (
                  <Text testID="plugins.checks.unreachable" style={styles.hint}>{!listed(line.who.deviceId)
                    ? t("plugins.checks.unlisted", { device: line.who.deviceName })
                    : t("plugins.checks.status.offline", { device: line.who.deviceName })}</Text>
                ) : null}
                {!check && over?.stop ? <Text style={styles.hint}>{t("plugins.checks.stopHint")}</Text> : null}
                {check || over?.showInstalled || over?.readAgain || over?.stop ? null : over?.unlisted ? (
                  <Text testID="plugins.checks.unlisted" style={styles.hint}>{t("plugins.checks.unlisted", { device: line.who.deviceName })}</Text>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
        {listArea.more ? <ScrollFade testID="plugins.checks.listFade" color={colors.surfaceElevated} height={CONSENT_FADE_HEIGHT} /> : null}
        <ScrollThumb overflow={listArea} testID="plugins.checks.listThumb" />
        </View>
        <Pressable testID="plugins.checks.close" accessibilityRole="button" onPress={onClose} style={styles.button}>
          <Text style={styles.label}>{t("plugins.checks.close")}</Text>
        </Pressable>
      </View> : null}
    </SheetModal>
  );
}

const makeStyles = (c: ThemeColors) => StyleSheet.create({
  sheet: {
    maxHeight: "85%", gap: spacing.md, backgroundColor: c.surfaceElevated,
    borderTopLeftRadius: radius.container, borderTopRightRadius: radius.container, padding: spacing.lg + spacing.xs,
  },
  title: { fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold, color: c.textPrimary },
  list: { gap: spacing.lg },
  listArea: { flexShrink: 1 },
  item: { gap: spacing.xs },
  name: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.semibold, color: c.textPrimary },
  meta: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: c.textSecondary },
  status: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: c.textPrimary },
  hint: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: c.textSecondary },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm, marginTop: spacing.xs },
  button: {
    flexGrow: 1, minHeight: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: spacing.md,
    borderRadius: radius.pill, backgroundColor: c.surfaceChip,
  },
  primary: { backgroundColor: c.cta },
  primaryText: { color: c.ctaText },
  label: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium, color: c.textPrimary, textAlign: "center" },
  unavailable: { opacity: 0.5 },
});

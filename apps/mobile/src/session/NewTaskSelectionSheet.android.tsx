import { ProjectPickerIcon } from './ProjectPickerIcon';
import { deviceDisplayName } from '@/device-link/deviceName';
import { ErrorNotice } from '@/components/ErrorNotice';
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { workspacePathsEqual } from "./workspaceSelection";
import {
  ArrowUp,
  ChevronRight,
  Folder,
  FolderPlus,
  Laptop,
  MessageCircle,
  X,
} from "lucide-react-native";
import { Text } from "@/components/AppText";
import { NewTaskSelectionRow } from "@/session/NewTaskSelectionRow";
import { NativePullDownMenu, NativeSwitch } from "@/platform/chrome";
import ClassicSwipeable from "@/platform/ClassicSwipeable";
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale, useTheme } from "@/theme";
import { SheetModal } from "./SheetModal";
import { SheetSurface } from "./SheetSurface";
import { ContextSheetFooterButton } from "./ContextSheet";
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from "./contextSheetModel";
import { newSessionText } from "./newSessionMessages";
import { ProjectListIncompleteNotice } from "./ProjectListIncompleteNotice";
import { WorkspaceSearchField } from "./WorkspaceSearchField";
import type { NewTaskSelectionSheetProps } from "./NewTaskSelectionSheet";

export function NewTaskSelectionSheet(p: NewTaskSelectionSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const browsing = p.page === "directory";
  const nativePresentation = useRef(false);
  if (p.page !== null) nativePresentation.current = p.page === "device";
  const unavailable = p.busy || p.loading;
  const workspaceUnavailable = p.busy || !!p.workspaceLoading;
  const displayError = p.error || p.actionError;
  const [surfaceEpoch, setSurfaceEpoch] = useState(0);
  const dismiss = () => { if (p.busy) setSurfaceEpoch(value => value + 1); else p.onClose(); };
  const [snap, setSnap] = useState<ContextSheetSnap>("half");
  useEffect(() => setSnap(browsing ? "full" : "half"), [p.page, browsing]);
  const heights = useMemo(
    () =>
      computeContextSheetSnapHeights({
        screenHeight: height,
        safeAreaTopInset: insets.top,
      }),
    [height, insets.top],
  );
  const icon = (Icon: typeof Folder) => (
    <Icon size={iconSize.lg} color={colors.textSecondary} />
  );
  const title = p.page === "workspace" && p.workspaceTitle ? p.workspaceTitle : t(
    p.page === "device"
      ? "session.new.selectControlledDevice"
      : browsing
        ? "session.new.chooseOtherFolder"
        : "session.new.selectWorkspace",
  );
  return (
    <SheetModal
      visible={p.page !== null}
      nativePresentation={nativePresentation.current}
      onBackdropPress={() => { if (!p.busy) p.onClose(); }}
      onClosed={p.onClosed}
      onRequestClose={() => { if (!p.busy) (browsing ? p.onBack : p.onClose)(); }}
    >
      <SheetSurface
        key={surfaceEpoch}
        title={title}
        onClose={dismiss}
        onBack={browsing && !p.busy ? p.onBack : undefined}
        heights={heights}
        snap={snap}
        onSnapChange={setSnap}
        bottomInset={insets.bottom}
        testID="newSession.selectionSheet"
        footer={
          browsing ? (
            <ContextSheetFooterButton
              label={t("session.new.useCurrent")}
              disabled={unavailable || !p.path || !!p.error}
              onPress={() => {
                if (p.path && !unavailable && !p.error) p.onChoose(p.path);
              }}
              testID="newSession.remoteBrowseSelectCurrent"
            />
          ) : undefined
        }
      >
        {p.page === "device" ? (
          p.devices.map((device) => (
            <NewTaskSelectionRow
              key={device.deviceId}
              title={deviceDisplayName(device.deviceId, device.name, p.devices)}
              leading={icon(Laptop)}
              selected={device.deviceId === p.selectedDeviceId}
              disabled={p.busy}
              onPress={() => p.onDevice(device.deviceId)}
              testID="newSession.deviceOption"
            />
          ))
        ) : p.page === "workspace" ? (
          <>
            {!p.workspaces.length && (p.workspaceLoading || p.workspaceCatalogPending) ? <ActivityIndicator color={colors.textSecondary} /> : null}
            {displayError ? <ErrorNotice message={displayError} /> : null}
            <NewTaskSelectionRow
              title={t("session.new.workspaceDialogue")}
              leading={icon(MessageCircle)}
              selected={p.workspaceKind === "dialogue"}
              disabled={workspaceUnavailable}
              onPress={p.onDialogue}
              testID="newSession.workspaceDialogueOption"
            />
            {p.onWorkspaceSearchChange && p.workspaceSearchPlaceholder ? (
              <View style={{ paddingHorizontal: spacing.md, paddingVertical: spacing.xs }}>
                <WorkspaceSearchField
                  value={p.workspaceQuery ?? ""}
                  placeholder={p.workspaceSearchPlaceholder}
                  disabled={workspaceUnavailable}
                  onChange={p.onWorkspaceSearchChange}
                />
              </View>
            ) : null}
            {p.onWorkspaceSearchChange && p.workspaceQuery?.trim() && !p.workspaces.length && !p.workspaceLoading && !p.workspaceCatalogPending && !displayError ? (
              <Text
                style={{
                  color: colors.textSecondary,
                  fontSize: typeScale.footnote,
                  lineHeight: lineHeight.caption,
                  paddingHorizontal: spacing.md,
                  paddingVertical: spacing.sm,
                }}
              >
                {t("devices.presentation.sessionList.context.noResults")}
              </Text>
            ) : null}
            {p.workspaces.map((workspace) => {
              const canRemove = Boolean(workspace.removable && p.onRemoveWorkspace);
              const missingDir = workspace.exists === false;
              const row = (
                <NewTaskSelectionRow
                  title={workspace.title}
                  subtitle={
                    missingDir
                      ? `${t("session.new.recentDirMissing")} · ${workspace.workingDir}`
                      : workspace.workingDir
                  }
                  subtitleNumberOfLines={1}
                  subtitleEllipsizeMode="middle"
                  leading={<ProjectPickerIcon deviceId={p.selectedDeviceId} workingDir={workspace.workingDir} title={workspace.title} />}
                  selected={
                    p.workspaceKind === "project" &&
                    workspacePathsEqual(p.workingDir, workspace.workingDir)
                  }
                  disabled={workspaceUnavailable || workspace.disabled || missingDir}
                  onPress={() => {
                    if (!missingDir) p.onProject(workspace.workingDir);
                  }}
                  onLongPress={
                    canRemove && !missingDir
                      ? () => p.onRemoveWorkspace?.(workspace.workingDir)
                      : undefined
                  }
                  testID="newSession.workspaceProjectOption"
                />
              );
              if (canRemove && missingDir) {
                return (
                  <View
                    key={workspace.workingDir}
                    style={{ flexDirection: "row", alignItems: "center" }}
                  >
                    <View style={{ flex: 1, minWidth: 0 }}>{row}</View>
                    <Pressable
                      accessibilityLabel={t("session.new.removeRecentDir", { name: workspace.title })}
                      accessibilityRole="button"
                      disabled={workspaceUnavailable}
                      hitSlop={4}
                      onPress={() => p.onRemoveWorkspace?.(workspace.workingDir)}
                      style={({ pressed }) => ({
                        width: 44,
                        height: 44,
                        flexShrink: 0,
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: workspaceUnavailable ? 0.4 : pressed ? 0.5 : 1,
                      })}
                      testID="newSession.workspaceProjectRemove"
                    >
                      <X size={iconSize.sm} color={colors.textTertiary} />
                    </Pressable>
                  </View>
                );
              }
              if (canRemove) {
                return (
                  <SwipeableWorkspaceRow
                    key={workspace.workingDir}
                    disabled={workspaceUnavailable}
                    removeLabel={t("session.new.removeRecentDirAction")}
                    removeAccessibilityLabel={t("session.new.removeRecentDir", { name: workspace.title })}
                    onRemove={() => p.onRemoveWorkspace?.(workspace.workingDir)}
                  >
                    {row}
                  </SwipeableWorkspaceRow>
                );
              }
              return <View key={workspace.workingDir}>{row}</View>;
            })}
            {p.workspaceListIncomplete && p.onRetryWorkspaceList ? (
              <ProjectListIncompleteNotice
                refreshing={!!p.workspaceListRefreshing}
                onRetry={p.onRetryWorkspaceList}
              />
            ) : null}
            <NewTaskSelectionRow
              title={p.browseLabel ?? t("session.new.chooseOtherFolder")}
              leading={icon(FolderPlus)}
              trailing={icon(ChevronRight)}
              disabled={workspaceUnavailable}
              onPress={p.onBrowse}
              testID="newSession.workspaceBrowseOption"
            />
          </>
        ) : browsing ? (
          <>
            {p.directoryInput}
            <Text
              testID="newSession.remoteBrowseCurrentPath"
              style={{
                color: colors.textSecondary,
                fontSize: typeScale.footnote,
                lineHeight: lineHeight.caption,
                paddingVertical: spacing.sm,
              }}
            >
              {p.path || t("session.new.readingRemoteDir")}
            </Text>
            <NewTaskSelectionRow
              title={t("session.new.parentDir")}
              leading={icon(ArrowUp)}
              disabled={!p.parent || unavailable}
              onPress={() => {
                if (p.parent) p.onEnter(p.parent);
              }}
              testID="newSession.remoteBrowseParentButton"
            />
            {p.drives.length ? (
              <NativePullDownMenu
                accessibilityLabel={[
                  t("session.new.drive"),
                  p.drives.find((drive) => drive.current)?.name,
                ]
                  .filter(Boolean)
                  .join(", ")}
                disabled={unavailable}
                actions={p.drives.map((drive) => ({
                  id: drive.path,
                  title: drive.name,
                  state: drive.current ? "on" : "off",
                }))}
                onAction={(path) => {
                  if (!unavailable) p.onEnter(path);
                }}
                testID="newSession.remoteBrowseDrivePicker"
              >
                <NewTaskSelectionRow
                  title={t("session.new.drive")}
                  value={p.drives.find((drive) => drive.current)?.name}
                  onPress={() => {}}
                />
              </NativePullDownMenu>
            ) : null}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                padding: spacing.md,
              }}
            >
              <Text
                style={{
                  color: colors.textPrimary,
                  fontSize: typeScale.body,
                  lineHeight: lineHeight.body,
                }}
              >
                {newSessionText("showHiddenDirectories")}
              </Text>
              <NativeSwitch
                accessibilityLabel={newSessionText("showHiddenDirectories")}
                disabled={p.busy}
                value={p.showHidden}
                onValueChange={p.onShowHidden}
                testID="newSession.remoteBrowseShowHidden"
              />
            </View>
            {p.loading ? (
              <ActivityIndicator color={colors.textSecondary} />
            ) : null}
            {displayError ? <ErrorNotice message={displayError} /> : null}
            {!p.loading && !displayError && !p.entries.length ? (
              <Text
                style={{
                  color: colors.textSecondary,
                  fontSize: typeScale.footnote,
                  lineHeight: lineHeight.caption,
                }}
              >
                {newSessionText("emptyDirectory")}
              </Text>
            ) : null}
            {p.entries.map((entry) => (
              <NewTaskSelectionRow
                key={entry.path}
                title={entry.name}
                leading={icon(Folder)}
                trailing={icon(ChevronRight)}
                disabled={unavailable}
                onPress={() => p.onEnter(entry.path)}
                testID="newSession.remoteBrowseEnterEntry"
              />
            ))}
          </>
        ) : null}
      </SheetSurface>
    </SheetModal>
  );
}

function SwipeableWorkspaceRow({
  children,
  disabled,
  removeLabel,
  removeAccessibilityLabel,
  onRemove,
}: {
  children: React.ReactNode;
  disabled?: boolean;
  removeLabel: string;
  removeAccessibilityLabel: string;
  onRemove(): void;
}) {
  const { colors } = useTheme();
  const swipeRef = useRef<ClassicSwipeable | null>(null);
  return (
    <ClassicSwipeable
      ref={swipeRef}
      enabled={!disabled}
      overshootRight={false}
      renderRightActions={() => (
        <View
          style={{
            justifyContent: "center",
            paddingLeft: spacing.sm,
            paddingRight: spacing.xs,
          }}
        >
          <Pressable
            accessibilityLabel={removeAccessibilityLabel}
            accessibilityRole="button"
            disabled={disabled}
            onPress={() => {
              swipeRef.current?.close();
              onRemove();
            }}
            style={({ pressed }) => ({
              minHeight: 44,
              minWidth: 68,
              paddingHorizontal: spacing.md,
              borderRadius: radius.container,
              backgroundColor: colors.surfaceChip,
              borderWidth: 1,
              borderColor: colors.border,
              alignItems: "center",
              justifyContent: "center",
              opacity: disabled ? 0.4 : pressed ? 0.7 : 1,
            })}
            testID="newSession.workspaceProjectRemove"
          >
            <Text
              style={{
                color: colors.destructive,
                fontSize: typeScale.footnote,
                lineHeight: lineHeight.caption,
                fontWeight: fontWeight.medium,
              }}
              numberOfLines={1}
            >
              {removeLabel}
            </Text>
          </Pressable>
        </View>
      )}
    >
      {children}
    </ClassicSwipeable>
  );
}

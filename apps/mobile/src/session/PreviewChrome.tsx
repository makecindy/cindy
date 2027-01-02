import {
  useContext,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  Share,
  X,
  type LucideIcon,
} from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { NativePullDownMenu, usesNativePullDownMenu } from "@/platform/chrome";
import { PreviewNavigationContext, type PreviewNavigation } from "./PreviewNavigation";
import { usePreviewChromeFrame } from "./usePreviewChromeFrame";
import { SheetModal } from "./SheetModal";
import {
  NATIVE_PREVIEW_CHROME,
  NativePreviewButton,
  NativePreviewGroup,
  NativePreviewHeader,
  NativePreviewLabel,
  NativePreviewLoadingPill,
} from "./PreviewNativeChrome";
import {
  PreviewNativeGroupContext,
  type PreviewSystemImage,
} from "./PreviewNativeChrome.types";

export interface PreviewAction {
  key: string;
  label: string;
  onPress: () => void;
  icon?: LucideIcon;
  disabled?: boolean;
}

export function PreviewIconButton({
  label,
  icon: Icon,
  systemImage,
  onPress,
  disabled,
  testID,
  hint,
  title,
}: {
  label: string;
  icon: LucideIcon;
  systemImage: PreviewSystemImage;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
  hint?: string;
  title?: string;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (useContext(PreviewNativeGroupContext))
    return (
      <NativePreviewButton
        label={label}
        systemImage={systemImage}
        onPress={onPress}
        disabled={disabled}
        testID={testID}
        hint={hint}
        title={title}
      />
    );
  const color = disabled ? colors.textTertiary : colors.textPrimary;
  return (
    <PreviewPressable
      accessibilityLabel={label}
      accessibilityHint={hint}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={title ? styles.titledButton : undefined}
    >
      <Icon color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />
      {title ? (
        <Text numberOfLines={1} style={[styles.buttonTitle, { color }]}>
          {title}
        </Text>
      ) : null}
    </PreviewPressable>
  );
}

function PreviewPressable({
  accessibilityLabel,
  accessibilityHint,
  disabled,
  onPress,
  testID,
  style,
  children,
}: {
  accessibilityLabel?: string;
  accessibilityHint?: string;
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [styles.button, style, pressed && styles.pressed]}
    >
      {children}
    </Pressable>
  );
}

export function PreviewGlassGroup({
  children,
  style,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const styles = useThemedStyles(makeStyles);
  if (NATIVE_PREVIEW_CHROME) return <NativePreviewGroup>{children}</NativePreviewGroup>;
  return <View style={[styles.glass, styles.glassFallback, style]}>{children}</View>;
}

export function PreviewToolLabel({ text }: { text: string }) {
  const styles = useThemedStyles(makeStyles);
  if (useContext(PreviewNativeGroupContext)) return <NativePreviewLabel text={text} />;
  return (
    <View style={styles.toolLabel}>
      <Text style={styles.detail}>{text}</Text>
    </View>
  );
}

export function PreviewToolbar({ children }: { children: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  return (
    <View style={styles.toolbarRow}>
      <PreviewGlassGroup>{children}</PreviewGlassGroup>
    </View>
  );
}

function PreviewPageTitle({ name, pages }: { name?: string; pages: PreviewNavigation }) {
  const { index, count, select } = pages;
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const button = (previous: boolean) => {
    const target = index + (previous ? -1 : 1);
    const disabled = target < 0 || target >= count;
    const Icon = previous ? ChevronLeft : ChevronRight;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t(previous ? "message.attachmentPreview.previous" : "message.attachmentPreview.next")}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => select(target)}
        testID={previous ? "preview.previous" : "preview.next"}
        style={({ pressed }) => [styles.pageButton, pressed && styles.pressed]}
      >
        <Icon size={iconSize.md} color={disabled ? colors.textPlaceholder : colors.textPrimary} strokeWidth={iconStroke.regular} />
      </Pressable>
    );
  };
  return (
    <View testID="preview.pageTitle" style={[styles.glass, styles.pageTitle, !NATIVE_PREVIEW_CHROME && styles.glassFallback]}
      onTouchStart={({ nativeEvent: e }) => { touch.current = { x: e.pageX, y: e.pageY }; }}
      onTouchCancel={() => { touch.current = null; }}
      onTouchEnd={({ nativeEvent: e }) => {
        const start = touch.current;
        touch.current = null;
        if (!start || Math.abs(e.pageX - start.x) < 28 || Math.abs(e.pageY - start.y) > 22) return;
        select(index + (e.pageX < start.x ? 1 : -1));
      }}
    >
      {button(true)}
      <View accessible accessibilityLiveRegion="polite" style={styles.pageName}>
        {name ? <Text numberOfLines={1} ellipsizeMode="middle" style={styles.pageNameText} testID="preview.title">{name}</Text> : null}
        <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.detail, styles.pageNumber]} testID="preview.position">{index + 1} / {count}</Text>
      </View>
      {button(false)}
    </View>
  );
}

export function PreviewHeader({
  accessory: headerAccessory,
  quickShare,
  name,
  showTitle = true,
  detail,
  onClose,
  actions = [],
  closeDisabled = false,
  closeTestID = "preview.close",
  standalone = true,
  sheetMenu = false,
  onMenuOpenChange,
}: {
  name: string;
  accessory?: ReactNode;
  quickShare?: boolean;
  showTitle?: boolean;
  detail?: string;
  onClose: () => void;
  actions?: readonly PreviewAction[];
  closeDisabled?: boolean;
  closeTestID?: string;
  standalone?: boolean;
  sheetMenu?: boolean;
  onMenuOpenChange?: (open: boolean, source?: 'rail') => void;
}) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const chrome = usePreviewChromeFrame();
  const styles = useThemedStyles(makeStyles);
  const pages = useContext(PreviewNavigationContext);
  const pageTitle = pages && pages.count > 1 ? <PreviewPageTitle pages={pages} name={showTitle ? name : undefined} /> : null;
  const share = pageTitle && quickShare ? actions.find(action => action.key === "share") : undefined;
  const accessory = headerAccessory ?? (share ? (
    <PreviewGlassGroup>
      <PreviewIconButton label={share.label} icon={Share} systemImage="square.and.arrow.up" disabled={share.disabled}
        onPress={share.onPress} testID="preview.share" />
    </PreviewGlassGroup>
  ) : null);
  const [menu, setMenu] = useState(false);
  const changeMenu = (open: boolean) => {
    setMenu(open);
    onMenuOpenChange?.(open);
  };
  const afterClose = useRef<(() => void) | null>(null);
  const menuActions: readonly PreviewAction[] = [
    {
      key: "preview.fileInfo",
      label: t("files.preview.browserFileInfo"),
      onPress: () => Alert.alert(name, detail),
    },
    ...actions,
  ].map(action => ({
    ...action,
    onPress: () => {
      onMenuOpenChange?.(false);
      action.onPress();
    },
  }));
  const nativeMenu = !sheetMenu && usesNativePullDownMenu();
  const frame = [
    styles.header,
    {
      top: chrome.top,
      height: chrome.documentHeaderHeight,
      minHeight: chrome.documentHeaderHeight,
      paddingBottom: chrome.sharedStatusRow || chrome.documentHeaderHeight < PREVIEW_HEADER_HEIGHT ? 0 : spacing.sm,
      paddingLeft: chrome.left,
      paddingRight: chrome.right,
    },
  ];
  if (NATIVE_PREVIEW_CHROME)
    return (
      <View testID="preview.header" pointerEvents="box-none" style={frame}>
        <NativePreviewHeader
          accessory={accessory}
          pageTitle={pageTitle}
          standalone={standalone}
          name={showTitle ? name : undefined}
          onClose={onClose}
          closeLabel={t("message.attachmentPreview.close")}
          closeDisabled={closeDisabled}
          closeTestID={closeTestID}
          moreLabel={t("message.attachmentPreview.more")}
          onMenuTouch={() => onMenuOpenChange?.(true)}
          onRailMenu={active => onMenuOpenChange?.(active, "rail")}
          actions={menuActions}
        />
      </View>
    );
  return (
    <>
      <View
        testID="preview.header"
        pointerEvents="box-none"
        style={frame}
      >
        <PreviewGlassGroup>
          <PreviewIconButton
            icon={X}
            systemImage="xmark"
            label={t("message.attachmentPreview.close")}
            onPress={onClose}
            disabled={closeDisabled}
            testID={closeTestID}
          />
        </PreviewGlassGroup>
        <View pointerEvents="box-none" style={styles.titleSlot}>
          {pageTitle ?? (showTitle ? (
            <View style={[styles.glass, styles.glassFallback, styles.titleCapsule]}>
              <Text numberOfLines={1} style={[styles.title, styles.titleText]} testID="preview.title">
                {name}
              </Text>
            </View>
          ) : null)}
        </View>
        {accessory}
        {menuActions.length ? (
          <View onTouchStart={() => onMenuOpenChange?.(true)}>
            <NativePullDownMenu
              disabled={sheetMenu}
              accessibilityLabel={t("message.attachmentPreview.more")}
              actions={menuActions.map((action) => ({
                id: action.key,
                title: action.label,
                icon: action.icon,
                disabled: action.disabled,
              }))}
              onAction={(id) => menuActions.find((action) => action.key === id)?.onPress()}
              testID="preview.moreMenu"
            >
              <PreviewGlassGroup>
                <PreviewIconButton
                  icon={Ellipsis}
                  systemImage="ellipsis"
                  label={t("message.attachmentPreview.more")}
                  onPress={nativeMenu ? () => {} : () => changeMenu(true)}
                  testID="preview.more"
                />
              </PreviewGlassGroup>
            </NativePullDownMenu>
          </View>
        ) : (
          <View style={styles.button} />
        )}
      </View>
      <SheetModal
        visible={menu}
        onRequestClose={() => changeMenu(false)}
        onBackdropPress={() => changeMenu(false)}
        onClosed={() => {
          const action = afterClose.current;
          afterClose.current = null;
          action?.();
        }}
      >
        <View
          style={[styles.sheet, { paddingBottom: insets.bottom + spacing.md }]}
        >
          <ScrollView>
            <Text selectable style={styles.title}>
              {name}
            </Text>
            {detail ? (
              <Text selectable style={styles.detail}>
                {detail}
              </Text>
            ) : null}
            {actions.map((action) => (
              <Pressable
                key={action.key}
                accessibilityRole="button"
                disabled={action.disabled}
                onPress={() => {
                  afterClose.current = action.onPress;
                  changeMenu(false);
                }}
                style={styles.menuRow}
              >
                <Text
                  style={[styles.menuLabel, action.disabled && styles.disabled]}
                >
                  {action.label}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      </SheetModal>
    </>
  );
}

export const PREVIEW_HEADER_HEIGHT = 64;
export const PREVIEW_FOOTER_ROW_HEIGHT = 56;

export function PreviewLoadingPill({
  label,
  testID,
}: {
  label: string;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  if (NATIVE_PREVIEW_CHROME)
    return <NativePreviewLoadingPill label={label} testID={testID} />;
  return (
    <View style={[styles.glass, styles.glassFallback, styles.loadingPill]}>
      <View
        accessible
        accessibilityLabel={label}
        accessibilityLiveRegion="polite"
        accessibilityRole="progressbar"
        style={styles.loadingPillBody}
        testID={testID}
      >
        <ActivityIndicator color={colors.textSecondary} size="small" />
        <Text style={styles.detail}>{label}</Text>
      </View>
    </View>
  );
}

export function PreviewFooter({
  children,
  loading,
  loadingTestID,
}: {
  children?: ReactNode;
  loading?: string;
  loadingTestID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  if (!loading && !children) return null;
  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.footer,
        {
          paddingBottom: insets.bottom,
          paddingLeft: insets.left + spacing.sm,
          paddingRight: insets.right + spacing.sm,
        },
      ]}
    >
      <View pointerEvents="box-none" style={styles.tools}>
        {loading ? (
          <PreviewLoadingPill label={loading} testID={loadingTestID} />
        ) : (
          <PreviewGlassGroup style={styles.toolsGroup}>{children}</PreviewGlassGroup>
        )}
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    header: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      zIndex: 20,
      minHeight: 64,
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      paddingBottom: spacing.sm,
    },
    button: {
      minWidth: 48,
      minHeight: 48,
      alignItems: "center",
      justifyContent: "center",
      borderRadius: radius.pill,
    },
    pressed: { backgroundColor: colors.surfaceChip },
    titledButton: { flexDirection: "row", gap: spacing.sm, paddingHorizontal: spacing.md },
    buttonTitle: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    toolLabel: { minHeight: 48, justifyContent: "center", paddingHorizontal: spacing.xs },
    glass: {
      flexDirection: "row",
      alignItems: "center",
      borderRadius: radius.pill,
      overflow: "hidden",
    },
    glassFallback: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
    },
    pageTitle: { width: 220, maxWidth: "100%", height: 44, justifyContent: "center" },
    pageButton: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.pill },
    pageName: { minWidth: 0, flex: 1, alignItems: "center", justifyContent: "center" },
    pageNameText: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold },
    pageNumber: { fontVariant: ["tabular-nums"], fontWeight: fontWeight.medium },
    titleSlot: { flex: 1, minWidth: 0, alignItems: "center" },
    titleCapsule: {
      maxWidth: "100%",
      minHeight: 48,
      justifyContent: "center",
      paddingHorizontal: spacing.lg,
    },
    titleText: { flexShrink: 1, maxWidth: 560 },
    title: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.semibold,
    },
    detail: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    footer: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 20,
    },
    tools: {
      minHeight: 56,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
    },
    toolsGroup: { flexWrap: "wrap", justifyContent: "center", maxWidth: "100%" },
    loadingPill: { maxWidth: "100%" },
    loadingPillBody: {
      minHeight: 48,
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
    },
    toolbarRow: {
      minHeight: 56,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: spacing.sm,
    },
    sheet: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: radius.container,
      borderTopRightRadius: radius.container,
      padding: spacing.lg,
      maxHeight: "75%",
    },
    menuRow: {
      minHeight: 48,
      justifyContent: "center",
      paddingVertical: spacing.sm,
    },
    menuLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    disabled: { color: colors.textTertiary },
  });

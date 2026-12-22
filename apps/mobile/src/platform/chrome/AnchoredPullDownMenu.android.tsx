import {
  Box,
  Column,
  DropdownMenu,
  DropdownMenuItem,
  HorizontalDivider,
  Host,
  RNHostView,
  Text,
} from "@expo/ui/jetpack-compose";
import {
  fillMaxSize,
  padding,
  width,
  testID as nativeTestID,
} from "@expo/ui/jetpack-compose/modifiers";
import { Fragment, isValidElement, useEffect, useState, type ComponentProps } from "react";
import {
  Pressable,
  StyleSheet,
  View,
  Dimensions,
  type AccessibilityProps,
} from "react-native";
import type { AnchoredPullDownMenu as CompatibleMenu } from "./AnchoredPullDownMenu";
import {
  buildPullDownMenuSections,
  resolvePullDownSubmenu,
  type PullDownMenuSection,
} from "./pullDownMenuModel";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  spacing,
  typeScale,
  useTheme,
} from "@/theme";
import { Text as AppText } from "@/components/AppText";
import { FilterReminderDot } from "@/components/FilterReminderDot";
import { useNativeSheetPresentation } from "@/session/nativeModalPresentation";
import type { NativePullDownAction } from "./NativePullDownMenu";

function checkedLabel(action: NativePullDownAction, group?: string) {
  return [action.title, action.subtitle, group].filter(Boolean).join(", ");
}

function repeatedCheckedLabels(sections: PullDownMenuSection[]) {
  if (sections.length < 2) return;
  const screen = Dimensions.get("screen");
  if (Math.min(screen.width, screen.height) < 600) return;
  const groups = new Map<string, string>();
  const repeated = new Set<string>();
  for (const { title, rows } of sections) {
    if (!title) continue;
    for (const action of rows) {
      if (!action.state) continue;
      const label = checkedLabel(action);
      const previous = groups.get(label);
      if (previous && previous !== title) repeated.add(label);
      else groups.set(label, title);
    }
  }
  return repeated;
}

function CheckedMenuItem({
  action,
  group,
  onPress,
  testID,
}: {
  action: NativePullDownAction;
  group?: string;
  onPress(): void;
  testID: string;
}) {
  const { colors } = useTheme();
  const color = action.disabled
    ? colors.textTertiary
    : action.destructive
      ? colors.destructive
      : colors.textPrimary;
  return (
    <RNHostView matchContents>
      <Pressable
        accessible
        accessibilityRole="menuitem"
        accessibilityLabel={checkedLabel(action, group)}
        accessibilityState={{
          checked: action.state === "mixed" ? "mixed" : action.state === "on",
          disabled: !!action.disabled,
        }}
        disabled={!!action.disabled}
        onPress={onPress}
        testID={testID}
        style={({ pressed }) => ({
          width: 280,
          minHeight: 48,
          justifyContent: "center",
          paddingHorizontal: spacing.lg,
          paddingVertical: spacing.sm,
          backgroundColor: pressed ? colors.surfaceChip : "transparent",
        })}
      >
        <View
          importantForAccessibility="no-hide-descendants"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: spacing.md,
          }}
        >
          <View style={{ flex: 1 }}>
            <AppText
              style={{
                color,
                fontSize: typeScale.body,
                lineHeight: lineHeight.body,
                fontWeight: action.disabled
                  ? fontWeight.regular
                  : fontWeight.medium,
              }}
            >
              {action.title}
            </AppText>
            {action.subtitle ? (
              <AppText
                style={{
                  color: action.disabled
                    ? colors.textTertiary
                    : colors.textSecondary,
                  fontSize: typeScale.footnote,
                  lineHeight: lineHeight.caption,
                }}
              >
                {action.subtitle}
              </AppText>
            ) : null}
          </View>
          {action.filterReminder ? <FilterReminderDot /> : null}
          {action.subactions?.length || action.state !== "off" ? (
            <AppText
              style={{
                color,
                fontSize: typeScale.body,
                lineHeight: lineHeight.body,
              }}
            >
              {action.subactions?.length
                ? "›"
                : action.state === "mixed"
                  ? "−"
                  : "✓"}
            </AppText>
          ) : null}
        </View>
      </Pressable>
    </RNHostView>
  );
}

export function AnchoredPullDownMenu({
  actions,
  children,
  disabled = false,
  longPress,
  onAction,
  onPress,
  style,
  testID,
  accessibilityLabel,
  open: controlledOpen,
  trackPresentation = false,
  onOpenChange,
}: ComponentProps<typeof CompatibleMenu>) {
  const { colors, mode } = useTheme();
  const controlled = controlledOpen !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlled ? controlledOpen : uncontrolledOpen;
  useNativeSheetPresentation({ kind: "action-menu", name: "anchored-pull-down", visible: trackPresentation && open });
  const setOpen = (next: boolean) => {
    if (controlled) onOpenChange?.(next);
    else setUncontrolledOpen(next);
  };
  const [mounted, setMounted] = useState(false);
  const [path, setPath] = useState<string[]>([]);
  useEffect(() => {
    if (!controlled || !controlledOpen) return;
    setMounted(true);
    setPath([]);
  }, [controlled, controlledOpen]);
  const child = isValidElement(children)
    ? (children.props as AccessibilityProps)
    : {};
  const submenu = resolvePullDownSubmenu(actions, path);
  const sections = buildPullDownMenuSections(submenu?.subactions ?? actions);
  const show = () => {
    if (disabled) return;
    setMounted(true);
    setPath([]);
    setOpen(true);
  };
  const back = () => setPath((current) => current.slice(0, -1));
  const choose = (action: NativePullDownAction) => {
    if (disabled || action.disabled) return;
    if (action.subactions?.length && !action.displayInline) {
      setPath((current) => [...current, action.id]);
      return;
    }
    if (!action.keepPresented) setOpen(false);
    onAction(action.id);
  };
  const repeated = open ? repeatedCheckedLabels(sections) : undefined;
  return (
    <View style={style}>
      {controlled ? (
        <View collapsable={false} testID={testID}>{children}</View>
      ) : (
      <Pressable
        accessibilityLabel={accessibilityLabel ?? child.accessibilityLabel}
        accessibilityHint={child.accessibilityHint}
        accessibilityValue={child.accessibilityValue}
        accessibilityRole="button"
        accessibilityState={{ ...child.accessibilityState, ...(disabled ? { disabled: true } : {}), expanded: open }}
        disabled={disabled}
        onPress={longPress ? onPress : show}
        onLongPress={longPress ? show : undefined}
        testID={testID}
      >
        <View
          pointerEvents="none"
          importantForAccessibility="no-hide-descendants"
        >
          {children}
        </View>
      </Pressable>
      )}
      {mounted || (controlled && open) ? (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          <Host
            colorScheme={mode}
            seedColor={colors.textPrimary}
            style={StyleSheet.absoluteFill}
          >
            <DropdownMenu
              expanded={open}
              modifiers={[
                nativeTestID(testID ? `${testID}.menu` : "pullDownMenu"),
              ]}
              color={colors.surfaceElevated}
              onDismissRequest={() => setOpen(false)}
            >
              <DropdownMenu.Trigger>
                <Box modifiers={[fillMaxSize()]} />
              </DropdownMenu.Trigger>
              <DropdownMenu.Items>
                {submenu ? (
                  <DropdownMenuItem onClick={back}>
                    <DropdownMenuItem.Text>
                      <Text
                        color={colors.textPrimary}
                        style={{
                          fontSize: typeScale.body,
                          lineHeight: lineHeight.body,
                        }}
                      >
                        ‹ {submenu.title}
                      </Text>
                    </DropdownMenuItem.Text>
                  </DropdownMenuItem>
                ) : null}
                {sections.map((section, index) => (
                  <Fragment key={section.key}>
                    {index > 0 || submenu ? (
                      <HorizontalDivider color={colors.border} />
                    ) : null}
                    {section.title ? (
                      <Text
                        color={colors.textSecondary}
                        modifiers={[
                          padding(
                            spacing.md,
                            spacing.sm,
                            spacing.md,
                            spacing.xs,
                          ),
                        ]}
                        style={{
                          fontSize: typeScale.footnote,
                          lineHeight: lineHeight.caption,
                        }}
                      >
                        {section.title}
                      </Text>
                    ) : null}
                    {section.rows.map((action) =>
                      action.state ? (
                        <CheckedMenuItem
                          key={action.id}
                          action={action}
                          group={repeated?.has(checkedLabel(action)) ? section.title : undefined}
                          onPress={() => choose(action)}
                          testID={`${testID ? `${testID}.menu` : "pullDownMenu"}.item.${action.id}`}
                        />
                      ) : (
                        <DropdownMenuItem
                          key={action.id}
                          enabled={!action.disabled}
                          modifiers={[
                            width(280),
                            nativeTestID(
                              `${testID ? `${testID}.menu` : "pullDownMenu"}.item.${action.id}`,
                            ),
                          ]}
                          elementColors={{
                            textColor: action.destructive
                              ? colors.destructive
                              : colors.textPrimary,
                            disabledTextColor: colors.textTertiary,
                          }}
                          onClick={() => choose(action)}
                        >
                          {action.icon || action.filterReminder ? (
                            <DropdownMenuItem.LeadingIcon>
                              <RNHostView matchContents>
                                <View>
                                  {action.filterReminder ? (
                                    <FilterReminderDot />
                                  ) : action.icon ? (
                                    <action.icon
                                      color={action.disabled
                                        ? colors.textTertiary
                                        : action.destructive
                                          ? colors.destructive
                                          : colors.textPrimary}
                                      size={iconSize.md}
                                      strokeWidth={iconStroke.regular}
                                    />
                                  ) : null}
                                </View>
                              </RNHostView>
                            </DropdownMenuItem.LeadingIcon>
                          ) : null}
                          <DropdownMenuItem.Text>
                            <Column>
                              <Text
                                style={{
                                  fontSize: typeScale.body,
                                  lineHeight: lineHeight.body,
                                  fontWeight: fontWeight.regular,
                                }}
                              >
                                {action.title}
                              </Text>
                              {action.subtitle ? (
                                <Text
                                  color={colors.textSecondary}
                                  style={{
                                    fontSize: typeScale.footnote,
                                    lineHeight: lineHeight.caption,
                                  }}
                                >
                                  {action.subtitle}
                                </Text>
                              ) : null}
                            </Column>
                          </DropdownMenuItem.Text>
                          {action.subactions?.length ? (
                            <DropdownMenuItem.TrailingIcon>
                              <Text>›</Text>
                            </DropdownMenuItem.TrailingIcon>
                          ) : null}
                        </DropdownMenuItem>
                      ),
                    )}
                  </Fragment>
                ))}
              </DropdownMenu.Items>
            </DropdownMenu>
          </Host>
        </View>
      ) : null}
    </View>
  );
}

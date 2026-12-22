import { Host } from "@expo/ui";
import {
  Button,
  Image,
  Label,
  Menu,
  RNHostView,
  Section,
  Text,
  Toggle,
} from "@expo/ui/swift-ui";
import {
  accessibilityLabel,
  disabled,
  menuActionDismissBehavior,
  menuIndicator,
  menuOrder,
  menuStyle,
} from "@expo/ui/swift-ui/modifiers";
import { useMemo, type ComponentProps, type ReactNode } from "react";
import { View } from "react-native";
import type { NativePullDownAction } from "@/platform/chrome/NativePullDownMenu";
import { useNativeMenuReminderImage } from "@/platform/chrome/useNativeMenuReminderImage";
import { useNativeGlassButtonStyle } from "@/platform/chrome/nativeGlassButtonStyle.ios";
import { iconSize, navigationChrome, useTheme } from "@/theme";
import type { HomeDisplayMenuProps } from "./HomeDisplayMenu";

export function HomeDisplayMenu(props: HomeDisplayMenuProps) {
  const { colors, mode } = useTheme();
  const reminderImage = useNativeMenuReminderImage(true);
  const size = navigationChrome.target;
  const glassStyle = useNativeGlassButtonStyle({ shape: "circle" });
  const items = useMemo(
    () => menuItems(props.actions, props.onAction, reminderImage),
    [props.actions, props.onAction, reminderImage],
  );
  return (
    <Host
      colorScheme={mode}
      seedColor={colors.textPrimary}
      ignoreSafeArea="all"
      style={{ width: size, height: size }}
    >
      <Menu
        testID={props.testID ?? "home.displaySettingsButton"}
        label={
          <RNHostView matchContents>
            <View
              pointerEvents="none"
              accessibilityElementsHidden
              collapsable={false}
              style={{
                width: iconSize.action,
                height: iconSize.action,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              {props.children}
            </View>
          </RNHostView>
        }
        modifiers={[
          menuStyle("button"),
          menuIndicator("hidden"),
          ...glassStyle,
          menuOrder("fixed"),
          accessibilityLabel(props.accessibilityLabel),
        ]}
      >
        {items}
      </Menu>
    </Host>
  );
}

function menuItems(
  actions: readonly NativePullDownAction[],
  onAction: (id: string) => void,
  reminderImage: string | undefined,
): ReactNode {
  return actions.map((action) => {
    const modifiers: NonNullable<ComponentProps<typeof Button>["modifiers"]> = [
      disabled(!!action.disabled),
    ];
    const testID = `home.displayMenu.${action.id}`;
    const label = (
      <Label
        title={action.title}
        icon={
          action.filterReminder && reminderImage ? (
            <Image uiImage={`file://${encodeURI(reminderImage)}`} />
          ) : action.image ? (
            <Image
              systemName={
                action.image as ComponentProps<typeof Image>["systemName"]
              }
            />
          ) : undefined
        }
      />
    );
    if (action.subactions?.length) {
      const children = menuItems(action.subactions, onAction, reminderImage);
      return action.displayInline ? (
        <Section
          key={action.id}
          title={action.title || undefined}
          modifiers={modifiers}
        >
          {children}
        </Section>
      ) : (
        <Menu
          key={action.id}
          label={label}
          modifiers={modifiers}
          testID={testID}
        >
          {children}
        </Menu>
      );
    }
    modifiers.push(
      menuActionDismissBehavior(action.keepPresented ? "disabled" : "enabled"),
    );
    const select = () => {
      if (!action.disabled) onAction(action.id);
    };
    const content = (
      <>
        {label}
        {action.subtitle ? <Text>{action.subtitle}</Text> : null}
      </>
    );
    return action.state !== undefined ? (
      <Toggle
        key={action.id}
        isOn={action.state === "on"}
        onIsOnChange={select}
        modifiers={modifiers}
        testID={testID}
      >
        {content}
      </Toggle>
    ) : (
      <Button
        key={action.id}
        onPress={select}
        role={action.destructive ? "destructive" : undefined}
        modifiers={modifiers}
        testID={testID}
      >
        {content}
      </Button>
    );
  });
}

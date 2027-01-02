import { Stack } from 'expo-router';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { Menu } from 'lucide-react-native';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { iconSize, iconStroke, useTheme } from '@/theme';
import { navigationChrome } from '@/theme/tokens';
import { useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
import { useNavigationCallback } from '@/platform/chrome/useNavigationCallback';
import { useStableValue } from '@/utils/useStableValue';
import { reuseJsonSnapshot } from '@/utils/reuseJsonSnapshot';
import { HomeHeaderGlassButton } from './HomeHeaderGlassButton';
import {
  SessionHeaderNativeActions, SessionHeaderNativeBack, SessionHeaderNativeTitle,
  type SessionHeaderNativeActionsProps, type SessionHeaderNativeTitleProps,
} from './SessionHeaderNativeControls';

type ActionsProps = Omit<SessionHeaderNativeActionsProps, 'moreLabel'>;

function toolbarIcon(icon: ActionsProps['shortcuts'][number]['icon']) {
  switch (icon) {
    case 'desktop': return require('../../assets/navigation/monitor.png') as number;
    case 'files': return require('../../assets/navigation/folder.png') as number;
    case 'screen': return 'iphone';
    case 'gamepad': return 'gamecontroller';
    case 'globe': return 'globe';
    case 'panel': return 'rectangle.split.2x1';
  }
}

function useStableShortcuts(actions: ActionsProps['shortcuts']) {
  const current = useRef(actions);
  useLayoutEffect(() => {
    current.current = actions;
    return () => { current.current = []; };
  }, [actions]);
  return useStableValue(actions.map(action => ({
    ...action, onPress: () => {
      const active = current.current.find(candidate => candidate.id === action.id);
      if (active && !active.disabled) active.onPress();
    },
  })), (a, b) => a.length === b.length && a.every((item, i) => {
    const next = b[i];
    return item.id === next.id && item.icon === next.icon && item.label === next.label
      && item.disabled === next.disabled && item.disabledReason === next.disabledReason;
  }));
}

export function SessionStackActions({ available, detailsOnly, shortcuts, onDetails }: ActionsProps) {
  const { t } = useTranslation();
  const moreLabel = t('session.menu.details');
  const pressDetails = useNavigationCallback(onDetails);
  const actions = useStableShortcuts(detailsOnly ? [] : shortcuts);
  const sideBar = useSystemNavigationBack();
  const items = useMemo(() => sideBar ? [
    ...actions.map(action => (
      <Stack.Toolbar.Button key={action.id} icon={toolbarIcon(action.icon)} iconRenderingMode="template"
        accessibilityLabel={action.label} accessibilityHint={action.disabledReason ?? undefined}
        disabled={!available || action.disabled} onPress={action.onPress} />
    )),
    <Stack.Toolbar.Button key="details" icon="ellipsis" accessibilityLabel={moreLabel}
      disabled={!available} onPress={pressDetails} />,
  ] : (
    <Stack.Toolbar.View hidesSharedBackground>
      <SessionHeaderNativeActions available={available} detailsOnly={detailsOnly}
        shortcuts={actions} moreLabel={moreLabel} onDetails={pressDetails} />
    </Stack.Toolbar.View>
  ), [sideBar, available, detailsOnly, moreLabel, actions, pressDetails]);
  return <Stack.Toolbar placement="right">{items}</Stack.Toolbar>;
}

type HeaderProps = ActionsProps & SessionHeaderNativeTitleProps & {
  titleMaxWidth: number;
  listOnly: boolean;
  onBack(): void;
  onOpenSessionList?: () => void;
};

export function SessionStackHeader({ titleMaxWidth, listOnly, onBack, onOpenSessionList,
  available, detailsOnly, shortcuts, onDetails,
  title, projectIcon, automation, tags, pinned, syncing, syncingImmediately, notice, onTagsPress, onTitleDoubleTap }: HeaderProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const backLabel = t('shared.back');
  const listLabel = t('home.drawer.openA11y');
  const pressBack = useNavigationCallback(onBack);
  const pressList = useNavigationCallback(onOpenSessionList);
  const pressTags = useNavigationCallback(onTagsPress);
  const pressAutomation = useNavigationCallback(automation?.onPress);
  const rename = useNavigationCallback(onTitleDoubleTap);
  const hasList = !!onOpenSessionList;
  const hasAutomation = !!automation;
  const automationLabel = automation?.label;
  const canPressTags = !!onTagsPress;
  const canRename = !!onTitleDoubleTap;
  const stableTags = useStableValue(tags, (previous, next) => reuseJsonSnapshot(previous, next) === previous);
  const screenOptions = useMemo(() => ({ headerShown: true, headerTransparent: true,
      headerShadowVisible: false, headerBackVisible: false, headerTitleAlign: 'center' as const,
      headerStyle: { backgroundColor: 'transparent' }, headerTintColor: colors.textPrimary,
      headerTitle: () => <View style={{ width: titleMaxWidth, height: navigationChrome.target,
        minWidth: 0, flexShrink: 1, overflow: 'hidden', justifyContent: 'center' }}>
        <SessionHeaderNativeTitle
          projectIcon={projectIcon}
          automation={hasAutomation ? { label: automationLabel!, onPress: pressAutomation } : undefined}
          title={title}
          pinned={pinned}
          tags={stableTags}
          onTagsPress={canPressTags ? pressTags : undefined}
          onTitleDoubleTap={canRename ? rename : undefined}
          syncing={syncing}
          syncingImmediately={syncingImmediately}
          notice={notice}
        />
      </View>,
    }), [colors.textPrimary, titleMaxWidth, title, projectIcon, hasAutomation, automationLabel, pressAutomation, pinned, stableTags, canPressTags, canRename,
      pressTags, rename, syncing, syncingImmediately, notice]);
  const leftItems = useMemo(() => listOnly ? (
    <Stack.Toolbar.Button icon="sidebar.left" accessibilityLabel={listLabel}
      onPress={pressList} />
  ) : [
      <Stack.Toolbar.View key="back" hidesSharedBackground>
        <SessionHeaderNativeBack label={backLabel} onPress={pressBack} />
      </Stack.Toolbar.View>,
      hasList ? <Stack.Toolbar.View key="list" hidesSharedBackground>
        <HomeHeaderGlassButton accessibilityLabel={listLabel}
          onPress={pressList} testID="session.sessionListButton">
          <Menu color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        </HomeHeaderGlassButton>
      </Stack.Toolbar.View> : null,
    ], [listOnly, backLabel, pressBack, hasList, listLabel, pressList, colors.textPrimary]);
  return <>
    <Stack.Screen options={screenOptions} />
    <Stack.Toolbar placement="left">{leftItems}</Stack.Toolbar>
    <SessionStackActions available={available} detailsOnly={detailsOnly} shortcuts={shortcuts} onDetails={onDetails} />
  </>;
}

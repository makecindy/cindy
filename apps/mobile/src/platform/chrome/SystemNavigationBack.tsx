import { Stack } from 'expo-router';
import { useMemo } from 'react';
import { Platform } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useAdaptiveWindow } from '../AdaptiveWindowContext';
import { useTheme } from '@/theme';
import { useSessionSidebarCollapsedIntent, type SessionSidebarToggleState } from '@/session/sessionSidebarIntent';
import { useNavigationCallback } from './useNavigationCallback';

export function useSystemNavigationBack() {
  const window = useAdaptiveWindow();
  return Platform.OS === 'ios' && window.barEdge !== 'none';
}

export function SystemNavigationBack({ onPress, label, disabled = false, close = false, available = true, hideBackButton = false, newTask, sidebarToggle }: {
  hideBackButton?: boolean;
  newTask?: { onPress(): void; label: string };
  sidebarToggle?: SessionSidebarToggleState;
  onPress(): void; label: string; disabled?: boolean; close?: boolean; available?: boolean;
}) {
  const enabled = useSystemNavigationBack();
  const { colors } = useTheme();
  const { t } = useTranslation();
  const sidebarCollapsed = useSessionSidebarCollapsedIntent();
  const pressBack = useNavigationCallback(onPress);
  const pressNewTask = useNavigationCallback(newTask?.onPress);
  const pressSidebarToggle = useNavigationCallback(sidebarToggle && (() => sidebarToggle.onToggle()));
  const newTaskLabel = newTask?.label;
  const sidebarToggleLabel = sidebarToggle ? t(sidebarCollapsed ? 'home.drawer.openA11y' : 'home.drawer.closeA11y') : undefined;
  const screenOptions = useMemo(() => ({
    headerShown: enabled && available,
    headerTransparent: true,
    headerShadowVisible: false,
    headerBackVisible: false,
    headerTitle: '',
    headerTintColor: colors.textPrimary,
  }), [available, colors.textPrimary, enabled]);
  const backButton = useMemo(() => <Stack.Toolbar.Button key="back" icon={close ? 'xmark' : 'chevron.backward'}
    accessibilityLabel={label} disabled={disabled} onPress={pressBack} />,
  [close, label, disabled, pressBack]);
  const sidebarButton = useMemo(() => sidebarToggleLabel ? <Stack.Toolbar.Button key="sidebar" icon="sidebar.left"
    accessibilityLabel={sidebarToggleLabel} onPress={pressSidebarToggle} /> : null,
  [sidebarToggleLabel, pressSidebarToggle]);
  const leftItems = useMemo(() => {
    const items = [!hideBackButton ? backButton : null, sidebarButton].filter(Boolean);
    if (items.length === 0) return null;
    return items.length === 1 ? items[0] : items;
  }, [hideBackButton, backButton, sidebarButton]);
  const newTaskButton = useMemo(() => <Stack.Toolbar.Button icon="square.and.pencil"
    accessibilityLabel={newTaskLabel} onPress={pressNewTask} />, [newTaskLabel, pressNewTask]);
  return <>
    <Stack.Screen options={screenOptions} />
    {enabled && available && leftItems ? <Stack.Toolbar placement="left">{leftItems}</Stack.Toolbar> : null}
    {enabled && available && newTask ? <Stack.Toolbar placement="right">{newTaskButton}</Stack.Toolbar> : null}
  </>;
}

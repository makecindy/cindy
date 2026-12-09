import { Stack } from 'expo-router';
import { useMemo } from 'react';
import { Platform } from 'react-native';
import { useAdaptiveWindow } from '../AdaptiveWindowContext';
import { useTheme } from '@/theme';
import { useNavigationCallback } from './useNavigationCallback';

export function useSystemNavigationBack() {
  const window = useAdaptiveWindow();
  return Platform.OS === 'ios' && window.barEdge !== 'none';
}

export function SystemNavigationBack({ onPress, label, disabled = false, close = false, available = true, hideBackButton = false, newTask }: {
  hideBackButton?: boolean;
  newTask?: { onPress(): void; label: string };
  onPress(): void; label: string; disabled?: boolean; close?: boolean; available?: boolean;
}) {
  const enabled = useSystemNavigationBack();
  const { colors } = useTheme();
  const pressBack = useNavigationCallback(onPress);
  const pressNewTask = useNavigationCallback(newTask?.onPress);
  const newTaskLabel = newTask?.label;
  const screenOptions = useMemo(() => ({
    headerShown: enabled && available,
    headerTransparent: true,
    headerShadowVisible: false,
    headerBackVisible: false,
    headerTitle: '',
    headerTintColor: colors.textPrimary,
  }), [available, colors.textPrimary, enabled]);
  const backButton = useMemo(() => <Stack.Toolbar.Button icon={close ? 'xmark' : 'chevron.backward'}
    accessibilityLabel={label} disabled={disabled} onPress={pressBack} />,
  [close, label, disabled, pressBack]);
  const newTaskButton = useMemo(() => <Stack.Toolbar.Button icon="square.and.pencil"
    accessibilityLabel={newTaskLabel} onPress={pressNewTask} />, [newTaskLabel, pressNewTask]);
  return <>
    <Stack.Screen options={screenOptions} />
    {enabled && available && !hideBackButton ? <Stack.Toolbar placement="left">{backButton}</Stack.Toolbar> : null}
    {enabled && available && newTask ? <Stack.Toolbar placement="right">{newTaskButton}</Stack.Toolbar> : null}
  </>;
}

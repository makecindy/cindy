import { useCallback, useState, type ReactNode } from 'react';
import { Platform, ScrollView, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { useAdaptiveWindow } from './AdaptiveWindowContext';
import { modalLayout } from './modalLayout';
import { useMobileKeyboardState } from '@/session/useMobileKeyboardState';
import { spacing } from '@/theme';

export function ModalContentArea({ children }: { children: ReactNode }) {
  const geometry = useAdaptiveWindow();
  const keyboard = useMobileKeyboardState(Platform.OS !== 'android');
  const measureDialog = Platform.OS === 'android' && (geometry.regularWidth || geometry.regions.length > 0);
  const [dialog, setDialog] = useState<{ width: number; height: number } | null>(null);
  const onDialogLayout = useCallback(({ nativeEvent: { layout: { width, height } } }: LayoutChangeEvent) => {
    if (!(width > 0 && height > 0)) return;
    setDialog(previous => previous?.width === width && previous.height === height ? previous : { width, height });
  }, []);
  const overlap = measureDialog && dialog && Math.abs(dialog.width - geometry.width) < 1
    ? Math.max(0, geometry.height - dialog.height) : keyboard.height;
  const { region: area } = modalLayout(geometry, overlap);
  return <>
    {measureDialog && <View pointerEvents="none" style={StyleSheet.absoluteFill} onLayout={onDialogLayout} />}
    <View pointerEvents="box-none" style={{ position: 'absolute', left: area.x, top: area.y,
      width: area.width, height: area.height }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }}
        contentContainerStyle={{ flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.lg }}>
        {children}
      </ScrollView>
    </View>
  </>;
}

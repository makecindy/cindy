import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { Platform, type LayoutChangeEvent, type StyleProp, type TextStyle } from 'react-native';
import { Text } from '@/components/AppText';

const SourceWidth = createContext<number | undefined>(undefined);

export function ComposerPaletteSourceBounds({ enabled, render }: {
  enabled: boolean;
  render: (onLayout?: (event: LayoutChangeEvent) => void) => ReactNode;
}) {
  const [width, setWidth] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    if (Number.isFinite(next) && next > 0) setWidth(next);
  }, []);
  const measure = enabled && Platform.OS === 'android';
  const maxSourceWidth = measure && width > 0 && width <= 280 ? Math.floor(width * 0.3) : undefined;
  return <SourceWidth.Provider value={maxSourceWidth}>{render(measure ? onLayout : undefined)}</SourceWidth.Provider>;
}

export function ComposerPaletteSourceLabel({ style, children }: {
  style: StyleProp<TextStyle>;
  children: string;
}) {
  const maxWidth = useContext(SourceWidth);
  return <Text style={maxWidth === undefined ? style : [style, { maxWidth }]} numberOfLines={1}>{children}</Text>;
}

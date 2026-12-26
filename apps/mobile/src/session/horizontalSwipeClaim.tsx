import { createContext, useCallback, useContext, useState, type ComponentProps, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { ScrollView, StyleSheet, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import { nextSettledContentWidth } from './messageContentLayout';

export type HorizontalSwipeClaimDetector = ComponentType<{ claims: boolean; children: ReactElement }>;

export const HorizontalSwipeClaimContext = createContext<HorizontalSwipeClaimDetector | null>(null);

const OVERFLOW_TOLERANCE = 1;

export function hasHorizontalOverflow(viewportWidth: number, contentWidth: number): boolean {
  return viewportWidth > 0 && contentWidth > viewportWidth + OVERFLOW_TOLERANCE;
}

export function HorizontalSwipeScrollBlock({ style, scrollStyle, scrollTestID, onScrollLayout, footer, children }: {
  style?: StyleProp<ViewStyle>;
  scrollStyle?: StyleProp<ViewStyle>;
  scrollTestID?: string;
  onScrollLayout?: (event: LayoutChangeEvent) => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const Detector = useContext(HorizontalSwipeClaimContext);
  const [viewportWidth, setViewportWidth] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    setViewportWidth(event.nativeEvent.layout.width);
    onScrollLayout?.(event);
  }, [onScrollLayout]);
  const handleContentSizeChange = useCallback((width: number) => setContentWidth(width), []);
  const scroll = (
    <ScrollView
      horizontal
      onContentSizeChange={Detector ? handleContentSizeChange : undefined}
      onLayout={Detector ? handleLayout : onScrollLayout}
      style={scrollStyle}
      testID={scrollTestID}
    >
      {children}
    </ScrollView>
  );
  return (
    <View style={style}>
      {Detector ? <Detector claims={hasHorizontalOverflow(viewportWidth, contentWidth)}>{scroll}</Detector> : scroll}
      {footer}
    </View>
  );
}

export function HorizontalSwipeTableBlock({ estimatedWidth, children, ...block }: Omit<ComponentProps<typeof HorizontalSwipeScrollBlock>, 'children' | 'onScrollLayout'> & {
  estimatedWidth: number;
  children: (availableWidth: number) => ReactNode;
}) {
  const swipeable = useContext(HorizontalSwipeClaimContext) !== null;
  const [viewportWidth, setViewportWidth] = useState(0);
  const handleScrollLayout = useCallback((event: LayoutChangeEvent) => {
    const { width } = event.nativeEvent.layout;
    setViewportWidth(current => nextSettledContentWidth(current, width));
  }, []);
  const availableWidth = swipeable && viewportWidth > 0
    ? Math.min(estimatedWidth, viewportWidth - StyleSheet.hairlineWidth * 2)
    : estimatedWidth;
  return (
    <HorizontalSwipeScrollBlock {...block} onScrollLayout={swipeable ? handleScrollLayout : undefined}>
      {children(availableWidth)}
    </HorizontalSwipeScrollBlock>
  );
}

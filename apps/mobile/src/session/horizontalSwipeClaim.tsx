import { createContext, useCallback, useContext, useState, type ComponentProps, type ComponentType, type ReactElement, type ReactNode } from 'react';
import { Platform, ScrollView, StyleSheet, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import { nextSettledContentWidth } from './messageContentLayout';

export type HorizontalSwipeClaimDetector = ComponentType<{ claims: boolean; children: ReactElement }>;

export const HorizontalSwipeClaimContext = createContext<HorizontalSwipeClaimDetector | null>(null);

const OVERFLOW_TOLERANCE = 1;
const ANDROID_HORIZONTAL_SCROLL_FRAME: ViewStyle = {
  alignSelf: 'stretch',
  maxWidth: '100%',
  width: '100%',
};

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
  const resolvedScrollStyle = Platform.OS === 'android'
    ? [ANDROID_HORIZONTAL_SCROLL_FRAME, scrollStyle]
    : scrollStyle;
  const resolvedStyle = Platform.OS === 'android'
    ? [ANDROID_HORIZONTAL_SCROLL_FRAME, style]
    : style;
  const scroll = (
    <ScrollView
      horizontal
      onContentSizeChange={Detector ? handleContentSizeChange : undefined}
      onLayout={Detector ? handleLayout : onScrollLayout}
      style={resolvedScrollStyle}
      testID={scrollTestID}
    >
      {children}
    </ScrollView>
  );
  return (
    <View style={resolvedStyle}>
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
  const [measured, setMeasured] = useState({ estimatedWidth, width: 0 });
  const handleScrollLayout = useCallback((event: LayoutChangeEvent) => {
    const { width } = event.nativeEvent.layout;
    setMeasured(current => {
      const next = nextSettledContentWidth(current.width, width);
      return next === current.width && current.estimatedWidth === estimatedWidth ? current : { estimatedWidth, width: next };
    });
  }, [estimatedWidth]);
  const viewportWidth = measured.width && measured.width + estimatedWidth - measured.estimatedWidth;
  const availableWidth = swipeable && viewportWidth > 0
    ? Math.min(estimatedWidth, viewportWidth - StyleSheet.hairlineWidth * 2)
    : estimatedWidth;
  return (
    <HorizontalSwipeScrollBlock {...block} onScrollLayout={swipeable ? handleScrollLayout : undefined}>
      {children(availableWidth)}
    </HorizontalSwipeScrollBlock>
  );
}

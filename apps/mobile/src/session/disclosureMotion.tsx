import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';

export const TurnTopAnchorReleaseContext = createContext<((expanding: boolean | null, disclosureKey: string, row?: string) => void) | null>(null);

export function DisclosureRow({ rowKey, children }: { rowKey: string; children: ReactNode }) {
  const release = useContext(TurnTopAnchorReleaseContext);
  const releaseFromRow = useMemo(() => release && ((expanding: boolean | null, disclosureKey: string) =>
    release(expanding, disclosureKey, rowKey)), [release, rowKey]);
  return <TurnTopAnchorReleaseContext.Provider value={releaseFromRow}>{children}</TurnTopAnchorReleaseContext.Provider>;
}

const ACCENT_MS = 120;
const LEGIBLE_FROM_THE_FIRST_FRAME = 0.7;

function useAccent(target: number, from: number) {
  const reduceMotion = useReduceMotionEnabled() !== false;
  const [value] = useState(() => new Animated.Value(from));
  const reached = useRef(from);
  useEffect(() => {
    if (reduceMotion) value.setValue(target);
    const settled = reduceMotion || reached.current === target;
    reached.current = target;
    if (settled) return;
    const animation = Animated.timing(value, { toValue: target, duration: ACCENT_MS, easing: Easing.out(Easing.quad), useNativeDriver: true });
    animation.start();
    return () => animation.stop();
  }, [reduceMotion, target, value]);
  return reduceMotion ? target : value;
}

export function DisclosureTurn({ expanded, startsClosed, children }: { expanded: boolean; startsClosed: boolean; children: ReactNode }) {
  const turn = useAccent(expanded ? 1 : 0, expanded && !startsClosed ? 1 : 0);
  const rotate = typeof turn === 'number' ? `${turn * 90}deg` : turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '90deg'] });
  return <Animated.View style={{ transform: [{ rotate }] }}>{children}</Animated.View>;
}

export function DisclosureReveal({ fresh, style, onLayout, children }: {
  fresh: boolean; style: StyleProp<ViewStyle>; onLayout?: (event: LayoutChangeEvent) => void; children: ReactNode;
}) {
  const opacity = useAccent(1, fresh ? LEGIBLE_FROM_THE_FIRST_FRAME : 1);
  return <Animated.View style={[style, { opacity }]} onLayout={onLayout}>{children}</Animated.View>;
}

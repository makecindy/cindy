import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { StyleSheet, type NativeSyntheticEvent, type TargetedEvent, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import Reanimated, { Easing, withTiming, type LayoutAnimationsValues } from 'react-native-reanimated';

import { getCachedReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { listDisclosureMotion } from '@/theme/tokens';
import {
  commitRegisteredLevel,
  createDisclosureController,
  detachDisclosureScope,
  holdDisclosureWindow,
  openDisclosureWindow,
  runDisclosure,
  type DisclosureController,
  type DisclosureLevel,
} from './listDisclosureController';

const DURATION = listDisclosureMotion.duration;
const moveEasing = Easing.out(Easing.quad);
const fadeEasing = Easing.in(Easing.cubic);

function disclosureLayout(values: LayoutAnimationsValues) {
  'worklet';
  const config = { duration: DURATION, easing: moveEasing };
  return {
    initialValues: {
      originX: values.currentOriginX,
      originY: values.currentOriginY,
      width: values.currentWidth,
      height: values.currentHeight,
    },
    animations: {
      originX: withTiming(values.targetOriginX, config),
      originY: withTiming(values.targetOriginY, config),
      width: withTiming(values.targetWidth, config),
      height: withTiming(values.targetHeight, config),
    },
  };
}

function disclosureExit() {
  'worklet';
  return {
    initialValues: { opacity: 1 },
    animations: { opacity: withTiming(0, { duration: DURATION, easing: fadeEasing }) },
  };
}

const NOOP_RELEASE = () => {};
const DisclosureLevelContext = createContext<DisclosureLevel>(0);
const DisclosurePrepareContext = createContext<(nested?: boolean) => void>(() => {});
const DisclosureHoldContext = createContext<(nested?: boolean) => () => void>(() => NOOP_RELEASE);

const motionAllowed = () => getCachedReduceMotionEnabled() === false;

export function useListDisclosureTransition({
  motionEnabled = true,
}: { motionEnabled?: boolean } = {}) {
  const controller = useRef<DisclosureController>(createDisclosureController()).current;
  const run = useCallback((apply: () => void, options?: { nested?: boolean }) => {
    runDisclosure(controller, apply, options?.nested ? 2 : 1, motionEnabled && motionAllowed());
  }, [controller, motionEnabled]);
  const prepare = useCallback(() => {
    openDisclosureWindow(controller, 1, motionEnabled && motionAllowed());
  }, [controller, motionEnabled]);
  useEffect(() => () => {
    if (controller.timer) clearTimeout(controller.timer);
  }, [controller]);
  return { controller, prepare, run };
}

export function ListDisclosureScope({
  children,
  controller,
  motionEnabled = true,
}: {
  children: ReactNode;
  controller: DisclosureController;
  motionEnabled?: boolean;
}) {
  const [windowState, setWindowState] = useState<{ level: DisclosureLevel; revision: number }>({
    level: 0,
    revision: 0,
  });
  const setLevel = useCallback((nextLevel: DisclosureLevel) => {
    setWindowState((prev) => ({ level: nextLevel, revision: prev.revision + 1 }));
  }, []);
  useLayoutEffect(() => {
    controller.setLevel = setLevel;
    return () => detachDisclosureScope(controller);
  }, [controller, setLevel]);
  useLayoutEffect(() => {
    commitRegisteredLevel(controller, windowState.level);
  }, [windowState, controller]);
  const prepare = useCallback((nested?: boolean) => {
    openDisclosureWindow(controller, nested ? 2 : 1, motionEnabled && motionAllowed());
  }, [controller, motionEnabled]);
  const hold = useCallback((nested?: boolean) => (
    holdDisclosureWindow(controller, nested ? 2 : 1, motionEnabled && motionAllowed())
  ), [controller, motionEnabled]);
  return (
    <DisclosureHoldContext.Provider value={hold}>
      <DisclosurePrepareContext.Provider value={prepare}>
        <DisclosureLevelContext.Provider value={windowState.level}>{children}</DisclosureLevelContext.Provider>
      </DisclosurePrepareContext.Provider>
    </DisclosureHoldContext.Provider>
  );
}

export function useDisclosurePrepare() {
  return useContext(DisclosurePrepareContext);
}

export function useDisclosureHold() {
  return useContext(DisclosureHoldContext);
}

export function createDisclosureListCell() {
  return function DisclosureListCell({
    children,
    onFocusCapture,
    onLayout,
    style,
  }: {
    children?: ReactNode;
    onFocusCapture?: ((event: NativeSyntheticEvent<TargetedEvent>) => void) | undefined;
    onLayout?: ((event: LayoutChangeEvent) => void) | undefined;
    style?: StyleProp<ViewStyle>;
  }) {
    const active = useContext(DisclosureLevelContext) > 0;
    const focusProps = { onFocusCapture } as Record<string, unknown>;
    return (
      <Reanimated.View
        {...focusProps}
        exiting={active ? disclosureExit : undefined}
        layout={active ? disclosureLayout : undefined}
        onLayout={onLayout}
        style={active ? [style, styles.clip] : style}
      >
        {children}
      </Reanimated.View>
    );
  };
}

export function DisclosureItem({
  children,
  clip = false,
  exit = false,
  nested = false,
  style,
  testID,
}: {
  children?: ReactNode;
  clip?: boolean;
  exit?: boolean;
  nested?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const active = useContext(DisclosureLevelContext) >= (nested ? 2 : 1);
  return (
    <Reanimated.View
      exiting={active && exit ? disclosureExit : undefined}
      layout={active ? disclosureLayout : undefined}
      style={active && clip ? [style, styles.clip] : style}
      testID={testID}
    >
      {children}
    </Reanimated.View>
  );
}

export function DisclosureGroupView(props: ComponentProps<typeof Reanimated.View>) {
  const active = useContext(DisclosureLevelContext) > 0;
  return <Reanimated.View {...props} layout={active ? disclosureLayout : undefined} />;
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
});

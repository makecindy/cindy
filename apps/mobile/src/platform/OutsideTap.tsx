import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { StyleSheet, View, type GestureResponderEvent } from "react-native";
import { noteUserForegroundInteraction } from "@/platform/appForegroundState";

type OutsideTapListener = {
  contains: (x: number, y: number) => boolean;
  onOutsideTap: () => void;
  phase?: "tap" | "touch-start";
};

type Subscribe = (listener: OutsideTapListener) => () => void;
type SetOverlay = (id: number, node: ReactNode | null) => void;

const OutsideTapContext = createContext<Subscribe>(() => () => {});
const OverlayContext = createContext<SetOverlay | null>(null);

export const OUTSIDE_TAP_SLOP = 8;
export const OUTSIDE_TAP_MAX_MS = 500;

let nextOverlayId = 0;

export function OutsideTapProvider({ children }: { children: ReactNode }) {
  const listeners = useRef(new Set<OutsideTapListener>());
  const touch = useRef<{
    x: number;
    y: number;
    at: number;
    moved: boolean;
  } | null>(null);
  const subscribe = useRef<Subscribe>((listener) => {
    listeners.current.add(listener);
    return () => listeners.current.delete(listener);
  }).current;
  const [overlays, setOverlays] = useState(() => new Map<number, ReactNode>());
  const setOverlay = useRef<SetOverlay>((id, node) =>
    setOverlays((previous) => {
      if (node === null && !previous.has(id)) return previous;
      const next = new Map(previous);
      if (node === null) next.delete(id);
      else next.set(id, node);
      return next;
    }),
  ).current;
  const movedFrom = (
    start: { x: number; y: number },
    event: GestureResponderEvent,
  ) =>
    Math.hypot(
      event.nativeEvent.pageX - start.x,
      event.nativeEvent.pageY - start.y,
    ) > OUTSIDE_TAP_SLOP;
  return (
    <OutsideTapContext.Provider value={subscribe}>
      <OverlayContext.Provider value={setOverlay}>
        <View
          style={{ flex: 1 }}
          onTouchStart={(event: GestureResponderEvent) => {
            noteUserForegroundInteraction("touch");
            const { pageX, pageY, touches, timestamp } = event.nativeEvent;
            if (touches.length > 1 && touch.current) touch.current.moved = true;
            else
              touch.current = {
                x: pageX,
                y: pageY,
                at: timestamp,
                moved: touches.length > 1,
              };
            if (touches.length <= 1) {
              for (const listener of [...listeners.current]) {
                if (
                  listener.phase === "touch-start" &&
                  !listener.contains(pageX, pageY)
                ) {
                  listener.onOutsideTap();
                }
              }
            }
          }}
          onTouchMove={(event: GestureResponderEvent) => {
            const start = touch.current;
            if (start && movedFrom(start, event)) start.moved = true;
          }}
          onTouchEnd={(event: GestureResponderEvent) => {
            if (event.nativeEvent.touches.length > 0) return;
            const start = touch.current;
            touch.current = null;
            if (
              !start ||
              start.moved ||
              movedFrom(start, event) ||
              event.nativeEvent.timestamp - start.at > OUTSIDE_TAP_MAX_MS
            )
              return;
            for (const listener of [...listeners.current]) {
              if (
                listener.phase !== "touch-start" &&
                !listener.contains(start.x, start.y)
              ) {
                listener.onOutsideTap();
              }
            }
          }}
          onTouchCancel={() => {
            touch.current = null;
          }}
        >
          {children}
          <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
            {[...overlays].map(([id, node]) => (
              <Fragment key={id}>{node}</Fragment>
            ))}
          </View>
        </View>
      </OverlayContext.Provider>
    </OutsideTapContext.Provider>
  );
}

export function RootOverlay({ children }: { children: ReactNode }) {
  const setOverlay = useContext(OverlayContext);
  const id = useRef(0);
  if (!id.current) id.current = ++nextOverlayId;
  useEffect(() => {
    setOverlay?.(id.current, children);
  }, [setOverlay, children]);
  useEffect(() => () => setOverlay?.(id.current, null), [setOverlay]);
  return null;
}

export function useOutsideTap(
  active: boolean,
  contains: OutsideTapListener["contains"],
  onOutsideTap: () => void,
) {
  const subscribe = useContext(OutsideTapContext);
  const latest = useRef({ contains, onOutsideTap });
  latest.current = { contains, onOutsideTap };
  useEffect(() => {
    if (!active) return;
    return subscribe({
      phase: "tap",
      contains: (x, y) => latest.current.contains(x, y),
      onOutsideTap: () => latest.current.onOutsideTap(),
    });
  }, [active, subscribe]);
}

export function useOutsideTouchStart(
  active: boolean,
  contains: OutsideTapListener["contains"],
  onOutsideTouch: () => void,
) {
  const subscribe = useContext(OutsideTapContext);
  const latest = useRef({ contains, onOutsideTouch });
  latest.current = { contains, onOutsideTouch };
  useEffect(() => {
    if (!active) return;
    return subscribe({
      phase: "touch-start",
      contains: (x, y) => latest.current.contains(x, y),
      onOutsideTap: () => latest.current.onOutsideTouch(),
    });
  }, [active, subscribe]);
}

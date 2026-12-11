import {
  cloneElement, createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ComponentProps, type ReactElement, type ReactNode,
} from 'react';
import { cancelAnimation } from 'react-native-reanimated';
import { SessionListDrawer } from './SessionListDrawer';
import { NativeTaskDrawerHost, NativeHistorySlot } from './NativeResidentHistory';
import { MessageHistoryOverlay } from './RecentMessageHistories';

type DrawerProps = ComponentProps<typeof SessionListDrawer>;
type FloatingProps = DrawerProps & { overlayMounted: boolean };
type Entry = { owner: string; props: FloatingProps };
const Context = createContext<{
  publish(entry: Entry): void;
  release(owner: string): void;
} | null>(null);

function sameFloatingProps(left: FloatingProps, right: FloatingProps): boolean {
  const leftKeys = Object.keys(left) as Array<keyof FloatingProps>;
  const rightKeys = Object.keys(right) as Array<keyof FloatingProps>;
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || !Object.is(left[key], right[key])) return false;
  }
  return true;
}

export function SessionTaskDrawerProvider({ enabled, focused, windowHeight, topInset, floatingWidth, column, children }: {
  enabled: boolean; focused: boolean; windowHeight: number; topInset: number; floatingWidth: number;
  column: ReactElement<DrawerProps>; children: ReactNode;
}) {
  const shared = enabled && !!NativeTaskDrawerHost && !!NativeHistorySlot;
  const [entry, setEntry] = useState<Entry | null>(null);
  const publish = useCallback((next: Entry) => setEntry(current => (
    current && current.owner === next.owner && sameFloatingProps(current.props, next.props)
      ? current
      : next
  )), []);
  const release = useCallback((owner: string) => setEntry(current => current?.owner === owner ? null : current), []);
  const context = useMemo(() => ({ publish, release }), [publish, release]);
  const floating = shared && entry && !column.props.persistent
    ? entry.props : null;
  const completedOwner = useRef<string | null>(null);
  useEffect(() => {
    if (!column.props.persistent || !entry?.props.overlayMounted) completedOwner.current = null;
  }, [column.props.persistent, entry]);
  const completeHandoff = useCallback(() => {
    if (!shared || !column.props.persistent || !entry?.props.overlayMounted) return;
    if (completedOwner.current === entry.owner) return;
    completedOwner.current = entry.owner;
    const motion = entry.props.motion;
    if (motion) {
      cancelAnimation(motion.progress);
      cancelAnimation(motion.dragX);
      motion.tracking.value = false;
      motion.settling.value = false;
      motion.progress.value = 0;
      motion.dragX.value = 0;
    }
    entry.props.onClosed?.();
  }, [shared, column.props.persistent, entry]);
  let props: DrawerProps = {
    ...column.props,
    ...(!column.props.persistent && shared ? { width: floatingWidth, aboveSystemBar: true } : {}),
  };
  if (floating) {
    const { overlayMounted: _overlayMounted, ...drawer } = floating;
    props = { ...drawer, persistent: false };
  }
  const retainedHeight = useRef(Math.max(1, windowHeight - (props.topInset ?? topInset)));
  if (focused) retainedHeight.current = Math.max(1, windowHeight - (props.topInset ?? topInset));
  const drawer = shared ? cloneElement(column, {
    ...props,
    onColumnReady: completeHandoff,
    retainedHeight: retainedHeight.current,
  }) : column.props.persistent ? column : null;
  return <Context.Provider value={shared ? context : null}>
    {children}
    <MessageHistoryOverlay enabled={false}>{drawer}</MessageHistoryOverlay>
  </Context.Provider>;
}

export const SessionFloatingDrawer = memo(function SessionFloatingDrawer(props: FloatingProps) {
  const context = useContext(Context);
  const owner = useId();
  useLayoutEffect(() => { context?.publish({ owner, props }); }, [context, owner, props]);
  useLayoutEffect(() => () => context?.release(owner), [context, owner]);
  if (context) return null;
  const { overlayMounted: _overlayMounted, ...drawer } = props;
  return <SessionListDrawer {...drawer} />;
});

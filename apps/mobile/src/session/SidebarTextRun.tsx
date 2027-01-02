import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { StyleSheet, View, type LayoutChangeEvent, type TextStyle, type ViewInstance } from 'react-native';
import type { TextRunBlock } from './sidebarTextPrefix';
import { rectOf, type MeasureTextRun, type TextRunProbe } from './useSidebarReadingPosition';

const PROBE_LINGER_MS = 1000;

type ProbeRequest<Block> = { blocks: readonly Block[]; from: number; to: number; done(before: number, after: number): void };

export function SidebarTextRun<Block extends TextRunBlock>({ id, blocks, measure, children }: {
  id: string;
  blocks: readonly Block[];
  measure: MeasureTextRun;
  children(blocks: readonly Block[], props: { onLayout?(event: LayoutChangeEvent): void; style?: TextStyle }): ReactNode;
}) {
  const [request, setRequest] = useState<ProbeRequest<TextRunBlock> | null>(null);
  const before = useRef<ViewInstance>(null);
  const after = useRef<ViewInstance>(null);
  const probe = useMemo<TextRunProbe>(() => ({
    measure: (prefix, from, to, done) => setRequest({ blocks: prefix, from, to, done }),
  }), []);
  useLayoutEffect(() => {
    if (!request) return;
    const from = rectOf(before.current);
    const to = rectOf(after.current);
    if (from && to) request.done(from.height, to.height);
  }, [request]);
  useEffect(() => {
    if (!request) return;
    const timer = setTimeout(() => setRequest(null), PROBE_LINGER_MS);
    return () => clearTimeout(timer);
  }, [request]);
  return <>
    {children(blocks, { onLayout: event => measure(id, blocks, event, probe) })}
    {request ? [{ ref: before, width: request.from }, { ref: after, width: request.to }].map(({ ref, width }, index) =>
      <View key={index} ref={ref} collapsable={false} pointerEvents="none" accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants" style={[styles.probe, { width }]}>
        {children(request.blocks as readonly Block[], { style: styles.probeText })}
      </View>) : null}
  </>;
}

const styles = StyleSheet.create({
  probe: { position: 'absolute', left: 0, top: 0, opacity: 0 },
  probeText: { flex: 0, width: '100%' },
});

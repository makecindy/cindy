import { useCallback, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { useMessageViewport } from './useMessageViewport';

export type MessageViewportApi = Pick<ReturnType<typeof useMessageViewport>, 'syncViewport' | 'reconcileViewport' | 'getViewportTopRow' | 'writeOwnedScrollTop'> & {
  connect: () => void;
};

export function MessageViewport({ apiRef, options, children }: {
  apiRef: Ref<MessageViewportApi>;
  options: Parameters<typeof useMessageViewport>[0];
  children: (viewport: ReturnType<typeof useMessageViewport>) => ReactNode;
}) {
  const [connection, setConnection] = useState(0);
  const connected = useRef<{ root: HTMLElement; items: HTMLElement } | null>(null);
  const viewport = useMessageViewport({ ...options, connection });
  const layout = useRef(viewport.connectViewport);
  layout.current = viewport.connectViewport;
  useLayoutEffect(() => () => {
    connected.current = null;
  }, []);
  const connect = useCallback(() => {
    const root = options.scrollRef.current, items = options.itemsRef.current;
    if (!root || !items) return;
    if (viewport.isConnectedTo(root, items)) {
      connected.current = { root, items };
      return;
    }
    if (connected.current?.root === root && connected.current.items === items) return;
    connected.current = { root, items };
    layout.current();
    setConnection(value => value + 1);
  }, [options.scrollRef, options.itemsRef, viewport.isConnectedTo]);
  useImperativeHandle(apiRef, () => ({
    syncViewport: viewport.syncViewport,
    reconcileViewport: viewport.reconcileViewport,
    getViewportTopRow: viewport.getViewportTopRow,
    writeOwnedScrollTop: viewport.writeOwnedScrollTop,
    connect,
  }), [viewport.syncViewport, viewport.reconcileViewport, viewport.getViewportTopRow, viewport.writeOwnedScrollTop, connect]);
  return children(viewport);
}

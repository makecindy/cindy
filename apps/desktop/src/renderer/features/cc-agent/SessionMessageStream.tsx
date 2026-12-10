import { useEffect, type ComponentProps } from 'react';
import { BrandLoadingMark } from '@/components/branding/BrandLoadingMark';
import { MessageStream, RENDER_WINDOW_INITIAL_ITEMS } from '@/components/chat/MessageStream';
import { useInitialPaint } from '@/hooks/useInitialPaint';
import { getRemoteHistoryView } from '@/lib/makerChatStore';

// Remember committed worker history by identity without retaining messages or editors.
const paintedWorkerHistories = new WeakMap<object, { sessionId: string; items?: object; expanded?: object; details?: object }>();

export function SessionMessageStream({
  workerPane,
  ...props
}: ComponentProps<typeof MessageStream> & { workerPane: boolean }) {
  const view = workerPane && props.sessionId ? getRemoteHistoryView(props.sessionId) : null;
  const snapshot = view?.getSnapshot();
  const history = snapshot?.ready ? snapshot : undefined;
  const historyKey = history && view ? view : props.messages;
  const painted = paintedWorkerHistories.get(historyKey);
  const sameContent = painted?.sessionId === props.sessionId && painted?.items === history?.items &&
    painted?.expanded === history?.expanded && painted?.details === history?.details;
  const ready = useInitialPaint(() =>
    !(workerPane && props.sessionId && sameContent) &&
      (workerPane
        ? !!props.hasMoreMessages || props.messages.length >= RENDER_WINDOW_INITIAL_ITEMS
        : !props.historyLoaded ? !!props.hasMoreMessages : props.messages.length >= RENDER_WINDOW_INITIAL_ITEMS * 3),
  );
  useEffect(() => {
    if (ready && workerPane && props.sessionId && (history || props.messages.length)) {
      paintedWorkerHistories.set(historyKey, { sessionId: props.sessionId, items: history?.items,
        expanded: history?.expanded, details: history?.details });
    }
  }, [ready, workerPane, props.sessionId, props.messages.length, history, historyKey]);
  if (ready) return <MessageStream {...props} reuseWorkerHistory={workerPane} />;
  return <div className="flex h-full items-center justify-center"><BrandLoadingMark /></div>;
}

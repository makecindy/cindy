import { useEffect, type ComponentProps } from 'react';
import { BrandLoadingMark } from '@/components/branding/BrandLoadingMark';
import { MessageStream, RENDER_WINDOW_INITIAL_ITEMS } from '@/components/chat/MessageStream';
import { useInitialPaint } from '@/hooks/useInitialPaint';
import { getRemoteHistoryView } from '@/lib/makerChatStore';

// Remember committed worker history by identity without retaining messages or editors.
const paintedWorkerHistories = new WeakMap<object, string>();

export function SessionMessageStream({
  workerPane,
  ...props
}: ComponentProps<typeof MessageStream> & { workerPane: boolean }) {
  const cachedHistory = workerPane && props.sessionId
    ? getRemoteHistoryView(props.sessionId)?.getSnapshot()
    : null;
  const historyKey = cachedHistory?.ready ? cachedHistory : props.messages;
  const ready = useInitialPaint(() =>
    !(workerPane && props.sessionId && paintedWorkerHistories.get(historyKey) === props.sessionId) &&
      (!!props.hasMoreMessages || props.messages.length >= RENDER_WINDOW_INITIAL_ITEMS),
  );
  useEffect(() => {
    if (ready && workerPane && props.sessionId && (cachedHistory?.ready || props.messages.length)) {
      paintedWorkerHistories.set(historyKey, props.sessionId);
    }
  }, [ready, workerPane, props.sessionId, props.messages.length, cachedHistory?.ready, historyKey]);
  if (ready) return <MessageStream {...props} reuseWorkerHistory={workerPane} />;
  return <div className="flex h-full items-center justify-center"><BrandLoadingMark /></div>;
}

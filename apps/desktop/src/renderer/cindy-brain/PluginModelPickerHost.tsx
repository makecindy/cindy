import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { refreshLocalCatalogSnapshot } from '@/lib/localCatalogSnapshot';
import { PluginModelPickerRequestContext } from '@/components/new-chat/PluginModelPickerRequestContext';
import {
  isDecisionModelPickerPresentation,
  type PluginModelPickerPresentation,
} from '../../shared/pluginModelPicker';

const PluginDecisionModelPickerPopover = lazy(() =>
  import('./PluginDecisionModelPicker').then((module) => ({
    default: module.PluginDecisionModelPickerPopover,
  })),
);
const PluginModelPickerPresentationView = lazy(() =>
  import('./PluginModelPickerViews').then((module) => ({
    default: module.PluginModelPickerPresentationView,
  })),
);

function watchNativePickerDismissal(requestId: string, cancel: () => void) {
  const outside = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element) ||
        target.closest('[data-plugin-model-picker]')?.getAttribute('data-plugin-model-picker') !== requestId) cancel();
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !event.defaultPrevented) cancel();
  };
  const visibility = () => { if (document.hidden) cancel(); };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('scroll', outside, true);
  window.addEventListener('resize', cancel);
  window.addEventListener('keydown', escape);
  return () => {
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('scroll', outside, true);
    window.removeEventListener('resize', cancel);
    window.removeEventListener('keydown', escape);
  };
}

type PickerReply = Awaited<ReturnType<typeof window.electronAPI.ghosts.resolveModelPicker>>;

function PickerCommitted({ requestId, shown }: { requestId: string; shown: RefObject<string | undefined> }) {
  useLayoutEffect(() => {
    shown.current = requestId;
    return () => {
      if (shown.current === requestId) shown.current = undefined;
    };
  }, [requestId, shown]);
  return null;
}

export function PluginModelPickerHost({
  bootstrapCatalog = false,
}: { bootstrapCatalog?: boolean } = {}) {
  const [request, setRequest] = useState<PluginModelPickerPresentation>();
  const active = useRef<PluginModelPickerPresentation | undefined>(undefined);
  const dismissed = useRef(new Set<string>());
  const [suppressedRequest, suppressRequest] = useState<string>();
  const shown = useRef<string>(undefined);
  const cancelling = useRef(new Map<string, Promise<PickerReply>>());
  const stopNativeListeners = useRef<() => void>(undefined);
  const forget = useCallback(({ requestId }: { requestId: string }) => {
    dismissed.current.add(requestId);
    if (dismissed.current.size > 64)
      dismissed.current.delete(dismissed.current.values().next().value!);
    if (active.current?.requestId === requestId) {
      active.current = undefined;
      stopNativeListeners.current?.();
      stopNativeListeners.current = undefined;
    }
    suppressRequest((value) => (value === requestId ? undefined : value));
    setRequest((value) => (value?.requestId === requestId ? undefined : value));
  }, []);
  const cancel = useCallback((target: PluginModelPickerPresentation) => {
    const { requestId, remoteViewId } = target;
    const inFlight = cancelling.current.get(requestId);
    if (inFlight) return inFlight;
    if (active.current?.requestId === requestId && target.pageAnchor?.nativeSlot && shown.current !== requestId)
      suppressRequest(requestId);

    const reply = Promise.withResolvers<PickerReply>();
    const result = reply.promise.then((value) => {
      if (value.handled && value.accepted && active.current?.requestId === requestId) forget({ requestId });
      return value;
    }).finally(() => {
      cancelling.current.delete(requestId);
      if (active.current?.requestId === requestId)
        suppressRequest((value) => (value === requestId ? undefined : value));
    });
    cancelling.current.set(requestId, result);
    const api = window.electronAPI.ghosts;
    try {
      reply.resolve(remoteViewId
        ? api.answerRemoteModelPicker(remoteViewId, requestId, null)
        : api.resolveModelPicker(requestId, null));
    } catch (error) {
      reply.reject(error);
    }
    return result;
  }, [forget]);
  useEffect(() => {
    if (!bootstrapCatalog || !request) return;
    const refresh = () => {
      void refreshLocalCatalogSnapshot();
    };
    refresh();
    const providers = window.electronAPI.maker.onProvidersChanged(refresh);
    const agents = window.electronAPI.maker.onAgentsChanged?.(refresh);
    return () => {
      providers();
      agents?.();
    };
  }, [bootstrapCatalog, request?.requestId]);
  useEffect(() => {
    const api = window.electronAPI.ghosts;
    const off = api.onModelPickerRequest?.((next) => {
      if (dismissed.current.has(next.requestId)) return;
      if (active.current) {
        if (active.current.requestId === next.requestId) {
          if (
            isDecisionModelPickerPresentation(active.current) &&
            isDecisionModelPickerPresentation(next)
          ) {
            active.current = next;
            setRequest(next);
          }
          return;
        }
        void cancel(next).catch(() => {});
        return;
      }
      active.current = next;
      setRequest(next);
      if (next.pageAnchor?.nativeSlot) {
        const { requestId } = next;
        const interrupt = () => {
          if (active.current?.requestId !== requestId) return;
          void cancel(next).catch(() => {});
        };
        stopNativeListeners.current = watchNativePickerDismissal(requestId, interrupt);
        if (document.hidden) interrupt();
      }
    });
    const dismiss = api.onModelPickerDismissed?.(forget);
    return () => {
      stopNativeListeners.current?.();
      stopNativeListeners.current = undefined;
      off?.();
      dismiss?.();
    };
  }, [cancel, forget]);
  if (!request || suppressedRequest === request.requestId) return null;
  const nativeRequestId = request.pageAnchor?.nativeSlot ? request.requestId : undefined;
  const answer = (route: Parameters<typeof window.electronAPI.ghosts.resolveModelPicker>[1],
    options?: Parameters<typeof window.electronAPI.ghosts.resolveModelPicker>[2]) => {
    if (nativeRequestId && active.current?.requestId !== nativeRequestId)
      return Promise.resolve({ handled: false, accepted: false });
    if (route === null && !options?.cleared && options?.decisionChoice === undefined) return cancel(request);
    const api = window.electronAPI.ghosts;
    return options ? api.resolveModelPicker(request.requestId, route, options) : api.resolveModelPicker(request.requestId, route);
  };
  return (
    <PluginModelPickerRequestContext.Provider value={nativeRequestId}>
      <Suspense fallback={null}>
        {isDecisionModelPickerPresentation(request) ? (
          <PluginDecisionModelPickerPopover
            key={request.requestId}
            request={request}
            onAnswer={(choice, options) =>
              answer(null, options?.cleared ? { cleared: true } : choice ? { decisionChoice: choice } : undefined)
            }
          />
        ) : (
          <PluginModelPickerPresentationView
            key={request.requestId}
            request={request}
            deviceId={request.deviceId}
            onAnswer={(route, options) =>
              request.remoteViewId
                ? route === null && !options?.cleared
                  ? cancel(request)
                  : window.electronAPI.ghosts.answerRemoteModelPicker(request.remoteViewId, request.requestId, route)
                : answer(route, options?.cleared ? options : undefined)
            }
          />
        )}
        <PickerCommitted requestId={request.requestId} shown={shown} />
      </Suspense>
    </PluginModelPickerRequestContext.Provider>
  );
}

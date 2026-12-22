import { lazy, Suspense, useEffect, useRef, useState } from 'react';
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

export function PluginModelPickerHost({
  bootstrapCatalog = false,
}: { bootstrapCatalog?: boolean } = {}) {
  const [request, setRequest] = useState<PluginModelPickerPresentation>();
  const active = useRef<PluginModelPickerPresentation | undefined>(undefined);
  const dismissed = useRef(new Set<string>());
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
    let stopNativeListeners: (() => void) | undefined;
    const forget = ({ requestId }: { requestId: string }) => {
      dismissed.current.add(requestId);
      if (dismissed.current.size > 64)
        dismissed.current.delete(dismissed.current.values().next().value!);
      if (active.current?.requestId === requestId) {
        active.current = undefined;
        stopNativeListeners?.();
        stopNativeListeners = undefined;
      }
      setRequest((value) => (value?.requestId === requestId ? undefined : value));
    };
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
        const answer = next.remoteViewId
          ? api.answerRemoteModelPicker(next.remoteViewId, next.requestId, null)
          : api.resolveModelPicker(next.requestId, null);
        void answer.catch(() => {});
        return;
      }
      active.current = next;
      setRequest(next);
      if (next.pageAnchor?.nativeSlot) {
        const { requestId } = next;
        const cancel = () => {
          if (active.current?.requestId !== requestId) return;
          forget({ requestId });
          void api.resolveModelPicker(requestId, null).catch(() => {});
        };
        stopNativeListeners = watchNativePickerDismissal(requestId, cancel);
        if (document.hidden) cancel();
      }
    });
    const dismiss = api.onModelPickerDismissed?.(forget);
    return () => {
      stopNativeListeners?.();
      off?.();
      dismiss?.();
    };
  }, []);
  if (!request) return null;
  const nativeRequestId = request.pageAnchor?.nativeSlot ? request.requestId : undefined;
  const answer = (route: Parameters<typeof window.electronAPI.ghosts.resolveModelPicker>[1],
    options?: Parameters<typeof window.electronAPI.ghosts.resolveModelPicker>[2]) => {
    if (nativeRequestId && active.current?.requestId !== nativeRequestId)
      return Promise.resolve({ handled: false, accepted: false });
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
                ? window.electronAPI.ghosts.answerRemoteModelPicker(request.remoteViewId, request.requestId, route)
                : answer(route, options?.cleared ? options : undefined)
            }
          />
        )}
      </Suspense>
    </PluginModelPickerRequestContext.Provider>
  );
}

import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { refreshLocalCatalogSnapshot } from '@/lib/localCatalogSnapshot';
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
    });
    const dismiss = api.onModelPickerDismissed?.(({ requestId }) => {
      dismissed.current.add(requestId);
      if (dismissed.current.size > 64)
        dismissed.current.delete(dismissed.current.values().next().value!);
      if (active.current?.requestId === requestId) active.current = undefined;
      setRequest((value) => (value?.requestId === requestId ? undefined : value));
    });
    return () => {
      off?.();
      dismiss?.();
    };
  }, []);
  if (!request) return null;
  if (isDecisionModelPickerPresentation(request)) {
    return (
      <Suspense fallback={null}>
        <PluginDecisionModelPickerPopover
          key={request.requestId}
          request={request}
          onAnswer={(choice, options) =>
            options?.cleared
              ? window.electronAPI.ghosts.resolveModelPicker(request.requestId, null, {
                  cleared: true,
                })
              : choice === null
                ? window.electronAPI.ghosts.resolveModelPicker(request.requestId, null)
                : window.electronAPI.ghosts.resolveModelPicker(request.requestId, null, {
                    decisionChoice: choice,
                  })
          }
        />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={null}>
      <PluginModelPickerPresentationView
        key={request.requestId}
        request={request}
        deviceId={request.deviceId}
        onAnswer={(route, options) =>
          request.remoteViewId
            ? window.electronAPI.ghosts.answerRemoteModelPicker(
                request.remoteViewId,
                request.requestId,
                route,
              )
            : options?.cleared
              ? window.electronAPI.ghosts.resolveModelPicker(request.requestId, route, options)
              : window.electronAPI.ghosts.resolveModelPicker(request.requestId, route)
        }
      />
    </Suspense>
  );
}

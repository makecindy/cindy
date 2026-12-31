import { useEffect, useLayoutEffect, useRef, useState } from 'react';

let modelViewerModule: Promise<unknown> | null = null;

function loadModelViewer(): Promise<unknown> {
  modelViewerModule ??= import('@google/model-viewer').catch((err: unknown) => {
    modelViewerModule = null;
    throw err;
  });
  return modelViewerModule;
}

export function useModelViewer(setFailed: (failed: boolean) => void, retry = 0) {
  const [viewerReady, setViewerReady] = useState(() => !!customElements.get('model-viewer'));
  const modelViewerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const el = modelViewerRef.current;
    if (!el) return;
    const onError = () => setFailed(true);
    el.addEventListener('error', onError);
    return () => el.removeEventListener('error', onError);
  }, [retry, viewerReady, setFailed]);

  useEffect(() => {
    if (viewerReady) return;
    let cancelled = false;
    loadModelViewer().then(
      () => {
        if (!cancelled) setViewerReady(true);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [viewerReady, retry, setFailed]);

  return { viewerReady, modelViewerRef };
}

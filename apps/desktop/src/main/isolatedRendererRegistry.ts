import type { WebContents } from 'electron';

const isolatedRenderers = new WeakMap<WebContents, string>();

export function trackIsolatedRenderer(contents: WebContents, description: string): void {
  isolatedRenderers.set(contents, description);
}

export function getTrackedIsolatedRendererDescription(contents: WebContents): string | undefined {
  return isolatedRenderers.get(contents);
}

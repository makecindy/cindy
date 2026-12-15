type EscapeLayerPredicate = (event?: KeyboardEvent) => boolean;

const layers = new Map<HTMLElement, EscapeLayerPredicate | undefined>();

export function registerComposerEscapeLayer(element: HTMLElement, isActive?: EscapeLayerPredicate): () => void {
  layers.set(element, isActive);
  return () => { layers.delete(element); };
}

export function isForegroundComposerEscapeLayer(element: HTMLElement): boolean {
  return getForegroundComposerEscapeLayer() === element;
}

export function getForegroundComposerEscapeLayer(event?: KeyboardEvent): HTMLElement | undefined {
  const foreground = Array.from(layers).findLast(
    ([layer, isActive]) => layer.isConnected
      && (isActive?.(event) ?? true)
      && !layer.closest('[aria-hidden="true"]')
      && layer.checkVisibility?.({ checkVisibilityCSS: true }) !== false,
  );
  return foreground?.[0];
}

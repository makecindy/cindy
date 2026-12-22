import { useCallback, type Ref } from 'react';

import { intersectNativeSurfaceRects, type NativeSurfaceRect } from '../../shared/nativeSurfaceGeometry';

type OcclusionMode = 'modal' | 'local';

interface Occluder {
  element: HTMLElement;
  mode: OcclusionMode;
  waiting: Promise<void>[];
  affected: Set<NativeSurface>;
  reveal: (() => void) | undefined;
}

interface NativeSurface {
  bounds(): readonly (NativeSurfaceRect | null)[];
  hide(): Promise<void> | undefined;
  sync(): void;
}

interface DocumentOcclusion {
  occluders: Set<Occluder>;
  surfaces: Set<NativeSurface>;
}

const documents = new WeakMap<Document, DocumentOcclusion>();
const overlayHolds = new WeakMap<HTMLElement, { count: number; restore: () => void }>();
const gatedEvents = ['click', 'auxclick', 'pointerdown', 'pointerup', 'keydown', 'keyup', 'submit'] as const;

function stateFor(document: Document): DocumentOcclusion {
  let state = documents.get(document);
  if (!state) {
    state = { occluders: new Set(), surfaces: new Set() };
    documents.set(document, state);
  }
  return state;
}

function overlaps(occluder: Occluder, bounds: NativeSurfaceRect): boolean {
  if (!occluder.element.isConnected) return false;
  if (occluder.mode === 'modal') return true;
  return intersectNativeSurfaceRects(bounds, occluder.element.getBoundingClientRect()) !== null;
}

function keepsExitOcclusion(occluder: Occluder, surface: NativeSurface): boolean {
  const { element } = occluder;
  return element.isConnected && occluder.affected.has(surface)
    && (element.dataset.state === 'closed' || element.dataset.exiting === 'true');
}

function suspendOverlay(element: HTMLElement): () => void {
  const previousClip = element.style.getPropertyValue('clip-path');
  const previousPriority = element.style.getPropertyPriority('clip-path');
  const block = (event: Event) => {
    if ('key' in event && event.key === 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  element.style.setProperty('clip-path', 'inset(50%)', 'important');
  for (const type of gatedEvents) element.addEventListener(type, block, true);
  return () => {
    element.style.setProperty('clip-path', previousClip, previousPriority);
    for (const type of gatedEvents) element.removeEventListener(type, block, true);
  };
}

function holdOverlay(element: HTMLElement): () => void {
  const hold = overlayHolds.get(element) ?? { count: 0, restore: suspendOverlay(element) };
  hold.count += 1;
  overlayHolds.set(element, hold);
  return () => {
    hold.count -= 1;
    if (hold.count !== 0) return;
    overlayHolds.delete(element);
    hold.restore();
  };
}

function waitForOccluder(occluder: Occluder, waiting: Promise<void>[]): void {
  if (waiting.length === occluder.waiting.length
    && waiting.every((pending, index) => pending === occluder.waiting[index])) return;
  occluder.waiting = waiting;
  if (!waiting.length) {
    occluder.reveal?.();
    occluder.reveal = undefined;
    return;
  }
  occluder.reveal ??= holdOverlay(occluder.element);
  void Promise.all(waiting).then(() => {
    if (occluder.waiting !== waiting) return;
    occluder.reveal?.();
    occluder.reveal = undefined;
  }, () => undefined);
}

export function refreshNativeSurfaceOcclusion(document: Document): void {
  const state = documents.get(document);
  if (!state?.surfaces.size || !state.occluders.size) return;
  const surfaces = Array.from(state.surfaces, surface => ({ surface, bounds: surface.bounds() }));
  for (const occluder of state.occluders) {
    const waiting = surfaces.flatMap(({ surface, bounds }) => {
      if (!keepsExitOcclusion(occluder, surface) && !bounds.some(rect => rect !== null && overlaps(occluder, rect))) {
        occluder.affected.delete(surface);
        return [];
      }
      occluder.affected.add(surface);
      const hidden = surface.hide();
      return hidden ? [hidden] : [];
    });
    waitForOccluder(occluder, waiting);
  }
}

export function isNativeSurfaceOccluded(document: Document, bounds: NativeSurfaceRect, surface?: NativeSurface): boolean {
  for (const occluder of documents.get(document)?.occluders ?? []) {
    if ((surface && keepsExitOcclusion(occluder, surface)) || overlaps(occluder, bounds)) return true;
  }
  return false;
}

export function registerNativeSurfaceOccluder(element: HTMLElement, mode: OcclusionMode): () => void {
  const document = element.ownerDocument;
  const state = stateFor(document);
  const token: Occluder = { element, mode, reveal: undefined, waiting: [], affected: new Set() };
  state.occluders.add(token);
  refreshNativeSurfaceOcclusion(document);
  return () => {
    if (!state.occluders.delete(token)) return;
    waitForOccluder(token, []);
    for (const surface of state.surfaces) surface.sync();
  };
}

export function subscribeNativeSurfaceOcclusion(document: Document, surface: NativeSurface): () => void {
  const state = stateFor(document);
  state.surfaces.add(surface);
  refreshNativeSurfaceOcclusion(document);
  return () => {
    state.surfaces.delete(surface);
    for (const occluder of state.occluders) occluder.affected.delete(surface);
    if (state.surfaces.size) refreshNativeSurfaceOcclusion(document);
    else for (const occluder of state.occluders) waitForOccluder(occluder, []);
  };
}

export function useNativeSurfaceOccluder<T extends HTMLElement>(mode: OcclusionMode, ref?: Ref<T>) {
  return useCallback((element: T | null) => {
    const cleanup = typeof ref === 'function' ? ref(element) : undefined;
    if (ref && typeof ref !== 'function') ref.current = element;
    if (!element) return;
    const unregister = registerNativeSurfaceOccluder(element, mode);
    return () => {
      unregister();
      if (typeof cleanup === 'function') cleanup();
      else if (typeof ref === 'function') ref(null);
      else if (ref) ref.current = null;
    };
  }, [mode, ref]);
}

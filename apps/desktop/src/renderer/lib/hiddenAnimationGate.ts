export const HIDDEN_ANIMATION_ATTR = 'data-app-hidden';
export const MXGRAPH_HIDDEN_ATTR = 'data-mxgraph-hidden';

const HIDDEN_ATTR = HIDDEN_ANIMATION_ATTR;

export function getNativeWindowHidden(): boolean | undefined {
  return (window as Window & GateWindow).__xdtHiddenAnimationGateLastHidden;
}

export function isWindowMinimizedOrHidden(): boolean {
  return (window as Window & GateWindow).__cindyWindowHidden ?? isWindowHidden();
}

export function isWindowHidden(): boolean {
  return getNativeWindowHidden() ?? document.documentElement.hasAttribute(HIDDEN_ATTR);
}

interface GateWindow {
  __xdtHiddenAnimationGateDisposer?: () => void;
  __xdtHiddenAnimationGateLastHidden?: boolean;
  __cindyWindowHidden?: boolean;
  __xdtHiddenAnimationGatePausedAnims?: WeakSet<GateAnimation>;
  electronAPI?: {
    onWindowHiddenChange?: (callback: (hidden: boolean, windowHidden?: boolean) => void) => () => void;
  };
}

export interface PausedAnimationStore {
  add(value: GateAnimation): unknown;
  has(value: GateAnimation): boolean;
  delete(value: GateAnimation): boolean;
  clear?: () => void;
}

export interface HiddenAnimationGateTarget {
  document: Pick<Document, 'addEventListener' | 'removeEventListener'> & {
    readonly visibilityState: DocumentVisibilityState;
    readonly documentElement: Pick<Element, 'setAttribute' | 'removeAttribute'> &
      Partial<Pick<Element, 'hasAttribute'>>;
    querySelectorAll?: (
      selectors: string,
    ) => ArrayLike<HiddenAnimationGateFrame & Partial<Pick<Element, 'setAttribute' | 'removeAttribute'>>>;
    getAnimations?: () => ArrayLike<GateAnimation>;
  };
  window: GateWindow;
}

export interface GateAnimation {
  readonly playState?: string;
  effect?: { getTiming?: () => { iterations?: number } } | null;
  pause?: () => void;
  play?: () => void;
}

export interface HiddenAnimationGateFrame {
  readonly contentDocument?: {
    getAnimations?: () => ArrayLike<GateAnimation>;
  } | null;
}

export function isLoopingAnimation(anim: GateAnimation): boolean {
  return anim.effect?.getTiming?.()?.iterations === Infinity;
}

export interface GateFrameDocument {
  getAnimations?: () => ArrayLike<GateAnimation>;
}

export function alignFrameWithGate(
  frameDoc: GateFrameDocument,
  hostDocument: Pick<Document, 'documentElement'> = document,
  hostWindow: GateWindow = window as Window & GateWindow,
): void {
  if (!hostDocument.documentElement.hasAttribute(HIDDEN_ATTR)) return;
  const paused = (hostWindow.__xdtHiddenAnimationGatePausedAnims ??= new WeakSet<GateAnimation>());
  for (const anim of Array.from(frameDoc.getAnimations?.() ?? [])) {
    if (anim.playState !== 'running' || !isLoopingAnimation(anim)) continue;
    anim.pause?.();
    paused.add(anim);
  }
}

export function syncFrameAnimations(
  doc: HiddenAnimationGateTarget['document'],
  hidden: boolean,
  pausedByGate: PausedAnimationStore,
): void {
  const frames = doc.querySelectorAll?.('iframe');
  if (frames) {
    for (let i = 0; i < frames.length; i++) {
      try {
        const anims = frames[i]?.contentDocument?.getAnimations?.();
        if (!anims) continue;
        for (let j = 0; j < anims.length; j++) {
          const anim = anims[j];
          if (!anim) continue;
          if (hidden) {
            if (anim.playState !== 'running' || !isLoopingAnimation(anim)) continue;
            anim.pause?.();
            pausedByGate.add(anim);
          } else if (pausedByGate.has(anim)) {
            anim.play?.();
            pausedByGate.delete(anim);
          }
        }
      } catch {
      }
    }
  }
  if (!hidden) pausedByGate.clear?.();
}

export function alignMxgraphWithGate(
  node: Pick<Element, 'setAttribute' | 'removeAttribute'>,
  hostDocument: Pick<Document, 'documentElement'> = document,
): void {
  if (hostDocument.documentElement.hasAttribute(HIDDEN_ATTR)) {
    node.setAttribute(MXGRAPH_HIDDEN_ATTR, 'true');
  } else {
    node.removeAttribute(MXGRAPH_HIDDEN_ATTR);
  }
}

function syncMxgraphContainers(
  doc: HiddenAnimationGateTarget['document'],
  hidden: boolean,
): void {
  const nodes = doc.querySelectorAll?.('[data-mxgraph]');
  if (!nodes) return;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (hidden) node?.setAttribute?.(MXGRAPH_HIDDEN_ATTR, 'true');
    else node?.removeAttribute?.(MXGRAPH_HIDDEN_ATTR);
  }
}

function syncHostLoopingAnimations(
  doc: HiddenAnimationGateTarget['document'],
  hidden: boolean,
  pausedByGate: PausedAnimationStore,
): void {
  const anims = doc.getAnimations?.();
  if (anims) {
    for (let i = 0; i < anims.length; i++) {
      const anim = anims[i];
      if (!anim) continue;
      if (hidden) {
        if (anim.playState !== 'running' || !isLoopingAnimation(anim)) continue;
        anim.pause?.();
        pausedByGate.add(anim);
      } else if (pausedByGate.has(anim)) {
        anim.play?.();
        pausedByGate.delete(anim);
      }
    }
  }
  if (!hidden) pausedByGate.clear?.();
}

function defaultTarget(): HiddenAnimationGateTarget {
  return { document, window: window as Window & GateWindow };
}

export function installHiddenAnimationGate(
  target: HiddenAnimationGateTarget = defaultTarget(),
): () => void {
  target.window.__xdtHiddenAnimationGateDisposer?.();

  let windowHidden = target.window.__xdtHiddenAnimationGateLastHidden ?? false;
  let pausedFrameAnimations = (target.window.__xdtHiddenAnimationGatePausedAnims ??=
    new WeakSet<GateAnimation>());
  let pausedHostAnimations = new WeakSet<GateAnimation>();

  let lastAppliedHidden: boolean | undefined;

  const resetPausedTracking = (): void => {
    pausedHostAnimations = new WeakSet<GateAnimation>();
    const freshFramePaused = new WeakSet<GateAnimation>();
    if (target.window.__xdtHiddenAnimationGatePausedAnims === pausedFrameAnimations) {
      target.window.__xdtHiddenAnimationGatePausedAnims = freshFramePaused;
    }
    pausedFrameAnimations = freshFramePaused;
  };

  const apply = (): void => {
    const hidden = windowHidden || target.document.visibilityState === 'hidden';
    if (hidden === lastAppliedHidden) return;
    lastAppliedHidden = hidden;
    if (hidden) {
      target.document.documentElement.setAttribute(HIDDEN_ATTR, 'true');
    } else {
      target.document.documentElement.removeAttribute(HIDDEN_ATTR);
    }
    syncMxgraphContainers(target.document, hidden);
    syncHostLoopingAnimations(target.document, hidden, pausedHostAnimations);
    syncFrameAnimations(target.document, hidden, pausedFrameAnimations);
    if (!hidden) resetPausedTracking();
  };

  apply();
  target.document.addEventListener('visibilitychange', apply);

  const unsubscribeWindowHidden = target.window.electronAPI?.onWindowHiddenChange?.((hidden, physicalHidden = hidden) => {
    target.window.__cindyWindowHidden = physicalHidden;
    windowHidden = hidden;
    target.window.__xdtHiddenAnimationGateLastHidden = hidden;
    apply();
  });

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    target.document.removeEventListener('visibilitychange', apply);
    unsubscribeWindowHidden?.();
    target.document.documentElement.removeAttribute(HIDDEN_ATTR);
    syncMxgraphContainers(target.document, false);
    syncHostLoopingAnimations(target.document, false, pausedHostAnimations);
    syncFrameAnimations(target.document, false, pausedFrameAnimations);
    pausedHostAnimations = new WeakSet<GateAnimation>();
    if (target.window.__xdtHiddenAnimationGatePausedAnims === pausedFrameAnimations) {
      delete target.window.__xdtHiddenAnimationGatePausedAnims;
    }
    if (target.window.__xdtHiddenAnimationGateDisposer === dispose) {
      delete target.window.__xdtHiddenAnimationGateDisposer;
    }
  };

  target.window.__xdtHiddenAnimationGateDisposer = dispose;
  return dispose;
}

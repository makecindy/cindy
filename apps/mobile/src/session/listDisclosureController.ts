import { listDisclosureMotion } from '@/theme/tokens';

export type DisclosureLevel = 0 | 1 | 2;

export type DisclosureController = {
  pending: Array<() => void>;
  registered: DisclosureLevel;
  requested: DisclosureLevel;
  activeHolds: Set<symbol>;
  setLevel: ((level: DisclosureLevel) => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
};

export const DISCLOSURE_WINDOW_TAIL_MS = listDisclosureMotion.duration + 300;

const NOOP_RELEASE = () => {};

export function createDisclosureController(): DisclosureController {
  return { pending: [], registered: 0, requested: 0, activeHolds: new Set(), setLevel: null, timer: null };
}

function scheduleClose(controller: DisclosureController) {
  if (controller.timer) {
    clearTimeout(controller.timer);
    controller.timer = null;
  }
  if (controller.activeHolds.size > 0) return;
  controller.timer = setTimeout(() => {
    controller.timer = null;
    controller.registered = 0;
    controller.requested = 0;
    controller.setLevel?.(0);
  }, DISCLOSURE_WINDOW_TAIL_MS);
}

export function openDisclosureWindow(controller: DisclosureController, level: DisclosureLevel, motionAllowed: boolean): boolean {
  if (!motionAllowed || !controller.setLevel) return false;
  scheduleClose(controller);
  if (level > controller.requested) {
    controller.requested = level;
    controller.setLevel(level);
  }
  return true;
}

export function holdDisclosureWindow(
  controller: DisclosureController,
  level: DisclosureLevel,
  motionAllowed: boolean,
): () => void {
  if (!openDisclosureWindow(controller, level, motionAllowed)) return NOOP_RELEASE;
  const token = Symbol();
  controller.activeHolds.add(token);
  if (controller.timer) {
    clearTimeout(controller.timer);
    controller.timer = null;
  }
  return () => {
    if (!controller.activeHolds.delete(token)) return;
    if (controller.activeHolds.size === 0 && controller.requested > 0 && controller.setLevel) {
      scheduleClose(controller);
    }
  };
}

export function runDisclosure(controller: DisclosureController, apply: () => void, level: DisclosureLevel, motionAllowed: boolean) {
  if (!openDisclosureWindow(controller, level, motionAllowed)
    || (controller.registered >= level && controller.pending.length === 0)) {
    apply();
    return;
  }
  controller.pending.push(apply);
}

export function commitRegisteredLevel(controller: DisclosureController, level: DisclosureLevel) {
  controller.registered = level;
  if (controller.pending.length === 0) return;
  if (level > 0) scheduleClose(controller);
  const queued = controller.pending;
  controller.pending = [];
  queued.forEach((apply) => apply());
}

export function detachDisclosureScope(controller: DisclosureController) {
  controller.setLevel = null;
  controller.registered = 0;
  controller.requested = 0;
  controller.activeHolds.clear();
  if (controller.timer) {
    clearTimeout(controller.timer);
    controller.timer = null;
  }
  const queued = controller.pending;
  controller.pending = [];
  queued.forEach((apply) => apply());
}

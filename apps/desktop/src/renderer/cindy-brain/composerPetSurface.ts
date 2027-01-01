import type { RefObject } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { ComposerPetSurface } from '@/components/chat/McpAppCard';
import type { PetActivity } from './ComposerPetSlot';
import { watchReducedMotion } from './reducedMotion';
import { watchWindowShown } from './windowShown';

interface PetSurface extends ComposerPetSurface {
  anchor(next: HTMLElement | null): void;
  menu(id: string): void;
  activity(next: PetActivity): void;
  switchScope(next: PetActivity): void;
  typing(caret: number | null): void;
}

const clamp = (n: number, max: number, min = 0) => Math.max(min, Math.min(n, max));

function readStatus(label: HTMLElement | null, box: DOMRect) {
  if (!label) return null;
  const rect = label.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const state = label.dataset.petStatus;
  return {
    state: state === 'working' || state === 'waiting' ? state : 'other',
    x: Math.round(rect.left + rect.width / 2 - box.left),
    y: Math.round(rect.top + rect.height / 2 - box.top),
  };
}

export function createPetSurface(root: RefObject<HTMLElement | null>, options: {
  requireAnchor?: boolean;
  overhang?: number;
  onMenu?(point: { x: number; y: number } | null): void;
} = {}): PetSurface {
  let input: HTMLElement | null = null;
  const overhang = options.overhang ?? 0;
  let activity: PetActivity = 'idle';
  let connection: Omit<PetSurface, 'connect'> | undefined;
  return {
    anchor(next) {
      input = next;
      connection?.anchor(next);
    },
    menu(id) { connection?.menu(id); },
    activity(next) {
      if (next === activity) return;
      activity = next;
      connection?.activity(next);
    },
    switchScope(next) {
      activity = next;
      connection?.switchScope(next);
    },
    typing(caret) { connection?.typing(caret); },
    position(left, lift, settled) { connection?.position(left, lift, settled); },
    visibility(visible) { connection?.visibility(visible); },
    connect(send) {
      const element = root.current;
      const stack = element?.parentElement;
      const area = stack?.closest<HTMLElement>('[data-pet-bounds]');
      if (!element || !stack || !area) return () => {};
      const resolveAnchor = (next: HTMLElement | null) => next ?? (options.requireAnchor ? null : stack);
      let anchor = resolveAnchor(input);
      let boundsArea = area;
      let offset = 0;
      const hit = element.querySelector<HTMLElement>('[data-pet-hit]') ?? element;
      const owner = getDataOwnerGeneration();
      const abort = new AbortController();
      const { signal } = abort;
      let left = 0, lift = 0, maxLeft = 0, maxLift = 0;
      let minDragLeft = 0, maxDragLeft = 0, minLift = 0;
      let ratio = .28, moving = false, frame = 0, positionFrame = 0;
      let visible = true;
      let scopeResetPending = false;
      let pointer: PointerEvent | undefined;
      let requested: { left: number; lift: number; settled: boolean } | undefined;
      let press: { id: number; x: number; y: number; left: number; lift: number; dragging: boolean } | undefined;
      let settle: number | undefined;
      let lastTap: { x: number; y: number; at: number; type: string } | undefined;
      let typingTimer: number | undefined;
      const shown = watchWindowShown(() => {
        if (!shown.shown()) reset();
        else layout();
      });
      const motion = watchReducedMotion(() => {
        if (motion.reduced() && moving) land();
        layout();
      });
      const canSend = () => visible && !signal.aborted && shown.shown() && element.isConnected && isDataOwnerGenerationCurrent(owner);
      const live = () => anchor?.isConnected && canSend();
      const emit = (kind: string, data?: Record<string, unknown>) => {
        if (live()) send({ kind, ...data });
      };
      const emitCleanup = (kind: 'typingend' | 'cancel' | 'land' | 'leave', data?: { left: number }) => {
        if (canSend()) send({ kind, ...data });
      };
      const publishActivity = () => {
        if (!live()) return;
        const reset = scopeResetPending;
        scopeResetPending = false;
        send({ kind: 'activity', state: activity, ...(reset && { reset }) });
      };
      const move = (x: number, y: number) => {
        const airborne = moving || press?.dragging;
        left = airborne ? clamp(x, maxDragLeft, minDragLeft) : clamp(x, maxLeft);
        lift = airborne ? clamp(y, maxLift, minLift) : 0;
        if (!airborne && maxLeft > 0) ratio = left / maxLeft;
        element.style.left = (offset + left) + 'px';
        element.style.translate = '0 ' + -lift + 'px';
        hit.style.pointerEvents = !visible || moving ? 'none' : 'auto';
      };
      const strip = stack.closest('.wallpaper-composer-zone')?.firstElementChild;
      let label: HTMLElement | null = null;
      let status: ReturnType<typeof readStatus> = null;
      const syncStatus = (box?: DOMRect) => {
        if (!strip || !live() || !anchor) return;
        const next = strip.querySelector<HTMLElement>('[data-running-status-label][aria-hidden="false"] [data-pet-status]');
        if (next !== label) {
          if (label) statusSize.unobserve(label);
          label = next;
          if (label) statusSize.observe(label);
        }
        const value = readStatus(label, box ?? anchor.getBoundingClientRect());
        if (value?.state === status?.state && value?.x === status?.x && value?.y === status?.y) return;
        status = value;
        if (!box) emit('status', { status });
      };
      const statusSize = new ResizeObserver(() => syncStatus());
      const changes = new MutationObserver(() => syncStatus());
      if (strip) {
        statusSize.observe(strip);
        changes.observe(strip, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-hidden', 'data-pet-status'] });
      }
      const layout = () => {
        if (!live() || !anchor) return;
        const box = anchor.getBoundingClientRect(), bounds = boundsArea.getBoundingClientRect();
        const { width, height } = element.getBoundingClientRect();
        const parent = anchor === stack ? box : stack.getBoundingClientRect();
        offset = box.left - parent.left;
        element.style.bottom = 'calc(100% - ' + (box.top - parent.top + overhang) + 'px)';
        maxLeft = Math.max(0, box.width - width);
        minDragLeft = bounds.left - box.left;
        maxDragLeft = Math.max(minDragLeft, bounds.right - box.left - width);
        minLift = Math.min(0, box.top + overhang - bounds.bottom);
        maxLift = Math.max(0, box.top - bounds.top - height + overhang);
        element.style.visibility = box.width < width || box.top - bounds.top < height - overhang ? 'hidden' : '';
        move(moving || press?.dragging ? left : ratio * maxLeft, lift);
        syncStatus(box);
        if (scopeResetPending) publishActivity();
        emit('layout', { width, height, overhang, composerHeight: box.height, maxLeft, minDragLeft, maxDragLeft,
          minLift, maxLift, left, lift, reducedMotion: motion.reduced(), activity, status });
      };
      const land = () => {
        window.clearTimeout(settle);
        requested = undefined;
        moving = false;
        move(left, 0);
        emitCleanup('land', { left });
      };
      const endTyping = () => {
        if (typingTimer === undefined) return;
        window.clearTimeout(typingTimer);
        typingTimer = undefined;
        emitCleanup('typingend');
      };
      const clearPointer = () => {
        cancelAnimationFrame(frame);
        frame = 0;
        pointer = undefined;
      };
      const reset = () => {
        options.onMenu?.(null);
        const previousPress = press;
        press = undefined;
        if (previousPress && hit.hasPointerCapture(previousPress.id)) hit.releasePointerCapture(previousPress.id);
        clearPointer();
        requested = undefined;
        lastTap = undefined;
        endTyping();
        if (previousPress || moving) { emitCleanup('cancel'); land(); }
        if (anchor) emitCleanup('leave');
      };
      const point = (e: MouseEvent) => {
        const box = element.getBoundingClientRect();
        return { x: Math.round(e.clientX - box.left), y: Math.round(e.clientY - box.top), left, lift };
      };
      const drag = (e: PointerEvent) => {
        if (!press || press.id !== e.pointerId) return;
        const dx = e.clientX - press.x, dy = e.clientY - press.y;
        if (!press.dragging && Math.hypot(dx, dy) <= 5) return;
        if (!press.dragging) { press.dragging = true; emit('dragstart', point(e)); }
        move(press.left + dx, press.lift - dy);
        emit('drag', point(e));
      };
      const down = (e: PointerEvent) => {
        if (press || moving || !e.isPrimary || e.button !== 0 || !live()) return;
        requested = undefined;
        pointer = undefined;
        e.preventDefault(); e.stopPropagation();
        hit.setPointerCapture(e.pointerId);
        press = { id: e.pointerId, x: e.clientX, y: e.clientY, left, lift, dragging: false };
        emit('down', point(e));
      };
      const up = (e: PointerEvent) => {
        if (!press || press.id !== e.pointerId) return;
        pointer = undefined;
        drag(e);
        const dragged = press.dragging;
        press = undefined;
        emit('up', point(e));
        if (!dragged) {
          const now = performance.now();
          if (lastTap && lastTap.type === e.pointerType && now - lastTap.at <= 320 &&
              Math.hypot(lastTap.x - e.clientX, lastTap.y - e.clientY) <= 8) {
            lastTap = undefined;
            emit('doubletap', point(e));
          } else {
            lastTap = { at: now, x: e.clientX, y: e.clientY, type: e.pointerType };
            emit('tap', point(e));
          }
          return;
        }
        lastTap = undefined;
        moving = true;
        move(left, lift);
        emit('drop', point(e));
        if (motion.reduced()) land();
        else settle = window.setTimeout(land, 1800);
      };
      const track = (e: PointerEvent) => {
        if (!live() || (press ? press.id !== e.pointerId : e.pointerType === 'touch' || Boolean(e.buttons))) return;
        pointer = e;
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          if (!pointer || !live()) return;
          if (press) drag(pointer);
          else emit('pointer', point(pointer));
        });
      };
      const context = (e: MouseEvent) => {
        e.preventDefault(); e.stopPropagation();
        if (!live() || moving || press) return;
        emit('contextmenu', point(e));
        options.onMenu?.({ x: e.clientX, y: e.clientY });
      };
      const leave = (e: PointerEvent) => {
        if (press) return;
        const next = e.relatedTarget;
        if (next instanceof Node && (boundsArea.contains(next) || hit.contains(next))) return;
        clearPointer();
        emit('leave');
      };
      const size = new ResizeObserver(layout);
      const observeLayout = () => {
        if (!anchor) return;
        boundsArea = anchor.closest<HTMLElement>('[data-pet-bounds]') ?? area;
        boundsArea.addEventListener('pointermove', track, { passive: true, signal });
        boundsArea.addEventListener('pointerleave', leave, { signal });
        size.observe(stack);
        size.observe(area);
        size.observe(anchor);
        size.observe(boundsArea);
        for (const region of boundsArea.querySelectorAll(':scope > [data-pet-layout]')) {
          size.observe(region);
        }
      };
      observeLayout();
      hit.addEventListener('pointermove', e => { if (!boundsArea.contains(hit)) track(e); }, { passive: true, signal });
      hit.addEventListener('pointerenter', e => emit('enter', point(e)), { signal });
      hit.addEventListener('pointerleave', e => {
        if (press) return;
        emit('exit');
        if (!boundsArea.contains(hit)) leave(e);
      }, { signal });
      hit.addEventListener('pointerdown', down, { signal });
      hit.addEventListener('pointerup', up, { signal });
      hit.addEventListener('pointercancel', reset, { signal });
      hit.addEventListener('lostpointercapture', () => { if (press) reset(); }, { signal });
      hit.addEventListener('contextmenu', context, { signal });
      hit.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); }, { signal });
      hit.addEventListener('dblclick', e => e.stopPropagation(), { signal });
      window.addEventListener('blur', reset, { signal });
      connection = {
        anchor(next) {
          if (resolveAnchor(next) === anchor) return;
          reset();
          boundsArea.removeEventListener('pointermove', track);
          boundsArea.removeEventListener('pointerleave', leave);
          size.disconnect();
          anchor = resolveAnchor(next);
          observeLayout();
          layout();
        },
        menu: id => emit('menu', { id }),
        activity: publishActivity,
        switchScope() {
          reset();
          scopeResetPending = true;
          publishActivity();
          syncStatus();
        },
        typing(caret) {
          if (!live() || !anchor) return;
          const box = anchor.getBoundingClientRect();
          emit('typing', { caret: caret === null ? null : Math.round(clamp(caret - box.left, box.width)) });
          window.clearTimeout(typingTimer);
          typingTimer = window.setTimeout(endTyping, 650);
        },
        visibility(next) {
          if (next === visible) return;
          if (!next) {
            reset();
            element.style.visibility = 'hidden';
            hit.style.pointerEvents = 'none';
          }
          visible = next;
          if (visible) layout();
        },
        position(x, y, settled = false) {
          if (!live() || press || !Number.isFinite(x) || !Number.isFinite(y)) return;
          requested = { left: x, lift: y, settled };
          positionFrame ||= requestAnimationFrame(() => {
            positionFrame = 0;
            if (!requested || !live() || press) return;
            move(requested.left, moving && !motion.reduced() ? requested.lift : 0);
            if (moving && requested.settled) land();
          });
        },
      };
      layout();
      return () => {
        abort.abort(); reset(); connection = undefined;
        changes.disconnect(); statusSize.disconnect();
        cancelAnimationFrame(positionFrame);
        size.disconnect(); shown.dispose(); motion.dispose();
        hit.style.pointerEvents = 'none';
      };
    },
  };
}

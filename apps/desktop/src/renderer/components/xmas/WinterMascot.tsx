import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Cat } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { useLimitedAppearanceMascot, useLimitedAppearancePreference } from '@/hooks/useLimitedAppearancePreference';
import { WinterCatArt } from './WinterCatArt';
import { PluginMascotPopover, useMascotContributions } from '@/cindy-brain/PluginMascotPopover';
import { watchWinterPerch } from './watchWinterPerch';
import { winterCatCarry } from './winterCatCarry';
import { winterLure } from './winterLure';
import { winterCatPet } from './winterCatPet';
import { winterCatBlink } from './winterCatBlink';
import { winterReducedMotion } from './winterReducedMotion';
import { watchFocusedWinterWindow } from './winterWindowShown';
import { snowPuff } from './winterSnowPuff';
import type { WinterTyping } from './winterTyping';

const TRANSIENT_PULSES = ['task-start', 'task-done', 'typing', 'snow-catch', 'wake-stretch', 'listening', 'yawn'] as const;

function captureWinterPointer(target: Element | null, pointerId: number): void {
  try {
    target?.setPointerCapture(pointerId);
  } catch {
    return undefined;
  }
}

function watchDailyCat(el: HTMLElement, waitingLabel: string, toggle: () => void) {
  const perch = watchWinterPerch(el, waitingLabel, () => {});
  const controller = new AbortController();
  const { signal } = controller;
  let press: { id: number; x: number; y: number; left: number; dragged: boolean } | null = null;
  const cancel = () => {
    press = null;
    el.style.removeProperty('translate');
  };
  el.addEventListener('pointerdown', e => {
    if (press || e.button !== 0 || !e.isPrimary) return;
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, left: el.getBoundingClientRect().left, dragged: false };
    captureWinterPointer(el, e.pointerId);
  }, { signal });
  const move = (e: PointerEvent) => {
    if (!press || e.pointerId !== press.id) return;
    const dx = e.clientX - press.x, dy = e.clientY - press.y;
    if (!press.dragged && Math.hypot(dx, dy) <= 5) return;
    press.dragged = true;
    el.style.translate = `${dx}px ${dy}px`;
  };
  el.addEventListener('pointermove', move, { signal });
  el.addEventListener('pointerup', e => {
    if (!press || e.pointerId !== press.id) return;
    move(e);
    const { dragged, left, x } = press;
    cancel();
    if (dragged) perch.land(left + e.clientX - x);
    else toggle();
  }, { signal });
  const cancelPointer = (e: PointerEvent) => { if (press?.id === e.pointerId) cancel(); };
  el.addEventListener('pointercancel', cancelPointer, { signal });
  el.addEventListener('lostpointercapture', cancelPointer, { signal });
  window.addEventListener('blur', cancel, { signal });
  return () => { controller.abort(); cancel(); perch.dispose(); };
}

export function WinterMascot({ busy, typing = null, seasonal = true }: {
  busy: boolean; typing?: WinterTyping | null; seasonal?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const candidates = useMascotContributions();
  const hasChat = candidates.length > 0;
  const chatAvailable = useRef(hasChat);
  chatAvailable.current = hasChat;
  useEffect(() => { if (!hasChat) setChatOpen(false); }, [hasChat]);
  const { setPreference } = useLimitedAppearancePreference();
  const { setShown } = useLimitedAppearanceMascot();
  const { t } = useTranslation();
  const waitingLabel = t('ccAgent.agentStatus.waitingRemoteResponse');
  const workingLabel = t('ccAgent.agentStatus.working');
  const busyRef = useRef(busy);
  const wakeRef = useRef<() => void>(() => {});
  const busyReactionRef = useRef<(next: boolean) => void>(() => {});
  useEffect(() => {
    const previous = busyRef.current;
    busyRef.current = busy;
    wakeRef.current();
    if (previous !== busy) busyReactionRef.current(busy);
  }, [busy]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!seasonal) return watchDailyCat(el, waitingLabel, () => {
      if (chatAvailable.current) setChatOpen(open => !open);
    });
    let layers = Array.from(el.querySelectorAll<SVGElement>('[data-depth]'));
    let pupils = Array.from(el.querySelectorAll<SVGEllipseElement>('.winter-pupil'));
    const reduced = winterReducedMotion(window);
    const view = watchFocusedWinterWindow(() => onVisibility());
    const hidden = () => !view.shown();
    el.toggleAttribute('data-motion-paused', hidden());
    const stopBlink = winterCatBlink(el, reduced);
    const pet = winterCatPet(el);
    function pose(t: number, x: number, y: number) {
      if (el && (!pupils[0]?.isConnected || !layers[0]?.isConnected)) {
        layers = Array.from(el.querySelectorAll<SVGElement>('[data-depth]'));
        pupils = Array.from(el.querySelectorAll<SVGEllipseElement>('.winter-pupil'));
      }
      for (const layer of layers) {
        const side = Number(layer.dataset.side) || 0;
        layer.style.setProperty('--offset', `${Number(layer.dataset.depth) * t - side * 2 * t * t}px`);
        layer.style.setProperty('--width', String(1 - Math.max(0, side * t) * .26));
      }
      const n = Math.max(1, Math.hypot(x, y));
      for (const pupil of pupils) {
        pupil.setAttribute('cx', String(1.65 * x / n));
        pupil.setAttribute('cy', String(.92 * y / n));
      }
    }
    type Point = { x: number; y: number };
    let thought: Point | null = null, toy: Point | null = null, pointer: Point | null = null;
    const aim = (b?: DOMRect) => {
      const point = thought ?? toy ?? (reduced.matches ? null : pointer);
      if (!point) { pose(0, 0, 0); return; }
      b ??= el.getBoundingClientRect();
      const dx = point.x - b.left - b.width / 2, dy = point.y - b.top - b.height * .52;
      const nearToy = !thought && Math.abs(dx) <= 66 && dy >= -81 && dy <= 0;
      pose(Math.tanh(dx / (nearToy ? 57 : 110)), Math.tanh(dx / (nearToy ? 25 : 60)), Math.tanh(dy / (nearToy ? 30 : 85)));
    };
    const composer = el.parentElement;
    const headSnow = el.querySelector<SVGElement>('.winter-head .winter-cat-snow');
    const backSnow = el.querySelector<SVGElement>('.winter-back-snow');
    const powder = el.querySelector<HTMLElement>('.winter-powder-air');
    const perchArt = el.querySelector<SVGElement>('.winter-cat-perched');
    let statusVisible = false;
    const transientTimers = new Map<string, number>();
    const pulse = (name: string, duration: number) => {
      const previous = transientTimers.get(name);
      if (previous !== undefined) window.clearTimeout(previous);
      el.setAttribute(`data-${name}`, '');
      transientTimers.set(name, window.setTimeout(() => {
        el.removeAttribute(`data-${name}`);
        transientTimers.delete(name);
      }, duration));
    };
    const clearPulses = () => {
      for (const timer of transientTimers.values()) window.clearTimeout(timer);
      transientTimers.clear();
      for (const name of TRANSIENT_PULSES) {
        el.removeAttribute('data-' + name);
      }
    };
    let snowTimer: number | undefined, listenTimer: number | undefined, typingTimer: number | undefined;
    let napTimer: number | undefined;
    const cancelNap = () => {
      window.clearTimeout(napTimer); napTimer = undefined;
      delete el.dataset.bored;
    };
    const scheduleNap = () => {
      if (hidden() || busyRef.current || statusVisible || napTimer !== undefined || el.matches('[data-napping], [data-carry]')) return;
      napTimer = window.setTimeout(() => {
        napTimer = undefined;
        if (hidden() || busyRef.current || statusVisible || el.matches('[data-napping], [data-carry]')) return;
        delete el.dataset.brushed;
        el.toggleAttribute('data-bored', true);
        napTimer = window.setTimeout(() => {
          napTimer = undefined;
          if (hidden() || busyRef.current || statusVisible || el.matches('[data-napping], [data-carry]')) {
            delete el.dataset.bored;
            return;
          }
          delete el.dataset.bored;
          pulse('yawn', 860);
          el.toggleAttribute('data-napping', true);
        }, 7_200);
      }, 4_800);
    };
    const shakeSnow = () => {
      if (reduced.matches || hidden() || el.hasAttribute('data-no-room') || !headSnow || !powder) return;
      if (Number(getComputedStyle(headSnow).opacity) <= .5) return;
      const shake = [0, -4, 3, -2, 1, 0].map(angle => ({ '--winter-pose': 'rotate(' + angle + 'deg)' }));
      if (perchArt && typeof perchArt.animate === 'function') perchArt.animate(shake, { duration: 340, easing: 'ease-in-out' });
      snowPuff(powder, .4, 14, 1, 'lift');
      if (backSnow && Number(getComputedStyle(backSnow).opacity) > .5) snowPuff(powder, .8, 23, 1, 'lift');
    };
    const wake = () => {
      const wasNapping = el.hasAttribute('data-napping');
      if (wasNapping) shakeSnow();
      cancelNap(); el.removeAttribute('data-napping'); scheduleNap();
      if (wasNapping) pulse('wake-stretch', 1_120);
    };
    const scheduleSnowCatch = () => {
      window.clearTimeout(snowTimer);
      snowTimer = undefined;
      if (reduced.matches || hidden()) return;
      snowTimer = window.setTimeout(() => {
        snowTimer = undefined;
        if (!reduced.matches && !hidden() && !el.hasAttribute('data-no-room') && !el.matches('[data-carry], [data-napping]')) {
          pulse('snow-catch', 920);
        }
        scheduleSnowCatch();
      }, 8_000 + Math.random() * 5_000);
    };
    const reactToTyping = () => {
      if (hidden() || reduced.matches || el.hasAttribute('data-no-room')) return;
      wake();
      const caret = typing?.caretLeft();
      const previousPointer = pointer;
      if (caret != null && composer) {
        const box = composer.getBoundingClientRect();
        const targetY = box.top + box.height * .25;
        pointer = { x: caret, y: targetY };
        aim();
        window.clearTimeout(typingTimer);
        typingTimer = window.setTimeout(() => {
          if (pointer?.x === caret && pointer?.y === targetY) {
            pointer = previousPointer;
            aim();
          }
          typingTimer = undefined;
        }, 720);
      }
      pulse('typing', 620);
    };
    let playTimer: number | undefined, earTimer: number | undefined;
    let moveFrame = 0, lastMove: PointerEvent | null = null;
    let nextLeft = true, nextGreeting = 0;
    const greetings = ['playful', 'cheek', 'sniff', 'knead'] as const;
    let press: { id:number; x:number; y:number; ear:'left'|'right'|null } | null = null;
    const stopEar = () => { window.clearTimeout(earTimer); delete el.dataset.petted; };
    const stopPlay = () => { window.clearTimeout(playTimer); delete el.dataset.play; delete el.dataset.feather; toy = null; };
    const swat = (x:number, high:number, clicked = false) => {
      if ((!clicked && (thought || el.dataset.greeting)) || reduced.matches || el.hasAttribute('data-no-room') || el.dataset.play) return;
      wake(); stopEar();
      if (clicked) {
        const b = el.getBoundingClientRect();
        toy = {x: b.left + b.width * (x < 0 ? .08 : .92), y: b.top + b.height * .46};
        el.dataset.feather = x < 0 ? 'left' : 'right'; aim();
      }
      el.style.setProperty('--lure-side', `${(x * 5).toFixed(2)}px`);
      el.style.setProperty('--lure-rise', `${(-15 - high * 7).toFixed(2)}px`);
      el.dataset.play = x < 0 ? 'left' : 'right';
      playTimer = window.setTimeout(() => { stopPlay(); aim(); }, clicked ? 1050 : 900);
    };
    const lure = winterLure(swat);
    wakeRef.current = wake;
    busyReactionRef.current = next => {
      clearPulses();
      wake();
      if (next) {
        stopPlay();
        pulse('task-start', 1_020);
      } else {
        pulse('task-done', 1_260);
        if (!el.hasAttribute('data-carry')) pulse('wake-stretch', 1_120);
      }
    };
    const unlistenTyping = typing?.listen(reactToTyping);
    scheduleSnowCatch();
    wake();
    const perch = watchWinterPerch(el, waitingLabel, (point, showingStatus, labelText) => {
      statusVisible = showingStatus;
      if ((point && !thought) || el.hasAttribute('data-no-room')) { lure.reset(); stopPlay(); }
      el.toggleAttribute('data-paw-at-status', showingStatus && labelText === workingLabel && !el.hasAttribute('data-no-room'));
      if (showingStatus) wake(); else scheduleNap();
      const wasThinking = !!thought;
      thought = point;
      el.toggleAttribute('data-thinking', !!point);
      if (point || wasThinking) aim();
    });
    let tapTimer: number | undefined, smileTimer: number | undefined;
    let lastTap: {x:number; y:number; kind:string; single:()=>void} | null = null;
    const clearTap = () => { window.clearTimeout(tapTimer); lastTap = null; };
    const root = document.documentElement;
    const carry = winterCatCarry(el, {
      land: clientLeft => perch.land(clientLeft),
      reduced: () => reduced.matches,
      onLift: () => perch.carry(true),
      onSettle: () => { perch.carry(false); root.removeAttribute('data-winter-dragging'); wake(); aim(); },
      look: pose,
    });
    const lift = (id: number, fromX: number, fromY: number, e: PointerEvent) => {
      clearTap(); pet.stop(); lure.reset(); stopPlay(); stopEar(); wake(); cancelNap();
      delete el.dataset.brushed; delete el.dataset.greeting;
      root.toggleAttribute('data-winter-dragging', true);
      captureWinterPointer(el.querySelector('svg'), id);
      carry.grab(fromX, fromY, e.clientX, e.clientY);
    };
    const drop = () => {
      if (!carry.held()) return;
      root.removeAttribute('data-winter-dragging');
      carry.release();
    };
    const reset = () => { drop(); clearTap(); window.clearTimeout(smileTimer); window.clearTimeout(listenTimer); window.clearTimeout(typingTimer); pet.stop(); press = null; lure.reset(); stopPlay(); stopEar(); delete el.dataset.brushed; delete el.dataset.listen; el.removeAttribute('data-listening'); lastMove = pointer = null; aim(); };
    function earAt(e: PointerEvent): 'left'|'right'|null {
      for (const side of ['left','right'] as const) {
        const path = el?.querySelector<SVGPathElement>(`.ear-${side}`), matrix = path?.getScreenCTM();
        if (!matrix || !path) continue;
        const inverse = matrix.inverse();
        for (const [dx,dy] of [[0,0],[1.4,0],[-1.4,0],[0,1.4],[0,-1.4]]) {
          if (path.isPointInFill(new DOMPoint(e.clientX+dx,e.clientY+dy).matrixTransform(inverse))) return side;
        }
      }
      return null;
    }
    const guarded = (e:PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const interactive = target?.closest('input,textarea,select,[contenteditable="true"],button,a,[role="button"],[role="dialog"]');
      if (interactive && interactive !== el) return true;
      const text = target?.closest('[data-running-status-label]')?.querySelector('span.truncate');
      if (!text) return false;
      const range = document.createRange(); range.selectNodeContents(text);
      return e.clientX <= Math.min(text.getBoundingClientRect().right, range.getBoundingClientRect().right);
    };
    const release = (e:PointerEvent) => {
      if (carry.held()) {
        drop();
        const swallow = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
        document.addEventListener('click', swallow, { capture: true, once: true });
        window.setTimeout(() => document.removeEventListener('click', swallow, true), 0);
        return;
      }
      if (!press || e.pointerId !== press.id) return;
      const hit = press; press = null;
      if (!el || hidden() || guarded(e) || el.hasAttribute('data-no-room') || Math.hypot(e.clientX-hit.x,e.clientY-hit.y)>5) return;
      wake();
      const {clientX: x, clientY: y, pointerType: kind} = e;
      if (lastTap && lastTap.kind === kind && Math.hypot(x-lastTap.x,y-lastTap.y) <= 8) {
        clearTap(); stopPlay(); stopEar(); lure.reset();
        pointer = {x, y}; aim();
        if (reduced.matches) {
          el.dataset.greeting = 'delighted';
          window.clearTimeout(smileTimer);
          smileTimer = window.setTimeout(() => { delete el.dataset.greeting; }, 1100);
        } else pet.play(nextLeft ? -1 : 1, 'delighted');
        return;
      }
      const pending = lastTap; clearTap(); pending?.single();
      const single = () => {
        if (chatAvailable.current) setChatOpen(open => !open);
        if (reduced.matches || hidden() || el.hasAttribute('data-no-room')) return;
        if (hit.ear) {
          if (!el.dataset.feather) stopPlay();
          stopEar(); el.dataset.petted = hit.ear;
          pointer = {x:e.clientX,y:e.clientY}; aim();
          pet.play(hit.ear === 'left' ? -1 : 1, 'nuzzle');
          earTimer = window.setTimeout(stopEar, 680);
        } else {
          const b = el.getBoundingClientRect(), x = (e.clientX-b.left)/b.width;
          const left = x < .4 || (x <= .6 && nextLeft); nextLeft = !left;
          const greeting = greetings[nextGreeting];
          nextGreeting = (nextGreeting + 1) % greetings.length;
          stopEar(); if (!el.dataset.feather) stopPlay();
          pointer = { x: e.clientX, y: e.clientY }; aim();
          if (greeting === 'playful') swat(left ? -.85 : .85, .65, true);
          pet.play(left ? -1 : 1, greeting);
        }
      };
      lastTap = {x, y, kind, single};
      tapTimer = window.setTimeout(() => { clearTap(); single(); }, 320);
    };
    const cancelPress = () => { press = null; drop(); };
    const holdSelection = (e: Event) => { if (press || carry.held()) e.preventDefault(); };
    const follow = (e: PointerEvent) => {
      if (carry.held() || el.hasAttribute('data-no-room')) return;
      const b = el.getBoundingClientRect();
      if (!b.width) return;
      const x = (e.clientX - b.left) / b.width, y = (e.clientY - b.top) / b.height;
      const inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
      const nearby = x >= -.7 && x <= 1.7 && y >= -.7 && y <= 1.5;
      if (e.type === 'pointerdown') {
        if (e.button !== 0 || !e.isPrimary || !inside || guarded(e) || hidden()) return;
        press = { id:e.pointerId, x:e.clientX, y:e.clientY, ear:earAt(e) };
        lure.reset(); wake(); return;
      }
      if (press && e.pointerId === press.id && Math.hypot(e.clientX-press.x,e.clientY-press.y)>5) {
        const { id, x: fromX, y: fromY } = press; press = null;
        lift(id, fromX, fromY, e); return;
      }
      if (carry.busy()) return;
      if (inside) wake();
      const canPlay = !thought && !reduced.matches && e.type === 'pointermove' && e.pointerType === 'mouse' && !e.buttons && !hidden() &&
        !guarded(e);
      if (canPlay) {
        if (lure.move(e.clientX - b.left - b.width / 2, e.clientY - b.top, performance.now())) wake();
      } else lure.reset();
      window.clearTimeout(listenTimer);
      if (nearby && !thought && !reduced.matches && e.pointerType === 'mouse' && !e.buttons && !guarded(e)) {
        el.dataset.listen = e.clientX < b.left + b.width / 2 ? 'left' : 'right';
        listenTimer = window.setTimeout(() => {
          if (!hidden() && !el.hasAttribute('data-napping')) pulse('listening', 760);
        }, 260);
      } else {
        delete el.dataset.listen;
        el.removeAttribute('data-listening');
      }
      if (el.hasAttribute('data-napping') || reduced.matches || e.pointerType === 'touch') return;
      const ear = y > 0 && y < .39 ? (x > .08 && x < .37 ? 'left' : x > .66 && x < .94 ? 'right' : '') : '';
      if (ear) el.dataset.brushed = ear; else delete el.dataset.brushed;
      pointer = { x: e.clientX, y: e.clientY };
      if (!thought) aim(b);
    };
    const queueFollow = (e: PointerEvent) => {
      if (el.hasAttribute('data-no-room') || hidden()) return;
      if (carry.held()) { carry.point(e.clientX, e.clientY); return; }
      if (reduced.matches && !press) return;
      lastMove = e;
      moveFrame ||= requestAnimationFrame(() => { moveFrame = 0; if (lastMove) follow(lastMove); });
    };
    composer?.addEventListener('input', wake, true);
    document.addEventListener('pointerup', release, { passive: true });
    document.addEventListener('pointercancel', cancelPress);
    document.addEventListener('pointerdown', follow, { passive: true });
    document.addEventListener('selectstart', holdSelection);
    document.addEventListener('dragstart', holdSelection);
    document.addEventListener('pointermove', queueFollow, { passive: true });
    document.documentElement.addEventListener('pointerleave', reset);
    const onVisibility = () => {
      el.toggleAttribute('data-motion-paused', hidden());
      reset();
      cancelNap();
      if (!hidden()) scheduleNap();
      scheduleSnowCatch();
    };
    const onReducedChange = () => { reset(); scheduleSnowCatch(); };
    reduced.addEventListener('change', onReducedChange);
    return () => {
      wakeRef.current = () => {};
      busyReactionRef.current = () => {};
      unlistenTyping?.();
      window.clearTimeout(snowTimer); window.clearTimeout(listenTimer); window.clearTimeout(typingTimer); clearPulses();
      carry.stop(); root.removeAttribute('data-winter-dragging'); perch.dispose(); clearTap(); window.clearTimeout(smileTimer); cancelNap(); stopPlay(); stopEar(); pet.stop();
      document.removeEventListener('pointerup', release);
      document.removeEventListener('pointercancel', cancelPress);
      view.dispose();
      stopBlink();
      composer?.removeEventListener('input', wake, true);
      document.removeEventListener('pointerdown', follow);
      document.removeEventListener('selectstart', holdSelection);
      document.removeEventListener('dragstart', holdSelection);
      cancelAnimationFrame(moveFrame); document.removeEventListener('pointermove', queueFollow); document.documentElement.removeEventListener('pointerleave', reset);
      reduced.removeEventListener('change', onReducedChange);
    };
  }, [seasonal, typing, waitingLabel, workingLabel]);
  const onContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setMenu({ x: event.clientX, y: event.clientY });
  };
  const closeMenu = () => setMenu(null);

  return (
    <>
      <span
        key={seasonal ? 'holiday' : 'daily'}
        ref={ref}
        className="winter-mascot"
        data-context-menu={menu ? '' : undefined}
        aria-hidden={hasChat ? undefined : true}
        role={hasChat ? 'button' : undefined}
        tabIndex={hasChat ? 0 : undefined}
        aria-label={hasChat ? t('settings.appearance.limitedAppearance.catChat.title') : undefined}
        aria-expanded={hasChat ? chatOpen : undefined}
        aria-haspopup={hasChat ? 'dialog' : undefined}
        onClick={event => { if (hasChat && event.detail === 0) setChatOpen(open => !open); }}
        onKeyDown={event => {
          if (!hasChat || event.repeat || event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setChatOpen(open => !open); }
          if (event.key === 'Escape') setChatOpen(false);
        }}
        onContextMenu={onContextMenu}
      >
        {seasonal ? <><WinterCatArt /><span className="winter-powder-air" /></> : (
          <span className="pointer-events-auto mx-auto mt-1 grid size-8 cursor-grab touch-none select-none place-items-center rounded-full border border-border bg-background text-muted-foreground hover:text-foreground active:cursor-grabbing">
            <Cat aria-hidden size={19} />
          </span>
        )}
      </span>
      {hasChat && <PluginMascotPopover anchor={ref} candidates={candidates} open={chatOpen} onOpenChange={setChatOpen} />}
      <DropdownMenu open={menu !== null} onOpenChange={(open) => { if (!open) closeMenu(); }}>
        <DropdownMenuFixedAnchor x={menu?.x ?? 0} y={menu?.y ?? 0} />
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          onClick={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <DropdownMenuItem onSelect={() => { closeMenu(); setShown(false); }}>
            {t('settings.appearance.limitedAppearance.menu.hideMascot')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { closeMenu(); if (hasChat) setShown(false); setPreference('off'); }}>
            {t('settings.appearance.limitedAppearance.menu.closeAll')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => {
            closeMenu();
            if (!isSidebarWindow()) {
              window.location.hash = '#/settings?tab=appearance';
              return;
            }
            const openSettings = window.electronAPI.openSettingsNavigation;
            if (openSettings) void openSettings('appearance').catch(() => undefined);
          }}>
            {t('settings.appearance.limitedAppearance.menu.openSettings')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

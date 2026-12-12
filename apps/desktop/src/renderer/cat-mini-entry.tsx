import { t } from 'i18next';
import { miniSendErrorText, formatMiniUnreadSummary } from './cat-mini-text';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SquarePen, AudioLines, ArrowUp, Plus, ListTodo, Square, X, Undo2 } from 'lucide-react';
import {
  MINI_EDGE,
  MINI_THEME_TOKENS,
  MINI_LAYOUT,
  miniTodos,
  type MiniBridge,
  type MiniFlight,
  type MiniOffset,
  type MiniTask,
  type MiniView,
} from '../shared/catMini';
import { CindyCatSdfPet, type CindyCatDrive } from './features/cc-agent/CindyCatSdfPet';
import {
  gazeFromScreenOffset,
  listenDirection,
  listenDirectionFromScreenOffset,
} from './features/cc-agent/catPose3d';
import { beginVoiceNote } from './cat-mini-voice';
import {
  REST_Y,
  Spring,
  TODO_ROW,
  TODO_UNREAD_ROW,
  islandTarget,
  settleAll,
  type IslandShape,
  type IslandMode,
} from './cat-mini-motion';
import './themes/colors';
import { colorRegistry } from './themes/color-registry';
import './styles/globals.css';
import './cat-mini.css';

const api = (window as Window & { catMini?: MiniBridge }).catMini!;
type Mode = 'rest' | 'write' | 'record' | 'todos' | 'home';
type Recipient = { owner: number; id: string; name: string };
const W = MINI_LAYOUT.width;
const H = MINI_LAYOUT.height;
const PET = MINI_LAYOUT.petSize;
const PET_Y = MINI_LAYOUT.petY;
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
type Rect = { x: number; y: number; width: number; height: number };
const FULL: Rect[] = [{ x: 0, y: 0, width: W, height: H }];
const PET_OVERSCAN = 2.0;
const GAZE_NEAR = 260;

let measureCtx: CanvasRenderingContext2D | null | undefined;
function caretPoint(el: HTMLInputElement) {
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  measureCtx ??= document.createElement('canvas').getContext('2d');
  let w = 0;
  if (measureCtx) {
    measureCtx.font = cs.font;
    w =
      measureCtx.measureText(el.value.slice(0, el.selectionStart ?? el.value.length)).width -
      el.scrollLeft;
  }
  return {
    x: r.left + padL + clamp(w, 0, Math.max(0, r.width - padL - padR)),
    y: r.top + r.height / 2,
  };
}

function Mini() {
  const [view, setView] = useState<MiniView>({ owner: -1, available: false, tasks: [] });
  const [mode, setMode] = useState<Mode>('rest');
  const [draft, setDraft] = useState('');
  const [target, setTarget] = useState<Recipient | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [choosing, choose] = useState(false);
  const [tab, setTab] = useState<'running' | 'unread'>('running');
  const [keyboardTools, setKeyboardTools] = useState(false);
  const [retry, setRetry] = useState<ArrayBuffer | null>(null);
  const [hover, setHover] = useState(false);
  const [flying, setFlying] = useState(true);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const enter = () => {
    clearTimeout(hoverTimer.current);
    setHover(true);
  };
  const leave = () => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHover(false), 220);
  };
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const input = useRef<HTMLInputElement>(null);
  const composerPress = useRef(-Infinity);
  const drive = useRef<CindyCatDrive>({ gaze: null, listen: null });
  const mainListenOffsetRef = useRef<MiniOffset | null>(null);
  const applyMainListenRef = useRef<() => void>(() => {});
  const dragGuardRef = useRef(false);
  const settleAfterDrag = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(settleAfterDrag.current), []);
  const audio = useRef<Awaited<ReturnType<typeof beginVoiceNote>> | null>(null);
  const clock = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const generation = useRef(0);
  const sending = useRef(false);
  const stamp = useRef(-1);
  const ready = useRef(false);
  const mainRef = useRef<HTMLElement>(null);
  const islandRef = useRef<HTMLDivElement>(null);
  const petRef = useRef<HTMLDivElement>(null);
  const gooRef = useRef<SVGGElement>(null);
  const petX = view.petX ?? W / 2;
  const petXRef = useRef(petX);
  petXRef.current = petX;

  const shapeKey = useRef('');
  const setShape = (rects: Rect[]) => {
    const key = JSON.stringify(rects);
    if (key === shapeKey.current) return Promise.resolve();
    shapeKey.current = key;
    return api.shape(rects).catch(() => {});
  };
  const tight = useRef(false);
  const openShape = () => {
    if (!tight.current) return Promise.resolve();
    tight.current = false;
    return Promise.race([setShape(FULL), new Promise((r) => setTimeout(r, 48))]);
  };

  const springs = useRef({
    w: new Spring(22, 420, 0.74),
    h: new Spring(6, 520, 0.8),
    r: new Spring(3, 520, 0.9),
    y: new Spring(REST_Y, 380, 0.78),
    o: new Spring(0, 300, 1),
  });
  const islandMode = useRef<IslandMode>('rest');
  const frame = useRef(0);
  const settledRef = useRef<() => void>(() => {});
  const paint = () => {
    const el = islandRef.current;
    const s = springs.current;
    if (!el) return;
    const w = Math.max(4, s.w.x);
    const h = Math.max(4, s.h.x);
    const r = clamp(s.r.x, 2, Math.min(w, h) / 2);
    const left = clamp(petXRef.current - w / 2, MINI_EDGE, W - w - MINI_EDGE);
    el.style.width = w + 'px';
    el.style.height = h + 'px';
    el.style.borderRadius = r + 'px';
    el.style.transform = `translate3d(${left}px, ${s.y.x}px, 0)`;
    el.style.opacity = String(clamp(s.o.x, 0, 1));
    mainRef.current?.style.setProperty('--island-bottom', s.y.x + h + 'px');
  };
  const tick = useRef<(now: number) => void>(() => {});
  tick.current = (now: number) => {
    const s = springs.current;
    const done = settleAll([s.w, s.h, s.r, s.y, s.o], now);
    paint();
    if (done) {
      frame.current = 0;
      settledRef.current();
      return;
    }
    frame.current = requestAnimationFrame((t) => tick.current(t));
  };
  const kick = () => {
    if (frame.current) return;
    for (const spring of Object.values(springs.current)) spring.resume(performance.now());
    frame.current = requestAnimationFrame((t) => tick.current(t));
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  function release() {
    generation.current++;
    clearTimeout(clock.current);
    audio.current?.cancel();
    audio.current = null;
    if (stamp.current >= 0) void api.listening(stamp.current, null).catch(() => {});
  }
  function reset() {
    release();
    setMode('rest');
    setNotice('');
    setRetry(null);
    setTarget(null);
    setDraft('');
    setKeyboardTools(false);
    choose(false);
  }

  const flightRun = useRef<{ id: number; raf: number } | null>(null);
  const runFlight = useRef<(f: MiniFlight) => void>(() => {});
  runFlight.current = (f: MiniFlight) => {
    if (flightRun.current) cancelAnimationFrame(flightRun.current.raf);
    const pet = petRef.current;
    const goo = gooRef.current;
    setFlying(true);
    setHover(false);
    setKeyboardTools(false);
    if (f.direction === 'home') {
      setMode((m) => (m === 'record' ? m : 'rest'));
      choose(false);
    }
    const run = { id: f.id, raf: 0 };
    flightRun.current = run;
    const finish = () => {
      if (flightRun.current !== run) return;
      flightRun.current = null;
      if (goo) goo.style.opacity = '0';
      if (f.direction === 'out') {
        if (pet) {
          pet.style.transform = '';
          pet.style.opacity = '';
          pet.style.filter = '';
        }
        setFlying(false);
      }
      void api.landed(f.id).catch(() => {});
    };
    if (reducedMotion() || (!f.from && !f.to)) {
      if (f.to) api.fly(f.id, f.to.x, f.to.y);
      if (pet && f.direction === 'home') pet.style.opacity = f.to ? '1' : '0';
      finish();
      return;
    }
    const circles = goo ? [...goo.querySelectorAll('circle')] : [];
    const R = PET * 0.33;
    const setPet = (scale: number, sx: number, angle: number, opacity = 1, blur = 0) => {
      if (!pet) return;
      pet.style.transform = `rotate(${angle}rad) scale(${sx}, ${1 / sx}) rotate(${-angle}rad) scale(${scale})`;
      pet.style.opacity = String(opacity);
      pet.style.filter = blur > 0.05 ? `blur(${blur}px)` : '';
    };
    const tail = (
      hist: { x: number; y: number }[],
      p: { x: number; y: number },
      scale: number,
      body: number,
    ) => {
      if (!goo) return;
      goo.style.opacity = '1';
      circles.forEach((c, i) => {
        if (i === 0) {
          c.setAttribute('cx', String(petXRef.current));
          c.setAttribute('cy', String(PET_Y + 4 * scale));
          c.setAttribute('r', String(R * scale * body));
          return;
        }
        const h = hist[Math.min(hist.length - 1, i * 2)] ?? p;
        let dx = h.x - p.x,
          dy = h.y - p.y;
        const len = Math.hypot(dx, dy);
        const max = i * 9 * scale + 2;
        if (len > max) {
          dx = (dx / len) * max;
          dy = (dy / len) * max;
        }
        c.setAttribute('cx', String(petXRef.current + dx));
        c.setAttribute('cy', String(PET_Y + dy));
        c.setAttribute('r', String(R * scale * body * Math.max(0, 0.78 - i * 0.13)));
      });
    };
    if (f.from && f.to) {
      const from = f.from,
        to = f.to;
      const dist = Math.hypot(to.x - from.x, to.y - from.y);
      const lift = Math.min(170, dist * 0.24);
      const ctrl = { x: (from.x + to.x) / 2, y: Math.min(from.y, to.y) - lift };
      const s0 = from.size / PET,
        s1 = to.size / PET;
      const u = new Spring(0, dist > 600 ? 64 : 92, 0.8);
      u.set(1);
      u.resume(performance.now());
      const hist: { x: number; y: number }[] = [];
      let prev: { x: number; y: number } = { x: from.x, y: from.y };
      let prevT = performance.now();
      let speed = 0;
      let angle = 0;
      setPet(s0, 1, 0);
      const step = (now: number) => {
        if (flightRun.current !== run) return;
        const done = u.step(now, 0.0015, 0.004);
        const t = u.x;
        const a = 1 - t;
        const p = {
          x: a * a * from.x + 2 * a * t * ctrl.x + t * t * to.x,
          y: a * a * from.y + 2 * a * t * ctrl.y + t * t * to.y,
        };
        if (done) Object.assign(p, { x: to.x, y: to.y });
        const dt = Math.max(1, now - prevT);
        const v = Math.hypot(p.x - prev.x, p.y - prev.y) / dt;
        speed += (v - speed) * 0.35;
        if (v > 0.02) angle = Math.atan2(p.y - prev.y, p.x - prev.x);
        prev = p;
        prevT = now;
        hist.unshift(p);
        if (hist.length > 12) hist.pop();
        const scale = s0 + (s1 - s0) * clamp(t, 0, 1);
        const stretch = done ? 1 : 1 + Math.min(0.32, speed * 0.16);
        api.fly(f.id, p.x, p.y);
        setPet(scale, stretch, angle);
        tail(hist, p, scale, done ? 0 : clamp(speed * 1.6, 0, 1));
        if (done) finish();
        else run.raf = requestAnimationFrame(step);
      };
      run.raf = requestAnimationFrame(step);
      return;
    }
    const at = (f.to ?? f.from)!;
    const appear = f.direction === 'out';
    const u = new Spring(0, appear ? 150 : 170, appear ? 0.58 : 1);
    u.set(1);
    u.resume(performance.now());
    api.fly(f.id, at.x, at.y);
    const step = (now: number) => {
      if (flightRun.current !== run) return;
      const done = u.step(now, 0.002, 0.006);
      const k = clamp(u.x, 0, 1.2);
      if (appear) {
        setPet(
          Math.max(0.05, 0.12 + 0.88 * u.x),
          1 + 0.12 * (1 - clamp(k, 0, 1)),
          Math.PI / 2,
          clamp(k * 3, 0, 1),
          (1 - clamp(k, 0, 1)) * 5,
        );
        tail([], at, Math.max(0.1, u.x), clamp(1 - k, 0, 1));
      } else {
        api.fly(f.id, at.x, at.y - 12 * k);
        setPet(Math.max(0.05, 1 - 0.85 * k), 1, 0, clamp(1 - k, 0, 1), k * 5);
      }
      if (done) finish();
      else run.raf = requestAnimationFrame(step);
    };
    run.raf = requestAnimationFrame(step);
  };

  useEffect(() => {
    let live = true,
      pushed = false;
    const receive = (next: MiniView) => {
      if (!live) return;
      if (stamp.current !== next.owner || !next.available) reset();
      stamp.current = next.owner;
      if (next.listenOffset !== undefined) {
        mainListenOffsetRef.current = next.listenOffset ?? null;
        applyMainListenRef.current();
      }
      const scheme = next.dark ? 'dark' : 'light';
      document.documentElement.classList.toggle('dark', next.dark === true);
      document.documentElement.style.colorScheme = scheme;
      for (const token of MINI_THEME_TOKENS) {
        const value = next.theme?.[token] || colorRegistry.resolveDefault(token, scheme);
        if (value) document.documentElement.style.setProperty('--' + token, value);
        else document.documentElement.style.removeProperty('--' + token);
      }
      setView(next);
    };
    const off = api.subscribe((next) => {
      pushed = true;
      receive(next);
    });
    const offFlight = api.onFlight((f) => runFlight.current(f));
    const offListen = api.onListenOffset?.((offset) => {
      mainListenOffsetRef.current = offset;
      applyMainListenRef.current();
    });
    void Promise.all([api.view(), api.pendingFlight().catch(() => null)]).then(([next, f]) => {
      if (!pushed) receive(next);
      if (!live) return;
      const pet = petRef.current;
      if (pet && f?.from && f.direction === 'out')
        pet.style.transform = `scale(${f.from.size / PET})`;
      else if (pet && f && !f.from && f.direction === 'out') pet.style.opacity = '0';
      ready.current = true;
      void api.ready().then(() => {
        if (live && f) runFlight.current(f);
        else if (live) setFlying(false);
      });
    });
    return () => {
      live = false;
      ready.current = false;
      release();
      off();
      offFlight();
      offListen?.();
      if (flightRun.current) cancelAnimationFrame(flightRun.current.raf);
    };
  }, []);
  useEffect(() => {
    if (mode === 'write' && !choosing) input.current?.focus();
  }, [mode, choosing]);
  useEffect(
    () =>
      api.onCursor((dx, dy) => {
        const g = gazeFromScreenOffset(dx, dy);
        drive.current.gaze = { ...g, near: Math.hypot(dx, dy) < GAZE_NEAR, at: performance.now() };
      }),
    [],
  );
  const companions = view.tasks.filter((t) => t.companion);
  const current = view.tasks.find((t) => t.current);
  const pinned = view.tasks.find((t) => target?.id === t.sessionId);
  const represented = companions.find((row) => row.sessionId === view.catKey);
  const recipient = pinned ?? represented ?? companions.find((t) => t.current) ?? companions[0];
  const sourceState =
    (pinned ?? represented ?? current ?? recipient ?? view.tasks[0])?.cat ?? 'idle';
  const listeningToPlayer = !flying && (mode === 'write' || mode === 'record');
  const state = listeningToPlayer ? 'listening' : sourceState;
  const listeningToMain = !flying && !listeningToPlayer && state === 'listening';
  useEffect(() => {
    if (listeningToPlayer) {
      applyMainListenRef.current = () => {};
      let raf = 0;
      const update = () => {
        const cat = { x: petXRef.current, y: PET_Y };
        let source: { x: number; y: number } | null = null;
        const field = input.current;
        if (mode === 'write' && field?.isConnected) source = caretPoint(field);
        else {
          const el = document.querySelector<HTMLElement>(
            mode === 'write' ? '.composer select' : '.single .pill-action',
          );
          const r = el?.getBoundingClientRect();
          if (r && r.width > 0) source = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        const dir = source ? listenDirection(cat, source) : null;
        drive.current.listen = dir;
        const tag = dir ? dir.x.toFixed(2) + ',' + dir.y.toFixed(2) : '';
        if (mainRef.current && mainRef.current.dataset.listen !== tag)
          mainRef.current.dataset.listen = tag;
        raf = 0;
      };
      const refresh = () => {
        if (!document.hidden && !raf) raf = requestAnimationFrame(update);
      };
      update();
      document.addEventListener('input', refresh);
      document.addEventListener('selectionchange', refresh);
      document.addEventListener('visibilitychange', refresh);
      window.addEventListener('resize', refresh);
      return () => {
        document.removeEventListener('input', refresh);
        document.removeEventListener('selectionchange', refresh);
        document.removeEventListener('visibilitychange', refresh);
        window.removeEventListener('resize', refresh);
        cancelAnimationFrame(raf);
        drive.current.listen = null;
        if (mainRef.current) mainRef.current.dataset.listen = '';
      };
    }
    if (listeningToMain) {
      const apply = () => {
        const off = mainListenOffsetRef.current;
        const dir = off ? listenDirectionFromScreenOffset(off.dx, off.dy) : null;
        drive.current.listen = dir;
        const tag = dir ? dir.x.toFixed(2) + ',' + dir.y.toFixed(2) : '';
        if (mainRef.current && mainRef.current.dataset.listen !== tag)
          mainRef.current.dataset.listen = tag;
      };
      applyMainListenRef.current = apply;
      apply();
      return () => {
        applyMainListenRef.current = () => {};
        drive.current.listen = null;
        if (mainRef.current) mainRef.current.dataset.listen = '';
      };
    }
    applyMainListenRef.current = () => {};
    drive.current.listen = null;
    if (mainRef.current && mainRef.current.dataset.listen) mainRef.current.dataset.listen = '';
  }, [listeningToPlayer, listeningToMain, mode, choosing, petX]);
  function fold() {
    setMode('rest');
    setNotice('');
    choose(false);
    setKeyboardTools(false);
  }
  useEffect(() => {
    function lostFocus() {
      if (mode === 'write' && performance.now() - composerPress.current < 700) return;
      clearTimeout(hoverTimer.current);
      setHover(false);
      setKeyboardTools(false);
      if (mode === 'write' || mode === 'todos' || mode === 'home') fold();
    }
    function outside(e: PointerEvent) {
      if (!(e.target instanceof Element)) return;
      if (mode === 'write' && !e.target.closest('.composer')) fold();
      else if ((mode === 'todos' || mode === 'home') && !e.target.closest('.island,.pet')) fold();
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return;
      if (mode === 'record' && !sending.current) reset();
      else if (mode !== 'record') fold();
    }
    const off = api.onBlur(lostFocus);
    window.addEventListener('blur', lostFocus);
    window.addEventListener('keydown', escape);
    document.addEventListener('pointerdown', outside, true);
    return () => {
      off();
      window.removeEventListener('blur', lostFocus);
      window.removeEventListener('keydown', escape);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [mode]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 6500);
    return () => clearTimeout(timer);
  }, [notice]);
  const { running, unread, count } = miniTodos(view.tasks);
  const rows = tab === 'running' ? running : unread;
  const expanded = mode !== 'rest' || hover || keyboardTools;
  const surface: IslandMode = flying
    ? 'hidden'
    : mode === 'rest'
      ? expanded
        ? 'bar'
        : 'rest'
      : mode;

  const todoRowHeight = tab === 'unread' && rows.length > 0 ? TODO_UNREAD_ROW : TODO_ROW;
  const shape: IslandShape = islandTarget(surface, rows.length, todoRowHeight);
  useLayoutEffect(() => {
    const previous = islandMode.current;
    islandMode.current = surface;
    const s = springs.current;
    const apply = () => {
      if (islandMode.current !== surface) return;
      s.w.set(shape.w);
      s.h.set(shape.h);
      s.r.set(shape.r);
      s.y.set(shape.y);
      s.o.set(shape.o);
      if (reducedMotion()) for (const spring of Object.values(s)) spring.snap();
      kick();
    };
    if (previous === 'rest' || previous === 'hidden') void openShape().then(apply);
    else {
      void openShape();
      apply();
    }
  }, [surface, shape.w, shape.h, shape.r, shape.y, shape.o]);
  settledRef.current = () => {
    if (islandMode.current === 'hidden' || flightRun.current || dragGuardRef.current) return;
    tight.current = true;
    const x = Math.max(0, Math.floor(petXRef.current - 66));
    const rects: Rect[] = [
      { x, y: Math.max(0, PET_Y - 40), width: Math.min(W - x, 132), height: 128 },
    ];
    const elements: (Element | null)[] = [document.querySelector('output')];
    if (islandMode.current !== 'rest') elements.push(islandRef.current);
    for (const element of elements) {
      if (!element) continue;
      const bounds = element.getBoundingClientRect();
      if (!bounds.width || !bounds.height) continue;
      const left = Math.max(0, Math.floor(bounds.left - 18));
      const top = Math.max(0, Math.floor(bounds.top - 18));
      const right = Math.min(W, Math.ceil(bounds.right + 18));
      const bottom = Math.min(H, Math.ceil(bounds.bottom + 22));
      if (right > left && bottom > top)
        rects.push({ x: left, y: top, width: right - left, height: bottom - top });
    }
    void setShape(rects);
  };
  useEffect(() => {
    if (!frame.current) {
      tight.current = false;
      void setShape(FULL).then(() => settledRef.current());
    }
  }, [notice, petX]);
  useEffect(paint, [petX]);

  function pick(task?: MiniTask) {
    if (!task?.companion || !view.available) {
      setNotice(t('desktopCat.openFirst'));
      return null;
    }
    const result = { owner: view.owner, id: task.sessionId, name: task.companion };
    setTarget(result);
    return result;
  }
  async function send(to: Recipient, bytes?: ArrayBuffer) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setNotice('');
    try {
      if (bytes) await api.voice(to.owner, to.id, bytes);
      else await api.send(to.owner, to.id, draft.trim());
      if (ready.current && stamp.current === to.owner) {
        reset();
        setNotice(t('desktopCat.sent', { name: to.name }));
      }
    } catch (error) {
      if (ready.current && stamp.current === to.owner) {
        setNotice(miniSendErrorText(error, !!bytes));
        if (bytes) setRetry(bytes);
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  async function finish(to: Recipient) {
    const capture = audio.current;
    if (!capture) return;
    audio.current = null;
    clearTimeout(clock.current);
    const ticket = generation.current;
    setBusy(true);
    void api.listening(to.owner, null).catch(() => {});
    try {
      const bytes = await capture.finish();
      if (ready.current && ticket === generation.current && stamp.current === to.owner)
        await send(to, bytes);
    } catch {
      if (ready.current && ticket === generation.current) {
        reset();
        setNotice(t('desktopCat.micFailed'));
      }
    } finally {
      if (ready.current) setBusy(false);
    }
  }
  async function record() {
    const to = pick(recipient);
    if (!to) return;
    const ticket = ++generation.current;
    setMode('record');
    setBusy(true);
    setNotice('');
    try {
      const capture = await beginVoiceNote();
      if (ticket !== generation.current || !ready.current) {
        capture.cancel();
        return;
      }
      audio.current = capture;
      await api.listening(to.owner, to.id);
      if (ticket !== generation.current || !ready.current) return;
      setBusy(false);
      clock.current = setTimeout(() => void finish(to), 120_000);
    } catch (e) {
      if (ticket === generation.current && ready.current) {
        reset();
        setNotice(
          e instanceof DOMException && e.name === 'NotFoundError'
            ? t('desktopCat.micFailed')
            : t('desktopCat.micFailed'),
        );
      }
    } finally {
      if (ticket === generation.current && ready.current) setBusy(false);
      else if (!audio.current) setBusy(false);
    }
  }
  const layer = (name: string, active: boolean) => ({
    className: 'layer ' + name,
    'data-active': active,
    'aria-hidden': !active,
    inert: !active,
  });
  return (
    <main
      ref={mainRef}
      data-mode={mode}
      data-surface={surface}
      data-flying={flying}
      data-dark={view.dark}
      style={{ '--pet-x': petX + 'px' } as React.CSSProperties}
    >
      <svg className="goo" width={W} height={H} aria-hidden="true">
        <defs>
          <filter id="goo" x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur in="SourceGraphic" stdDeviation="4.5" result="b" />
            <feColorMatrix in="b" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9" />
          </filter>
        </defs>
        <g ref={gooRef} filter="url(#goo)" style={{ opacity: 0 }}>
          {[0, 1, 2, 3, 4].map((i) => (
            <circle key={i} cx={petX} cy={PET_Y} r={0} />
          ))}
        </g>
      </svg>
      <div
        className="hit-zone"
        onPointerEnter={enter}
        onPointerLeave={leave}
        onContextMenu={(e) => e.preventDefault()}
      />
      <div
        className="island"
        ref={islandRef}
        data-count={count > 0}
        onPointerEnter={enter}
        onPointerLeave={leave}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setKeyboardTools(false);
        }}
      >
        <button
          {...layer('nub', surface === 'rest')}
          aria-label={t('desktopCat.tools')}
          tabIndex={surface === 'rest' ? 0 : -1}
          onClick={() => {
            setKeyboardTools(true);
            requestAnimationFrame(() =>
              document.querySelector<HTMLButtonElement>('.bar button')?.focus(),
            );
          }}
        >
          <span className="glint" />
        </button>
        <div {...layer('bar', surface === 'bar' || surface === 'todos')}>
          <button
            title={t('desktopCat.message')}
            aria-label={t('desktopCat.message')}
            onClick={() => {
              if (!busy && pick(pinned ?? recipient)) {
                void api.focus();
                setNotice('');
                setMode('write');
              }
            }}
          >
            <SquarePen />
          </button>
          <i />
          <button
            aria-label={t('desktopCat.record')}
            title={t('desktopCat.record')}
            onClick={() => void record()}
          >
            <AudioLines />
          </button>
          <i />
          <button
            aria-label={t('desktopCat.todos') + ' ' + count}
            aria-pressed={mode === 'todos'}
            title={
              t('chat.teammateProcess.processing') +
              ' ' +
              running.length +
              ' · ' +
              t('desktopCat.unread') +
              ' ' +
              unread.length
            }
            onClick={() => {
              setNotice('');
              if (mode !== 'todos') {
                setTab(running.length || !unread.length ? 'running' : 'unread');
                void api.focus();
              }
              setMode(mode === 'todos' ? 'rest' : 'todos');
            }}
          >
            <ListTodo />
            {count > 0 && <sup>{count > 99 ? '99+' : count}</sup>}
          </button>
        </div>
        <section {...layer('todos', surface === 'todos')} aria-label={t('desktopCat.todos')}>
          <div className="todo-tabs" role="group" aria-label={t('desktopCat.todos')}>
            {(['running', 'unread'] as const).map((key) => (
              <button key={key} aria-pressed={key === tab} onClick={() => setTab(key)}>
                {key === 'running' ? t('chat.teammateProcess.processing') : t('desktopCat.unread')}
                <b>{key === 'running' ? running.length : unread.length}</b>
              </button>
            ))}
          </div>
          <div
            key={tab}
            className="todo-list"
            data-tab={tab}
            aria-label={
              tab === 'running' ? t('chat.teammateProcess.processing') : t('desktopCat.unread')
            }
            onWheel={(e) => e.stopPropagation()}
          >
            {surface !== 'todos' ? null : rows.length ? (
              rows.map((item, index) => {
                const isUnread = tab === 'unread';
                const label = isUnread ? (item.companion ?? item.title) : item.title;
                const summary = isUnread ? formatMiniUnreadSummary(item.preview) : '';
                return (
                  <button
                    className={isUnread ? 'todo-row todo-row-unread' : 'todo-row'}
                    key={item.sessionId}
                    title={summary ? `${label}：${summary}` : label}
                    style={{ '--i': Math.min(index, 5) } as React.CSSProperties}
                    onClick={() =>
                      void api
                        .open(view.owner, item.sessionId)
                        .then(fold)
                        .catch(() => setNotice(t('scheduler.toast.updated')))
                    }
                  >
                    {isUnread ? (
                      <>
                        <span className="todo-row-head">
                          <span className="dot" />
                          <span className="subject">{label}</span>
                          <span className="chev" aria-hidden="true">
                            ›
                          </span>
                        </span>
                        <span className="todo-summary">
                          {summary || t('bots.dmThread.newReply')}
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="dot" />
                        <span className="subject">{label}</span>
                        <span className="chev" aria-hidden="true">
                          ›
                        </span>
                      </>
                    )}
                  </button>
                );
              })
            ) : (
              <p>
                {tab === 'running' ? t('desktopCat.emptyRunning') : t('desktopCat.emptyUnread')}
              </p>
            )}
          </div>
        </section>
        <form
          {...layer('composer', surface === 'write')}
          onPointerDownCapture={() => {
            composerPress.current = performance.now();
          }}
          onSubmit={(e) => {
            e.preventDefault();
            if (target && draft.trim() && !busy) void send(target);
          }}
        >
          <button
            type="button"
            className="plus"
            aria-label={t('desktopCat.pick')}
            title={t('desktopCat.pick')}
            onClick={() => choose(!choosing)}
          >
            <Plus />
          </button>
          {choosing ? (
            <select
              aria-label={t('desktopCat.pick')}
              value={target?.id}
              onChange={(e) => {
                pick(companions.find((t) => t.sessionId === e.target.value));
                choose(false);
              }}
            >
              {companions.map((t) => (
                <option key={t.sessionId} value={t.sessionId}>
                  {t.companion}
                </option>
              ))}
            </select>
          ) : (
            <input
              ref={input}
              aria-label={t('desktopCat.message')}
              placeholder={t('desktopCat.placeholder', { name: target?.name ?? t('bots.title') })}
              value={draft}
              disabled={busy}
              maxLength={16000}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229))
                  e.preventDefault();
              }}
            />
          )}
          <button
            type="button"
            className="close"
            aria-label={t('menubar.ui.collapseTasks')}
            title={t('menubar.ui.collapseTasks') + ' (Esc)'}
            onClick={fold}
          >
            <X />
          </button>
          <button
            className="send"
            disabled={!draft.trim() || busy}
            aria-label={t('chat.userMessage.editSend')}
          >
            <ArrowUp />
          </button>
        </form>
        <div {...layer('single', surface === 'record' || surface === 'home')}>
          {mode === 'home' ? (
            <button className="pill-action" onClick={() => void api.disable().catch(() => {})}>
              <Undo2 />
              <span>{t('desktopCat.home')}</span>
            </button>
          ) : (
            <button
              className="pill-action stop"
              disabled={busy}
              onClick={() => {
                if (target) void (retry ? send(target, retry) : finish(target));
              }}
            >
              {retry ? <ArrowUp /> : <Square />}
              <span>
                {retry
                  ? t('desktopCat.retries')
                  : t('settings.voiceInput.speakerFilter.enroll.stop')}
              </span>
            </button>
          )}
        </div>
      </div>
      <div
        className="pet"
        ref={petRef}
        onPointerEnter={enter}
        onPointerLeave={leave}
        title={t('desktopCat.drag')}
        data-state={state}
        onContextMenu={(e) => {
          e.preventDefault();
          if (flying || mode === 'record') return;
          setNotice('');
          void api.focus();
          setMode(mode === 'home' ? 'rest' : 'home');
        }}
      >
        <CindyCatSdfPet
          companionState={state}
          paletteKey={JSON.stringify([view.dark, view.theme])}
          size={PET}
          interactive
          inputLocked={flying}
          overscan={PET_OVERSCAN}
          driveRef={drive}
          onWindowDrag={(phase, x, y) => {
            if (phase === 'start') {
              dragGuardRef.current = true;
              clearTimeout(settleAfterDrag.current);
              setHover(false);
              void openShape();
            }
            api.drag(phase, x, y);
            if (phase === 'end') {
              settleAfterDrag.current = setTimeout(() => {
                dragGuardRef.current = false;
                if (!frame.current) settledRef.current();
              }, 1200);
            }
          }}
          priority="high"
        />
      </div>
      {notice && <output role="status">{notice}</output>}
    </main>
  );
}
const root = createRoot(document.getElementById('root')!);
root.render(<Mini />);
window.addEventListener('pagehide', () => root.unmount(), { once: true });

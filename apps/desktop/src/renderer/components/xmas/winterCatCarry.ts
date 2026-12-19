export type WinterCatImpact = { kind: 'lift' | 'land'; clientX: number; strength: number };
export const WINTER_CAT_IMPACT = 'winter-cat-impact';

const GRAVITY = 2600;
const SWING_DAMPING = 5.5;
const MAX_SWING = .85;
const MAX_PULL = 9000;
const PULL_SHARE = .35;
const SWING_SOFT = .6;
const SCRUFF_X = .5;
const SCRUFF_Y = .2;
const BODY_X = .5;
const BODY_Y = .6;
const SCRUFF_RATE = 22;
const VELOCITY_RATE = 18;
const THROW_KEEP = .35;
const RIGHTING_STIFFNESS = 130;
const RIGHTING_DAMPING = .62;
const SETTLE_STIFFNESS = 210;
const BOUNCE_SPEED = 520;
const BOUNCE_KEEP = .24;
const LAND_SQUASH_MS = 420;
const STRUGGLE_DELAY = .28;
const STRUGGLE_CYCLE = 1.45;
const STRUGGLE_BURST = .82;
const KICK_HZ = 4.4;
const TAIL_HZ = 2.2;
const STRUGGLE_TWIST = 34;
const POSE_RATE = 16;
const KICK_RATE = 9;
const KICK_REACH = 4;
const KICK_SPREAD = 1.3;
const TAIL_SWISH = 22;
const HELD_STRETCH = 1.4;
const FALL_STRETCH = 1.18;
const STRETCH_FLEX = .05;
const STRETCH_STIFFNESS = 170;
const STRETCH_DAMPING = .42;
const HIND_DROP = 34;
const HIND_TUCK = 2;
const SLIM = .45;
const BODY_CENTER = 45;
const HIND_X = 30;
const PAW_LEFT_X = 20;
const PAW_RIGHT_X = 54;
const GLANCE_DELAY = .45;
const GLANCE_CYCLE = 2.6;
const GLANCE_RATE = 5;
const GLANCE_SWAY = .9;
const LOOK_DOWN = .95;

interface CarryHooks {
  land(clientLeft: number): number;
  reduced(): boolean;
  onLift(): void;
  onSettle(): void;
  look(turn: number, x: number, y: number): void;
}

type Limbs = { lx: number; ly: number; rx: number; ry: number; tail: number };
const LIMB_KEYS = ['lx', 'ly', 'rx', 'ry', 'tail'] as const;
const REST: Limbs = { lx: 0, ly: 0, rx: 0, ry: 0, tail: 0 };
const HANGING: Limbs = { lx: 0, ly: 3, rx: 0, ry: 3, tail: 0 };
const BRACING: Limbs = { lx: -.6, ly: 2.6, rx: .6, ry: 2.6, tail: -10 };

const spring = (value: number, velocity: number, stiffness: number, dt: number, ratio = 1) =>
  velocity + (-stiffness * value - 2 * ratio * Math.sqrt(stiffness) * velocity) * dt;

function fallTime(height: number, speed: number) {
  return Math.min(1.2, Math.max(.12, (-speed + Math.sqrt(speed * speed - 2 * GRAVITY * height)) / GRAVITY));
}

function struggle(held: number) {
  const t = held - STRUGGLE_DELAY;
  if (t <= 0) return { power: 0, phase: 0 };
  const inCycle = t % STRUGGLE_CYCLE;
  return { power: inCycle < STRUGGLE_BURST ? Math.sin(Math.PI * inCycle / STRUGGLE_BURST) ** .6 : 0, phase: t };
}

export function winterCatCarry(el: HTMLElement, hooks: CarryHooks) {
  const anchor = el.parentElement;
  let mode: 'rest' | 'held' | 'falling' = 'rest';
  let tx = 0, ty = 0, vx = 0, vy = 0, angle = 0, spin = 0;
  let ox = 0, oy = 0, px = 0, py = 0, last = 0, frame = 0, heldAt = 0;
  let airborne = false, squashTimer = 0, kickPower = 0, kickPhase = 0, stretch = 1, stretchV = 0, glance = 0, gaze = 0;
  const limbs: Limbs = { ...REST };

  const origin = () => {
    const a = anchor?.getBoundingClientRect();
    return { left: (a?.left ?? 0) + el.offsetLeft, top: (a?.top ?? 0) + el.offsetTop };
  };
  const bounds = () => {
    const panel = el.closest('.winter-panel')?.getBoundingClientRect();
    return panel?.width ? panel : new DOMRect(0, 0, window.innerWidth, window.innerHeight);
  };
  const paint = () => {
    const s = el.style;
    s.translate = `${tx.toFixed(2)}px ${ty.toFixed(2)}px`;
    s.rotate = `${angle.toFixed(4)}rad`;
    s.transformOrigin = `${ox.toFixed(2)}px ${oy.toFixed(2)}px`;
    const kick = Math.sin(2 * Math.PI * KICK_HZ * kickPhase) * kickPower;
    const swish = Math.sin(2 * Math.PI * TAIL_HZ * kickPhase) * kickPower;
    const narrow = Math.max(0, stretch - 1) * SLIM;
    s.setProperty('--paw-l', `${(limbs.lx + (BODY_CENTER - PAW_LEFT_X) * narrow - KICK_SPREAD * kick).toFixed(2)}px ${(limbs.ly + KICK_REACH * Math.max(0, kick)).toFixed(2)}px`);
    s.setProperty('--paw-r', `${(limbs.rx + (BODY_CENTER - PAW_RIGHT_X) * narrow + KICK_SPREAD * kick).toFixed(2)}px ${(limbs.ry + KICK_REACH * Math.max(0, -kick)).toFixed(2)}px`);
    s.setProperty('--tail-swish', `${(limbs.tail + TAIL_SWISH * swish).toFixed(2)}deg`);
    const long = stretch - 1, drop = HIND_DROP * long - HIND_TUCK;
    const slim = Math.max(0, long) * SLIM, inward = (x: number) => (BODY_CENTER - x) * slim;
    s.setProperty('--body-y', stretch.toFixed(4));
    s.setProperty('--body-x', (1 - slim).toFixed(4));
    s.setProperty('--hind-show', Math.max(0, Math.min(1, long / .1)).toFixed(3));
    s.setProperty('--hind-l', `${(inward(HIND_X) - KICK_SPREAD * kick).toFixed(2)}px ${(drop + KICK_REACH * Math.max(0, -kick)).toFixed(2)}px`);
    s.setProperty('--hind-r', `${(-inward(HIND_X) + KICK_SPREAD * kick).toFixed(2)}px ${(drop + KICK_REACH * Math.max(0, kick)).toFixed(2)}px`);
    s.setProperty('--tail-drop', `0px ${drop.toFixed(2)}px`);
    hooks.look(glance * .7, glance, gaze);
  };
  const settle = () => {
    mode = 'rest';
    tx = ty = vx = vy = angle = spin = kickPower = stretchV = glance = gaze = 0;
    stretch = 1;
    Object.assign(limbs, REST);
    for (const name of ['translate', 'rotate', 'transform-origin', '--paw-l', '--paw-r', '--tail-swish', '--body-x', '--body-y', '--hind-show', '--hind-l', '--hind-r', '--tail-drop']) el.style.removeProperty(name);
    el.removeAttribute('data-carry'); el.removeAttribute('data-held'); el.removeAttribute('data-falling');
    hooks.onSettle();
  };
  const impact = (kind: WinterCatImpact['kind'], strength: number) => {
    const detail: WinterCatImpact = { kind, clientX: origin().left + tx + el.offsetWidth / 2, strength };
    anchor?.dispatchEvent(new CustomEvent(WINTER_CAT_IMPACT, { detail }));
  };
  const squash = () => {
    el.removeAttribute('data-landed');
    void el.offsetWidth;
    el.toggleAttribute('data-landed', true);
    window.clearTimeout(squashTimer);
    squashTimer = window.setTimeout(() => el.removeAttribute('data-landed'), LAND_SQUASH_MS);
  };
  const ease = (target: Limbs, power: number, dt: number) => {
    const k = 1 - Math.exp(-POSE_RATE * dt);
    for (const key of LIMB_KEYS) limbs[key] += (target[key] - limbs[key]) * k;
    kickPower += (power - kickPower) * (1 - Math.exp(-KICK_RATE * dt));
    kickPhase += dt;
  };
  const lookAround = (target: number, down: number, dt: number) => {
    const k = 1 - Math.exp(-GLANCE_RATE * dt);
    glance += (Math.max(-1, Math.min(1, target)) - glance) * k;
    gaze += (down - gaze) * k;
  };
  const reachStretch = (target: number, dt: number) => {
    stretchV = spring(stretch - target, stretchV, STRETCH_STIFFNESS, dt, STRETCH_DAMPING);
    stretch += stretchV * dt;
  };
  const pivotTo = (nx: number, ny: number) => {
    const dx = ox - nx, dy = oy - ny, c = Math.cos(angle), s = Math.sin(angle);
    tx += dx - (dx * c - dy * s);
    ty += dy - (dx * s + dy * c);
    ox = nx; oy = ny;
  };

  const holdStep = (dt: number, now: number) => {
    const reach = 1 - Math.exp(-SCRUFF_RATE * dt);
    ox += (el.offsetWidth * SCRUFF_X - ox) * reach;
    oy += (el.offsetHeight * SCRUFF_Y - oy) * reach;
    const b = bounds(), { left, top } = origin();
    const nx = Math.max(b.left, Math.min(b.right, px)) - ox - left;
    const ny = Math.max(b.top, Math.min(b.bottom, py)) - oy - top;
    const keep = 1 - Math.exp(-VELOCITY_RATE * dt);
    const pull = Math.max(-MAX_PULL, Math.min(MAX_PULL, ((nx - tx) / dt - vx) * keep / dt));
    vx += ((nx - tx) / dt - vx) * keep;
    vy += ((ny - ty) / dt - vy) * keep;
    tx = nx; ty = ny;
    const heldFor = (now - heldAt) / 1000;
    const wander = heldFor < GLANCE_DELAY ? 0 : ((heldFor - GLANCE_DELAY) % GLANCE_CYCLE) < GLANCE_CYCLE / 2 ? -1 : 1;
    if (hooks.reduced()) { angle = spin = stretchV = 0; stretch = HELD_STRETCH; glance = wander; gaze = LOOK_DOWN; ease(HANGING, 0, dt); return; }
    lookAround(wander - angle * GLANCE_SWAY, LOOK_DOWN, dt);
    const { power, phase } = struggle(heldFor);
    ease({ lx: 0, ly: 3.5, rx: 0, ry: 3.5, tail: 4 * Math.sin(Math.PI * phase) }, power, dt);
    const kick = Math.sin(2 * Math.PI * KICK_HZ * kickPhase) * kickPower;
    reachStretch(HELD_STRETCH + STRETCH_FLEX * kick, dt);
    const lever = Math.max(8, el.offsetHeight * .75 - oy);
    const edge = Math.max(0, Math.abs(angle) - SWING_SOFT) / (MAX_SWING - SWING_SOFT);
    spin += ((-GRAVITY * Math.sin(angle) + PULL_SHARE * pull * Math.cos(angle)) / lever + STRUGGLE_TWIST * kick
      - (SWING_DAMPING + 40 * edge * edge) * spin) * dt;
    angle = Math.max(-MAX_SWING, Math.min(MAX_SWING, angle + spin * dt));
  };

  const fallStep = (dt: number) => {
    spin = spring(angle, spin, RIGHTING_STIFFNESS, dt, RIGHTING_DAMPING); angle += spin * dt;
    if (airborne) {
      tx += vx * dt; vy += GRAVITY * dt; ty += vy * dt;
      ease(BRACING, 0, dt);
      reachStretch(FALL_STRETCH, dt);
      lookAround(0, 1, dt);
      if (ty >= 0) {
        const speed = vy;
        ty = 0; vx = 0; airborne = false;
        el.removeAttribute('data-falling');
        impact('land', Math.min(1.6, .45 + speed / 1400)); squash();
        vy = speed > BOUNCE_SPEED ? -speed * BOUNCE_KEEP : 0;
      }
      return false;
    }
    vx = spring(tx, vx, SETTLE_STIFFNESS, dt); tx += vx * dt;
    if (vy < 0 || ty < 0) {
      vy += GRAVITY * dt; ty += vy * dt;
      if (ty >= 0) { ty = 0; vy = 0; }
    } else {
      vy = spring(ty, vy, SETTLE_STIFFNESS, dt); ty += vy * dt;
    }
    ease(REST, 0, dt);
    reachStretch(1, dt);
    lookAround(0, 0, dt);
    const still = Math.abs(limbs.ly) + Math.abs(limbs.ry) + Math.abs(limbs.tail) + kickPower < .2 && Math.abs(stretch - 1) < .003 && Math.abs(stretchV) < .05 && Math.abs(gaze) + Math.abs(glance) < .03;
    return Math.abs(ty) < .3 && Math.abs(vy) < 6 && Math.abs(tx) < .3 && Math.abs(vx) < 6 && Math.abs(angle) < .004 && Math.abs(spin) < .05 && still;
  };

  const tick = (now: number) => {
    frame = 0;
    const dt = Math.min(1 / 30, Math.max(1 / 240, (now - last) / 1000));
    last = now;
    if (mode === 'held') holdStep(dt, now);
    else if (mode === 'falling' && fallStep(dt)) { settle(); return; }
    if (mode === 'rest') return;
    paint();
    frame = requestAnimationFrame(tick);
  };
  const run = () => {
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  };

  return {
    held: () => mode === 'held',
    busy: () => mode !== 'rest',
    grab(fromX: number, fromY: number, pointerX: number, pointerY: number) {
      const { left, top } = origin();
      const gx = fromX - left - tx, gy = fromY - top - ty;
      if (mode === 'rest') { hooks.onLift(); impact('lift', 1); ox = gx; oy = gy; }
      else pivotTo(gx, gy);
      px = pointerX; py = pointerY; mode = 'held'; heldAt = performance.now(); airborne = false; kickPhase = 0;
      el.removeAttribute('data-falling');
      el.toggleAttribute('data-carry', true); el.toggleAttribute('data-held', true);
      paint(); run();
    },
    point(clientX: number, clientY: number) { px = clientX; py = clientY; },
    release() {
      if (mode !== 'held') return;
      el.removeAttribute('data-held');
      if (hooks.reduced()) { hooks.land(origin().left + tx); settle(); return; }
      pivotTo(el.offsetWidth * BODY_X, el.offsetHeight * BODY_Y);
      airborne = ty < 0;
      const time = airborne ? fallTime(ty, vy) : 0, before = el.offsetLeft;
      tx += before - hooks.land(origin().left + tx + vx * THROW_KEEP * time);
      if (airborne) {
        vx = -tx / time;
        el.toggleAttribute('data-falling', true);
      }
      mode = 'falling'; paint(); run();
    },
    stop() {
      cancelAnimationFrame(frame); frame = 0;
      window.clearTimeout(squashTimer); el.removeAttribute('data-landed');
      if (mode !== 'rest') settle();
    },
  };
}

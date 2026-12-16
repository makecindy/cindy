export const CHAT_SNOW_ICE_COLOR = '#417CDD';
export const WINTER_CAT_UNIT = 38 / 86;
export const WINTER_CAT_LEFT = -4;
export const WINTER_CAT_TOP = -7;
export const WINTER_CAT_VIEW_WIDTH = 99;
export const WINTER_CAT_VIEW_HEIGHT = 133;
export const WINTER_CAT_WIDTH = WINTER_CAT_VIEW_WIDTH * WINTER_CAT_UNIT;
export const WINTER_CAT_HEIGHT = WINTER_CAT_VIEW_HEIGHT * WINTER_CAT_UNIT;
export const WINTER_CAT_PERCH_HEIGHT = (84 - WINTER_CAT_TOP) * WINTER_CAT_UNIT;

export function isSnowSeason(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return date.getMonth() === 11;
}

export function msUntilNextLocalMidnight(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  return Math.max(1000, tomorrow.getTime() - date.getTime());
}

export function parseChatSnowPreference(raw) {
  if (raw === false || raw === 'false' || raw === '0') return false;
  return true;
}

export function isChatSnowActive(enabled, now = new Date()) {
  return enabled === true && isSnowSeason(now);
}

function seededRandom(seed, salt) {
  const v = Math.sin(seed * 71.317 + salt * 37.137) * 13753.91;
  return v - Math.floor(v);
}

function lerpKeyframes(u, times, values) {
  if (u <= times[0]) return values[0];
  for (let i = 1; i < times.length; i++) {
    if (u <= times[i]) {
      const span = times[i] - times[i - 1];
      const frac = span > 0 ? (u - times[i - 1]) / span : 1;
      return values[i - 1] + (values[i] - values[i - 1]) * frac;
    }
  }
  return values[values.length - 1];
}

const RIM_POSITIONS = [0.19, 0.79, 0.47];
const LANDING_FADE_TIMES = [0, 0.22, 0.52, 0.56, 0.64, 1];
const FIELD_FADE_TIMES = [0, 0.06, 0.38, 0.64, 0.95, 1];

export function createSnowFlakes(scene, width, height, saving = false) {
  if (!(width > 0) || !(height > 0)) return [];
  let baseCount;
  if (scene === 'field') {
    baseCount = Math.max(10, Math.min(44, Math.round((width * height) / 11000)));
  } else if (scene === 'rim') {
    baseCount = width > 380 ? 3 : 2;
  } else {
    baseCount = 1;
  }
  const count = saving ? Math.max(1, Math.floor(baseCount / 2)) : baseCount;
  const landing = scene !== 'field';
  const flakes = [];
  for (let i = 0; i < count; i++) {
    const seed = i + (scene === 'button' ? 701 : landing ? 401 : 1);
    const depth = landing ? 0.62 : seededRandom(seed, 1);
    const r2 = seededRandom(seed, 2);
    let art;
    let side;
    if (depth < 0.38) {
      art = 'powder';
      side = 3 + 2 * r2;
    } else if (depth < 0.76) {
      art = 'tuft';
      side = 6 + 3 * r2;
    } else if (depth < 0.9) {
      art = 'crystal';
      side = 10 + 4 * r2;
    } else {
      art = 'haze';
      side = 14 + 5 * r2;
    }
    const phase = seededRandom(seed, 3) * 2 * Math.PI;
    const spin = (seededRandom(seed, 4) - 0.5) * 5;
    const speed = (29 + depth * 42) * (0.88 + seededRandom(seed, 5) * 0.24);
    const duration = landing ? 3.6 + seededRandom(seed, 6) * 2.4 : (height + side * 2) / speed;
    let x;
    if (scene === 'button') {
      x = width * 0.47;
    } else if (scene === 'rim') {
      x = width * RIM_POSITIONS[i % RIM_POSITIONS.length];
    } else {
      const golden = (seed * 0.618034) % 1;
      x = width * (0.03 + 0.94 * golden);
    }
    const endY = landing ? height - 12 : height + side;
    const drift = landing ? 8 : 9 + depth * 16;
    const waveFreq = 0.92 + 0.38 * seededRandom(seed, 7);
    const timeOffset = duration * seededRandom(seed, 8);
    flakes.push({
      art,
      depth,
      side,
      phase,
      spin,
      duration,
      x,
      endY,
      drift,
      waveFreq,
      timeOffset,
      landing,
    });
  }
  return flakes;
}

export function sampleSnowFlake(flake, elapsedSec, dark = false) {
  const duration = flake.duration > 0 ? flake.duration : 1;
  const wrapped = ((elapsedSec + flake.timeOffset) % duration + duration) % duration;
  const u = wrapped / duration;
  const t = flake.landing ? Math.min(1, u / 0.54) : u;
  const wave = flake.phase + t * duration * flake.waveFreq;
  const wind = flake.drift * (Math.sin(wave) + 0.35 * Math.sin(wave * 1.71 + flake.phase));
  const dx = wind * (flake.landing ? 1 - t : 1);
  const dy = 2.3 * Math.sin(wave * 2) * Math.sin(Math.PI * t);
  const x = flake.x + dx;
  const y = -flake.side + (flake.endY + flake.side) * t + dy;
  const rotation = flake.phase + flake.spin * u;
  const peak = (flake.art === 'haze' ? 0.39 : 0.5 + flake.depth * 0.4) * (dark ? 1 : 0.92);
  const opacity = flake.landing
    ? lerpKeyframes(u, LANDING_FADE_TIMES, [0, peak * 0.72, peak, peak, 0, 0])
    : lerpKeyframes(u, FIELD_FADE_TIMES, [0, peak, peak * 0.76, peak, peak * 0.85, 0]);
  return { x, y, rotation, opacity };
}

export function winterCatFacePoint(x, y, doze) {
  const pivotX = 39;
  const pivotY = 65;
  const dx = x / WINTER_CAT_UNIT + WINTER_CAT_LEFT + 2 * doze - pivotX;
  const dy = y / WINTER_CAT_UNIT + WINTER_CAT_TOP - 13.5 * doze - pivotY;
  const angle = (doze * Math.PI) / 45;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: pivotX + dx * cos - dy * sin,
    y: pivotY + (dx * sin + dy * cos) / (1 - 0.07 * doze),
  };
}

export function hitsWinterCatFace(x, y) {
  const oval = ((x - 37) / 26) ** 2 + ((y - 42) / 24) ** 2 <= 1;
  const ears = y >= 5 && y < 29 && ((x >= 12 && x <= 25) || (x >= 49 && x <= 62));
  return oval || ears;
}

export function hitsWinterCatChest(x, y) {
  return ((x / WINTER_CAT_UNIT + WINTER_CAT_LEFT - 44) / 23) ** 2 + ((y / WINTER_CAT_UNIT + WINTER_CAT_TOP - 73) / 13) ** 2 <= 1;
}

export function computeWinterCatGaze(dx, dy) {
  const x = Math.tanh(dx / 60);
  const y = Math.tanh(dy / 85);
  const len = Math.max(1, Math.hypot(x, y));
  return {
    x: (1.65 * x) / len,
    y: (0.92 * y) / len,
    turn: Math.tanh(dx / 110),
  };
}

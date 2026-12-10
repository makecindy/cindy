export class Spring {
  x: number;
  v = 0;
  target: number;
  private last = 0;
  private readonly omega: number;
  private readonly zeta: number;
  constructor(initial: number, stiffness: number, dampingRatio: number) {
    this.x = initial;
    this.target = initial;
    this.omega = Math.sqrt(stiffness);
    this.zeta = dampingRatio;
  }
  set(target: number) {
    this.target = target;
  }
  snap() {
    this.x = this.target;
    this.v = 0;
  }
  resume(now: number) {
    this.last = now;
  }
  step(now: number, posEps = 0.05, velEps = 0.05) {
    let dt = Math.min(0.064, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    while (dt > 0) {
      const h = Math.min(dt, 1 / 240);
      const a =
        -this.omega * this.omega * (this.x - this.target) - 2 * this.zeta * this.omega * this.v;
      this.v += a * h;
      this.x += this.v * h;
      dt -= h;
    }
    if (Math.abs(this.x - this.target) < posEps && Math.abs(this.v) < velEps) {
      this.snap();
      return true;
    }
    return false;
  }
}

export function settleAll(springs: Spring[], now: number) {
  let done = true;
  for (const spring of springs) if (!spring.step(now)) done = false;
  return done;
}

export type IslandMode = 'hidden' | 'rest' | 'bar' | 'todos' | 'write' | 'record' | 'home';
export type IslandShape = { w: number; h: number; r: number; y: number; o: number };

export const ISLAND_Y = 134;
export const REST_Y = 128;
export const BAR_H = 40;
export const TODO_W = 304;
export const TODO_ROW = 30;
export const TODO_UNREAD_ROW = 68;
export const TODO_VISIBLE_ROWS = 5;
export const TODO_MAX_H = 212;
const TODO_CHROME_H = BAR_H + 4 + 32 + 8;

export function islandTarget(mode: IslandMode, rows: number, rowHeight = TODO_ROW): IslandShape {
  switch (mode) {
    case 'hidden':
      return { w: 22, h: 6, r: 3, y: REST_Y - 6, o: 0 };
    case 'rest':
      return { w: 24, h: 6, r: 3, y: REST_Y, o: 1 };
    case 'bar':
      return { w: 124, h: BAR_H, r: 20, y: ISLAND_Y, o: 1 };
    case 'todos': {
      const visible = Math.max(1, Math.min(TODO_VISIBLE_ROWS, rows));
      const listH = rows > 0 ? visible * rowHeight + Math.max(0, visible - 1) * 2 : TODO_ROW;
      return {
        w: TODO_W,
        h: Math.min(TODO_MAX_H, TODO_CHROME_H + listH),
        r: 20,
        y: ISLAND_Y,
        o: 1,
      };
    }
    case 'write':
      return { w: 304, h: 44, r: 22, y: ISLAND_Y, o: 1 };
    case 'record':
      return { w: 118, h: BAR_H, r: 20, y: ISLAND_Y, o: 1 };
    case 'home':
      return { w: 136, h: BAR_H, r: 20, y: ISLAND_Y, o: 1 };
  }
}

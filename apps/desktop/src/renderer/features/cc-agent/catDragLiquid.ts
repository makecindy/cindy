const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

export type DropletPhase = 'idle' | 'out' | 'snap';

export interface SatelliteDroplet {
  phase: DropletPhase;
  x: number;
  y: number;
  vx: number;
  vy: number;
  baseR: number;
  radius: number;
  blendK: number;
  dirX: number;
  dirY: number;
  elongation: number;
  meniscus: number;
  age: number;
  cooldown: number;
  maxFlight: number;
  maxDist: number;
  peakDist: number;
  cleared: boolean;
}

export interface LiquidDragOutput {
  active: boolean;
  dragDeform: readonly [number, number, number, number];
  drop1: readonly [number, number, number, number];
  drop1Vel: readonly [number, number, number, number];
  drop2: readonly [number, number, number, number];
  drop2Vel: readonly [number, number, number, number];
  dragSecondary: readonly [number, number, number, number];
  bodyLeadX: number;
  bodyLeadY: number;
  liftScaleX: number;
  liftScaleY: number;
  liftPosY: number;
  bodyTilt: number;
  carryShear: number;
  gazeBiasX: number;
  gazeBiasY: number;
  eyeBoost: number;
  earWindX: number;
  earWindY: number;
  collarSwing: number;
  impactCount: number;
}

export interface LiquidDragState {
  dragging: boolean;
  velX: number;
  velY: number;
  prevVelX: number;
  prevVelY: number;
  accX: number;
  accY: number;
  liquidEnergy: number;
  axisX: number;
  axisY: number;
  stretch: number;
  stretchVel: number;
  taper: number;
  impactAxisX: number;
  impactAxisY: number;
  impactWeight: number;
  lift: number;
  liftVel: number;
  swayX: number;
  swayY: number;
  swayVX: number;
  swayVY: number;
  rippleEnergy: number;
  rippleAge: number;
  rippleDirX: number;
  rippleDirY: number;
  collarX: number;
  collarY: number;
  collarVX: number;
  collarVY: number;
  arcSign: number;
  drop1: SatelliteDroplet;
  drop2: SatelliteDroplet;
  totalImpacts: number;
}

export const DROP1_MAX_DIST = 0.96;
export const DROP2_MAX_DIST = 1.02;
export const DROP1_BASE_R = 0.112;
export const DROP2_BASE_R = 0.064;

export const INERTIA_MIN_SPEED = 17.5;
export const ACCEL_LIQUID_ONSET = 145.0;
export const ACCEL_DETACH1 = 175.0;
export const ACCEL_DETACH2 = 245.0;
export const EXTREME_FLING_SPEED = 32.0;
export const EXTREME_DROP2_SPEED = 40.0;

const BODY_SURFACE_R = 0.415;

const MAX_SUBSTEP = 1 / 120;
const MAX_SUBSTEPS = 10;

function makeDroplet(baseR: number, maxDist: number, maxFlight: number): SatelliteDroplet {
  return {
    phase: 'idle',
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    baseR,
    radius: 0,
    blendK: 0,
    dirX: 1,
    dirY: 0,
    elongation: 0,
    meniscus: 0,
    age: 0,
    cooldown: 0,
    maxFlight,
    maxDist,
    peakDist: 0,
    cleared: false,
  };
}

export function createLiquidDragState(): LiquidDragState {
  return {
    dragging: false,
    velX: 0,
    velY: 0,
    prevVelX: 0,
    prevVelY: 0,
    accX: 0,
    accY: 0,
    liquidEnergy: 0,
    axisX: 1,
    axisY: 0,
    stretch: 0,
    stretchVel: 0,
    taper: 0,
    impactAxisX: 1,
    impactAxisY: 0,
    impactWeight: 0,
    lift: 0,
    liftVel: 0,
    swayX: 0,
    swayY: 0,
    swayVX: 0,
    swayVY: 0,
    rippleEnergy: 0,
    rippleAge: 0,
    rippleDirX: 1,
    rippleDirY: 0,
    collarX: 0,
    collarY: 0,
    collarVX: 0,
    collarVY: 0,
    arcSign: 1,
    drop1: makeDroplet(DROP1_BASE_R, DROP1_MAX_DIST, 0.27),
    drop2: makeDroplet(DROP2_BASE_R, DROP2_MAX_DIST, 0.32),
    totalImpacts: 0,
  };
}

function launchDroplet(
  drop: SatelliteDroplet,
  dirX: number,
  dirY: number,
  launchSpeed: number,
  lateralAngleRad: number,
) {
  const c = Math.cos(lateralAngleRad);
  const s = Math.sin(lateralAngleRad);
  const ux = dirX * c - dirY * s;
  const uy = dirX * s + dirY * c;
  drop.phase = 'out';
  drop.x = ux * 0.34;
  drop.y = uy * 0.34;
  drop.vx = ux * launchSpeed;
  drop.vy = uy * launchSpeed;
  drop.dirX = ux;
  drop.dirY = uy;
  drop.radius = drop.baseR * 0.72;
  drop.blendK = 0.088;
  drop.elongation = 0.32;
  drop.meniscus = 0.85;
  drop.age = 0;
  drop.peakDist = 0.34;
  drop.cleared = false;
}

function triggerImpact(st: LiquidDragState, impDirX: number, impDirY: number, energy: number) {
  const e = clamp(energy, 0.22, 1.0);
  st.impactAxisX = impDirX;
  st.impactAxisY = impDirY;
  st.impactWeight = Math.max(st.impactWeight, clamp(0.65 + 0.35 * e, 0, 1));
  const impulse = 3.2 + 2.4 * e;
  st.stretchVel = Math.max(Math.min(st.stretchVel, 0) - impulse, -5.4);
  st.stretch = clamp(st.stretch - 0.035 * e, -0.155, 0.28);
  st.taper *= 0.25;
  st.rippleDirX = -impDirX;
  st.rippleDirY = -impDirY;
  st.rippleEnergy = Math.min(1.0, st.rippleEnergy * 0.4 + 0.55 + 0.45 * e);
  st.rippleAge = 0;
  st.collarVX += impDirX * (1.05 * e);
  st.collarVY += impDirY * (1.05 * e);
  st.totalImpacts += 1;
}

export function stepLiquidDrag(
  st: LiquidDragState,
  dtSec: number,
  dragging: boolean,
  instVelX: number,
  instVelY: number,
): LiquidDragOutput {
  const dt = Number.isFinite(dtSec) ? clamp(dtSec, 0, 0.064) : 0;
  if (!Number.isFinite(instVelX)) instVelX = 0;
  if (!Number.isFinite(instVelY)) instVelY = 0;
  const wasDragging = st.dragging;
  st.dragging = dragging;

  const instMag = Math.hypot(instVelX, instVelY);
  const maxInst = 62.0;
  const ivx = instMag > maxInst ? (instVelX / instMag) * maxInst : instVelX;
  const ivy = instMag > maxInst ? (instVelY / instMag) * maxInst : instVelY;

  const velTau = dragging ? 0.042 : 0.018;
  const velAlpha = 1 - Math.exp(-dt / velTau);
  st.prevVelX = st.velX;
  st.prevVelY = st.velY;
  st.velX += (ivx - st.velX) * velAlpha;
  st.velY += (ivy - st.velY) * velAlpha;

  const prevSpeed = Math.hypot(st.prevVelX, st.prevVelY);
  const speed = Math.hypot(st.velX, st.velY);
  const peakSpeed = Math.max(speed, prevSpeed);
  const rawAccX = !wasDragging && dragging ? 0 : dt > 1e-4 ? (st.velX - st.prevVelX) / dt : 0;
  const rawAccY = !wasDragging && dragging ? 0 : dt > 1e-4 ? (st.velY - st.prevVelY) / dt : 0;
  const accAlpha = 1 - Math.exp(-dt / (dragging ? 0.055 : 0.022));
  st.accX += (rawAccX - st.accX) * accAlpha;
  st.accY += (rawAccY - st.accY) * accAlpha;
  const accX = st.accX;
  const accY = st.accY;
  const accMag = Math.hypot(accX, accY);

  if (!wasDragging && dragging) {
    st.liftVel += 1.4;
    st.accX = 0;
    st.accY = 0;
  }

  if (wasDragging && !dragging) {
    st.liftVel -= 2.6 + Math.min(2.0, speed * 0.065);
    const highEnergyRelease =
      speed >= EXTREME_FLING_SPEED * 0.82 || (st.liquidEnergy >= 0.3 && speed >= INERTIA_MIN_SPEED);
    if (st.drop1.phase === 'idle' && highEnergyRelease) {
      const ux = st.velX / Math.max(speed, 1e-4);
      const uy = st.velY / Math.max(speed, 1e-4);
      launchDroplet(st.drop1, ux, uy, clamp(5.8 + speed * 0.16, 5.8, 10.2), 0);
      st.drop1.maxFlight = 0.09;
    } else {
      if (st.drop1.phase === 'out' && st.drop1.age > 0.03) {
        st.drop1.phase = 'snap';
        st.drop1.age = 0;
      }
      if (st.drop1.phase === 'idle' && st.drop2.phase === 'out' && st.drop2.age > 0.04) {
        st.drop2.phase = 'snap';
        st.drop2.age = 0;
      }
    }
    if (highEnergyRelease) {
      const ux = st.velX / Math.max(speed, 1e-4);
      const uy = st.velY / Math.max(speed, 1e-4);
      st.impactAxisX = ux;
      st.impactAxisY = uy;
      st.impactWeight = Math.max(st.impactWeight, clamp(st.liquidEnergy * 0.65, 0.22, 0.65));
      st.stretchVel = Math.max(st.stretchVel - clamp(speed * 0.085, 0.9, 2.8), -4.5);
    }
  }

  if (speed > 1.2) {
    const useAccAxis = dragging && peakSpeed >= INERTIA_MIN_SPEED && accMag >= ACCEL_LIQUID_ONSET;
    const tx = useAccAxis ? accX / accMag : st.velX / speed;
    const ty = useAccAxis ? accY / accMag : st.velY / speed;
    const axisAlpha = 1 - Math.exp(-dt * 26);
    const nx = st.axisX + (tx - st.axisX) * axisAlpha;
    const ny = st.axisY + (ty - st.axisY) * axisAlpha;
    const nLen = Math.hypot(nx, ny);
    if (nLen > 1e-4) {
      st.axisX = nx / nLen;
      st.axisY = ny / nLen;
    } else {
      st.axisX = tx;
      st.axisY = ty;
    }
  }

  const stepImpactsBefore = st.totalImpacts;
  if (dragging) {
    let throwX = 0;
    let throwY = 0;
    let energy = 0;
    if (peakSpeed >= INERTIA_MIN_SPEED && accMag >= ACCEL_DETACH1) {
      throwX = -accX / accMag;
      throwY = -accY / accMag;
      energy = clamp((accMag - ACCEL_DETACH1) / 145, 0.22, 1.0);
    }
    if (speed >= EXTREME_FLING_SPEED) {
      const spdE = clamp((speed - EXTREME_FLING_SPEED) / 22, 0.22, 1.0);
      if (spdE > energy) {
        throwX = -st.velX / speed;
        throwY = -st.velY / speed;
        energy = spdE;
      }
    }

    if (
      energy > 0 &&
      st.drop1.phase === 'idle' &&
      (st.drop1.cooldown <= 0 || (peakSpeed >= INERTIA_MIN_SPEED && accMag >= ACCEL_DETACH1 * 1.45))
    ) {
      const launchV = clamp(7.8 + energy * 5.0, 7.8, 12.8);
      const cross = (st.velX * accY - st.velY * accX) / Math.max(speed * accMag, 1);
      const curveAngle = clamp(cross * 0.18, -0.16, 0.16);
      launchDroplet(st.drop1, throwX, throwY, launchV, curveAngle);
      st.drop1.maxFlight = clamp(0.26 + energy * 0.08, 0.26, 0.34);
      st.arcSign = -st.arcSign;
    }

    const wantDrop2 =
      ((peakSpeed >= INERTIA_MIN_SPEED && accMag >= ACCEL_DETACH2) ||
        speed >= EXTREME_DROP2_SPEED) &&
      st.drop2.phase === 'idle' &&
      st.drop2.cooldown <= 0 &&
      st.drop1.phase !== 'idle' &&
      st.drop1.age >= 0.025;

    if (wantDrop2 && (throwX !== 0 || throwY !== 0)) {
      const e2 = clamp(
        Math.max((accMag - ACCEL_DETACH2) / 150, (speed - EXTREME_DROP2_SPEED) / 22),
        0.18,
        1.0,
      );
      const offsetRad = st.arcSign * (0.26 + 0.14 * e2);
      const launchV2 = clamp(8.4 + e2 * 5.2, 8.4, 13.6);
      launchDroplet(st.drop2, throwX, throwY, launchV2, offsetRad);
      st.drop2.maxFlight = clamp(0.3 + e2 * 0.08, 0.3, 0.38);
    }
  }

  const substeps = Math.min(MAX_SUBSTEPS, Math.max(1, Math.ceil(dt / MAX_SUBSTEP)));
  const h = dt / substeps;

  const accelDrive =
    dragging && peakSpeed >= INERTIA_MIN_SPEED && accMag > ACCEL_LIQUID_ONSET
      ? smoothstep(ACCEL_LIQUID_ONSET, 310.0, accMag) *
        smoothstep(INERTIA_MIN_SPEED - 1.5, INERTIA_MIN_SPEED + 4.5, peakSpeed)
      : 0;
  const sprintDrive =
    dragging && speed > EXTREME_FLING_SPEED ? smoothstep(EXTREME_FLING_SPEED, 48.0, speed) : 0;
  const energyDrive = Math.max(accelDrive, sprintDrive);

  const decelDot = speed > 1.0 ? (st.velX * rawAccX + st.velY * rawAccY) / speed : 0;
  const hardBraking = !dragging || speed < 5.5 || decelDot < -28.0;
  const targetLift = dragging ? 1.0 : 0.0;

  for (let s = 0; s < substeps; s++) {
    if (energyDrive > st.liquidEnergy) {
      st.liquidEnergy += (energyDrive - st.liquidEnergy) * (1 - Math.exp(-h * 14.0));
    } else {
      const decayRate = dragging ? 4.8 : 7.5;
      st.liquidEnergy *= Math.exp(-h * decayRate);
      if (st.liquidEnergy < 0.002 && energyDrive === 0) st.liquidEnergy = 0;
    }

    const liquidBlend = st.liquidEnergy;
    const targetStretch = dragging && liquidBlend > 0 ? 0.26 * liquidBlend : 0;
    const targetTaper = dragging && liquidBlend > 0 ? smoothstep(0.08, 0.72, liquidBlend) : 0;
    const swayTargetX = dragging ? clamp(st.velX / 13.5, -1.0, 1.0) * (1 - 0.55 * liquidBlend) : 0;
    const swayTargetY = dragging ? clamp(st.velY / 14.5, -1.0, 1.0) * (1 - 0.75 * liquidBlend) : 0;

    const stOmega = 25.0;
    const stZeta = 0.47;
    const stAcc =
      -stOmega * stOmega * (st.stretch - targetStretch) - 2 * stZeta * stOmega * st.stretchVel;
    st.stretchVel += stAcc * h;
    st.stretch = clamp(st.stretch + st.stretchVel * h, -0.155, 0.28);

    const taperTarget = st.stretch > 0.015 ? targetTaper * smoothstep(0.015, 0.18, st.stretch) : 0;
    const taperRate = taperTarget > st.taper ? 10.5 : 26.0;
    st.taper += (taperTarget - st.taper) * (1 - Math.exp(-h * taperRate));

    st.impactWeight *= Math.exp(-h * 7.2);

    const liftOmega = 19.5;
    const liftZeta = 0.5;
    const liftAcc =
      -liftOmega * liftOmega * (st.lift - targetLift) - 2 * liftZeta * liftOmega * st.liftVel;
    st.liftVel += liftAcc * h;
    st.lift = clamp(st.lift + st.liftVel * h, -0.45, 1.25);

    const swayOmega = 14.0;
    const swayZeta = 0.49;
    st.swayVX +=
      (-swayOmega * swayOmega * (st.swayX - swayTargetX) - 2 * swayZeta * swayOmega * st.swayVX) *
      h;
    st.swayVY +=
      (-swayOmega * swayOmega * (st.swayY - swayTargetY) - 2 * swayZeta * swayOmega * st.swayVY) *
      h;
    st.swayX = clamp(st.swayX + st.swayVX * h, -1.25, 1.25);
    st.swayY = clamp(st.swayY + st.swayVY * h, -1.25, 1.25);

    if (st.rippleEnergy > 0.001) {
      st.rippleAge += h;
      st.rippleEnergy *= Math.exp(-h * 12.0);
      if (st.rippleEnergy < 0.002) st.rippleEnergy = 0;
    }

    const colTargetX = dragging
      ? clamp(-st.swayX * 0.02 * (1 - liquidBlend) - st.velX * 0.002 * liquidBlend, -0.044, 0.044)
      : 0;
    const colTargetY = dragging
      ? clamp(
          -st.swayY * 0.014 * (1 - liquidBlend) - st.velY * 0.0018 * liquidBlend - 0.008,
          -0.042,
          0.026,
        )
      : 0;
    const colOmega = 15.0;
    const colZeta = 0.48;
    st.collarVX +=
      (-colOmega * colOmega * (st.collarX - colTargetX) - 2 * colZeta * colOmega * st.collarVX) * h;
    st.collarVY +=
      (-colOmega * colOmega * (st.collarY - colTargetY) - 2 * colZeta * colOmega * st.collarVY) * h;
    st.collarX = clamp(st.collarX + st.collarVX * h, -0.052, 0.052);
    st.collarY = clamp(st.collarY + st.collarVY * h, -0.048, 0.032);

    stepOneDroplet(st, st.drop1, h, hardBraking, 1.0, false);
    stepOneDroplet(
      st,
      st.drop2,
      h,
      hardBraking,
      0.52,
      st.drop1.phase === 'snap' && st.drop1.age < 0.052,
    );
  }

  const highSpeedBlend = st.liquidEnergy;

  const rippleAmp =
    st.rippleEnergy > 0.002 ? st.rippleEnergy * 0.036 * Math.sin(st.rippleAge * 38.0 + 0.4) : 0;

  const iw = clamp(st.impactWeight, 0, 1);
  let defAx = st.axisX * (1 - iw) + st.impactAxisX * iw;
  let defAy = st.axisY * (1 - iw) + st.impactAxisY * iw;
  const defLen = Math.hypot(defAx, defAy);
  if (defLen > 1e-4) {
    defAx /= defLen;
    defAy /= defLen;
  } else {
    defAx = st.impactAxisX;
    defAy = st.impactAxisY;
  }

  const isQuiet =
    !dragging &&
    speed < 0.04 &&
    st.liquidEnergy < 0.002 &&
    Math.abs(st.stretch) < 0.0015 &&
    Math.abs(st.stretchVel) < 0.01 &&
    Math.abs(st.lift) < 0.0015 &&
    Math.abs(st.liftVel) < 0.01 &&
    Math.hypot(st.swayX, st.swayY) < 0.003 &&
    Math.hypot(st.swayVX, st.swayVY) < 0.02 &&
    st.rippleEnergy < 0.002 &&
    Math.hypot(st.collarX, st.collarY) < 0.001 &&
    Math.hypot(st.collarVX, st.collarVY) < 0.01 &&
    st.drop1.phase === 'idle' &&
    st.drop2.phase === 'idle';

  if (isQuiet) {
    st.velX = 0;
    st.velY = 0;
    st.accX = 0;
    st.accY = 0;
    st.liquidEnergy = 0;
    st.stretch = 0;
    st.stretchVel = 0;
    st.taper = 0;
    st.lift = 0;
    st.liftVel = 0;
    st.swayX = 0;
    st.swayY = 0;
    st.swayVX = 0;
    st.swayVY = 0;
    st.rippleEnergy = 0;
    st.collarX = 0;
    st.collarY = 0;
    st.collarVX = 0;
    st.collarVY = 0;
    st.impactWeight = 0;
  }

  const liftPos = Math.max(st.lift, 0);
  const liftNeg = Math.max(-st.lift, 0);
  const vySoft = st.swayY * (1 - highSpeedBlend);
  const liftScaleY = 0.038 * liftPos - 0.082 * liftNeg + 0.036 * vySoft;
  const liftScaleX = -0.032 * liftPos + 0.076 * liftNeg - 0.032 * vySoft;
  const liftPosY = -0.016 * liftPos - 0.032 * liftNeg - 0.016 * vySoft;

  const leadScale = dragging ? highSpeedBlend * 0.038 : 0;
  const bodyLeadX =
    -st.swayX * 0.028 * (1 - highSpeedBlend) + (speed > 0.5 ? (st.velX / speed) * leadScale : 0);
  const bodyLeadY = speed > 0.5 ? (st.velY / speed) * leadScale : 0;

  const bodyTilt = clamp(
    st.swayX * 0.148 + clamp(st.velX * 0.0032, -0.075, 0.075) * highSpeedBlend,
    -0.22,
    0.22,
  );
  const carryShear = isQuiet ? 0 : clamp(st.swayX * 0.092 * (1 - highSpeedBlend), -0.095, 0.095);
  const gazeBiasX = dragging ? clamp(st.velX / 20, -0.58, 0.58) : 0;
  const gazeBiasY = dragging ? clamp(st.velY / 20, -0.45, 0.45) : 0;
  const eyeBoost = dragging ? st.liquidEnergy * 0.07 : 0;
  const earWindX = clamp(
    st.swayX * 0.85 * (1 - highSpeedBlend) + st.velX * 0.14 * highSpeedBlend - st.collarVX * 0.5,
    -3.5,
    3.5,
  );
  const earWindY = clamp(
    st.swayY * 0.7 * (1 - highSpeedBlend) + st.velY * 0.14 * highSpeedBlend - st.collarVY * 0.5,
    -3.5,
    3.5,
  );
  const collarSwing = clamp(st.collarX * 2.8, -0.24, 0.24);

  return {
    active: !isQuiet,
    dragDeform: isQuiet ? [1, 0, 0, 0] : [defAx, defAy, st.stretch, st.taper * (1 - iw * 0.8)],
    drop1:
      st.drop1.phase === 'idle'
        ? [0, 0, 0, 0]
        : [st.drop1.x, st.drop1.y, st.drop1.radius, st.drop1.blendK],
    drop1Vel:
      st.drop1.phase === 'idle'
        ? [1, 0, 0, 0]
        : [st.drop1.dirX, st.drop1.dirY, st.drop1.elongation, st.drop1.meniscus],
    drop2:
      st.drop2.phase === 'idle'
        ? [0, 0, 0, 0]
        : [st.drop2.x, st.drop2.y, st.drop2.radius, st.drop2.blendK],
    drop2Vel:
      st.drop2.phase === 'idle'
        ? [1, 0, 0, rippleAmp]
        : [st.drop2.dirX, st.drop2.dirY, st.drop2.elongation, rippleAmp],
    dragSecondary: [st.rippleDirX, st.rippleDirY, st.collarX, st.collarY],
    bodyLeadX,
    bodyLeadY,
    liftScaleX,
    liftScaleY,
    liftPosY,
    bodyTilt,
    carryShear,
    gazeBiasX,
    gazeBiasY,
    eyeBoost,
    earWindX,
    earWindY,
    collarSwing,
    impactCount: st.totalImpacts - stepImpactsBefore,
  };
}

function stepOneDroplet(
  st: LiquidDragState,
  drop: SatelliteDroplet,
  h: number,
  hardBraking: boolean,
  massWeight: number,
  staggerHold: boolean,
) {
  if (drop.cooldown > 0) drop.cooldown = Math.max(0, drop.cooldown - h);
  if (drop.phase === 'idle') {
    drop.radius = 0;
    drop.blendK = 0;
    drop.elongation = 0;
    drop.meniscus = 0;
    return;
  }

  drop.age += h;
  const dist = Math.hypot(drop.x, drop.y);
  const radX = dist > 1e-5 ? drop.x / dist : drop.dirX;
  const radY = dist > 1e-5 ? drop.y / dist : drop.dirY;
  const stretchAlign = Math.abs(radX * st.axisX + radY * st.axisY);
  const effectiveBodyR = BODY_SURFACE_R + Math.max(st.stretch, 0) * 0.2 * stretchAlign;

  if (drop.phase === 'out') {
    const dragK = 7.4;
    const vRadNow = drop.vx * radX + drop.vy * radY;
    const brakeAtCap =
      vRadNow > 0 ? smoothstep(drop.maxDist * 0.72, drop.maxDist, dist) * 24.0 * vRadNow : 0;
    drop.vx += (-dragK * drop.vx - radX * brakeAtCap) * h;
    drop.vy += (-dragK * drop.vy - radY * brakeAtCap) * h;

    const catSpeed = Math.hypot(st.velX, st.velY);
    if (
      st.dragging &&
      (st.liquidEnergy > 0.15 || catSpeed > EXTREME_FLING_SPEED * 0.8) &&
      drop.age < drop.maxFlight * 0.85 &&
      dist < drop.maxDist * 0.94
    ) {
      const awayDot = -(st.velX * radX + st.velY * radY) / catSpeed;
      if (awayDot > 0.2) {
        const carry = clamp(catSpeed * 0.34 * awayDot, 0, 9.0);
        drop.vx += radX * carry * h;
        drop.vy += radY * carry * h;
      }
    }

    drop.x += drop.vx * h;
    drop.y += drop.vy * h;

    let newDist = Math.hypot(drop.x, drop.y);
    if (newDist > drop.maxDist) {
      const k = drop.maxDist / newDist;
      drop.x *= k;
      drop.y *= k;
      const vRad = drop.vx * radX + drop.vy * radY;
      if (vRad > 0) {
        drop.vx -= radX * vRad;
        drop.vy -= radY * vRad;
      }
      newDist = drop.maxDist;
    }

    if (newDist > drop.peakDist) drop.peakDist = newDist;
    const radialVel = drop.vx * radX + drop.vy * radY;

    const emerge = smoothstep(0.28, 0.5, newDist);
    drop.radius = drop.baseR * (0.68 + 0.32 * emerge);

    const gap = newDist - (effectiveBodyR + drop.radius);
    if (gap > 0.06) drop.cleared = true;
    const pinch = drop.cleared ? 0 : 1 - smoothstep(-0.03, 0.1, gap);
    drop.blendK = 0.092 * pinch * pinch;
    drop.meniscus = drop.cleared
      ? 0
      : smoothstep(-0.04, 0.025, gap) * (1 - smoothstep(0.025, 0.1, gap));

    const dropSpd = Math.hypot(drop.vx, drop.vy);
    if (dropSpd > 0.6) {
      drop.dirX = drop.vx / dropSpd;
      drop.dirY = drop.vy / dropSpd;
    } else if (catSpeed > 4.0) {
      drop.dirX = st.velX / catSpeed;
      drop.dirY = st.velY / catSpeed;
    } else {
      drop.dirX = radX;
      drop.dirY = radY;
    }
    const slipEl = st.dragging && !hardBraking ? clamp((catSpeed - 6.0) / 36.0, 0, 0.42) : 0;
    const targetEl = clamp(Math.max(dropSpd / 11.0, slipEl), 0, 0.72);
    drop.elongation += (targetEl - drop.elongation) * (1 - Math.exp(-h * 28));

    const catTowardDrop = st.velX * radX + st.velY * radY;
    const reversed = catTowardDrop > 4.0 && drop.age > 0.032;
    const cruisingFast =
      st.dragging &&
      !hardBraking &&
      !reversed &&
      (st.liquidEnergy > 0.25 || catSpeed > EXTREME_FLING_SPEED * 0.85);
    const reachedApex = !cruisingFast && drop.age >= 0.05 && radialVel <= 0.45 && newDist >= 0.56;
    const shouldSnap =
      !staggerHold &&
      (drop.age >= drop.maxFlight || reversed || (hardBraking && drop.age >= 0.048) || reachedApex);

    if (shouldSnap) {
      drop.phase = 'snap';
      drop.age = 0;
      drop.blendK = 0;
      drop.meniscus = 0;
      drop.cleared = true;
      if (radialVel > 0) {
        drop.vx -= radX * radialVel * 0.85;
        drop.vy -= radY * radialVel * 0.85;
      }
    }
    return;
  }

  const toX = -drop.x;
  const toY = -0.02 - drop.y;
  const toDist = Math.hypot(toX, toY);
  const homeX = toDist > 1e-5 ? toX / toDist : -radX;
  const homeY = toDist > 1e-5 ? toY / toDist : -radY;

  const vIn = drop.vx * homeX + drop.vy * homeY;
  const vTanX = drop.vx - homeX * vIn;
  const vTanY = drop.vy - homeY * vIn;
  const tanDamp = Math.exp(-h * 16.0);

  const snapAccel = 86.0 + 420.0 * drop.age + 16.0 / (toDist + 0.14);
  const nextVIn = clamp(vIn + snapAccel * h, -1.5, 28.0);
  drop.vx = homeX * nextVIn + vTanX * tanDamp;
  drop.vy = homeY * nextVIn + vTanY * tanDamp;

  drop.x += drop.vx * h;
  drop.y += drop.vy * h;

  const newDist = Math.hypot(drop.x, drop.y + 0.02);
  const dropSpd = Math.hypot(drop.vx, drop.vy);

  if (dropSpd > 0.5) {
    drop.dirX = drop.vx / dropSpd;
    drop.dirY = drop.vy / dropSpd;
  } else {
    drop.dirX = homeX;
    drop.dirY = homeY;
  }
  const targetEl = clamp(dropSpd / 9.2, 0.22, 0.96);
  drop.elongation += (targetEl - drop.elongation) * (1 - Math.exp(-h * 38));

  const gap = newDist - (effectiveBodyR + drop.baseR);
  const splash = 1 - smoothstep(-0.04, 0.035, gap);
  drop.blendK = 0.068 * splash;
  drop.meniscus = 0;
  drop.radius = drop.baseR * smoothstep(0.18, 0.34, newDist);

  if (newDist <= 0.31 || drop.age > 0.32) {
    const impactEnergy = clamp((dropSpd / 16.0) * massWeight, 0.25, 1.0);
    triggerImpact(st, homeX, homeY, impactEnergy);
    drop.phase = 'idle';
    drop.x = 0;
    drop.y = 0;
    drop.vx = 0;
    drop.vy = 0;
    drop.radius = 0;
    drop.blendK = 0;
    drop.elongation = 0;
    drop.meniscus = 0;
    drop.age = 0;
    drop.cooldown = 0.11;
    drop.cleared = false;
  }
}

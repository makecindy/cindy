import { describe, expect, it } from 'vitest';
import {
  ACCEL_DETACH1,
  ACCEL_LIQUID_ONSET,
  DROP1_BASE_R,
  DROP1_MAX_DIST,
  DROP2_BASE_R,
  DROP2_MAX_DIST,
  EXTREME_FLING_SPEED,
  INERTIA_MIN_SPEED,
  createLiquidDragState,
  stepLiquidDrag,
} from '../catDragLiquid';

const DT = 1 / 60;

describe('Disney inertia/acceleration liquid drag physics (catDragLiquid)', () => {
  it('stays completely neutral at rest', () => {
    const st = createLiquidDragState();
    const out = stepLiquidDrag(st, DT, false, 0, 0);
    expect(out.active).toBe(false);
    expect(out.dragDeform[2]).toBe(0);
    expect(out.dragDeform[3]).toBe(0);
    expect(out.carryShear).toBe(0);
    expect(out.drop1[2]).toBe(0);
    expect(out.drop2[2]).toBe(0);
    expect(out.drop2Vel[3]).toBe(0);
  });

  it('keeps a pure round plush silhouette with zero waterdrop taper or droplets during slow & medium-low carry', () => {
    for (const speedSu of [3.5, 8.0, 14.0]) {
      const st = createLiquidDragState();
      let maxAbsStretch = 0;
      let maxTaper = 0;
      let maxDropR = 0;
      let peakTilt = 0;
      let peakShear = 0;
      let minCollarSwing = 0;
      let minLeadX = 0;

      for (let i = 0; i < 45; i++) {
        const out = stepLiquidDrag(st, DT, true, speedSu, 0.4);
        maxAbsStretch = Math.max(maxAbsStretch, Math.abs(out.dragDeform[2]));
        maxTaper = Math.max(maxTaper, out.dragDeform[3]);
        maxDropR = Math.max(maxDropR, out.drop1[2], out.drop2[2]);
        peakTilt = Math.max(peakTilt, out.bodyTilt);
        peakShear = Math.max(peakShear, out.carryShear);
        minCollarSwing = Math.min(minCollarSwing, out.collarSwing);
        minLeadX = Math.min(minLeadX, out.bodyLeadX);
      }

      expect(maxAbsStretch).toBe(0);
      expect(maxTaper).toBe(0);
      expect(maxDropR).toBe(0);

      expect(peakTilt).toBeGreaterThan(0.03);
      expect(peakTilt).toBeLessThan(0.18);
      expect(peakShear).toBeGreaterThan(0.02);
      expect(minCollarSwing).toBeLessThan(-0.01);
      expect(minLeadX).toBeLessThan(-0.005);

      let minLiftScaleY = 0;
      let maxLiftScaleX = 0;
      let settled = false;
      for (let i = 0; i < 70; i++) {
        const out = stepLiquidDrag(st, DT, false, 0, 0);
        expect(out.dragDeform[2]).toBe(0);
        expect(out.dragDeform[3]).toBe(0);
        expect(out.drop1[2]).toBe(0);
        expect(out.drop2[2]).toBe(0);
        minLiftScaleY = Math.min(minLiftScaleY, out.liftScaleY);
        maxLiftScaleX = Math.max(maxLiftScaleX, out.liftScaleX);
        if (!out.active) {
          settled = true;
          break;
        }
      }
      expect(minLiftScaleY).toBeLessThan(-0.01);
      expect(maxLiftScaleX).toBeGreaterThan(0.01);
      expect(settled).toBe(true);
    }
  });

  it('produces zero waterdrop & zero droplets during smooth steady-velocity cruise (even brisk 1,300 px/s) and resists 1-frame OS polling jitter', () => {
    const st = createLiquidDragState();
    let maxStretch = 0;
    let maxTaper = 0;
    let maxDropR = 0;

    for (let i = 1; i <= 36; i++) {
      const spd = (i / 36) * 24.0;
      const out = stepLiquidDrag(st, DT, true, spd, 0);
      maxStretch = Math.max(maxStretch, Math.abs(out.dragDeform[2]));
      maxTaper = Math.max(maxTaper, out.dragDeform[3]);
      maxDropR = Math.max(maxDropR, out.drop1[2], out.drop2[2]);
    }

    for (let i = 0; i < 60; i++) {
      const instVx = i === 20 ? 0 : i === 21 ? 36 : 24.0;
      const out = stepLiquidDrag(st, DT, true, instVx, 0);
      maxStretch = Math.max(maxStretch, Math.abs(out.dragDeform[2]));
      maxTaper = Math.max(maxTaper, out.dragDeform[3]);
      maxDropR = Math.max(maxDropR, out.drop1[2], out.drop2[2]);
    }

    for (let i = 1; i <= 24; i++) {
      const spd = 24.0 * (1 - i / 24);
      const out = stepLiquidDrag(st, DT, true, spd, 0);
      maxStretch = Math.max(maxStretch, Math.abs(out.dragDeform[2]));
      maxTaper = Math.max(maxTaper, out.dragDeform[3]);
      maxDropR = Math.max(maxDropR, out.drop1[2], out.drop2[2]);
    }
    stepLiquidDrag(st, DT, false, 0, 0);

    expect(maxStretch).toBe(0);
    expect(maxTaper).toBe(0);
    expect(maxDropR).toBe(0);
    expect(ACCEL_DETACH1).toBeGreaterThan(ACCEL_LIQUID_ONSET);
    expect(EXTREME_FLING_SPEED).toBeGreaterThan(INERTIA_MIN_SPEED);
  });

  it('mirrors pendulum carry signs cleanly between left and right drags', () => {
    const stR = createLiquidDragState();
    const stL = createLiquidDragState();
    let outR = stepLiquidDrag(stR, DT, true, 7.5, 0);
    let outL = stepLiquidDrag(stL, DT, true, -7.5, 0);
    for (let i = 0; i < 30; i++) {
      outR = stepLiquidDrag(stR, DT, true, 7.5, 0);
      outL = stepLiquidDrag(stL, DT, true, -7.5, 0);
    }
    expect(outR.bodyTilt).toBeGreaterThan(0.05);
    expect(outL.bodyTilt).toBeCloseTo(-outR.bodyTilt, 5);
    expect(outR.carryShear).toBeGreaterThan(0.03);
    expect(outL.carryShear).toBeCloseTo(-outR.carryShear, 5);
    expect(outR.collarSwing).toBeLessThan(-0.01);
    expect(outL.collarSwing).toBeCloseTo(-outR.collarSwing, 5);
  });

  it('triggers inertial detachment along old momentum on a sharp high-acceleration 180-degree whip reversal', () => {
    const st = createLiquidDragState();
    for (let i = 1; i <= 30; i++) {
      const out = stepLiquidDrag(st, DT, true, (i / 30) * 22.0, 0);
      expect(out.drop1[2]).toBe(0);
    }
    for (let i = 0; i < 15; i++) {
      const out = stepLiquidDrag(st, DT, true, 22.0, 0);
      expect(out.drop1[2]).toBe(0);
      expect(out.dragDeform[3]).toBe(0);
    }

    let sawRightwardInertialDrop = false;
    let sawCleanAirGap = false;
    for (let i = 1; i <= 14; i++) {
      const vx = 22.0 - 48.0 * Math.min(1, i / 7);
      const out = stepLiquidDrag(st, DT, true, vx, 0);
      if (out.drop1[2] > 0 && out.drop1[0] > 0.35) sawRightwardInertialDrop = true;
      const d1 = Math.hypot(out.drop1[0], out.drop1[1]);
      if (out.drop1[2] > 0 && d1 > 0.62 && out.drop1[3] === 0) sawCleanAirGap = true;
    }

    expect(sawRightwardInertialDrop).toBe(true);
    expect(sawCleanAirGap).toBe(true);
  });

  it('cleanly pinches off primary & secondary droplets with zero sticky blendK on a high-acceleration whip', () => {
    const st = createLiquidDragState();
    let sawCleanAirGap1 = false;
    let sawCleanAirGap2 = false;
    let peakDist1 = 0;
    let peakDist2 = 0;
    let peakStretch = 0;

    for (let i = 1; i <= 24; i++) {
      const vx = Math.min(44.0, (i / 9) * 44.0);
      const out = stepLiquidDrag(st, DT, true, vx, 2.0);
      peakStretch = Math.max(peakStretch, out.dragDeform[2]);
      const d1 = Math.hypot(out.drop1[0], out.drop1[1]);
      const d2 = Math.hypot(out.drop2[0], out.drop2[1]);
      peakDist1 = Math.max(peakDist1, d1);
      peakDist2 = Math.max(peakDist2, d2);
      if (out.drop1[2] > 0 && d1 > 0.62 && out.drop1[3] === 0) sawCleanAirGap1 = true;
      if (out.drop2[2] > 0 && d2 > 0.62 && out.drop2[3] === 0) sawCleanAirGap2 = true;
    }

    expect(peakStretch).toBeGreaterThan(0.14);
    expect(peakDist1).toBeGreaterThan(0.66);
    expect(peakDist1).toBeLessThanOrEqual(DROP1_MAX_DIST + 1e-6);
    expect(peakDist2).toBeGreaterThan(0.68);
    expect(peakDist2).toBeLessThanOrEqual(DROP2_MAX_DIST + 1e-6);
    expect(sawCleanAirGap1).toBe(true);
    expect(sawCleanAirGap2).toBe(true);
  });

  it('snaps detached droplets back with accelerating Fast-In spacing and fires an impact squash + ripple', () => {
    const st = createLiquidDragState();
    for (let i = 1; i <= 14; i++) {
      stepLiquidDrag(st, DT, true, Math.min(42.0, (i / 8) * 42.0), 0);
    }
    expect(st.drop1.phase).toBe('out');
    expect(Math.hypot(st.drop1.x, st.drop1.y)).toBeGreaterThan(0.62);

    const snapSteps: number[] = [];
    let prevDist = Math.hypot(st.drop1.x, st.drop1.y);
    let minStretchAfterImpact = 0;
    let peakRipple = 0;
    let impactFrame = -1;

    for (let i = 0; i < 45; i++) {
      const out = stepLiquidDrag(st, DT, false, 0, 0);
      if (st.drop1.phase === 'snap') {
        const d = Math.hypot(st.drop1.x, st.drop1.y);
        snapSteps.push(prevDist - d);
        prevDist = d;
      }
      if (out.impactCount > 0 && impactFrame < 0) {
        impactFrame = i;
      }
      if (impactFrame >= 0) {
        minStretchAfterImpact = Math.min(minStretchAfterImpact, out.dragDeform[2]);
        peakRipple = Math.max(peakRipple, Math.abs(out.drop2Vel[3]));
      }
    }

    expect(impactFrame).toBeGreaterThanOrEqual(0);
    expect(impactFrame).toBeLessThan(16);
    expect(snapSteps.length).toBeGreaterThanOrEqual(3);
    expect(snapSteps[snapSteps.length - 1]).toBeGreaterThan(snapSteps[0] * 1.5);
    expect(minStretchAfterImpact).toBeLessThan(-0.08);
    expect(peakRipple).toBeGreaterThan(0.01);
  });

  it('strictly respects safe transparent canvas bounds under extreme 360-degree flings and settles cleanly', () => {
    const st = createLiquidDragState();
    let maxReach = 0;
    for (let i = 0; i < 180; i++) {
      const a = i * 0.23;
      const out = stepLiquidDrag(st, DT, true, Math.cos(a) * 90, Math.sin(a) * 90);
      if (out.drop1[2] > 0) {
        const tailReach = out.drop1[2] * (1 + 1.55 * out.drop1Vel[2]);
        maxReach = Math.max(maxReach, Math.hypot(out.drop1[0], out.drop1[1]) + tailReach);
      }
      if (out.drop2[2] > 0) {
        const tailReach = out.drop2[2] * (1 + 1.55 * out.drop2Vel[2]);
        maxReach = Math.max(maxReach, Math.hypot(out.drop2[0], out.drop2[1]) + tailReach);
      }
    }
    expect(maxReach).toBeLessThan(1.22);
    expect(DROP1_BASE_R).toBeGreaterThan(DROP2_BASE_R);

    let settled = false;
    for (let i = 0; i < 66; i++) {
      const out = stepLiquidDrag(st, DT, false, 0, 0);
      if (!out.active) {
        settled = true;
        break;
      }
    }
    expect(settled).toBe(true);
  });
});

it('recovers after invalid or coalesced pointer samples', () => {
  const state = createLiquidDragState();
  for (const [dt, x, y] of [
    [NaN, Infinity, -Infinity],
    [1 / 60, 1e12, -1e12],
    [1 / 30, 0, 0],
  ]) {
    const output = stepLiquidDrag(state, dt, true, x, y);
    expect(output.dragDeform.every(Number.isFinite)).toBe(true);
    expect(output.drop1.every(Number.isFinite)).toBe(true);
  }
});

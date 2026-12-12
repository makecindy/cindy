import { useEffect, useRef, useState } from 'react';

import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { HIDDEN_ANIMATION_ATTR, isWindowHidden } from '@/lib/hiddenAnimationGate';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { themeService } from '@/themes/theme-service';
import { cn } from '@/lib/utils';
import { companionFrames } from '@/features/bots/animated-avatar/companionFrame';
import type { CompanionCatState } from '@/features/bots/companionCatState';
import { exceedsCatTapSlop, isCatTap, listenPoseFromDirection, registerCatTap } from './catPose3d';
import { createLiquidDragState, stepLiquidDrag, type LiquidDragOutput } from './catDragLiquid';

export interface CindyCatSdfPetProps {
  size?: number;
  companionState?: CompanionCatState;
  interactive?: boolean;
  priority?: 'high' | 'normal';
  still?: boolean;
  className?: string;
  testId?: string;
  driveRef?: { readonly current: CindyCatDrive | null };
  onWindowDrag?: (phase: 'start' | 'move' | 'end', screenX: number, screenY: number) => void;
  inputLocked?: boolean;
  overscan?: number;
  paletteKey?: string;
}

export interface CindyCatDrive {
  gaze: { x: number; y: number; strength: number; near: boolean; at: number } | null;
  listen: { x: number; y: number } | null;

}

export const MAX_WEBGL_INSTANCES = 10;

interface WebglLease {
  id: number;
  priority: 'high' | 'normal';
  visible: boolean;
  evict: (lease: WebglLease) => void;
}

interface WebglWaiter {
  id: number;
  priority: 'high' | 'normal';
  visible: boolean;
  wake: () => void;
}

let nextLeaseId = 1;
const activeLeases = new Map<number, WebglLease>();
const discardedCanvases = new WeakSet<HTMLCanvasElement>();
const waitingLeases = new Map<number, WebglWaiter>();

function replaceableLease(priority: WebglLease['priority']): WebglLease | undefined {
  let lowerPriority: WebglLease | undefined;
  for (const lease of activeLeases.values()) {
    if (!lease.visible) return lease;
    if (!lowerPriority && priority === 'high' && lease.priority === 'normal') lowerPriority = lease;
  }
  return lowerPriority;
}

function notifyNextWaitingLease(): void {
  if (waitingLeases.size === 0) return;
  let best: WebglWaiter | null = null;
  for (const waiter of waitingLeases.values()) {
    if (!waiter.visible) continue;
    if (!best) {
      best = waiter;
      continue;
    }
    if (waiter.priority === 'high' && best.priority !== 'high') {
      best = waiter;
    }
  }
  if (best && (activeLeases.size < MAX_WEBGL_INSTANCES || replaceableLease(best.priority))) {
    waitingLeases.delete(best.id);
    best.wake();
  }
}

function tryAcquireWebglSlot(
  id: number,
  priority: 'high' | 'normal',
  visible: boolean,
  evict: WebglLease['evict'],
): boolean {
  if (activeLeases.has(id)) return true;
  if (activeLeases.size < MAX_WEBGL_INSTANCES) {
    activeLeases.set(id, { id, priority, visible, evict });
    waitingLeases.delete(id);
    return true;
  }
  const victim = visible && replaceableLease(priority);
  if (victim) {
    activeLeases.delete(victim.id);
    victim.evict(victim);
    activeLeases.set(id, { id, priority, visible, evict });
    waitingLeases.delete(id);
    return true;
  }
  return false;
}

function releaseWebglSlot(id: number): void {
  const had = activeLeases.delete(id);
  waitingLeases.delete(id);
  if (had) notifyNextWaitingLease();
}

const HIGH_PRIORITY_STATES: ReadonlySet<CompanionCatState> = new Set([
  'voice',
  'offline',
  'awaiting',
  'error',
]);

const ACTIVE_WORK_STATES: ReadonlySet<CompanionCatState> = new Set([
  'thinking',
  'replying',
  'searching',
  'working',
  'awaiting',
  'voice',
]);

const MIN_DWELL_MS: Partial<Record<CompanionCatState, number>> = {
  searching: 1150,
  working: 1600,
  replying: 1050,
};

const DONE_DISPLAY_MS = 2800;

export interface CompanionDwellTracker {
  effective: CompanionCatState;
  enteredAt: number;
  doneUntil: number;
  lastRaw: CompanionCatState;
}

export function createCompanionDwellTracker(initial: CompanionCatState, nowMs: number): CompanionDwellTracker {
  return {
    effective: initial,
    enteredAt: nowMs,
    doneUntil: initial === 'done' ? nowMs + DONE_DISPLAY_MS : -9999,
    lastRaw: initial,
  };
}

export function resolveCompanionDwellState(
  tracker: CompanionDwellTracker,
  raw: CompanionCatState,
  nowMs: number,
): CompanionCatState {
  const prevRaw = tracker.lastRaw;
  tracker.lastRaw = raw;

  if (HIGH_PRIORITY_STATES.has(raw)) {
    tracker.doneUntil = -9999;
    if (tracker.effective !== raw) {
      tracker.effective = raw;
      tracker.enteredAt = nowMs;
    }
    return raw;
  }

  if (
    (raw === 'done' || raw === 'idle') &&
    (ACTIVE_WORK_STATES.has(prevRaw) || ACTIVE_WORK_STATES.has(tracker.effective)) &&
    tracker.effective !== 'done'
  ) {
    const minHold = MIN_DWELL_MS[tracker.effective] ?? 0;
    const heldFor = nowMs - tracker.enteredAt;
    if (heldFor < minHold) {
      tracker.doneUntil = tracker.enteredAt + minHold + DONE_DISPLAY_MS;
      return tracker.effective;
    }
    tracker.effective = 'done';
    tracker.enteredAt = nowMs;
    tracker.doneUntil = nowMs + DONE_DISPLAY_MS;
    return 'done';
  }

  const curMinHold = MIN_DWELL_MS[tracker.effective] ?? 0;
  if (curMinHold > 0 && raw !== tracker.effective && nowMs - tracker.enteredAt < curMinHold) {
    const isAnotherWorkState = raw === 'searching' || raw === 'working' || raw === 'replying';
    if (!isAnotherWorkState || nowMs - tracker.enteredAt < 450) {
      return tracker.effective;
    }
  }

  if (raw === 'listening') {
    tracker.doneUntil = -9999;
    if (tracker.effective !== 'listening') {
      tracker.effective = 'listening';
      tracker.enteredAt = nowMs;
    }
    return 'listening';
  }

  if (raw === 'done' || raw === 'idle') {
    if (nowMs < tracker.doneUntil) {
      if (tracker.effective !== 'done') {
        tracker.effective = 'done';
        tracker.enteredAt = nowMs;
      }
      return 'done';
    }
    if (tracker.effective !== 'idle') {
      tracker.effective = 'idle';
      tracker.enteredAt = nowMs;
    }
    return 'idle';
  }

  if (tracker.effective !== raw) {
    tracker.effective = raw;
    tracker.enteredAt = nowMs;
    if (ACTIVE_WORK_STATES.has(raw)) {
      tracker.doneUntil = -9999;
    }
  }
  return tracker.effective;
}

const VS_SRC = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const FS_SRC = `#version 300 es
precision highp float;

out vec4 fragColor;

uniform vec2  u_res;
uniform float u_dark;
uniform vec4 u_body;
uniform vec4 u_collar;
uniform vec4 u_eyes;
uniform vec4 u_outline;
uniform int   u_phase;      // 0=cat face, 1=thinking 3-dot, 2=alert !, 3=voice wave

uniform vec2  u_pos;
uniform vec2  u_scale;
uniform float u_tilt;
uniform float u_shear;
uniform float u_taper;
uniform vec2  u_look;
uniform vec2  u_lid;
uniform float u_eyePulse;
uniform float u_susp;
uniform float u_shock;
uniform float u_happy;
uniform float u_angry;
uniform float u_sleep;
uniform float u_listen;
uniform float u_focus;      // 0..1 calm narrowed focused working eyes
uniform float u_earAsym;    // -1..1 clean asymmetric ear cock
uniform float u_earBoost;   // 0..1+ right listening ear stretch + left ear tuck
uniform float u_pawShow;    // 0..1 liquid SDF typing paws (working only)
uniform vec2  u_pawLift;    // x=left paw lift 0..1, y=right paw lift 0..1
uniform float u_morph;
uniform float u_bounceT;
uniform float u_earTwitch;
uniform float u_earLag;
uniform float u_earSway;
uniform float u_earSide;       // -1..1 which ear is the big listening ear (+1 = right, 0 = both forward)
uniform vec4  u_dragDeform;    // xy=motion/impact axis, z=signed stretch (+streamline/-squash), w=teardrop taper
uniform vec4  u_drop1;         // xy=primary droplet center (p - u_pos), z=radius, w=dynamic smin k
uniform vec4  u_drop1Vel;      // xy=travel dir, z=streak elongation, w=pinch meniscus
uniform vec4  u_drop2;         // xy=secondary micro-drop center (p - u_pos), z=radius, w=dynamic smin k
uniform vec4  u_drop2Vel;      // xy=travel dir, z=streak elongation, w=capillary impact ripple amp
uniform vec4  u_dragSecondary; // xy=impact ripple dir, zw=collar inertial lag offset
uniform float u_collarSwing;   // extra inertial collar roll during drag
uniform float u_frame;         // canvas overscan factor (1 = cat fills the canvas as before)

const float PI = 3.14159265359;
// Pseudo-3D head sphere: gaze turns the whole face (eyes, ears, collar) around this sphere.
const float HEAD_SPHERE_R = 0.415;
const float GAZE_YAW = 0.46;
const float GAZE_PITCH = 0.34;

float opUnion(float d1, float d2) {
  return min(d1, d2);
}
float opIntersection(float d1, float d2) {
  return max(d1, d2);
}
float opSmoothUnion(float d1, float d2, float k) {
  if (k <= 0.0001) return min(d1, d2);
  float h = clamp(0.5 + 0.5 * (d2 - d1) / k, 0.0, 1.0);
  return mix(d2, d1, h) - k * h * (1.0 - h);
}
vec2 opSmoothUnionH(float d1, float d2, float k) {
  if (k <= 0.0001) return vec2(min(d1, d2), d1 < d2 ? 1.0 : 0.0);
  float h = clamp(0.5 + 0.5 * (d2 - d1) / k, 0.0, 1.0);
  return vec2(mix(d2, d1, h) - k * h * (1.0 - h), h);
}
float opSmoothSubtraction(float dCut, float dBase, float k) {
  if (k <= 0.0001) return max(-dCut, dBase);
  float h = clamp(0.5 - 0.5 * (dBase + dCut) / k, 0.0, 1.0);
  return mix(dBase, -dCut, h) + k * h * (1.0 - h);
}

mat2 rotate2(float a) {
  float c = cos(a), s = sin(a);
  return mat2(c, -s, s, c);
}
float sdCircle(vec2 p, float r) {
  return length(p) - r;
}
float sdPill(vec2 p, float halfLen, float r) {
  p.y -= clamp(p.y, -halfLen, halfLen);
  return length(p) - r;
}
float sdArc(vec2 p, vec2 sc, float ra, float rb) {
  p.x = abs(p.x);
  bool cap = sc.y * p.x > sc.x * p.y;
  return (cap ? length(p - sc * ra) : abs(length(p) - ra)) - rb;
}
float sdUnevenCapsule(vec2 p, float r1, float r2, float h) {
  p.x = abs(p.x);
  float b = (r1 - r2) / h;
  float a = sqrt(max(1.0 - b * b, 0.0));
  float k = dot(p, vec2(-b, a));
  if (k < 0.0) return length(p) - r1;
  if (k > a * h) return length(p - vec2(0.0, h)) - r2;
  return dot(p, vec2(a, b)) - r1;
}

vec3 projectSphereEye(vec2 baseXY, float yaw, float pitch, float radius) {
  float nx = clamp(baseXY.x / radius, -0.88, 0.88);
  float ny = clamp(baseXY.y / radius, -0.88, 0.88);
  float nz = sqrt(max(0.04, 1.0 - nx * nx - ny * ny));
  float cp = cos(pitch), sp = sin(pitch);
  float y1 = ny * cp + nz * sp;
  float z1 = -ny * sp + nz * cp;
  float cy = cos(yaw), sy = sin(yaw);
  float x2 = nx * cy + z1 * sy;
  float z2 = -nx * sy + z1 * cy;
  return vec3(x2 * radius, y1 * radius, clamp(z2, 0.45, 1.0));
}

// Rotates a point of the head sphere (given by its front-view xy) by yaw/pitch and returns the
// projected xy plus raw depth before (z) and after (w) the turn, for near-large / far-small scaling.
vec4 projectSpherePoint(vec2 baseXY, float yaw, float pitch, float radius) {
  float nx = clamp(baseXY.x / radius, -0.94, 0.94);
  float ny = clamp(baseXY.y / radius, -0.94, 0.94);
  float nz = sqrt(max(0.02, 1.0 - nx * nx - ny * ny));
  float cp = cos(pitch), sp = sin(pitch);
  float y1 = ny * cp + nz * sp;
  float z1 = -ny * sp + nz * cp;
  float cy = cos(yaw), sy = sin(yaw);
  float x2 = nx * cy + z1 * sy;
  float z2 = -nx * sy + z1 * cy;
  return vec4(x2 * radius, y1 * radius, nz, z2);
}

struct CatSprite {
  float dBody;
  float dEyes;
  float dCollar;
};

float evalSmoothCatEar(vec2 q, float side, float effTaper, float susp, float shock, float happy, float angry, float sleep, float listen, float focus, float earOutShift, float earMelt) {
  float yNormRoot = 0.48;
  float taperForRoot = effTaper * (effTaper < 0.0 ? 0.55 : 0.85);
  float wfRoot = max(u_scale.x * (1.0 - taperForRoot * yNormRoot), 0.66);

  float flatAmt = max(shock, angry * 0.92);
  float suspX = (side < 0.0 ? 0.032 : -0.006) * susp;
  float suspY = (side < 0.0 ? -0.016 : 0.012) * susp;
  // The listening ear faces the sound: u_earSide picks which ear stretches (0 = both perk forward).
  float facing = clamp(side * u_earSide, -1.0, 1.0);
  float bigEar = u_earBoost * (max(facing, 0.0) + 0.35 * (1.0 - abs(facing)));
  float smlEar = u_earBoost * max(-facing, 0.0);
  float anchorX = (0.226 + flatAmt * 0.078 + focus * 0.022 + sleep * 0.020 - bigEar * 0.006 + smlEar * 0.012 + suspX) * wfRoot * 1.13 + earOutShift;
  float anchorY = (0.160 - flatAmt * 0.034 - focus * 0.016 - happy * 0.006 - sleep * 0.020 + listen * 0.016 + bigEar * 0.018 - smlEar * 0.014 + suspY) * u_scale.y - 0.025 * u_scale.y;
  anchorY = mix(anchorY, 0.02, earMelt);

  // Pseudo-3D: the ear roots ride the head sphere with the gaze (yaw/pitch). The ear turning
  // away slides toward the rim and shrinks, the near ear swings in and grows; looking up or down
  // foreshortens both ears.
  float yaw = u_look.x * GAZE_YAW;
  float pitch = u_look.y * GAZE_PITCH;
  vec4 er = projectSpherePoint(vec2(anchorX * side, anchorY), yaw, pitch, HEAD_SPHERE_R);
  float earFollow = 0.72 * (1.0 - earMelt);
  // Sliding outward past the rim would bulge the cheek: the far ear mostly shrinks behind it.
  float dxSide = (er.x - anchorX * side) * side;
  anchorX += dxSide * earFollow * (dxSide > 0.0 ? 0.42 : 1.0);
  anchorY += (er.y - anchorY) * earFollow;
  float depthK = mix(1.0, clamp(mix(1.0, er.w / max(er.z, 0.1), 0.62), 0.7, 1.18), 1.0 - earMelt);
  // A listening ear stays fully pricked toward the sound even when the head turns that way.
  depthK = mix(depthK, max(depthK, 1.0), clamp(bigEar, 0.0, 1.0));
  float pitchK = 1.0 - (0.30 * max(pitch, 0.0) + 0.20 * max(-pitch, 0.0)) * (1.0 - earMelt);

  vec2 ep = vec2(q.x * side - anchorX, q.y - anchorY);

  float twitch = (facing >= 0.0) ? u_earTwitch : -u_earTwitch * 0.22;
  float taperTilt = clamp(effTaper * 0.22, -0.10, 0.12);
  float suspAng = (side < 0.0 ? -0.26 : 0.16) * susp;
  float airplaneAng = -0.58 * shock - 0.50 * angry;
  float focusAng = -0.20 * focus;
  float happyAng = -0.06 * happy - 0.22 * sleep;
  float listenAng = mix(0.08, 0.14, clamp(0.5 + 0.5 * facing, 0.0, 1.0)) * listen + 0.08 * bigEar - 0.18 * smlEar;
  float asymAng = u_earAsym * side * 0.16;
  float dynLag = u_earLag * 0.95 + u_earSway * side * 0.85;
  float ang = -0.25 + taperTilt + suspAng + airplaneAng + focusAng + happyAng + listenAng + asymAng + twitch + dynLag;
  ep = rotate2(ang) * ep;

  float earH = mix(0.205, 0.05, earMelt) * mix(1.0, 1.07, listen) * (1.0 + 0.44 * bigEar - 0.36 * smlEar) * mix(1.0, 0.98, flatAmt) * depthK * pitchK;
  float r1 = mix(0.118, 0.06, earMelt) * (1.0 + 0.26 * bigEar - 0.16 * smlEar) * mix(1.0, depthK, 0.7);
  float r2 = mix(0.050, 0.03, earMelt) * (1.0 + 0.06 * bigEar - 0.16 * smlEar) * mix(1.0, 0.90, flatAmt) * mix(1.0, depthK, 0.7);

  float yFrac = clamp(ep.y / max(earH, 0.01), 0.0, 1.0);
  ep.x -= 0.13 * yFrac * yFrac * earH;
  return sdUnevenCapsule(ep, r1, r2, earH);
}

// Volume-conserving hydrodynamic teardrop warp along axis:
// st > 0 stretches along motion with plump leading dome and streamlined trailing taper;
// st < 0 squashes symmetrically along impact axis and widens perpendicularly.
vec3 warpLiquidFlow(vec2 q, vec2 axis, float st, float tp) {
  vec2 perp = vec2(-axis.y, axis.x);
  vec2 qf = vec2(dot(q, axis), dot(q, perp));
  float sx = 1.0 + st;
  float sy = pow(max(sx, 0.62), -0.80);
  float uN = clamp(qf.x / max(0.42 * sx, 0.12), -1.25, 1.25);
  float uTail = smoothstep(0.0, 1.15, -uN);
  float uNose = smoothstep(0.0, 0.85,  uN);
  float localPerp = max(sy * (1.0 + 0.08 * tp * uNose - 0.30 * tp * uTail), 0.46);
  float localAxial = mix(sx * (1.0 + 0.11 * tp), sx * (1.0 - 0.05 * tp), smoothstep(-0.20, 0.20, qf.x));
  vec2 uf = vec2(qf.x / localAxial, qf.y / localPerp);
  vec2 outQ = axis * uf.x + perp * uf.y;
  return vec3(outQ, min(localAxial, localPerp));
}

// Area-preserving aerodynamic ink droplet (rounded leading dome + sleek velocity-tapered tail).
float evalInkDroplet(vec2 pRel, vec2 c, float r, vec2 dir, float el) {
  vec2 d = pRel - c;
  vec2 lp = vec2(dot(d, dir), dot(d, vec2(-dir.y, dir.x)));
  float rFront = r * mix(1.0, 0.86, el);
  float rBack  = r * mix(1.0, 0.24, el);
  float halfLen = r * (2.25 * el);
  vec2 capP = vec2(lp.y, -(lp.x - halfLen * 0.30));
  return sdUnevenCapsule(capP, rFront, rBack, max(halfLen, 0.0005));
}

CatSprite evalCatSprite(vec2 p, float px) {
  CatSprite cs;
  vec2 pRel = p - u_pos;
  mat2 invTilt = rotate2(-u_tilt);
  vec2 q = invTilt * pRel;
  q.x -= q.y * u_shear;

  vec2 dragAxis = invTilt * u_dragDeform.xy;
  // Slightly soften pure vertical stretch so downward flings keep adorable round-cat proportions.
  float vertDamp = mix(1.0, 0.78, abs(dragAxis.y) * smoothstep(0.0, 0.25, u_dragDeform.z));
  float stDrag = u_dragDeform.z * vertDamp;
  float tpDrag = u_dragDeform.w * mix(1.0, 0.76, abs(dragAxis.y));
  bool hasFlow = abs(stDrag) > 0.0005 || tpDrag > 0.0005;

  vec2 qBody = q;
  float flowScale = 1.0;
  vec2 qEar = q;
  vec2 qEyeWarp = q;
  vec2 qColWarp = q;
  float colFlowScale = 1.0;
  if (hasFlow) {
    vec3 wfBody = warpLiquidFlow(q, dragAxis, stDrag, tpDrag);
    qBody = wfBody.xy;
    flowScale = wfBody.z;
    // Ears track the head dome smoothly without pinching together on downward drags.
    qEar = warpLiquidFlow(q, dragAxis, stDrag * 0.62, tpDrag * 0.16).xy;
    // Eyes stay razor-clean & readable: only gentle symmetric squash/stretch, zero asymmetric taper.
    qEyeWarp = warpLiquidFlow(q, dragAxis, stDrag * 0.28, 0.0).xy;
    // Collar follows the streamlined chin softly so it never protrudes behind a deformed lump.
    vec3 wfCol = warpLiquidFlow(q, dragAxis, stDrag * 0.65, tpDrag * 0.35);
    qColWarp = wfCol.xy;
    colFlowScale = wfCol.z;
  }

  float baseR = 0.395;
  float yNorm = clamp(qBody.y / max(baseR * u_scale.y, 0.05), -1.15, 1.15);
  float yNormTaper = (yNorm > 0.0 && u_taper < 0.0) ? yNorm * 0.55 : yNorm;
  float widthFactor = max(u_scale.x * (1.0 - u_taper * yNormTaper), 0.60);
  float bottomSettle = max(u_taper, 0.0) * 0.12 * max(-yNorm, 0.0);

  vec2 qHead = vec2(qBody.x / (widthFactor * 1.13), qBody.y / (u_scale.y * (1.0 - bottomSettle)));
  float distScale = min(min(widthFactor * 1.13, u_scale.y), 1.0);
  float dHead = sdCircle(qHead + vec2(0.0, 0.025), baseR) * distScale * flowScale;

  // Glossy lowest-mode surface-tension impact wave (localized smooth dimple + clean oval rebound,
  // zero high-frequency spikes near the ears).
  float ripAmp = u_drop2Vel.w;
  if (abs(ripAmp) > 0.0005) {
    vec2 impDir = invTilt * u_dragSecondary.xy;
    vec2 pDir = normalize(qBody + vec2(1e-5));
    float align = dot(pDir, impDir);
    float dimple = smoothstep(0.20, 1.0, align);
    float quad = 2.0 * align * align - 1.0; // smooth cos(2*theta) volume-conserving liquid mode
    dHead -= ripAmp * (0.55 * dimple + 0.45 * quad);
  }

  float dEars = opUnion(
    evalSmoothCatEar(qEar, -1.0, u_taper, u_susp, u_shock, u_happy, u_angry, u_sleep, u_listen, u_focus, 0.0, 0.0),
    evalSmoothCatEar(qEar,  1.0, u_taper, u_susp, u_shock, u_happy, u_angry, u_sleep, u_listen, u_focus, 0.0, 0.0)
  );
  cs.dBody = opSmoothUnion(dHead, dEars, 0.056);

  // Detached satellite ink droplets in un-tilted world space (pRel = p - u_pos).
  // Dynamic k (u_drop*.w) drops strictly to 0 in open air so drops snap free cleanly and whip back
  // as sleek speed streaks with zero sticky bridge!
  if (u_drop1.z > 0.002) {
    float d1 = evalInkDroplet(pRel, u_drop1.xy, u_drop1.z, u_drop1Vel.xy, u_drop1Vel.z);
    cs.dBody = opSmoothUnion(cs.dBody, d1, u_drop1.w);
  }
  if (u_drop2.z > 0.002) {
    float d2 = evalInkDroplet(pRel, u_drop2.xy, u_drop2.z, u_drop2Vel.xy, u_drop2Vel.z);
    cs.dBody = opSmoothUnion(cs.dBody, d2, u_drop2.w);
  }

  // Pseudo-3D collar: the red band wraps the lower sphere, so a turn slides it along the head's
  // curvature toward the gaze and narrows it; lifting the chin rolls more of it into view, while
  // looking down tucks it under the chin. Drag sway swings it with weighted phase lag.
  float yaw = u_look.x * GAZE_YAW;
  float pitch = u_look.y * GAZE_PITCH;
  vec2 colLag = invTilt * u_dragSecondary.zw;
  vec2 qHeadCol = vec2(qColWarp.x / (widthFactor * 1.13), qColWarp.y / (u_scale.y * (1.0 - bottomSettle)));
  vec2 colQ = qHeadCol - colLag + vec2(0.0, 0.044);
  colQ = rotate2(yaw * 0.62 + u_earSway * 0.85 + u_collarSwing) * colQ;
  colQ.x /= mix(1.0, cos(yaw), 0.85);
  colQ.y += pitch * 0.045;
  vec2 pColFlip = vec2(colQ.x / 0.91, -colQ.y);
  float apCol = clamp(0.86 + pitch * 0.30 - abs(yaw) * 0.10, 0.58, 1.02);
  float colThick = 0.065 * clamp(1.0 + pitch * 0.55, 0.78, 1.2);
  cs.dCollar = sdArc(pColFlip, vec2(sin(apCol), cos(apCol)), 0.372, colThick) * 0.91 * distScale * colFlowScale * mix(1.0, cos(yaw), 0.85);

  vec2 qHeadEye = vec2(qEyeWarp.x / (widthFactor * 1.13), qEyeWarp.y / (u_scale.y * (1.0 - bottomSettle)));

  float eyeClip = dHead + mix(0.028, 0.036, u_shock);
  if (eyeClip >= px * 0.9) {
    cs.dEyes = eyeClip;
    return cs;
  }

  float eyeSep = mix(0.162, 0.174, u_shock);
  float baseEyeY = -0.032 + u_happy * 0.018 - u_susp * 0.008 - u_sleep * 0.028 - u_focus * 0.014;
  vec3 spL = projectSphereEye(vec2(-eyeSep, baseEyeY), yaw, pitch, HEAD_SPHERE_R);
  vec3 spR = projectSphereEye(vec2( eyeSep, baseEyeY), yaw, pitch, HEAD_SPHERE_R);
  vec2 cL = spL.xy;
  vec2 cR = spR.xy;
  float foreL = mix(1.0, spL.z, 0.58);
  float foreR = mix(1.0, spR.z, 0.58);

  float lidL = clamp(u_lid.x, 0.05, 1.14);
  float lidR = clamp(u_lid.y, 0.05, 1.14);

  float pulse = u_eyePulse;
  float baseRad = mix(0.044, 0.072, u_shock) * pulse;
  float baseHL  = mix(0.064, 0.080, u_shock) * pulse;

  float radL = baseRad * mix(1.0, 1.18, u_susp) * mix(1.0, 0.96, u_angry) * mix(1.0, 1.06, u_focus);
  float radR = baseRad * mix(1.0, 0.86, u_susp) * mix(1.0, 0.96, u_angry) * mix(1.0, 1.06, u_focus);
  float lenL = baseHL  * mix(1.0, 0.45, u_susp) * mix(1.0, 0.32, u_focus) * clamp(lidL, 0.0, 1.0);
  float lenR = baseHL  * mix(1.0, 0.14, u_susp) * mix(1.0, 0.32, u_focus) * clamp(lidR, 0.0, 1.0);

  vec2 pL = rotate2( u_susp * 0.16 + u_focus * 0.14) * (qHeadEye - cL);
  vec2 pR = rotate2(-u_susp * 0.14 - u_focus * 0.14) * (qHeadEye - cR);

  float eyeXSL = foreL * mix(1.16, 1.0, clamp(lidL, 0.0, 1.0)) * mix(1.0, 1.16, u_focus);
  float eyeXSR = foreR * mix(1.16, 1.0, clamp(lidR, 0.0, 1.0)) * mix(1.0, 1.16, u_focus);
  float eyeYSL = mix(0.12, 1.0, lidL) * mix(1.0, 0.72, u_focus);
  float eyeYSR = mix(0.12, 1.0, lidR) * mix(1.0, 0.72, u_focus);

  float dEyeL = sdPill(vec2(pL.x / eyeXSL, pL.y / eyeYSL), lenL, radL) * min(eyeXSL, eyeYSL) * distScale;
  float dEyeR = sdPill(vec2(pR.x / eyeXSR, pR.y / eyeYSR), lenR, radR) * min(eyeXSR, eyeYSR) * distScale;

  float effSuspLid = u_susp * (1.0 - smoothstep(0.0, 0.55, u_shock));
  if (effSuspLid > 0.0005) {
    float lidYL = mix(0.28, 0.055, effSuspLid);
    float lidYR = mix(0.28, 0.004, effSuspLid);
    float dLidL = -(pL.y - lidYL + pL.x * 0.10 * effSuspLid);
    float dLidR = -(pR.y - lidYR - pR.x * 0.16 * effSuspLid);
    dEyeL = opSmoothSubtraction(dLidL, dEyeL, 0.006);
    dEyeR = opSmoothSubtraction(dLidR, dEyeR, 0.006);
  }

  float effFocus = u_focus * (1.0 - smoothstep(0.0, 0.55, u_shock));
  if (effFocus > 0.0005) {
    float fLidY = mix(0.28, 0.024, effFocus);
    float dFocL = -(pL.y - fLidY + pL.x * 0.28 * effFocus);
    float dFocR = -(pR.y - fLidY - pR.x * 0.28 * effFocus);
    dEyeL = opSmoothSubtraction(dFocL, dEyeL, 0.006);
    dEyeR = opSmoothSubtraction(dFocR, dEyeR, 0.006);
  }

  float effAngry = u_angry * (1.0 - smoothstep(0.0, 0.55, u_shock));
  if (effAngry > 0.0005) {
    float aLidY = mix(0.28, -0.002, effAngry);
    float dAngL = -(pL.y - aLidY + pL.x * 0.78 * effAngry);
    float dAngR = -(pR.y - aLidY - pR.x * 0.78 * effAngry);
    dEyeL = opSmoothSubtraction(dAngL, dEyeL, 0.005);
    dEyeR = opSmoothSubtraction(dAngR, dEyeR, 0.005);
  }

  if (u_happy > 0.002) {
    float ap = mix(0.45, 1.42, u_happy);
    vec2 sc = vec2(sin(ap), cos(ap));
    float ra = mix(0.030, 0.070, u_happy) * pulse;
    float rb = mix(0.030, 0.024, u_happy);
    vec2 hPL = vec2((qHeadEye.x - cL.x) / foreL, qHeadEye.y - (cL.y - 0.028));
    vec2 hPR = vec2((qHeadEye.x - cR.x) / foreR, qHeadEye.y - (cR.y - 0.028));
    dEyeL = mix(dEyeL, sdArc(hPL, sc, ra, rb) * foreL * distScale, u_happy);
    dEyeR = mix(dEyeR, sdArc(hPR, sc, ra, rb) * foreR * distScale, u_happy);
  }

  if (u_sleep > 0.002) {
    float apS = mix(0.35, 1.24, u_sleep);
    vec2 scS = vec2(sin(apS), cos(apS));
    float raS = mix(0.032, 0.065, u_sleep);
    float rbS = mix(0.024, 0.017, u_sleep);
    vec2 sPL = vec2((qHeadEye.x - cL.x) / foreL, -(qHeadEye.y - (cL.y + 0.028)));
    vec2 sPR = vec2((qHeadEye.x - cR.x) / foreR, -(qHeadEye.y - (cR.y + 0.028)));
    dEyeL = mix(dEyeL, sdArc(sPL, scS, raS, rbS) * foreL * distScale, u_sleep);
    dEyeR = mix(dEyeR, sdArc(sPR, scS, raS, rbS) * foreR * distScale, u_sleep);
  }

  cs.dEyes = opIntersection(opUnion(dEyeL, dEyeR), eyeClip);
  return cs;
}

struct MorphResult {
  float dAll;
  float dBlack;
  float dRed;
  float redBlend;
  float eyeMask;
  float chinLayerMix;
};

MorphResult evalCatToThinking(vec2 p, float u, float bounceT, float px) {
  MorphResult mr;
  vec2 q = p - u_pos * mix(1.0, 0.35, u);

  float melt = smoothstep(0.0, 0.52, u);
  float pull = smoothstep(0.14, 1.0, u);
  float pullSafe = max(pull, 1e-5);

  float ovalX  = mix(1.13, 1.0, melt);
  float yOff   = mix(0.025, 0.0, melt);
  float spread = 0.42 * pull;
  float rSide  = mix(0.395, 0.118, pow(pullSafe, 0.60));
  float rMid   = mix(0.340, 0.124, pow(pullSafe, 0.64));

  float bAmp = 0.095 * smoothstep(0.54, 1.0, pull);
  float yL = sin(bounceT * 5.4 + 0.0) * bAmp;
  float yM = sin(bounceT * 5.4 - 0.90) * bAmp;
  float yR = sin(bounceT * 5.4 - 1.80) * bAmp;

  float dL = sdCircle(vec2((q.x + spread) / ovalX, q.y + yOff - yL), rSide);
  float dR = sdCircle(vec2((q.x - spread) / ovalX, q.y + yOff - yR), rSide);
  float kBlack = 0.015 + 0.20 * sin(pull * PI);
  float dBlack = opSmoothUnion(dL, dR, kBlack);

  float earMelt = smoothstep(0.0, 0.62, u);
  if (earMelt < 0.99) {
    float outShift = spread * 0.42;
    float dEars = opUnion(
      evalSmoothCatEar(q, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, outShift, earMelt),
      evalSmoothCatEar(q,  1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, outShift, earMelt)
    );
    dBlack = opSmoothUnion(dBlack, dEars, 0.056);
  }

  float colMorph = smoothstep(0.04, 0.60, u);
  float redDotY = mix(-0.34, yM, smoothstep(0.08, 0.66, u));
  float dRedDot = sdCircle(q - vec2(0.0, redDotY), mix(0.095, rMid, colMorph));
  float collarBlend = smoothstep(0.14, 0.54, u);
  float dRed = dRedDot;
  if (collarBlend < 1.0) {
    vec2 pColFlip = vec2(q.x / (ovalX * 0.91), -(q.y + mix(0.044, -0.14, colMorph)));
    float apCol = mix(0.86, 0.25, colMorph);
    float dCollarArc = sdArc(pColFlip, vec2(sin(apCol), cos(apCol)), mix(0.372, 0.05, colMorph), mix(0.065, 0.11, colMorph)) * 0.91;
    dRed = mix(dCollarArc, dRedDot, collarBlend);
  }

  float kBridge = (0.008 + 0.185 * sin(pull * PI)) * smoothstep(0.12, 0.36, u);
  vec2 uRes = opSmoothUnionH(dRed, dBlack, kBridge);

  mr.dAll = uRes.x;
  mr.dBlack = dBlack;
  mr.dRed = dRed;
  mr.redBlend = smoothstep(0.24, 0.76, uRes.y) * smoothstep(0.16, 0.46, u);
  mr.chinLayerMix = 1.0 - smoothstep(0.14, 0.38, u);

  float eyeOpen = 1.0 - smoothstep(0.0, 0.28, u);
  mr.eyeMask = 0.0;
  if (eyeOpen > 0.01) {
    vec2 qH = vec2(q.x / 1.13, q.y);
    float eYS = mix(0.08, 1.0, eyeOpen);
    float dEL = sdPill(vec2(qH.x + 0.162, (qH.y + 0.032) / eYS), 0.064 * eyeOpen, 0.044) * eYS;
    float dER = sdPill(vec2(qH.x - 0.162, (qH.y + 0.032) / eYS), 0.064 * eyeOpen, 0.044) * eYS;
    mr.eyeMask = (1.0 - smoothstep(-px * 0.9, px * 0.9, opUnion(dEL, dER))) * eyeOpen;
  }
  return mr;
}

MorphResult evalCatToAlert(vec2 p, float u, float wobbleT, float px) {
  MorphResult mr;
  vec2 q = p - u_pos * mix(1.0, 0.35, u);

  float damp = exp(-wobbleT * 3.8) * sin(wobbleT * 26.0) * smoothstep(0.45, 0.9, u);
  q.x -= q.y * damp * 0.14;

  float melt = smoothstep(0.0, 0.46, u);
  float ovalX = mix(1.13, 1.0, melt);

  float stemH  = mix(0.01, 0.34, u);
  float stemR1 = mix(0.395, 0.056, u);
  float stemR2 = mix(0.395, 0.098, u);
  float stemY  = mix(-0.025, 0.055, u);
  float dStem  = sdUnevenCapsule(vec2(q.x / ovalX, q.y - stemY), stemR1, stemR2, stemH);

  float earMelt = smoothstep(0.0, 0.55, u);
  if (earMelt < 0.99) {
    float dEars = opUnion(
      evalSmoothCatEar(q, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, earMelt),
      evalSmoothCatEar(q,  1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, earMelt)
    );
    dStem = opSmoothUnion(dStem, dEars, 0.056);
  }

  float colMorph = smoothstep(0.05, 0.58, u);
  float dRedDot = sdCircle(q - vec2(0.0, mix(-0.36, -0.258, u)), mix(0.105, 0.084, u));
  float collarBlend = smoothstep(0.14, 0.52, u);
  float dRed = dRedDot;
  if (collarBlend < 1.0) {
    vec2 pColFlip = vec2(q.x / (ovalX * 0.91), -(q.y + 0.044));
    float dCollarArc = sdArc(pColFlip, vec2(sin(0.86), cos(0.86)), mix(0.372, 0.12, colMorph), mix(0.065, 0.082, colMorph)) * 0.91;
    dRed = mix(dCollarArc, dRedDot, collarBlend);
  }

  float k = (0.008 + 0.20 * sin(clamp(u, 0.0, 1.0) * PI)) * smoothstep(0.10, 0.32, u);
  vec2 uRes = opSmoothUnionH(dRed, dStem, k);

  mr.dAll = uRes.x;
  mr.dBlack = dStem;
  mr.dRed = dRed;
  mr.redBlend = smoothstep(0.24, 0.76, uRes.y) * smoothstep(0.16, 0.44, u);
  mr.chinLayerMix = 1.0 - smoothstep(0.12, 0.34, u);

  float eyeOpen = 1.0 - smoothstep(0.0, 0.25, u);
  mr.eyeMask = 0.0;
  if (eyeOpen > 0.01) {
    vec2 qH = vec2(q.x / 1.13, q.y);
    float eYS = mix(0.08, 1.0, eyeOpen);
    float dEL = sdPill(vec2(qH.x + 0.162, (qH.y + 0.032) / eYS), 0.064 * eyeOpen, 0.044) * eYS;
    float dER = sdPill(vec2(qH.x - 0.162, (qH.y + 0.032) / eYS), 0.064 * eyeOpen, 0.044) * eYS;
    mr.eyeMask = (1.0 - smoothstep(-px * 0.9, px * 0.9, opUnion(dEL, dER))) * eyeOpen;
  }
  return mr;
}

MorphResult evalCatToVoiceWave(vec2 p, float u, float waveT, float px) {
  MorphResult mr;
  vec2 q = p - u_pos * mix(1.0, 0.3, u);

  float melt = smoothstep(0.0, 0.48, u);
  float pull = smoothstep(0.12, 1.0, u);
  float pullSafe = max(pull, 1e-5);
  float ovalX = mix(1.13, 1.0, melt);

  float rBar = mix(0.36, 0.056, pow(pullSafe, 0.62));
  float sp = 0.185 * pull;
  float wAmp = smoothstep(0.45, 1.0, pull);

  float h0 = mix(0.02, 0.060 + 0.075 * (0.5 + 0.5 * sin(waveT * 6.4 + 0.2)), wAmp);
  float h1 = mix(0.02, 0.120 + 0.125 * (0.5 + 0.5 * sin(waveT * 8.2 + 1.5)), wAmp);
  float h2 = mix(0.02, 0.175 + 0.145 * (0.5 + 0.5 * sin(waveT * 7.3 + 2.9)), wAmp);
  float h3 = mix(0.02, 0.120 + 0.120 * (0.5 + 0.5 * sin(waveT * 8.9 + 4.1)), wAmp);
  float h4 = mix(0.02, 0.060 + 0.075 * (0.5 + 0.5 * sin(waveT * 6.1 + 5.3)), wAmp);

  float kB = 0.008 + 0.15 * sin(pull * PI);
  float dB0 = sdPill(vec2((q.x + sp * 2.0) / ovalX, q.y), h0, rBar);
  float dB1 = sdPill(vec2((q.x + sp)       / ovalX, q.y), h1, rBar);
  float dB3 = sdPill(vec2((q.x - sp)       / ovalX, q.y), h3, rBar);
  float dB4 = sdPill(vec2((q.x - sp * 2.0) / ovalX, q.y), h4, rBar);
  float dBlack = opSmoothUnion(opSmoothUnion(dB0, dB1, kB), opSmoothUnion(dB3, dB4, kB), kB);

  float earMelt = smoothstep(0.0, 0.58, u);
  if (earMelt < 0.99) {
    float dEars = opUnion(
      evalSmoothCatEar(q, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, sp * 0.6, earMelt),
      evalSmoothCatEar(q,  1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, sp * 0.6, earMelt)
    );
    dBlack = opSmoothUnion(dBlack, dEars, 0.054);
  }

  float colMorph = smoothstep(0.05, 0.58, u);
  float dRedBar = sdPill(q - vec2(0.0, mix(-0.34, 0.0, smoothstep(0.08, 0.60, u))), mix(0.02, h2, smoothstep(0.25, 0.85, u)), mix(0.09, rBar * 1.06, colMorph));
  float collarBlend = smoothstep(0.14, 0.52, u);
  float dRed = dRedBar;
  if (collarBlend < 1.0) {
    vec2 pColFlip = vec2(q.x / (ovalX * 0.91), -(q.y + mix(0.044, -0.14, colMorph)));
    float apCol = mix(0.86, 0.25, colMorph);
    float dCollarArc = sdArc(pColFlip, vec2(sin(apCol), cos(apCol)), mix(0.372, 0.05, colMorph), mix(0.065, 0.09, colMorph)) * 0.91;
    dRed = mix(dCollarArc, dRedBar, collarBlend);
  }

  float kM = (0.006 + 0.14 * sin(pull * PI)) * smoothstep(0.10, 0.34, u);
  vec2 uRes = opSmoothUnionH(dRed, dBlack, kM);

  mr.dAll = uRes.x;
  mr.dBlack = dBlack;
  mr.dRed = dRed;
  mr.redBlend = smoothstep(0.24, 0.76, uRes.y) * smoothstep(0.16, 0.44, u);
  mr.chinLayerMix = 1.0 - smoothstep(0.12, 0.36, u);
  mr.eyeMask = 0.0;
  return mr;
}

float evalOneMinimalPaw(vec2 p, float side, float lift, float show) {
  float emerge = smoothstep(0.0, 0.84, show);
  float grow = mix(0.32, 1.0, smoothstep(0.0, 0.56, show));
  float stretchPhase = smoothstep(0.08, 0.42, show) * (1.0 - smoothstep(0.62, 0.90, show));

  float startX = u_pos.x + side * 0.175;
  float startY = u_pos.y - 0.16;
  float endX = side * (0.242 + (1.0 - lift) * 0.022);
  float endY = mix(-0.555, -0.415, lift);

  float pxPos = mix(startX, endX, emerge);
  float pyPos = mix(startY, endY, emerge);
  vec2 lp = p - vec2(pxPos, pyPos);
  float pawTilt = side * mix(0.08, mix(0.10, 0.28, lift), emerge);
  lp = rotate2(pawTilt) * lp;

  float tapSX = mix(1.0, mix(1.18, 0.96, lift), smoothstep(0.65, 1.0, show));
  float tapSY = mix(1.0, mix(0.78, 1.04, lift), smoothstep(0.65, 1.0, show));
  float sx = tapSX * (1.0 - 0.14 * stretchPhase) * grow;
  float sy = tapSY * (1.0 + 0.22 * stretchPhase) * grow;
  vec2 sp = vec2(lp.x / sx, lp.y / sy);
  float dScale = min(sx, sy);
  return sdUnevenCapsule(sp + vec2(0.0, 0.020), 0.090, 0.078, 0.046) * dScale;
}

float evalMinimalCatPaws(vec2 p, float show) {
  float dL = evalOneMinimalPaw(p, -1.0, u_pawLift.x, show);
  float dR = evalOneMinimalPaw(p,  1.0, u_pawLift.y, show);
  return opUnion(dL, dR);
}

vec4 over(vec4 top, vec4 base) {
  return top + base * (1.0 - top.a);
}

void main() {
  float minDim = min(u_res.x, u_res.y) / max(u_frame, 1.0);
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / (minDim * 0.72);
  float px = 1.0 / (minDim * 0.72);

  if (u_phase > 0) {
    MorphResult mr;
    if (u_phase == 1) {
      mr = evalCatToThinking(p, u_morph, u_bounceT, px);
    } else if (u_phase == 3) {
      mr = evalCatToVoiceWave(p, u_morph, u_bounceT, px);
    } else {
      mr = evalCatToAlert(p, u_morph, u_bounceT, px);
    }

    float allAlpha = 1.0 - smoothstep(-px * 0.9, px * 0.9, mr.dAll);
    vec4 liquid = over(u_eyes * mr.eyeMask, mix(u_body, u_collar, mr.redBlend));
    if (u_dark > 0.5) {
      float rimA = 1.0 - smoothstep(0.0, px * 2.4, abs(mr.dAll));
      liquid = over(u_outline * (rimA * 0.42 * (1.0 - mr.redBlend)), liquid);
    }

    if (mr.chinLayerMix <= 0.0) {
      fragColor = liquid * allAlpha;
      return;
    }

    float rMask = 1.0 - smoothstep(-px * 0.9, px * 0.9, mr.dRed);
    float bMask = 1.0 - smoothstep(-px * 0.9, px * 0.9, mr.dBlack);
    vec4 bSurf = over(u_eyes * mr.eyeMask, u_body);
    if (u_dark > 0.5) {
      float rimB = 1.0 - smoothstep(0.0, px * 2.4, abs(mr.dBlack));
      bSurf = over(u_outline * (rimB * 0.42), bSurf);
    }
    vec4 layered = over(bSurf * bMask, u_collar * rMask);

    fragColor = mix(liquid * allAlpha, layered, mr.chinLayerMix);
    return;
  }

  // Phase 0: Restrained Minimalist Cindy Black Cat (+ liquid SDF split/merge typing paws strictly for working)
  CatSprite cs = evalCatSprite(p, px);

  float dBodyFinal = cs.dBody;
  if (u_pawShow > 0.001) {
    float dPaws = evalMinimalCatPaws(p, u_pawShow);
    float kSplit = 0.165 * smoothstep(0.02, 0.24, u_pawShow) * (1.0 - smoothstep(0.62, 0.90, u_pawShow));
    dBodyFinal = opSmoothUnion(dBodyFinal, dPaws, kSplit);
  }

  float collarAlpha = 1.0 - smoothstep(-px * 0.9, px * 0.9, cs.dCollar);
  float bodyAlpha = 1.0 - smoothstep(-px * 0.9, px * 0.9, dBodyFinal);
  float eyeMask = 1.0 - smoothstep(-px * 0.9, px * 0.9, cs.dEyes);

  vec4 body = over(u_eyes * eyeMask, u_body);
  if (u_dark > 0.5) {
    float rim = 1.0 - smoothstep(0.0, px * 2.4, abs(dBodyFinal));
    body = over(u_outline * (rim * 0.44), body);
  }

  fragColor = over(body * bodyAlpha, u_collar * collarAlpha);
}`;

function setMorphViewport(
  gl: WebGL2RenderingContext,
  backing: number,
  phase: number,
  progress: number,
  posX: number,
  posY: number,
  frame: number,
) {
  const thinking = phase === 1;
  const halfWidth = progress < 0.25 ? 0.6 : thinking ? 0.56 : 0.18 + 0.4 * (1 - progress);
  const halfHeight = thinking ? Math.max(0.5 - 0.4 * progress, 0.45 - 0.2 * progress) : 0.52;
  const units = (backing / frame) * 0.72;
  const offset = units * (1 - 0.65 * progress);
  const cx = Math.round(backing / 2 + posX * offset);
  const cy = Math.round(backing / 2 + posY * offset);
  const w = Math.ceil(halfWidth * units) + 2;
  const h = Math.ceil(halfHeight * units) + 2;
  gl.viewport(cx - w, cy - h, 2 * w, 2 * h);
}

const paletteParts = ['body', 'collar', 'eyes', 'outline'] as const;

function uploadCatPalette(gl: WebGL2RenderingContext, program: WebGLProgram, canvas: HTMLCanvasElement) {
  const ctx = new OffscreenCanvas(paletteParts.length, 1).getContext('2d');
  if (!ctx) return false;
  const style = getComputedStyle(canvas);
  paletteParts.forEach((part, index) => {
    ctx.fillStyle = 'transparent';
    const token = `companion-black-cat-${part}`;
    const color = style.getPropertyValue(`--${token}`).trim() || themeService.getColor(token);
    if (color) ctx.fillStyle = color.toLowerCase() === 'currentcolor' ? style.color : color;
    ctx.fillRect(index, 0, 1, 1);
  });
  const { data } = ctx.getImageData(0, 0, paletteParts.length, 1);
  paletteParts.forEach((part, index) => {
    const offset = 4 * index;
    const alpha = data[offset + 3] / 255;
    const scale = alpha / 255;
    gl.uniform4f(gl.getUniformLocation(program, `u_${part}`),
      data[offset] * scale, data[offset + 1] * scale, data[offset + 2] * scale, alpha);
  });
  return true;
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const easeInOutCubic = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

const pawStrokeCurve = (ph: number): number => {
  const f = ((ph % 1) + 1) % 1;
  if (f < 0.22) return 0;
  if (f < 0.62) return Math.sin(((f - 0.22) / 0.40) * (Math.PI * 0.5));
  return Math.cos(((f - 0.62) / 0.38) * (Math.PI * 0.5));
};

export interface SpringState {
  x: number;
  v: number;
  t: number;
  omega: number;
  zeta: number;
}

export function makeSpring(x: number, omega: number, zeta: number): SpringState {
  return { x, v: 0, t: x, omega, zeta };
}

const MAX_SPRING_SUBSTEP = 1 / 120;
const MAX_SPRING_SUBSTEPS = 8;

export function stepSpring(s: SpringState, dt: number): number {
  const clampedDt = clamp(dt, 0, 0.065);
  const steps = Math.min(MAX_SPRING_SUBSTEPS, Math.max(1, Math.ceil(clampedDt / MAX_SPRING_SUBSTEP)));
  const h = clampedDt / steps;
  for (let i = 0; i < steps; i++) {
    const acc = -s.omega * s.omega * (s.x - s.t) - 2 * s.zeta * s.omega * s.v;
    s.v += acc * h;
    s.x += s.v * h;
  }
  return s.x;
}

const HOP_SEGS = [
  { h: 0.20, d: 0.42 },
  { h: 0.12, d: 0.32 },
  { h: 0.058, d: 0.23 },
  { h: 0.024, d: 0.15 },
] as const;
const HOP_DUR = HOP_SEGS.reduce((a, b) => a + b.d, 0);

function useAppHidden(): boolean {
  const [hidden, setHidden] = useState(() => document.hidden || isWindowHidden());
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setHidden(document.hidden || root.hasAttribute(HIDDEN_ANIMATION_ATTR));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: [HIDDEN_ANIMATION_ATTR] });
    document.addEventListener('visibilitychange', sync);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return hidden;
}

export function CindyCatStaticSvg({
  size,
  isDark,
  companionState,
  className,
}: {
  size: number;
  isDark: boolean;
  companionState?: CompanionCatState;
  className?: string;
}) {
  const isHappy = companionState === 'done';
  const isSleep = companionState === 'offline';
  const isError = companionState === 'error';
  const isWorking = companionState === 'working';
  const isSearching = companionState === 'searching';
  const isListening = companionState === 'listening';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      className={cn('block shrink-0 select-none', className)}
    >
      <g transform={isListening ? 'rotate(14 50 54)' : undefined}>
        <path d="M 27 72 Q 50 90 73 72 Q 50 82 27 72 Z" fill="var(--companion-black-cat-collar)" />
        <path d="M 26 73 A 28 24 0 0 0 74 73" fill="none" stroke="var(--companion-black-cat-collar)" strokeWidth="7.5" strokeLinecap="round" />
        <path
          d={
            isListening
              ? 'M 22 44 C 21 31 24 26 30 28 C 35 30 39 31 43 31 C 48 30 52 30 57 30 C 61 27 67 16 74 13 C 81 10 83 22 79 44 C 82 54 79 67 69 74 C 58 80 42 80 31 74 C 21 67 18 54 22 44 Z'
              : 'M 22 44 C 19 25 22 18 30 22 C 35 24 39 28 43 29 C 48 28 52 28 57 29 C 61 28 65 24 70 22 C 78 18 81 25 78 44 C 82 54 79 67 69 74 C 58 80 42 80 31 74 C 21 67 18 54 22 44 Z'
          }
          fill="var(--companion-black-cat-body)"
          stroke={isDark ? 'var(--companion-black-cat-outline)' : 'none'}
          strokeOpacity={0.45}
          strokeWidth={isDark ? '2' : '0'}
        />
        {isHappy ? (
          <>
            <path d="M 32 54 Q 38 45 44 54" fill="none" stroke="var(--companion-black-cat-eyes)" strokeWidth="4.2" strokeLinecap="round" />
            <path d="M 56 54 Q 62 45 68 54" fill="none" stroke="var(--companion-black-cat-eyes)" strokeWidth="4.2" strokeLinecap="round" />
          </>
        ) : isSleep ? (
          <>
            <path d="M 32 53 Q 38 58 44 53" fill="none" stroke="var(--companion-black-cat-eyes)" strokeWidth="3.6" strokeLinecap="round" />
            <path d="M 56 53 Q 62 58 68 53" fill="none" stroke="var(--companion-black-cat-eyes)" strokeWidth="3.6" strokeLinecap="round" />
          </>
        ) : isError ? (
          <>
            <path d="M 33 47 L 43 52 L 42 58 L 33 56 Z" fill="var(--companion-black-cat-eyes)" />
            <path d="M 67 47 L 57 52 L 58 58 L 67 56 Z" fill="var(--companion-black-cat-eyes)" />
          </>
        ) : isWorking ? (
          <>
            <rect x="33" y="50" width="9" height="6" rx="3" fill="var(--companion-black-cat-eyes)" />
            <rect x="58" y="50" width="9" height="6" rx="3" fill="var(--companion-black-cat-eyes)" />
            <ellipse cx="35" cy="88" rx="7.5" ry="5.5" fill="var(--companion-black-cat-body)" />
            <ellipse cx="65" cy="83" rx="6.5" ry="6.5" fill="var(--companion-black-cat-body)" />
          </>
        ) : isSearching ? (
          <>
            <rect x="34" y="47" width="8.5" height="12" rx="4.25" fill="var(--companion-black-cat-eyes)" />
            <rect x="58" y="50" width="8" height="6.5" rx="3.25" fill="var(--companion-black-cat-eyes)" />
          </>
        ) : (
          <>
            <rect x="34" y="45" width="7.5" height="16" rx="3.75" fill="var(--companion-black-cat-eyes)" />
            <rect x="58.5" y="45" width="7.5" height="16" rx="3.75" fill="var(--companion-black-cat-eyes)" />
          </>
        )}
      </g>
    </svg>
  );
}

export function CindyCatSdfPet({
  size = 44,
  companionState = 'idle',
  interactive = false,
  priority = 'normal',
  still: stillProp = false,
  paletteKey,
  className,
  testId,
  driveRef, onWindowDrag, inputLocked = false, overscan: overscanProp = 1,
}: CindyCatSdfPetProps) {
  const isDark = useIsDarkMode();
  const overscan = clamp(overscanProp, 1, 2);
  const canDragWindow = !!onWindowDrag;
  const onWindowDragRef = useRef(onWindowDrag);
  onWindowDragRef.current = onWindowDrag;
  const inputLockedRef = useRef(inputLocked);
  inputLockedRef.current = inputLocked;
  const driveRefRef = useRef(driveRef);
  driveRefRef.current = driveRef;
  const appHidden = useAppHidden();
  const sysReduced = useReducedMotion();
  const still = stillProp || sysReduced;
  const hiddenRef = useRef(appHidden);
  hiddenRef.current = appHidden;
  const hostRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [leaseId] = useState(() => nextLeaseId++);
  useEffect(() => () => { waitingLeases.delete(leaseId); }, [leaseId]);
  const [inViewport, setInViewport] = useState(true);
  const inViewportRef = useRef(inViewport);
  const [webglFallback, setWebglFallback] = useState(false);
  const [slotEpoch, setSlotEpoch] = useState(0);

  const companionStateRef = useRef<CompanionCatState>(companionState);
  companionStateRef.current = companionState;
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const stillRef = useRef(still);
  stillRef.current = still;
  const refreshPalette = useRef<(() => void) | null>(null);
  useEffect(() => { refreshPalette.current?.(); }, [paletteKey]);
  const syncRunStateRef = useRef<(() => void) | null>(null);

  const eyeMorphAtRef = useRef(-9999);
  const dwellTrackerRef = useRef<CompanionDwellTracker>(
    createCompanionDwellTracker(companionState, performance.now()),
  );
  const prevSignalRef = useRef<string>(companionState);
  if (prevSignalRef.current !== companionState) {
    prevSignalRef.current = companionState;
    const now = performance.now();
    eyeMorphAtRef.current = now;
  }

  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries.at(-1);
      const visible = !!entry?.isIntersecting && (!entry.intersectionRect || (entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0));
      if (inViewportRef.current !== visible) {
        inViewportRef.current = visible;
        setInViewport(visible);
        syncRunStateRef.current?.();
      }
      const lease = activeLeases.get(leaseId);
      if (lease) lease.visible = visible;
      const waiter = waitingLeases.get(leaseId);
      if (waiter) {
        waiter.visible = visible;
        if (visible) notifyNextWaitingLease();
      }
      notifyNextWaitingLease();
    }, {threshold: [0, Number.EPSILON]});
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const id = leaseId;
    const lease = activeLeases.get(id);
    if (lease) {
      lease.priority = priority;
      lease.visible = inViewport;
    }
    const waiter = waitingLeases.get(id);
    if (waiter) {
      waiter.priority = priority;
      waiter.visible = inViewport;
      if (inViewport && (priority === 'high' || activeLeases.size < MAX_WEBGL_INSTANCES)) {
        setWebglFallback(false);
        setSlotEpoch((n) => n + 1);
      }
    }
  }, [priority, inViewport]);

  useEffect(() => {
    syncRunStateRef.current?.();
  }, [appHidden, still, isDark, companionState]);

  useEffect(() => {
    if (webglFallback) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (discardedCanvases.has(canvas)) {
      setSlotEpoch((epoch) => epoch + 1);
      return;
    }
    let disposed = false;
    let gl: WebGL2RenderingContext | null = null;
    let prog: WebGLProgram | null = null;
    let vao: WebGLVertexArrayObject | null = null;
    let rafId = 0;

    const onContextLost = () => {
      disposeInstance(true);
      setWebglFallback(true);
    };

    const disposeInstance = (alreadyLost = false) => {
      if (disposed) return;
      disposed = true;
      if (rafId) companionFrames.cancel(rafId);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      if (gl) {
        discardedCanvases.add(canvas);
        if (!alreadyLost && !gl.isContextLost?.()) {
          if (vao) gl.deleteVertexArray(vao);
          if (prog) gl.deleteProgram(prog);
          gl.getExtension?.('WEBGL_lose_context')?.loseContext();
        }
      }
      releaseWebglSlot(leaseId);
    };

    const waitForSlot = (slotPriority: WebglLease['priority'], visible: boolean) => {
      waitingLeases.set(leaseId, {
        id: leaseId,
        priority: slotPriority,
        visible,
        wake: () => {
          setWebglFallback(false);
          setSlotEpoch((n) => n + 1);
        },
      });
      setWebglFallback(true);
    };

    const handleEvict = (lease: WebglLease) => {
      disposeInstance();
      waitForSlot(lease.priority, lease.visible);
    };

    if (!tryAcquireWebglSlot(leaseId, priority, inViewport, handleEvict)) {
      waitForSlot(priority, inViewport);
      return;
    }

    try {
      gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: 'default',
      });
    } catch {
      gl = null;
    }
    if (!gl || typeof gl.createShader !== 'function' || typeof gl.createProgram !== 'function') {
      disposeInstance();
      setWebglFallback(true);
      return;
    }

    let isSoftwareGPU = false;
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || '';
      if (/swiftshader|llvmpipe|software|basic render/i.test(String(renderer))) {
        isSoftwareGPU = true;
      }
    } catch {
    }

    const compile = (type: number, src: string): WebGLShader | null => {
      if (!gl) return null;
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, VS_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FS_SRC);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      disposeInstance();
      setWebglFallback(true);
      return;
    }

    prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      disposeInstance();
      setWebglFallback(true);
      return;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      prog = null;
      disposeInstance();
      setWebglFallback(true);
      return;
    }
    gl.useProgram(prog);

    vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const names = [
      'u_res', 'u_dark', 'u_phase',
      'u_pos', 'u_scale', 'u_tilt', 'u_shear', 'u_taper', 'u_look',
      'u_lid', 'u_eyePulse', 'u_susp', 'u_shock', 'u_happy', 'u_angry', 'u_sleep', 'u_listen',
      'u_focus', 'u_earAsym', 'u_earBoost', 'u_pawShow', 'u_pawLift',
      'u_morph', 'u_bounceT',
      'u_earTwitch', 'u_earLag', 'u_earSway', 'u_earSide', 'u_frame',
      'u_dragDeform', 'u_drop1', 'u_drop1Vel', 'u_drop2', 'u_drop2Vel', 'u_dragSecondary', 'u_collarSwing',
    ] as const;
    const U: Record<string, WebGLUniformLocation | null> = {};
    for (const n of names) U[n] = gl.getUniformLocation(prog, n);

    const maxDpr = isSoftwareGPU ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    const backing = clamp(Math.round(size * overscan * maxDpr), 40, Math.round((isSoftwareGPU ? 128 : 192) * overscan));
    canvas.width = backing;
    canvas.height = backing;
    gl.clearColor(0, 0, 0, 0);
    gl.viewport(0, 0, backing, backing);
    gl.uniform2f(U.u_res, backing, backing);
    gl.uniform1f(U.u_frame, overscan);

    const spPosX = makeSpring(0, 10.5, 0.88);
    const spPosY = makeSpring(0, 10.5, 0.88);
    const spScaleX = makeSpring(1, 12.0, 0.82);
    const spScaleY = makeSpring(1, 12.0, 0.82);
    const spTilt = makeSpring(0, 11.0, 0.86);
    const spLidL = makeSpring(1, 24.0, 0.96);
    const spLidR = makeSpring(1, 24.0, 0.96);
    const spLookX = makeSpring(0, 13.0, 1.0);
    const spLookY = makeSpring(0, 13.0, 1.0);

    const live = {
      prevPosX: 0,
      prevPosY: 0,
      shear: 0,
      taper: 0,
      susp: 0,
      shock: 0,
      happy: 0,
      angry: 0,
      sleep: 0,
      listen: 0,
      focus: 0,
      earAsym: 0,
      earSide: 1,
      earBoost: 0,
      eyePulse: 1,
      pawShow: 0,
      pawLiftL: 0,
      pawLiftR: 0,
      morphPhase: 0 as 0 | 1 | 2 | 3,
      morphU: 0,
      earLag: 0,
      earLagVel: 0,
      earSway: 0,
      earSwayVel: 0,
    };

    const blinkQueue: Array<{ at: number; v: number }> = [];
    let nextBlinkAt = performance.now() + rand(2400, 5200);
    let blinkTarget = 1.0;
    let winkAt = -9999;
    let winkEye = 1;
    let nextWinkAt = performance.now() + rand(6500, 13000);
    let nextNodAt = performance.now() + rand(1800, 3200);
    let nodEndAt = 0;

    const queueBlink = (nowMs: number) => {
      blinkQueue.push(
        { at: nowMs, v: 0.05 },
        { at: nowMs + 70, v: 0.05 },
        { at: nowMs + 150, v: 1.08 },
        { at: nowMs + 300, v: 1.0 },
      );
      if (Math.random() < 0.16) {
        blinkQueue.push({ at: nowMs + 370, v: 0.05 }, { at: nowMs + 490, v: 1.04 }, { at: nowMs + 600, v: 1.0 });
      }
    };

    const liquidDrag = createLiquidDragState();
    let ptrX = 0;
    let ptrY = 0;
    let ptrActive = false;
    let isDragging = false;
    let dragPointerId: number | null = null;
    let dragStart = { x: 0, y: 0 };
    let dragOffset = { x: 0, y: 0 };
    let petRubEnergy = 0;
    let lastPtrX = 0;
    let pokeTimer = 0;
    let lastInteractionAt = performance.now();
    let wakingUntilMs = -9999;
    let wasSleeping = false;
    let tapTimes: number[] = [];
    let activeTrick: { kind: 'spinBounce' | 'spinDizzy'; t0: number; dir: number; turns: number } | null = null;
    let hopStartMs = -9999;
    let downPos: { x: number; y: number; t: number } | null = null;

    let downScreen: { x: number; y: number } | null = null;
    let winDragging = false;
    let winLast = { x: 0, y: 0, t: 0 };
    let dragPrevFrame = { x: 0, y: 0 };
    const hit: HTMLElement = overscan > 1 && hostRef.current ? hostRef.current : canvas;

    const endWindowDrag = (x: number, y: number) => {
      if (!winDragging) return;
      winDragging = false;
      onWindowDragRef.current?.('end', x, y);
    };

    const resetDrag = () => {
      if (dragPointerId !== null) {
        try {
          if (hit.hasPointerCapture?.(dragPointerId)) {
            hit.releasePointerCapture(dragPointerId);
          }
        } catch {
        }
      }
      endWindowDrag(winLast.x, winLast.y);
      isDragging = false;
      dragPointerId = null;
      downPos = null;
      downScreen = null;
      dragOffset.x = 0;
      dragOffset.y = 0;
    };

    const startTrick = (kind: 'spinBounce' | 'spinDizzy') => {
      const dir = Math.random() < 0.5 ? 1 : -1;
      const turns = kind === 'spinDizzy' ? Math.round(rand(3, 4)) : 1;
      activeTrick = { kind, t0: performance.now(), dir, turns };
    };

    const onPointerMove = (e: PointerEvent) => {
      if (downScreen && onWindowDragRef.current && (dragPointerId === null || e.pointerId === dragPointerId)) {
        const now = performance.now();
        if (!winDragging && exceedsCatTapSlop(e.screenX - downScreen.x, e.screenY - downScreen.y)) {
          winDragging = true;
          isDragging = false;
          dragOffset.x = 0;
          dragOffset.y = 0;
          winLast = { x: e.screenX, y: e.screenY, t: now };
          dragPrevFrame = { x: e.screenX, y: e.screenY };
          onWindowDragRef.current('start', downScreen.x, downScreen.y);
        }
        if (winDragging) {
          winLast = { x: e.screenX, y: e.screenY, t: now };
          lastInteractionAt = now;
          onWindowDragRef.current('move', e.screenX, e.screenY);
          return;
        }
      }
      if (!inViewportRef.current || hiddenRef.current || stillRef.current) return;
      const rect = hit.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const gx = clamp((e.clientX - cx) / Math.max(rect.width * 3.8, 180), -1, 1);
      const gy = clamp(-(e.clientY - cy) / Math.max(rect.height * 3.8, 180), -1, 1);
      ptrX = gx;
      ptrY = gy;
      ptrActive = true;
      lastInteractionAt = performance.now();

      const lx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ly = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
      if (Math.abs(lx) < 0.88 && ly > 0.02 && ly < 0.98 && !isDragging) {
        const speed = Math.abs(lx - lastPtrX);
        if (speed > 0.025) {
          petRubEnergy = clamp(petRubEnergy + speed * 1.45, 0, 1.2);
        }
      }
      lastPtrX = lx;

      if (isDragging && (dragPointerId === null || e.pointerId === dragPointerId)) {
        dragOffset.x = clamp((lx - dragStart.x) * 0.24, -0.26, 0.26);
        dragOffset.y = clamp((ly - dragStart.y) * 0.24, -0.22, 0.22);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (!interactive || e.button !== 0 || inputLockedRef.current || dragPointerId !== null || hiddenRef.current || !inViewportRef.current || (stillRef.current && !onWindowDragRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      try {
        hit.setPointerCapture?.(e.pointerId);
      } catch {
      }
      const rect = hit.getBoundingClientRect();
      const lx = rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * 2 - 1 : 0;
      const ly = rect.height > 0 ? -(((e.clientY - rect.top) / rect.height) * 2 - 1) : 0;
      isDragging = true;
      if (rafId && !isSoftwareGPU) {
        companionFrames.cancel(rafId);
        rafId = companionFrames.request(tick);
      }
      dragPointerId = e.pointerId;
      dragStart = { x: lx, y: ly };
      dragOffset = { x: 0, y: 0 };
      downPos = { x: e.clientX, y: e.clientY, t: performance.now() };
      downScreen = { x: e.screenX, y: e.screenY };
      winDragging = false;
      lastInteractionAt = performance.now();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!interactive) return;
      if (dragPointerId !== null && e.pointerId !== dragPointerId) return;
      e.stopPropagation();
      const capturedDown = downPos;
      const wasWindowDrag = winDragging;
      if (wasWindowDrag) {
        winLast = { x: e.screenX, y: e.screenY, t: performance.now() };
      }
      resetDrag();
      if (capturedDown && !wasWindowDrag) {
        const dist = Math.hypot(e.clientX - capturedDown.x, e.clientY - capturedDown.y);
        const now = performance.now();
        if (isCatTap(dist, now - capturedDown.t)) {
          const tap = registerCatTap(tapTimes, now);
          tapTimes = tap.history;
          hit.dataset.catTap = tap.action;
          if (tap.action === 'spinDizzy') {
            pokeTimer = 0;
            startTrick('spinDizzy');
          } else if (tap.action === 'spinBounce') {
            pokeTimer = 0;
            startTrick('spinBounce');
          } else {
            pokeTimer = 0.82;
          }
        }
      }
    };

    const onPointerCancel = () => {
      resetDrag();
    };

    const onPointerLeave = () => {
      ptrActive = false;
      if (!isDragging) {
        dragOffset.x = 0;
        dragOffset.y = 0;
      }
    };

    const onWindowBlur = () => {
      ptrActive = false;
      resetDrag();
    };

    canvas.addEventListener('webglcontextlost', onContextLost);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerleave', onPointerLeave);
    if (interactive) {
      hit.addEventListener('pointerdown', onPointerDown);
      hit.addEventListener('pointerup', onPointerUp);
      hit.addEventListener('pointercancel', onPointerCancel);
      hit.addEventListener('lostpointercapture', onPointerCancel);
      window.addEventListener('blur', onWindowBlur);
    }

    let prevMs = performance.now();

    let paletteDirty = true;
    let uploadedDark: boolean | undefined;
    let uploadedPhase: number | undefined;
    let reducedViewport = false;
    let dragUniformsActive = false;
    const hasLiquidMotion = () =>
      Math.abs(liquidDrag.lift) > 0.03 ||
      Math.abs(liquidDrag.stretch) > 0.015 ||
      liquidDrag.rippleEnergy > 0.01 ||
      liquidDrag.drop1.phase !== 'idle' ||
      liquidDrag.drop2.phase !== 'idle';
    const isInteracting = () =>
      winDragging || hasLiquidMotion() || isDragging || pokeTimer > 0.01 || Boolean(activeTrick) || hopStartMs >= 0 || petRubEnergy > 0.15;

    const drawFrame = (nowMs: number, staticOnly: boolean) => {
      if (!gl || !prog) return;
      if (paletteDirty) {
        paletteDirty = false;
        if (!uploadCatPalette(gl, prog, canvas)) {
          setWebglFallback(true);
          return;
        }
      }
      const dt = staticOnly ? 0.016 : clamp((nowMs - prevMs) * 0.001, 0.001, 0.05);
      prevMs = nowMs;
      const t = nowMs * 0.001;

      petRubEnergy = Math.max(0, petRubEnergy - dt * 0.45);
      pokeTimer = Math.max(0, pokeTimer - dt);

      const drive = driveRefRef.current?.current ?? null;
      const driveGaze = drive?.gaze ?? null;
      if (driveGaze && !winDragging) {
        ptrX = clamp(driveGaze.x, -1, 1);
        ptrY = clamp(driveGaze.y, -1, 1);
        ptrActive = driveGaze.strength > 0.02;
        if (driveGaze.near && nowMs - driveGaze.at < 600) lastInteractionAt = nowMs;
      }

      const target = {
        wantMorphPhase: 0 as 0 | 1 | 2 | 3,
        posX: 0,
        posY: Math.sin(t * 2.1) * 0.012,
        scaleX: 1 + Math.sin(t * 2.1) * 0.010,
        scaleY: 1 - Math.sin(t * 2.1) * 0.010,
        tilt: Math.sin(t * 1.1) * 0.018,
        shear: 0,
        taper: 0,
        lookX: 0,
        lookY: 0,
        susp: 0,
        shock: 0,
        happy: 0,
        angry: 0,
        sleep: 0,
        listen: 0,
        focus: 0,
        earAsym: 0,
      earSide: 1,
        earBoost: 0,
        eyePulse: 1.0,
        wantPaw: 0,
        pawLiftL: 0,
        pawLiftR: 0,
        bounceT: t,
        earTwitchOverride: null as number | null,
        allowBlink: true,
        allowWink: false,
      };

      const hasDirectInteraction = isInteracting();

      const raw = companionStateRef.current;
      if (staticOnly && (dwellTrackerRef.current.effective !== raw || dwellTrackerRef.current.lastRaw !== raw)) {
        dwellTrackerRef.current = createCompanionDwellTracker(raw, nowMs);
      }
      const cs = staticOnly ? raw : resolveCompanionDwellState(dwellTrackerRef.current, raw, nowMs);
      const dtPhase = Math.max(0, (nowMs - dwellTrackerRef.current.enteredAt) * 0.001);
      const idleMs = nowMs - lastInteractionAt;
      const isIdleSleeping =
        (cs === 'offline' && !hasDirectInteraction) ||
        (cs === 'idle' && idleMs > 45000 && !hasDirectInteraction);

      if (wasSleeping && !isIdleSleeping) {
        wakingUntilMs = nowMs + 700;
        queueBlink(nowMs + 220);
      }
      wasSleeping = isIdleSleeping;

      if (hasDirectInteraction) {
        target.allowWink = false;
      } else if (cs === 'offline' || isIdleSleeping) {
        target.sleep = 1.0;
        target.allowBlink = false;
        const slow = Math.sin(t * 1.10);
        target.posY = -0.095 + slow * 0.022;
        target.scaleX = 1.09 + slow * 0.028;
        target.scaleY = 0.88 - slow * 0.028;
        target.taper = 0.22;
        target.tilt = 0.07 + Math.sin(t * 0.45) * 0.02;
      } else if (cs === 'voice') {
        target.wantMorphPhase = 3;
        target.allowBlink = false;
      } else if (cs === 'thinking') {
        target.wantMorphPhase = 1;
        target.allowBlink = false;
      } else if (cs === 'replying') {
        const wave = Math.sin(t * 3.8);
        const nodC = t % 2.6;
        const nod = nodC < 0.42 ? Math.sin((nodC / 0.42) * Math.PI) : 0;
        target.listen = 0.35;
        target.allowBlink = true;
        target.posY = wave * 0.018 - nod * 0.028;
        target.scaleX = 1.0 + wave * 0.020 + nod * 0.024;
        target.scaleY = 1.0 - wave * 0.020 - nod * 0.024;
        target.taper = nod * 0.06;
        target.lookX = Math.sin(t * 2.4) * 0.34;
        target.lookY = -0.06 + Math.sin(t * 4.8) * 0.05;
        target.tilt = Math.sin(t * 1.7) * 0.055 + nod * 0.03;
        target.eyePulse = 1.03;
      } else if (cs === 'listening') {
        const lp = listenPoseFromDirection(drive?.listen ?? null);
        target.earSide = lp.earSide;
        target.listen = 1.0;
        target.allowWink = false;
        if (nowMs >= nextNodAt) {
          nextNodAt = nowMs + rand(1800, 2900);
          nodEndAt = nowMs + 380;
        }
        const nod = nowMs < nodEndAt ? Math.sin((1 - (nodEndAt - nowMs) / 380) * Math.PI) : 0;
        const flickC = t % 2.5;
        const flick = flickC > 2.14 ? Math.sin(((flickC - 2.14) / 0.36) * Math.PI * 2.0) * 0.24 : 0;
        target.earBoost = 1.0 + Math.max(0, Math.sin(t * 2.5)) * 0.12 + nod * 0.08;
        target.tilt = lp.tilt + Math.sin(t * 1.4) * 0.030 + nod * 0.068 * lp.earSide;
        target.posX = lp.posX + nod * 0.014 * lp.earSide;
        target.posY = -0.028 - nod * 0.050;
        target.scaleX = 0.97 + nod * 0.055;
        target.scaleY = 1.04 - nod * 0.064;
        target.taper = -0.05 + nod * 0.11;
        target.lookX = lp.lookX;
        target.lookY = lp.lookY - nod * 0.12;
        target.eyePulse = 1.15;
        target.earAsym = lp.earAsym + Math.sin(t * 1.9) * 0.08;
        target.earTwitchOverride = flick;
      } else if (cs === 'searching') {
        const scan = Math.sin(t * 2.1);
        target.susp = 0.95;
        target.lookX = scan * 0.82;
        target.lookY = Math.cos(t * 1.7) * 0.14;
        target.posX = scan * 0.068;
        target.posY = -0.015;
        target.tilt = -scan * 0.20;
        target.shear = scan * 0.06;
        target.earAsym = -0.45;
      } else if (cs === 'working') {
        const enterU = smoothstep(0.0, 0.72, live.pawShow);
        const typeU = smoothstep(0.62, 1.0, live.pawShow);
        const freq = 2.25;
        const liftL = pawStrokeCurve(t * freq);
        const liftR = pawStrokeCurve(t * freq + 0.5);
        const tapL = 1 - liftL;
        const tapR = 1 - liftR;
        const press = Math.pow(Math.max(tapL, tapR), 2.0);
        const sway = tapR - tapL;
        target.wantPaw = 1;
        target.focus = Math.max(0.25, enterU);
        target.posY = target.posY * (1 - enterU) + (0.078 - press * 0.038 * typeU) * enterU;
        target.scaleX = target.scaleX * (1 - enterU) + (1.04 + press * 0.055 * typeU) * enterU;
        target.scaleY = target.scaleY * (1 - enterU) + (0.92 - press * 0.055 * typeU) * enterU;
        target.taper = (0.12 + press * 0.10 * typeU) * enterU;
        target.tilt = sway * 0.065 * typeU;
        target.lookX = sway * 0.16 * typeU;
        target.lookY = -0.22 * enterU;
        target.pawLiftL = liftL * typeU;
        target.pawLiftR = liftR * typeU;
      } else if (cs === 'awaiting') {
        if (dtPhase > 1.2) {
          target.wantMorphPhase = 2;
          target.allowBlink = false;
          target.bounceT = Math.max(0, dtPhase - 1.2);
        } else {
          target.shock = 0.95;
          target.posY = 0.045 + Math.sin(dtPhase * 14.0) * Math.exp(-dtPhase * 3.0) * 0.04;
          target.scaleX = 0.94;
          target.scaleY = 1.08;
        }
      } else if (cs === 'error') {
        const burst = (t % 1.6) < 0.55 ? 1.0 : 0.20;
        target.angry = 1.0;
        target.allowBlink = false;
        target.posX = Math.sin(t * 34.0) * 0.026 * burst;
        target.posY = -0.032;
        target.scaleX = 1.06;
        target.scaleY = 0.93;
        target.taper = 0.18;
        target.tilt = Math.sin(t * 17.0) * 0.055 * burst;
      } else if (cs === 'unread') {
        target.allowBlink = true;
        target.listen = 0.95;
        const cyc = dtPhase % 2.8;
        const hop = cyc < 0.58 ? Math.sin((cyc / 0.58) * Math.PI) : 0;
        target.posY = hop * 0.105;
        target.scaleX = 0.99 - hop * 0.085;
        target.scaleY = 1.01 + hop * 0.095;
        target.taper = 0.06 - hop * 0.14;
        target.tilt = hop > 0 ? Math.sin((cyc / 0.58) * Math.PI * 2.0) * 0.09 : Math.sin(t * 1.4) * 0.025;
        target.eyePulse = 1.12;
        if (cyc > 1.3 && cyc < 1.7) {
          target.earTwitchOverride = Math.sin(((cyc - 1.3) / 0.4) * Math.PI * 2.0) * 0.22;
        }
      } else if (cs === 'done') {
        target.allowBlink = false;
        target.happy = 1.0;
        const cyc = dtPhase % 2.4;
        const hop1 = cyc < 0.45 ? Math.sin((cyc / 0.45) * Math.PI) : 0;
        const hop2 = cyc >= 0.45 && cyc < 0.80 ? Math.sin(((cyc - 0.45) / 0.35) * Math.PI) * 0.58 : 0;
        const hop = Math.max(hop1, hop2);
        target.posY = hop * 0.105;
        target.scaleX = 1.05 - hop * 0.095;
        target.scaleY = 0.95 + hop * 0.105;
        target.taper = 0.16 - hop * 0.12;
        target.tilt = Math.sin(t * 4.8) * 0.05 * (hop > 0 ? 1 : 0.2);
      } else {
        target.allowWink = true;
        target.lookX = Math.sin(t * 0.85) * 0.26;
        target.lookY = Math.cos(t * 0.60) * 0.08;
      }

      let lidLTarget = 1.0;
      let lidRTarget = 1.0;
      if (!staticOnly) {
        if (target.allowBlink && nowMs >= nextBlinkAt) {
          queueBlink(nowMs);
          nextBlinkAt = nowMs + rand(3600, 8200);
        }
        while (blinkQueue.length && nowMs >= blinkQueue[0].at) {
          blinkTarget = blinkQueue.shift()!.v;
        }
        if (!target.allowBlink) blinkTarget = 1.0;
        if (target.allowWink && nowMs >= nextWinkAt) {
          winkAt = nowMs;
          winkEye = Math.random() < 0.5 ? 0 : 1;
          nextWinkAt = nowMs + rand(7200, 14500);
        }
        lidLTarget = blinkTarget;
        lidRTarget = blinkTarget;
        if (nowMs >= winkAt && nowMs < winkAt + 320) {
          const xr = (nowMs - winkAt) / 320;
          const fr = xr < 0.42 ? 1 - xr / 0.42 : (xr - 0.42) / 0.58;
          const wVal = Math.max(clamp(fr, 0, 1), 0.05);
          if (winkEye === 0) lidLTarget = Math.min(lidLTarget, wVal);
          else lidRTarget = Math.min(lidRTarget, wVal);
        }
      }

      let trickTiltAdd = 0;
      let trickPosX = 0;
      let trickPosY = 0;
      let hopY = 0;
      let hopSx = 0;
      let hopSy = 0;
      let hopTaper = 0;

      const allowPointerOverrides =
        !staticOnly &&
        target.wantMorphPhase === 0 &&
        (interactive || companionStateRef.current === 'idle' || companionStateRef.current === 'done' || companionStateRef.current === 'unread');

      if (allowPointerOverrides) {
        if (nowMs < wakingUntilMs) {
          const u = 1 - (wakingUntilMs - nowMs) / 700;
          const arc = Math.sin(u * Math.PI);
          target.posY += arc * 0.05;
          target.scaleX -= arc * 0.06;
          target.scaleY += arc * 0.09;
          lidLTarget = Math.max(lidLTarget, 1.0 + arc * 0.09);
          lidRTarget = Math.max(lidRTarget, 1.0 + arc * 0.09);
        }

        const listeningToInput = Boolean(drive?.listen) && target.listen > 0.5;
        if (ptrActive && !listeningToInput && target.sleep < 0.5 && target.focus < 0.5 && target.susp < 0.5) {
          const gainX = driveGaze ? 1.0 : 0.85;
          const gainY = driveGaze ? 0.92 : 0.62;
          const follow = driveGaze ? 0.88 : 0.72;
          target.lookX = lerp(target.lookX, ptrX * gainX, follow);
          target.lookY = lerp(target.lookY, ptrY * gainY, follow);
          target.posX += ptrX * (driveGaze ? 0.03 : 0.024);
          target.posY += ptrY * (driveGaze ? 0.024 : 0.018);
          target.tilt += -ptrX * 0.036;
        }

        if (isDragging) {
          target.wantPaw = 0;
          target.posX += dragOffset.x;
          target.posY += dragOffset.y;
          target.shear += dragOffset.x * 0.42;
          target.scaleX += Math.abs(dragOffset.x) * 0.30 - dragOffset.y * 0.22;
          target.scaleY += dragOffset.y * 0.30 - Math.abs(dragOffset.x) * 0.20;
          target.taper += -dragOffset.y * 0.55;
        }

        if (petRubEnergy > 0.15) {
          const pAmt = clamp(petRubEnergy, 0, 1);
          target.happy = Math.max(target.happy, pAmt);
          target.susp *= 1 - pAmt;
          target.shock *= 1 - pAmt;
          target.sleep *= 1 - pAmt;
          target.focus *= 1 - pAmt;
          target.earBoost *= 1 - pAmt;
          target.scaleX += 0.07 * pAmt;
          target.scaleY -= 0.06 * pAmt;
          target.taper += 0.20 * pAmt;
        }

        if (pokeTimer > 0.01) {
          const u = smoothstep(0.0, 0.25, pokeTimer);
          const pop = Math.sin((0.82 - pokeTimer) * 22.0) * Math.exp(-(0.82 - pokeTimer) * 5.0);
          target.wantPaw = 0;
          target.shock = Math.max(target.shock, u);
          target.happy *= 1 - u;
          target.susp *= 1 - u;
          target.sleep *= 1 - u;
          target.focus *= 1 - u;
          target.angry *= 1 - u;
          target.earBoost *= 1 - u;
          target.posY += 0.055 * u + pop * 0.045;
          target.scaleX -= 0.05 * u;
          target.scaleY += 0.08 * u;
          target.taper -= 0.07 * u;
        }

        if (activeTrick) {
          target.wantPaw = 0;
          target.earBoost = 0;
          const et = (nowMs - activeTrick.t0) / 1000;
          const { kind, dir, turns } = activeTrick;
          if (kind === 'spinBounce') {
            if (et < 0.62) {
              trickTiltAdd = turns * Math.PI * 2 * dir * easeInOutCubic(et / 0.62);
              trickPosY = Math.sin((et / 0.62) * Math.PI) * 0.05;
            } else {
              hopStartMs = nowMs;
              activeTrick = null;
            }
          } else {
            const spinDur = 0.50 + turns * 0.15;
            const dizzyDur = 1.75;
            if (et < spinDur) {
              const u = et / spinDur;
              trickTiltAdd = turns * Math.PI * 2 * dir * (u * u);
            } else if (et < spinDur + dizzyDur) {
              const d = et - spinDur;
              const env = Math.pow(1 - d / dizzyDur, 1.3);
              trickTiltAdd = Math.sin(d * 10.0) * 0.24 * dir * env;
              trickPosX = Math.cos(d * 10.0) * 0.055 * dir * env;
              trickPosY = Math.sin(d * 20.0) * 0.02 * env;
              const lidMul = 0.44 + 0.18 * Math.sin(d * 20.0);
              lidLTarget *= lidMul;
              lidRTarget *= lidMul;
              target.lookX = Math.cos(d * 9.0) * 0.65 * env;
              target.lookY = Math.sin(d * 9.0) * 0.45 * env;
            } else {
              activeTrick = null;
            }
          }
        }

        if (hopStartMs >= 0) {
          const et = (nowMs - hopStartMs) / 1000;
          if (et >= HOP_DUR) {
            hopStartMs = -9999;
          } else {
            let acc = 0;
            for (const seg of HOP_SEGS) {
              if (et < acc + seg.d) {
                const u = (et - acc) / seg.d;
                hopY = 4 * seg.h * u * (1 - u);
                const edge = 1 - Math.sin(u * Math.PI);
                const amp = seg.h / 0.20;
                hopSx = (edge * 0.13 - (1 - edge) * 0.07) * amp;
                hopSy = -hopSx;
                hopTaper = (edge * 0.22 - (1 - edge) * 0.12) * amp;
                break;
              }
              acc += seg.d;
            }
          }
        }
      }

      let posX: number;
      let posY: number;
      let scaleX: number;
      let scaleY: number;
      let tilt: number;
      let lidL: number;
      let lidR: number;
      let lookX: number;
      let lookY: number;
      let dragOut: LiquidDragOutput | null = null;

      if (staticOnly) {
        live.earSide = target.earSide;
        posX = target.posX;
        posY = target.posY;
        scaleX = target.scaleX;
        scaleY = target.scaleY;
        tilt = target.tilt;
        lidL = 1.0;
        lidR = 1.0;
        lookX = target.lookX;
        lookY = target.lookY;
        live.shear = target.shear;
        live.taper = target.taper;
        live.susp = target.susp;
        live.shock = target.shock;
        live.happy = target.happy;
        live.angry = target.angry;
        live.sleep = target.sleep;
        live.listen = target.listen;
        live.focus = target.focus;
        live.earAsym = target.earAsym;
        live.earBoost = target.earBoost;
        live.eyePulse = target.eyePulse;
        live.pawShow = target.wantPaw;
        live.pawLiftL = target.pawLiftL;
        live.pawLiftR = target.pawLiftR;
        live.morphPhase = target.wantMorphPhase;
        live.morphU = target.wantMorphPhase !== 0 ? 1.0 : 0.0;
        live.earLag = 0;
        live.earSway = 0;
      } else {
        const desiredMorph = hasDirectInteraction ? 0 : target.wantMorphPhase;
        if (live.morphPhase !== desiredMorph) {
          if (live.morphU > 0.001) {
            live.morphU = Math.max(0, live.morphU - dt / 0.42);
          } else {
            live.morphU = 0;
            live.morphPhase = desiredMorph;
          }
        } else if (desiredMorph !== 0) {
          if (live.pawShow <= 0.04) {
            live.morphU = Math.min(1, live.morphU + dt / 0.52);
          }
        } else {
          live.morphU = Math.max(0, live.morphU - dt / 0.42);
        }

        const wantPawNow = target.wantPaw > 0.5 && !hasDirectInteraction && live.morphU <= 0.05 ? 1 : 0;
        if (wantPawNow > live.pawShow) {
          live.pawShow = Math.min(1, live.pawShow + dt / 0.85);
        } else if (wantPawNow < live.pawShow) {
          const retractDur = desiredMorph !== 0 ? 0.36 : 0.78;
          live.pawShow = Math.max(0, live.pawShow - dt / retractDur);
        }

        const retractLiftY =
          target.wantPaw < 0.5 && live.pawShow > 0.001 && live.morphU <= 0.05
            ? 0.055 * smoothstep(0, 0.72, live.pawShow)
            : 0;

        spPosX.t = target.posX + trickPosX;
        spPosY.t = target.posY + trickPosY + hopY + retractLiftY;
        spScaleX.t = target.scaleX + hopSx;
        spScaleY.t = target.scaleY + hopSy;
        spTilt.t = target.tilt;
        spLidL.t = lidLTarget;
        spLidR.t = lidRTarget;
        spLookX.t = target.lookX;
        spLookY.t = target.lookY;

        posX = stepSpring(spPosX, dt);
        posY = stepSpring(spPosY, dt);
        scaleX = stepSpring(spScaleX, dt);
        scaleY = stepSpring(spScaleY, dt);
        tilt = stepSpring(spTilt, dt) + trickTiltAdd;
        lidL = stepSpring(spLidL, dt);
        lidR = stepSpring(spLidR, dt);
        lookX = stepSpring(spLookX, dt);
        lookY = stepSpring(spLookY, dt);

        const ppu = 0.72 * size;
        let instVelX = 0;
        let instVelY = 0;
        if (winDragging) {
          const dx = winLast.x - dragPrevFrame.x;
          const dy = winLast.y - dragPrevFrame.y;
          dragPrevFrame.x = winLast.x;
          dragPrevFrame.y = winLast.y;
          if (dt > 1e-4 && nowMs - winLast.t <= 36) {
            instVelX = dx / ppu / dt;
            instVelY = -dy / ppu / dt;
          }
        }
        dragOut = stepLiquidDrag(liquidDrag, dt, winDragging, instVelX, instVelY);
        if (dragOut.active) {
          posX += dragOut.bodyLeadX;
          posY += dragOut.bodyLeadY + dragOut.liftPosY;
          scaleX += dragOut.liftScaleX;
          scaleY += dragOut.liftScaleY;
          tilt += dragOut.bodyTilt;
          lookX = clamp(lookX + dragOut.gazeBiasX, -0.95, 0.95);
          lookY = clamp(lookY + dragOut.gazeBiasY, -0.85, 0.85);
        }

        const kFast = 1 - Math.exp(-dt * 15.0);
        const kLerp = 1 - Math.exp(-dt * 11.0);
        const kMood = 1 - Math.exp(-dt * 7.2);
        live.shear = lerp(live.shear, target.shear, kLerp);
        live.taper = lerp(live.taper, target.taper + hopTaper, kLerp);
        live.susp = lerp(live.susp, target.susp, kMood);
        live.shock = lerp(live.shock, target.shock, kFast);
        live.happy = lerp(live.happy, target.happy, kMood);
        live.angry = lerp(live.angry, target.angry, kMood);
        live.sleep = lerp(live.sleep, target.sleep, kMood);
        live.listen = lerp(live.listen, target.listen, kMood);
        live.focus = lerp(live.focus, target.focus, kMood);
        live.earAsym = lerp(live.earAsym, target.earAsym, kMood);
        live.earBoost = lerp(live.earBoost, target.earBoost, kMood);
        live.eyePulse = lerp(live.eyePulse, target.eyePulse, kLerp);
        live.pawLiftL = lerp(live.pawLiftL, target.wantPaw > 0.5 ? target.pawLiftL : 0, kFast);
        live.pawLiftR = lerp(live.pawLiftR, target.wantPaw > 0.5 ? target.pawLiftR : 0, kFast);

        live.earSide = lerp(live.earSide, target.earSide, kMood);
        const vx = clamp((posX - live.prevPosX) / Math.max(dt, 0.008) + dragOut.earWindX, -4, 4);
        const vy = clamp((posY - live.prevPosY) / Math.max(dt, 0.008) + dragOut.earWindY, -4, 4);
        live.prevPosX = posX;
        live.prevPosY = posY;

        const earSteps = Math.min(MAX_SPRING_SUBSTEPS, Math.max(1, Math.ceil(dt / MAX_SPRING_SUBSTEP)));
        const eh = dt / earSteps;
        for (let i = 0; i < earSteps; i++) {
          const lagAcc = -78.0 * live.earLag - 10.5 * live.earLagVel - vy * 2.0;
          live.earLagVel += lagAcc * eh;
          live.earLag = clamp(live.earLag + live.earLagVel * eh, -0.20, 0.20);

          const swayAcc = -72.0 * live.earSway - 9.8 * live.earSwayVel - vx * 1.4;
          live.earSwayVel += swayAcc * eh;
          live.earSway = clamp(live.earSway + live.earSwayVel * eh, -0.16, 0.16);
        }
      }

      let eyePulse = live.eyePulse + (dragOut?.eyeBoost ?? 0);
      const morphElap = (nowMs - eyeMorphAtRef.current) / 260;
      if (!staticOnly && morphElap >= 0 && morphElap <= 1) {
        eyePulse += 0.06 * Math.sin(morphElap * Math.PI);
      }

      const twitchCycle = t % 4.7;
      const defaultTwitch =
        !staticOnly && twitchCycle > 4.25 && live.sleep < 0.3 && live.angry < 0.3
          ? Math.sin(((twitchCycle - 4.25) / 0.45) * Math.PI * 2.0) * 0.14 * (1 - live.susp)
          : 0.0;
      const earTwitch = !staticOnly && target.earTwitchOverride !== null ? target.earTwitchOverride : defaultTwitch;

      const morphActive = live.morphPhase !== 0 && live.morphU > 0.001;
      const activeRenderPhase = morphActive ? live.morphPhase : 0;
      const progress = morphActive ? smoothstep(0, 1, live.morphU) : 0;

      gl.clear(gl.COLOR_BUFFER_BIT);
      const boundedMorph = activeRenderPhase === 1 || activeRenderPhase === 2;
      const compactEars = scaleX <= 1.15 && scaleY <= 1.15 && (progress >= 0.25 || live.earBoost < 0.15);
      if (boundedMorph && (progress >= 0.62 || compactEars)) {
        setMorphViewport(gl, backing, activeRenderPhase, progress, posX, posY, overscan);
        reducedViewport = true;
      } else if (reducedViewport) {
        gl.viewport(0, 0, backing, backing);
        reducedViewport = false;
      }
      if (uploadedDark !== isDarkRef.current) {
        uploadedDark = isDarkRef.current;
        gl.uniform1f(U.u_dark, uploadedDark ? 1.0 : 0.0);
      }
      if (uploadedPhase !== activeRenderPhase) {
        uploadedPhase = activeRenderPhase;
        gl.uniform1i(U.u_phase, activeRenderPhase);
      }
      gl.uniform2f(U.u_pos, posX, posY);

      if (morphActive) {
        gl.uniform1f(U.u_morph, progress);
        gl.uniform1f(U.u_bounceT, target.bounceT);
      } else {
        gl.uniform1f(U.u_tilt, tilt);
        gl.uniform1f(U.u_shear, live.shear + (dragOut ? dragOut.carryShear : 0));
        gl.uniform1f(U.u_taper, live.taper);
        gl.uniform2f(U.u_lid, lidL, lidR);
        gl.uniform1f(U.u_eyePulse, eyePulse);
        gl.uniform1f(U.u_susp, live.susp);
        gl.uniform1f(U.u_shock, live.shock);
        gl.uniform1f(U.u_happy, live.happy);
        gl.uniform1f(U.u_angry, live.angry);
        gl.uniform1f(U.u_sleep, live.sleep);
        gl.uniform1f(U.u_listen, live.listen);
        gl.uniform1f(U.u_focus, live.focus);
        gl.uniform1f(U.u_pawShow, live.pawShow);
        if (live.pawShow > 0) gl.uniform2f(U.u_pawLift, live.pawLiftL, live.pawLiftR);
      }

      if (!morphActive || live.morphU < 1) {
        const morphRelax = morphActive ? 1 - smoothstep(0, 0.45, live.morphU) : 1;
        gl.uniform2f(U.u_scale, scaleX, scaleY);
        gl.uniform2f(U.u_look, lookX, lookY);
        gl.uniform1f(U.u_earAsym, live.earAsym * morphRelax);
        gl.uniform1f(U.u_earBoost, live.earBoost * morphRelax);
        gl.uniform1f(U.u_earTwitch, earTwitch);
        gl.uniform1f(U.u_earLag, live.earLag);
        gl.uniform1f(U.u_earSway, live.earSway);
        gl.uniform1f(U.u_earSide, live.earSide);
        if (dragOut?.active || dragUniformsActive) {
          dragUniformsActive = dragOut?.active ?? false;
          const motion = dragUniformsActive ? dragOut : null;
          const dd = motion?.dragDeform;
          const d1 = motion?.drop1;
          const d1v = motion?.drop1Vel;
          const d2 = motion?.drop2;
          const d2v = motion?.drop2Vel;
          const ds = motion?.dragSecondary;
          gl.uniform4f(U.u_dragDeform, dd ? dd[0] : 1, dd ? dd[1] : 0, (dd ? dd[2] : 0) * morphRelax, (dd ? dd[3] : 0) * morphRelax);
          gl.uniform4f(U.u_drop1, d1 ? d1[0] : 0, d1 ? d1[1] : 0, (d1 ? d1[2] : 0) * morphRelax, (d1 ? d1[3] : 0) * morphRelax);
          gl.uniform4f(U.u_drop1Vel, d1v ? d1v[0] : 1, d1v ? d1v[1] : 0, d1v ? d1v[2] : 0, (d1v ? d1v[3] : 0) * morphRelax);
          gl.uniform4f(U.u_drop2, d2 ? d2[0] : 0, d2 ? d2[1] : 0, (d2 ? d2[2] : 0) * morphRelax, (d2 ? d2[3] : 0) * morphRelax);
          gl.uniform4f(U.u_drop2Vel, d2v ? d2v[0] : 1, d2v ? d2v[1] : 0, d2v ? d2v[2] : 0, (d2v ? d2v[3] : 0) * morphRelax);
          gl.uniform4f(U.u_dragSecondary, ds ? ds[0] : 1, ds ? ds[1] : 0, (ds ? ds[2] : 0) * morphRelax, (ds ? ds[3] : 0) * morphRelax);
          gl.uniform1f(U.u_collarSwing, (motion ? motion.collarSwing : 0) * morphRelax);
        }
      }

      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const canDraw = () => inViewportRef.current && !hiddenRef.current && !document.hidden;
    const tick = (nowMs: number) => {
      rafId = 0;
      if (disposed || !canDraw() || stillRef.current) return;
      drawFrame(nowMs, false);
      const interacting = isInteracting();
      const state = companionStateRef.current;
      const idle = !interacting && (state === 'idle' || state === 'offline');
      rafId = companionFrames.request(tick, interacting && !isSoftwareGPU ? undefined : nowMs, idle);
    };

    const syncRunState = () => {
      if (disposed) return;
      const visible = canDraw();
      if (!visible || stillRef.current) {
        if (rafId) {
          companionFrames.cancel(rafId);
          rafId = 0;
        }
        resetDrag();
        ptrActive = false;
        tapTimes = [];
        pokeTimer = 0;
        petRubEnergy = 0;
        activeTrick = null;
        hopStartMs = -9999;
        if (visible) drawFrame(performance.now(), true);
        return;
      }
      if (!rafId) {
        prevMs = performance.now();
        rafId = companionFrames.request(tick);
      }
    };

    refreshPalette.current = () => {
      paletteDirty = true;
      syncRunState();
    };
    const unsubscribeTheme = themeService.onDidChangeTheme(refreshPalette.current);
    syncRunStateRef.current = syncRunState;
    document.addEventListener('visibilitychange', syncRunState);
    syncRunState();

    return () => {
      unsubscribeTheme();
      refreshPalette.current = null;
      document.removeEventListener('visibilitychange', syncRunState);
      syncRunStateRef.current = null;
      resetDrag();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerleave', onPointerLeave);
      if (interactive) {
        hit.removeEventListener('pointerdown', onPointerDown);
        hit.removeEventListener('pointerup', onPointerUp);
        hit.removeEventListener('pointercancel', onPointerCancel);
        hit.removeEventListener('lostpointercapture', onPointerCancel);
        window.removeEventListener('blur', onWindowBlur);
      }
      disposeInstance();
    };
  }, [size, interactive, webglFallback, slotEpoch, overscan]);

  useEffect(() => {
    const host = hostRef.current;
    if (!webglFallback || !host || !canDragWindow || !interactive || inputLocked) return;
    let pointer: {id: number; x: number; y: number; moving: boolean} | null = null;
    const down = (event: PointerEvent) => {
      if (pointer || event.button !== 0) return;
      pointer = {id: event.pointerId, x: event.screenX, y: event.screenY, moving: false};
      host.setPointerCapture(event.pointerId);
    };
    const move = (event: PointerEvent) => {
      if (!pointer || pointer.id !== event.pointerId) return;
      if (!pointer.moving) {
        if (!exceedsCatTapSlop(event.screenX - pointer.x, event.screenY - pointer.y)) return;
        pointer.moving = true;
        onWindowDragRef.current?.('start', pointer.x, pointer.y);
      }
      pointer.x = event.screenX;
      pointer.y = event.screenY;
      onWindowDragRef.current?.('move', pointer.x, pointer.y);
    };
    const end = () => {
      if (pointer?.moving) onWindowDragRef.current?.('end', pointer.x, pointer.y);
      pointer = null;
    };
    host.addEventListener('pointerdown', down);
    host.addEventListener('pointermove', move);
    host.addEventListener('pointercancel', end);
    host.addEventListener('lostpointercapture', end);
    window.addEventListener('blur', end);
    return () => {
      end();
      host.removeEventListener('pointerdown', down);
      host.removeEventListener('pointermove', move);
      host.removeEventListener('pointercancel', end);
      host.removeEventListener('lostpointercapture', end);
      window.removeEventListener('blur', end);
    };
  }, [webglFallback, interactive, inputLocked, canDragWindow]);

  if (webglFallback) {
    return (
      <span
        ref={hostRef}
        data-testid={testId}
        style={canDragWindow ? { touchAction: 'none' } : undefined}
        data-companion-cat-interactive={interactive ? 'true' : undefined}
        className={cn('inline-flex shrink-0 items-center justify-center', className)}
      >
        <CindyCatStaticSvg size={size} isDark={isDark} companionState={companionState} />
      </span>
    );
  }

  return (
    <span
      ref={hostRef}
      data-companion-cat-interactive={interactive ? 'true' : undefined}
      draggable={false}
      onDragStart={
        interactive
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
            }
          : undefined
      }
      className="inline-flex shrink-0 items-center justify-center"
      style={overscan > 1 ? {width: size, height: size, touchAction: "none"} : undefined}
    >
      <canvas
        key={slotEpoch}
        ref={canvasRef}
        data-testid={testId}
        data-companion-cat-interactive={interactive ? 'true' : undefined}
        draggable={false}
        onDragStart={
          interactive
            ? (e) => {
                e.preventDefault();
                e.stopPropagation();
              }
            : undefined
        }
        aria-hidden={!interactive || undefined}
        aria-label={interactive ? 'Cindy' : undefined}
        onClick={interactive ? (e) => e.stopPropagation() : undefined}
        className={cn(
          'block shrink-0 select-none',
          interactive ? 'cursor-pointer active:cursor-grabbing' : undefined,
          className,
        )}
        style={{ width: size * overscan, height: size * overscan, margin: -size * (overscan - 1) / 2, pointerEvents: overscan > 1 ? 'none' : undefined, touchAction: interactive ? 'none' : undefined }}
      />
    </span>
  );
}

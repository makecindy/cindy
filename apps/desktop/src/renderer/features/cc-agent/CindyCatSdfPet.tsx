/** A transparent WebGL2 companion with spring-driven poses and an SVG fallback. */
import { useEffect, useRef, useState } from 'react';

import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { HIDDEN_ANIMATION_ATTR, isWindowHidden } from '@/lib/hiddenAnimationGate';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { cn } from '@/lib/utils';
import type { CompanionCatState } from '@/features/bots/companionCatState';
export interface CindyCatSdfPetProps {
  size?: number;
  companionState?: CompanionCatState;
  /** Enable direct click/double-click/triple-click/drag tricks on the canvas. */
  interactive?: boolean;
  /** Slot priority when many live cats are mounted concurrently. Active/header/popover instances use 'high'. */
  priority?: 'high' | 'normal';
  still?: boolean;
  className?: string;
  testId?: string;
}

// ---------------------------------------------------------------------------
// Priority-aware WebGL2 Slot Pool (prevents Chromium ~16-context ceiling
// without permanently stranding active/visible companions in static SVG)
// ---------------------------------------------------------------------------

export const MAX_WEBGL_INSTANCES = 10;

interface WebglLease {
  id: number;
  priority: 'high' | 'normal';
  visible: boolean;
  evict: () => void;
}

interface WebglWaiter {
  id: number;
  priority: 'high' | 'normal';
  visible: boolean;
  wake: () => void;
}

let nextLeaseId = 1;
const activeLeases = new Map<number, WebglLease>();
const waitingLeases = new Map<number, WebglWaiter>();

function notifyNextWaitingLease(): void {
  if (activeLeases.size >= MAX_WEBGL_INSTANCES || waitingLeases.size === 0) return;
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
  if (best) {
    waitingLeases.delete(best.id);
    best.wake();
  }
}

function tryAcquireWebglSlot(
  id: number,
  priority: 'high' | 'normal',
  visible: boolean,
  evict: () => void,
): boolean {
  if (activeLeases.has(id)) return true;
  if (activeLeases.size < MAX_WEBGL_INSTANCES) {
    activeLeases.set(id, { id, priority, visible, evict });
    waitingLeases.delete(id);
    return true;
  }
  // Evict an offscreen lease first, or a lower-priority 'normal' lease when a 'high' priority instance arrives.
  let victim: WebglLease | null = null;
  for (const lease of activeLeases.values()) {
    if (!lease.visible) {
      victim = lease;
      break;
    }
  }
  if (!victim && priority === 'high') {
    for (const lease of activeLeases.values()) {
      if (lease.priority === 'normal') {
        victim = lease;
        break;
      }
    }
  }
  if (victim) {
    activeLeases.delete(victim.id);
    victim.evict();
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

// ---------------------------------------------------------------------------
// Minimum Dwell & Completion Celebration Logic (pure & testable)
// ---------------------------------------------------------------------------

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

/**
 * Resolves the state actually displayed by the companion cat, enforcing:
 * 1. Immediate preemption for urgent states (voice, offline, awaiting, error).
 * 2. Minimum visible dwell for brief searching/working/replying bursts so they don't flash invisibly.
 * 3. Independent ~2.8s `done` celebration when finishing an active turn, even if the chat is already read (`idle`).
 */
export function resolveCompanionDwellState(
  tracker: CompanionDwellTracker,
  raw: CompanionCatState,
  nowMs: number,
): CompanionCatState {
  const prevRaw = tracker.lastRaw;
  tracker.lastRaw = raw;

  // Urgent states always preempt immediately without delay
  if (HIGH_PRIORITY_STATES.has(raw)) {
    tracker.doneUntil = -9999;
    if (tracker.effective !== raw) {
      tracker.effective = raw;
      tracker.enteredAt = nowMs;
    }
    return raw;
  }

  // Trigger brief 2.8s celebration when finishing an active work turn, even when current chat is already read (-> idle)
  if (
    (raw === 'done' || raw === 'idle') &&
    (ACTIVE_WORK_STATES.has(prevRaw) || ACTIVE_WORK_STATES.has(tracker.effective)) &&
    tracker.effective !== 'done'
  ) {
    const minHold = MIN_DWELL_MS[tracker.effective] ?? 0;
    const heldFor = nowMs - tracker.enteredAt;
    if (heldFor < minHold) {
      // Finish the minimum dwell for working/searching/replying first, then celebrate
      tracker.doneUntil = tracker.enteredAt + minHold + DONE_DISPLAY_MS;
      return tracker.effective;
    }
    tracker.effective = 'done';
    tracker.enteredAt = nowMs;
    tracker.doneUntil = nowMs + DONE_DISPLAY_MS;
    return 'done';
  }

  // Hold brief searching/working/replying states for minimum visible dwell against non-urgent downgrades
  const curMinHold = MIN_DWELL_MS[tracker.effective] ?? 0;
  if (curMinHold > 0 && raw !== tracker.effective && nowMs - tracker.enteredAt < curMinHold) {
    // Allow immediate promotion between distinct active states (e.g. searching -> working, working -> replying)
    // only after a short 450ms beat so neither state flashes invisibly
    const isAnotherWorkState = raw === 'searching' || raw === 'working' || raw === 'replying';
    if (!isAnotherWorkState || nowMs - tracker.enteredAt < 450) {
      return tracker.effective;
    }
  }

  // Active user typing interrupts idle/done/unread immediately
  if (raw === 'listening') {
    tracker.doneUntil = -9999;
    if (tracker.effective !== 'listening') {
      tracker.effective = 'listening';
      tracker.enteredAt = nowMs;
    }
    return 'listening';
  }

  // Keep `done` celebration active for its ~2.8s window unless new active work starts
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

// ---------------------------------------------------------------------------
// Shaders (STRICT ASCII ONLY — GLSL ES 3.00 compliant, transparent alpha)
// Approved restrained minimalist black cat + asymmetric right-ear listening
// + liquid SDF metaball split/merge keyboard-typing paws for working
// ---------------------------------------------------------------------------

const VS_SRC = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  v_uv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const FS_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform vec2  u_res;
uniform float u_dark;
uniform float u_smoothK;
uniform float u_exag;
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
uniform float u_splitU;
uniform float u_alertU;
uniform float u_waveU;
uniform float u_bounceT;
uniform float u_earTwitch;
uniform float u_earLag;
uniform float u_earSway;

const float PI = 3.14159265359;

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
  float yawShift = -u_look.x * 0.018 * side;

  float bigEar = (side > 0.0) ? u_earBoost : 0.0;
  float smlEar = (side < 0.0) ? u_earBoost : 0.0;
  float anchorX = (0.226 + flatAmt * 0.078 + focus * 0.022 + sleep * 0.020 - bigEar * 0.006 + smlEar * 0.012 + suspX) * wfRoot * 1.13 + earOutShift + yawShift;
  float anchorY = (0.160 - flatAmt * 0.034 - focus * 0.016 - happy * 0.006 - sleep * 0.020 + listen * 0.016 + bigEar * 0.018 - smlEar * 0.014 + suspY) * u_scale.y - 0.025 * u_scale.y;
  anchorY = mix(anchorY, 0.02, earMelt);

  vec2 ep = vec2(q.x * side - anchorX, q.y - anchorY);

  float twitch = (side > 0.0) ? u_earTwitch : -u_earTwitch * 0.22;
  float taperTilt = clamp(effTaper * 0.22, -0.10, 0.12);
  float suspAng = (side < 0.0 ? -0.26 : 0.16) * susp;
  float airplaneAng = -0.58 * shock - 0.50 * angry;
  float focusAng = -0.20 * focus;
  float happyAng = -0.06 * happy - 0.22 * sleep;
  float listenAng = (side > 0.0 ? 0.14 : 0.08) * listen + 0.08 * bigEar - 0.18 * smlEar;
  float asymAng = u_earAsym * side * 0.16;
  float dynLag = u_earLag * 0.95 + u_earSway * side * 0.85;
  float ang = -0.25 + taperTilt + suspAng + airplaneAng + focusAng + happyAng + listenAng + asymAng + twitch + dynLag;
  ep = rotate2(ang) * ep;

  float earH = mix(0.205, 0.05, earMelt) * mix(1.0, 1.07, listen) * (1.0 + 0.44 * bigEar - 0.36 * smlEar) * mix(1.0, 0.98, flatAmt);
  float r1 = mix(0.118, 0.06, earMelt) * (1.0 + 0.26 * bigEar - 0.16 * smlEar);
  float r2 = mix(0.050, 0.03, earMelt) * (1.0 + 0.06 * bigEar - 0.16 * smlEar) * mix(1.0, 0.90, flatAmt);

  float yFrac = clamp(ep.y / max(earH, 0.01), 0.0, 1.0);
  ep.x -= 0.13 * yFrac * yFrac * earH;
  return sdUnevenCapsule(ep, r1, r2, earH);
}

CatSprite evalCatSprite(vec2 p, float retract) {
  CatSprite cs;
  vec2 q = p - u_pos;
  q = rotate2(-u_tilt) * q;
  q.x -= q.y * u_shear;

  float baseR = 0.395;
  float yNorm = clamp(q.y / max(baseR * u_scale.y, 0.05), -1.15, 1.15);
  float effTaper = u_taper * u_exag;
  float yNormTaper = (yNorm > 0.0 && effTaper < 0.0) ? yNorm * 0.55 : yNorm;
  float widthFactor = max(u_scale.x * (1.0 - effTaper * yNormTaper), 0.60);
  float bottomSettle = max(effTaper, 0.0) * 0.12 * max(-yNorm, 0.0);

  vec2 qHead = vec2(q.x / (widthFactor * 1.13), q.y / (u_scale.y * (1.0 - bottomSettle)));
  float distScale = min(min(widthFactor * 1.13, u_scale.y), 1.0);
  float dHead = sdCircle(qHead + vec2(0.0, 0.025), baseR) * distScale;

  float dEars = opUnion(
    evalSmoothCatEar(q, -1.0, effTaper, u_susp, u_shock, u_happy, u_angry, u_sleep, u_listen, u_focus, 0.0, retract),
    evalSmoothCatEar(q,  1.0, effTaper, u_susp, u_shock, u_happy, u_angry, u_sleep, u_listen, u_focus, 0.0, retract)
  );
  cs.dBody = opSmoothUnion(dHead, dEars, 0.056 * mix(1.0, 0.4, retract));

  vec2 pColFlip = vec2(qHead.x / 0.91, -(qHead.y + 0.044));
  float apCol = 0.86;
  cs.dCollar = sdArc(pColFlip, vec2(sin(apCol), cos(apCol)), 0.372, 0.065) * 0.91 * distScale;

  float eyeSep = mix(0.162, 0.174, u_shock);
  float baseEyeY = -0.032 + u_happy * 0.018 - u_susp * 0.008 - u_sleep * 0.028 - u_focus * 0.014;
  vec3 spL = projectSphereEye(vec2(-eyeSep, baseEyeY), u_look.x * 0.42, u_look.y * 0.26, 0.415);
  vec3 spR = projectSphereEye(vec2( eyeSep, baseEyeY), u_look.x * 0.42, u_look.y * 0.26, 0.415);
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

  vec2 pL = rotate2( u_susp * 0.16 + u_focus * 0.14) * (qHead - cL);
  vec2 pR = rotate2(-u_susp * 0.14 - u_focus * 0.14) * (qHead - cR);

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
    vec2 hPL = vec2((qHead.x - cL.x) / foreL, qHead.y - (cL.y - 0.028));
    vec2 hPR = vec2((qHead.x - cR.x) / foreR, qHead.y - (cR.y - 0.028));
    dEyeL = mix(dEyeL, sdArc(hPL, sc, ra, rb) * foreL * distScale, u_happy);
    dEyeR = mix(dEyeR, sdArc(hPR, sc, ra, rb) * foreR * distScale, u_happy);
  }

  if (u_sleep > 0.002) {
    float apS = mix(0.35, 1.24, u_sleep);
    vec2 scS = vec2(sin(apS), cos(apS));
    float raS = mix(0.032, 0.065, u_sleep);
    float rbS = mix(0.024, 0.017, u_sleep);
    vec2 sPL = vec2((qHead.x - cL.x) / foreL, -(qHead.y - (cL.y + 0.028)));
    vec2 sPR = vec2((qHead.x - cR.x) / foreR, -(qHead.y - (cR.y + 0.028)));
    dEyeL = mix(dEyeL, sdArc(sPL, scS, raS, rbS) * foreL * distScale, u_sleep);
    dEyeR = mix(dEyeR, sdArc(sPR, scS, raS, rbS) * foreR * distScale, u_sleep);
  }

  float rimMargin = mix(0.028, 0.036, u_shock);
  cs.dEyes = opIntersection(opUnion(dEyeL, dEyeR), dHead + rimMargin);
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

  float bAmp = 0.095 * smoothstep(0.54, 1.0, pull) * u_exag;
  float yL = sin(bounceT * 5.4 + 0.0) * bAmp;
  float yM = sin(bounceT * 5.4 - 0.90) * bAmp;
  float yR = sin(bounceT * 5.4 - 1.80) * bAmp;

  float dL = sdCircle(vec2((q.x + spread) / ovalX, q.y + yOff - yL), rSide);
  float dR = sdCircle(vec2((q.x - spread) / ovalX, q.y + yOff - yR), rSide);
  float kBlack = (0.015 + 0.20 * sin(pull * PI)) * u_smoothK;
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
  vec2 pColFlip = vec2(q.x / (ovalX * 0.91), -(q.y + mix(0.044, -0.14, colMorph)));
  float apCol = mix(0.86, 0.25, colMorph);
  float dCollarArc = sdArc(pColFlip, vec2(sin(apCol), cos(apCol)), mix(0.372, 0.05, colMorph), mix(0.065, 0.11, colMorph)) * 0.91;
  float redDotY = mix(-0.34, yM, smoothstep(0.08, 0.66, u));
  float dRedDot = sdCircle(q - vec2(0.0, redDotY), mix(0.095, rMid, colMorph));
  float dRed = mix(dCollarArc, dRedDot, smoothstep(0.14, 0.54, u));

  float kBridge = (0.008 + 0.185 * sin(pull * PI)) * u_smoothK * smoothstep(0.12, 0.36, u);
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
  q.x -= q.y * damp * 0.14 * u_exag;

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
  vec2 pColFlip = vec2(q.x / (ovalX * 0.91), -(q.y + 0.044));
  float dCollarArc = sdArc(pColFlip, vec2(sin(0.86), cos(0.86)), mix(0.372, 0.12, colMorph), mix(0.065, 0.082, colMorph)) * 0.91;
  float dRedDot = sdCircle(q - vec2(0.0, mix(-0.36, -0.258, u)), mix(0.105, 0.084, u));
  float dRed = mix(dCollarArc, dRedDot, smoothstep(0.14, 0.52, u));

  float k = (0.008 + 0.20 * sin(clamp(u, 0.0, 1.0) * PI)) * u_smoothK * smoothstep(0.10, 0.32, u);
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
  float wAmp = smoothstep(0.45, 1.0, pull) * u_exag;

  float h0 = mix(0.02, 0.060 + 0.075 * (0.5 + 0.5 * sin(waveT * 6.4 + 0.2)), wAmp);
  float h1 = mix(0.02, 0.120 + 0.125 * (0.5 + 0.5 * sin(waveT * 8.2 + 1.5)), wAmp);
  float h2 = mix(0.02, 0.175 + 0.145 * (0.5 + 0.5 * sin(waveT * 7.3 + 2.9)), wAmp);
  float h3 = mix(0.02, 0.120 + 0.120 * (0.5 + 0.5 * sin(waveT * 8.9 + 4.1)), wAmp);
  float h4 = mix(0.02, 0.060 + 0.075 * (0.5 + 0.5 * sin(waveT * 6.1 + 5.3)), wAmp);

  float kB = (0.008 + 0.15 * sin(pull * PI)) * u_smoothK;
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
  vec2 pColFlip = vec2(q.x / (ovalX * 0.91), -(q.y + mix(0.044, -0.14, colMorph)));
  float apCol = mix(0.86, 0.25, colMorph);
  float dCollarArc = sdArc(pColFlip, vec2(sin(apCol), cos(apCol)), mix(0.372, 0.05, colMorph), mix(0.065, 0.09, colMorph)) * 0.91;
  float dRedBar = sdPill(q - vec2(0.0, mix(-0.34, 0.0, smoothstep(0.08, 0.60, u))), mix(0.02, h2, smoothstep(0.25, 0.85, u)), mix(0.09, rBar * 1.06, colMorph));
  float dRed = mix(dCollarArc, dRedBar, smoothstep(0.14, 0.52, u));

  float kM = (0.006 + 0.14 * sin(pull * PI)) * u_smoothK * smoothstep(0.10, 0.34, u);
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

void main() {
  float minDim = min(u_res.x, u_res.y);
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / (minDim * 0.72);
  float px = 1.0 / (minDim * 0.72);

  vec3 jetBlack  = mix(vec3(0.065, 0.065, 0.075), vec3(0.115, 0.118, 0.138), u_dark);
  vec3 cindyRed  = vec3(0.955, 0.075, 0.175);
  vec3 pureWhite = vec3(1.0,   1.0,   1.0);
  vec3 rimColor  = vec3(0.92,  0.88,  0.83);

  if (u_phase == 1 || u_phase == 2 || u_phase == 3) {
    MorphResult mr;
    if (u_phase == 1) {
      mr = evalCatToThinking(p, u_splitU, u_bounceT, px);
    } else if (u_phase == 2) {
      mr = evalCatToAlert(p, u_alertU, u_bounceT, px);
    } else {
      mr = evalCatToVoiceWave(p, u_waveU, u_bounceT, px);
    }

    float rMask = 1.0 - smoothstep(-px * 0.9, px * 0.9, mr.dRed);
    float bMask = 1.0 - smoothstep(-px * 0.9, px * 0.9, mr.dBlack);
    float layeredAlpha = clamp(rMask + bMask * (1.0 - rMask), 0.0, 1.0);
    vec3 bSurf = mix(jetBlack, pureWhite, mr.eyeMask);
    if (u_dark > 0.5) {
      float rimB = 1.0 - smoothstep(0.0, px * 2.4, abs(mr.dBlack));
      bSurf = mix(bSurf, rimColor, rimB * 0.42);
    }
    vec3 layeredRgb = (layeredAlpha > 1e-4)
      ? (cindyRed * rMask * (1.0 - bMask) + bSurf * bMask) / layeredAlpha
      : vec3(0.0);

    float allAlpha = 1.0 - smoothstep(-px * 0.9, px * 0.9, mr.dAll);
    vec3 liquidRgb = mix(jetBlack, cindyRed, mr.redBlend);
    liquidRgb = mix(liquidRgb, pureWhite, mr.eyeMask);
    if (u_dark > 0.5) {
      float rimA = 1.0 - smoothstep(0.0, px * 2.4, abs(mr.dAll));
      liquidRgb = mix(liquidRgb, rimColor, rimA * 0.42 * (1.0 - mr.redBlend));
    }

    float outAlpha = mix(allAlpha, layeredAlpha, mr.chinLayerMix);
    vec3 outRgb = mix(liquidRgb, layeredRgb, mr.chinLayerMix);
    fragColor = vec4(outRgb * outAlpha, outAlpha);
    return;
  }

  // Phase 0: Restrained Minimalist Cindy Black Cat (+ liquid SDF split/merge typing paws strictly for working)
  float retract = max(max(u_splitU, u_alertU), u_waveU);
  CatSprite cs = evalCatSprite(p, retract);

  float dBodyFinal = cs.dBody;
  if (u_pawShow > 0.001) {
    float pawVis = u_pawShow * (1.0 - smoothstep(0.25, 0.75, retract));
    if (pawVis > 0.001) {
      float dPaws = evalMinimalCatPaws(p, pawVis);
      float kSplit = 0.165 * smoothstep(0.02, 0.24, pawVis) * (1.0 - smoothstep(0.62, 0.90, pawVis));
      dBodyFinal = opSmoothUnion(dBodyFinal, dPaws, kSplit);
    }
  }

  float collarAlpha = (1.0 - smoothstep(-px * 0.9, px * 0.9, cs.dCollar)) * (1.0 - smoothstep(0.3, 0.85, retract));
  float bodyAlpha = 1.0 - smoothstep(-px * 0.9, px * 0.9, dBodyFinal);
  float eyeMask = 1.0 - smoothstep(-px * 0.9, px * 0.9, cs.dEyes);

  vec3 bodyRgb = mix(jetBlack, pureWhite, eyeMask);
  if (u_dark > 0.5) {
    float rim = 1.0 - smoothstep(0.0, px * 2.4, abs(dBodyFinal));
    bodyRgb = mix(bodyRgb, rimColor, rim * 0.44);
  }

  float outAlpha = bodyAlpha + collarAlpha * (1.0 - bodyAlpha);
  vec3 premulRgb = bodyRgb * bodyAlpha + cindyRed * collarAlpha * (1.0 - bodyAlpha);
  fragColor = vec4(premulRgb, outAlpha);
}`;

// ---------------------------------------------------------------------------
// Math & Fixed-Substep Spring Helpers (unconditionally stable at 15/30/60fps)
// ---------------------------------------------------------------------------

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

/** Fixed-substep spring integrator (<= 1/120s per step) so stiff eye springs never jitter on 30fps or software GPU. */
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
  const [hidden, setHidden] = useState(isWindowHidden);
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setHidden(root.hasAttribute(HIDDEN_ANIMATION_ATTR));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: [HIDDEN_ANIMATION_ATTR] });
    return () => observer.disconnect();
  }, []);
  return hidden;
}

/** Static SVG silhouette used when WebGL2 is unavailable, leased, or on non-live surfaces (e.g. message bubbles). */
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
        {/* Vivid Cindy red crescent collar */}
        <path d="M 27 72 Q 50 90 73 72 Q 50 82 27 72 Z" fill="#f4132d" />
        <path d="M 26 73 A 28 24 0 0 0 74 73" fill="none" stroke="#f4132d" strokeWidth="7.5" strokeLinecap="round" />
        {/* Matte black cat head + rounded ears */}
        <path
          d={
            isListening
              ? 'M 22 44 C 21 31 24 26 30 28 C 35 30 39 31 43 31 C 48 30 52 30 57 30 C 61 27 67 16 74 13 C 81 10 83 22 79 44 C 82 54 79 67 69 74 C 58 80 42 80 31 74 C 21 67 18 54 22 44 Z'
              : 'M 22 44 C 19 25 22 18 30 22 C 35 24 39 28 43 29 C 48 28 52 28 57 29 C 61 28 65 24 70 22 C 78 18 81 25 78 44 C 82 54 79 67 69 74 C 58 80 42 80 31 74 C 21 67 18 54 22 44 Z'
          }
          fill={isDark ? '#1d1e23' : '#111114'}
          stroke={isDark ? 'rgba(235,225,212,0.45)' : 'none'}
          strokeWidth={isDark ? '2' : '0'}
        />
        {/* Pure white eyes adapting to companion state */}
        {isHappy ? (
          <>
            <path d="M 32 54 Q 38 45 44 54" fill="none" stroke="#ffffff" strokeWidth="4.2" strokeLinecap="round" />
            <path d="M 56 54 Q 62 45 68 54" fill="none" stroke="#ffffff" strokeWidth="4.2" strokeLinecap="round" />
          </>
        ) : isSleep ? (
          <>
            <path d="M 32 53 Q 38 58 44 53" fill="none" stroke="#ffffff" strokeWidth="3.6" strokeLinecap="round" />
            <path d="M 56 53 Q 62 58 68 53" fill="none" stroke="#ffffff" strokeWidth="3.6" strokeLinecap="round" />
          </>
        ) : isError ? (
          <>
            <path d="M 33 47 L 43 52 L 42 58 L 33 56 Z" fill="#ffffff" />
            <path d="M 67 47 L 57 52 L 58 58 L 67 56 Z" fill="#ffffff" />
          </>
        ) : isWorking ? (
          <>
            <rect x="33" y="50" width="9" height="6" rx="3" fill="#ffffff" />
            <rect x="58" y="50" width="9" height="6" rx="3" fill="#ffffff" />
            <ellipse cx="35" cy="88" rx="7.5" ry="5.5" fill={isDark ? '#1d1e23' : '#111114'} />
            <ellipse cx="65" cy="83" rx="6.5" ry="6.5" fill={isDark ? '#1d1e23' : '#111114'} />
          </>
        ) : isSearching ? (
          <>
            <rect x="34" y="47" width="8.5" height="12" rx="4.25" fill="#ffffff" />
            <rect x="58" y="50" width="8" height="6.5" rx="3.25" fill="#ffffff" />
          </>
        ) : (
          <>
            <rect x="34" y="45" width="7.5" height="16" rx="3.75" fill="#ffffff" />
            <rect x="58.5" y="45" width="7.5" height="16" rx="3.75" fill="#ffffff" />
          </>
        )}
      </g>
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Main Component
// ---------------------------------------------------------------------------

export function CindyCatSdfPet({
  size = 44,
  companionState = 'idle',
  interactive = false,
  priority = 'normal',
  still: stillProp = false,
  className,
  testId,
}: CindyCatSdfPetProps) {
  const isDark = useIsDarkMode();
  const appHidden = useAppHidden();
  const sysReduced = useReducedMotion();
  const still = stillProp || appHidden || sysReduced;
  const hostRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const discardedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [leaseId] = useState(() => nextLeaseId++);
  useEffect(() => () => { waitingLeases.delete(leaseId); }, [leaseId]);
  const [inViewport, setInViewport] = useState(true);
  const [webglFallback, setWebglFallback] = useState(false);
  const [slotEpoch, setSlotEpoch] = useState(0);

  // Latest props in refs so the rAF loop never restarts on phase/theme changes
  const companionStateRef = useRef<CompanionCatState>(companionState);
  companionStateRef.current = companionState;
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const stillRef = useRef(still);
  stillRef.current = still;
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

  // Track viewport visibility so offscreen companions yield WebGL slots to visible ones
  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        setInViewport(visible);
        const lease = activeLeases.get(leaseId);
        if (lease) lease.visible = visible;
        const waiter = waitingLeases.get(leaseId);
        if (waiter) {
          waiter.visible = visible;
          if (visible) notifyNextWaitingLease();
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Re-evaluate slot priority when priority or viewport visibility changes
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
  }, [still, isDark, companionState]);

  useEffect(() => {
    if (webglFallback) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    if (discardedCanvasRef.current === canvas) {
      setSlotEpoch((epoch) => epoch + 1);
      return;
    }
    discardedCanvasRef.current = null;
    let disposed = false;
    let gl: WebGL2RenderingContext | null = null;
    let prog: WebGLProgram | null = null;
    let vao: WebGLVertexArrayObject | null = null;
    let rafId = 0;

    const onContextLost = (event: Event) => {
      event.preventDefault();
      disposeInstance(true);
      setWebglFallback(true);
    };

    const disposeInstance = (alreadyLost = false) => {
      if (disposed) return;
      disposed = true;
      if (rafId) cancelAnimationFrame(rafId);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      if (gl) {
        discardedCanvasRef.current = canvas;
        if (!alreadyLost && !gl.isContextLost?.()) {
          if (vao) gl.deleteVertexArray(vao);
          if (prog) gl.deleteProgram(prog);
          gl.getExtension?.('WEBGL_lose_context')?.loseContext();
        }
      }
      releaseWebglSlot(leaseId);
    };

    const handleEvict = () => {
      disposeInstance();
      waitingLeases.set(leaseId, {
        id: leaseId,
        priority,
        visible: inViewport,
        wake: () => {
          setWebglFallback(false);
          setSlotEpoch((n) => n + 1);
        },
      });
      setWebglFallback(true);
    };

    if (!tryAcquireWebglSlot(leaseId, priority, inViewport, handleEvict)) {
      waitingLeases.set(leaseId, {
        id: leaseId,
        priority,
        visible: inViewport,
        wake: () => {
          setWebglFallback(false);
          setSlotEpoch((n) => n + 1);
        },
      });
      setWebglFallback(true);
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
      // ignore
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
      'u_res', 'u_dark', 'u_smoothK', 'u_exag', 'u_phase',
      'u_pos', 'u_scale', 'u_tilt', 'u_shear', 'u_taper', 'u_look',
      'u_lid', 'u_eyePulse', 'u_susp', 'u_shock', 'u_happy', 'u_angry', 'u_sleep', 'u_listen',
      'u_focus', 'u_earAsym', 'u_earBoost', 'u_pawShow', 'u_pawLift',
      'u_splitU', 'u_alertU', 'u_waveU', 'u_bounceT',
      'u_earTwitch', 'u_earLag', 'u_earSway',
    ] as const;
    const U: Record<string, WebGLUniformLocation | null> = {};
    for (const n of names) U[n] = gl.getUniformLocation(prog, n);

    const maxDpr = isSoftwareGPU ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    const backing = clamp(Math.round(size * maxDpr), 40, isSoftwareGPU ? 128 : 192);
    canvas.width = backing;
    canvas.height = backing;
    gl.viewport(0, 0, backing, backing);

    // Per-channel fixed-substep springs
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

    // Blink + Wink + Micro-life state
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

    // Interactive state (gaze, forehead petting, poke, tricks, drag, idle sleep)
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

    const resetDrag = () => {
      if (dragPointerId !== null) {
        try {
          if (canvas.hasPointerCapture?.(dragPointerId)) {
            canvas.releasePointerCapture(dragPointerId);
          }
        } catch {
          // ignore
        }
      }
      isDragging = false;
      dragPointerId = null;
      downPos = null;
      dragOffset.x = 0;
      dragOffset.y = 0;
    };

    const startTrick = (kind: 'spinBounce' | 'spinDizzy') => {
      const dir = Math.random() < 0.5 ? 1 : -1;
      const turns = kind === 'spinDizzy' ? Math.round(rand(3, 4)) : 1;
      activeTrick = { kind, t0: performance.now(), dir, turns };
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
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
      if (!interactive || e.button !== 0) return;
      // Prevent parent draggable sidebar rows from hijacking pointer drags with native HTML5 DnD
      e.preventDefault();
      e.stopPropagation();
      try {
        canvas.setPointerCapture?.(e.pointerId);
      } catch {
        // ignore
      }
      const rect = canvas.getBoundingClientRect();
      const lx = rect.width > 0 ? ((e.clientX - rect.left) / rect.width) * 2 - 1 : 0;
      const ly = rect.height > 0 ? -(((e.clientY - rect.top) / rect.height) * 2 - 1) : 0;
      isDragging = true;
      dragPointerId = e.pointerId;
      dragStart = { x: lx, y: ly };
      dragOffset = { x: 0, y: 0 };
      downPos = { x: e.clientX, y: e.clientY, t: performance.now() };
      lastInteractionAt = performance.now();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!interactive) return;
      if (dragPointerId !== null && e.pointerId !== dragPointerId) return;
      e.stopPropagation();
      const capturedDown = downPos;
      resetDrag();
      if (capturedDown) {
        const dist = Math.hypot(e.clientX - capturedDown.x, e.clientY - capturedDown.y);
        const now = performance.now();
        if (dist < 10 && now - capturedDown.t < 320) {
          tapTimes = tapTimes.filter((ts) => now - ts < 650);
          tapTimes.push(now);
          if (tapTimes.length >= 3) {
            tapTimes = [];
            pokeTimer = 0;
            startTrick('spinDizzy');
          } else if (tapTimes.length === 2) {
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
      canvas.addEventListener('pointerdown', onPointerDown);
      canvas.addEventListener('pointerup', onPointerUp);
      canvas.addEventListener('pointercancel', onPointerCancel);
      canvas.addEventListener('lostpointercapture', onPointerCancel);
      window.addEventListener('blur', onWindowBlur);
    }

    let prevMs = performance.now();
    let lastDrawMs = 0;

    const drawFrame = (nowMs: number, staticOnly: boolean) => {
      if (!gl) return;
      const dt = staticOnly ? 0.016 : clamp((nowMs - prevMs) * 0.001, 0.001, 0.05);
      prevMs = nowMs;
      const t = nowMs * 0.001;

      petRubEnergy = Math.max(0, petRubEnergy - dt * 0.45);
      pokeTimer = Math.max(0, pokeTimer - dt);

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

      const hasDirectInteraction =
        isDragging || pokeTimer > 0.01 || Boolean(activeTrick) || hopStartMs >= 0 || petRubEnergy > 0.15;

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
        // Calm low settled posture + softly drooped ears + thin curved closed eyes + slow deep breath
        target.sleep = 1.0;
        target.allowBlink = false;
        const slow = Math.sin(t * 1.10);
        target.posY = -0.095 + slow * 0.022;
        target.scaleX = 1.09 + slow * 0.028;
        target.scaleY = 0.88 - slow * 0.028;
        target.taper = 0.22;
        target.tilt = 0.07 + Math.sin(t * 0.45) * 0.02;
      } else if (cs === 'voice') {
        // Strictly real voice input / TTS read-aloud / live voice call: 5-bar black-red waveform
        target.wantMorphPhase = 3;
        target.allowBlink = false;
      } else if (cs === 'thinking') {
        // Pure liquid 3-dot [black - red - black] thinking morph
        target.wantMorphPhase = 1;
        target.allowBlink = false;
      } else if (cs === 'replying') {
        // Full minimalist black cat (never voice bars): gentle breathing + reading gaze + conversational nod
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
        // Right-leaning side-listening: RIGHT ear stretched big & perked, LEFT ear tucked small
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
        target.tilt = 0.29 + Math.sin(t * 1.4) * 0.030 + nod * 0.068;
        target.posX = 0.022 + nod * 0.014;
        target.posY = -0.028 - nod * 0.050;
        target.scaleX = 0.97 + nod * 0.055;
        target.scaleY = 1.04 - nod * 0.064;
        target.taper = -0.05 + nod * 0.11;
        target.lookX = 0.30;
        target.lookY = 0.10 - nod * 0.12;
        target.eyePulse = 1.15;
        target.earAsym = 0.28 + Math.sin(t * 1.9) * 0.08;
        target.earTwitchOverride = flick;
      } else if (cs === 'searching') {
        // Asymmetric minimalist focused eyes + cocked ears + deliberate left-right peering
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
        // Liquid SDF split minimalist black paws alternating taps + focused head bob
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
        // 1.2s startled airplane ears pop -> steady liquid red-black '!' alert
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
        // Flattened airplane ears + sharp inward-angled white wedge eyes (\ /) + brisk micro-tremor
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
        // Bright open eyes + high perked ears w/ lively flick + greeting hop every 2.8s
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
        // Crisp upward crescent smile (^ ^) + decaying double-hop celebration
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
        // Clean symmetrical idle baseline
        target.allowWink = true;
        target.lookX = Math.sin(t * 0.85) * 0.26;
        target.lookY = Math.cos(t * 0.60) * 0.08;
      }

      // Blink & Wink step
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

      // Interactive overrides (pointer gaze, drag squish, forehead petting, poke, tricks)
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

        if (ptrActive && target.sleep < 0.5 && target.focus < 0.5 && target.susp < 0.5) {
          target.lookX = lerp(target.lookX, ptrX * 0.85, 0.72);
          target.lookY = lerp(target.lookY, ptrY * 0.62, 0.72);
          target.posX += ptrX * 0.024;
          target.posY += ptrY * 0.018;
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

      // Smooth all-state liquid morph & paw split/merge state machine (zero hard snaps!)
      let posX: number;
      let posY: number;
      let scaleX: number;
      let scaleY: number;
      let tilt: number;
      let lidL: number;
      let lidR: number;
      let lookX: number;
      let lookY: number;

      if (staticOnly) {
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
        // Liquid morph phase machine (cat <-> thinking/alert/voice, and morph A <-> morph B via cat)
        const desiredMorph = hasDirectInteraction ? 0 : target.wantMorphPhase;
        if (live.morphPhase !== desiredMorph) {
          if (live.morphU > 0.001) {
            live.morphU = Math.max(0, live.morphU - dt / 0.42);
          } else {
            live.morphU = 0;
            live.morphPhase = desiredMorph;
          }
        } else if (desiredMorph !== 0) {
          // Melt typing paws smoothly back into the black cat body before melting head into 3-dot / 5-bar / !
          if (live.pawShow <= 0.04) {
            live.morphU = Math.min(1, live.morphU + dt / 0.52);
          }
        } else {
          live.morphU = Math.max(0, live.morphU - dt / 0.42);
        }

        // Smooth liquid SDF paw split/merge (0 -> 1 enter working, 1 -> 0 exit working)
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

        // Fixed-substep ear inertia dynamics (stable at 15/30/60fps)
        const vx = clamp((posX - live.prevPosX) / Math.max(dt, 0.008), -4, 4);
        const vy = clamp((posY - live.prevPosY) / Math.max(dt, 0.008), -4, 4);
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

      let eyePulse = live.eyePulse;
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
      const uEase = morphActive ? smoothstep(0, 1, live.morphU) : 0;
      const morphRelax = morphActive ? 1 - smoothstep(0, 0.45, live.morphU) : 1;
      const activeRenderPhase = morphActive ? live.morphPhase : 0;
      const splitU = activeRenderPhase === 1 ? uEase : 0;
      const alertU = activeRenderPhase === 2 ? uEase : 0;
      const waveU = activeRenderPhase === 3 ? uEase : 0;

      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.uniform2f(U.u_res, canvas.width, canvas.height);
      gl.uniform1f(U.u_dark, isDarkRef.current ? 1.0 : 0.0);
      gl.uniform1f(U.u_smoothK, 1.0);
      gl.uniform1f(U.u_exag, 1.0);
      gl.uniform1i(U.u_phase, activeRenderPhase);

      gl.uniform2f(U.u_pos, posX, posY);
      gl.uniform2f(U.u_scale, scaleX, scaleY);
      gl.uniform1f(U.u_tilt, tilt * morphRelax);
      gl.uniform1f(U.u_shear, live.shear * morphRelax);
      gl.uniform1f(U.u_taper, live.taper * morphRelax);
      gl.uniform2f(U.u_look, lookX, lookY);
      gl.uniform2f(U.u_lid, lidL, lidR);
      gl.uniform1f(U.u_eyePulse, eyePulse);
      gl.uniform1f(U.u_susp, live.susp * morphRelax);
      gl.uniform1f(U.u_shock, live.shock * morphRelax);
      gl.uniform1f(U.u_happy, live.happy * morphRelax);
      gl.uniform1f(U.u_angry, live.angry * morphRelax);
      gl.uniform1f(U.u_sleep, live.sleep * morphRelax);
      gl.uniform1f(U.u_listen, live.listen * morphRelax);
      gl.uniform1f(U.u_focus, live.focus * morphRelax);
      gl.uniform1f(U.u_earAsym, live.earAsym * morphRelax);
      gl.uniform1f(U.u_earBoost, live.earBoost * morphRelax);
      gl.uniform1f(U.u_pawShow, morphActive ? 0 : live.pawShow);
      gl.uniform2f(U.u_pawLift, live.pawLiftL, live.pawLiftR);
      gl.uniform1f(U.u_splitU, splitU);
      gl.uniform1f(U.u_alertU, alertU);
      gl.uniform1f(U.u_waveU, waveU);
      gl.uniform1f(U.u_bounceT, target.bounceT);
      gl.uniform1f(U.u_earTwitch, earTwitch);
      gl.uniform1f(U.u_earLag, live.earLag);
      gl.uniform1f(U.u_earSway, live.earSway);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const tick = (nowMs: number) => {
      rafId = requestAnimationFrame(tick);
      if (document.hidden || stillRef.current) return;
      const minGap = isSoftwareGPU ? 32 : 0;
      if (minGap > 0 && nowMs - lastDrawMs < minGap) return;
      lastDrawMs = nowMs;
      drawFrame(nowMs, false);
    };

    const syncRunState = () => {
      if (disposed) return;
      if (stillRef.current) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        drawFrame(performance.now(), true);
        return;
      }
      if (!rafId) {
        prevMs = performance.now();
        lastDrawMs = 0;
        rafId = requestAnimationFrame(tick);
      }
    };

    syncRunStateRef.current = syncRunState;
    syncRunState();

    return () => {
      syncRunStateRef.current = null;
      resetDrag();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerleave', onPointerLeave);
      if (interactive) {
        canvas.removeEventListener('pointerdown', onPointerDown);
        canvas.removeEventListener('pointerup', onPointerUp);
        canvas.removeEventListener('pointercancel', onPointerCancel);
        canvas.removeEventListener('lostpointercapture', onPointerCancel);
        window.removeEventListener('blur', onWindowBlur);
      }
      disposeInstance();
    };
  }, [size, interactive, webglFallback, slotEpoch]);

  if (webglFallback) {
    return (
      <span
        ref={hostRef}
        data-testid={testId}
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
        style={{ width: size, height: size, touchAction: interactive ? 'none' : undefined }}
      />
    </span>
  );
}

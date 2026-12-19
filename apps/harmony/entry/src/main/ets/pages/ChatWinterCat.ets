import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { displaySync } from '@kit.ArkGraphics2D';
import { curves, LengthMetricsUnit } from '@kit.ArkUI';
import {
  computeWinterCatGaze,
  hitsWinterCatChest,
  hitsWinterCatFace,
  WINTER_CAT_HEIGHT,
  WINTER_CAT_LEFT,
  WINTER_CAT_PERCH_HEIGHT,
  WINTER_CAT_TOP,
  WINTER_CAT_VIEW_WIDTH,
  WINTER_CAT_WIDTH,
  winterCatFacePoint,
  WinterCatGaze,
} from '../services/chatSnow';

type CatExpression = 'open' | 'bored' | 'asleep' | 'smile' | 'yawn';

interface PowderSpeck {
  x: number;
  y: number;
  r: number;
}

const FUR_COLOR = '#1c1b21';
const SNOW_COLOR = '#fbf9f4';
const COLLAR_COLOR = '#d83a43';
const BELL_COLOR = '#e3e6ec';
const BELL_SLOT_COLOR = '#6b7280';

const RIM_DARK: string[] = ['#add8ed', '#a69aab', '#f6b6aa'];
const RIM_LIGHT: string[] = ['#7891ad', '#5e555e', '#ac7b78'];
const SNOW_RIM_LIGHT: string[] = ['#827e80', '#867779', '#a78683'];

const POWDER_SPECKS: PowderSpeck[] = [
  { x: 22, y: 24, r: 2.2 },
  { x: 30, y: 11, r: 1.6 },
  { x: 43, y: 17, r: 1.9 },
  { x: 50, y: 23, r: 1.4 },
  { x: 56, y: 35, r: 2.3 },
  { x: 70, y: 43, r: 1.75 },
  { x: 77, y: 50, r: 2.2 },
  { x: 82, y: 39, r: 1.25 },
];

const PATH_EAR_LEFT = new Path2D('M12.4 34 C12 23 12.7 13.5 14.4 7.6 Q15.4 4.6 17.4 6.9 C20.6 11.4 24.2 17 27.8 23 L13 26Z', LengthMetricsUnit.PX);
const PATH_EAR_RIGHT = new Path2D('M61.6 34 C62 23 61.3 13.5 59.6 7.6 Q58.6 4.6 56.6 6.9 C53.4 11.4 49.8 17 46.2 23 L61 26Z', LengthMetricsUnit.PX);
const PATH_HEAD = new Path2D('M12 41 C11.6 31 12.2 25.6 14.2 23.4 C20 21.6 29 21 37 21 C45 21 54 21.6 59.8 23.4 C61.8 25.6 62.4 31 62 41 C61.6 54.5 56 64.5 37 64.5 C18 64.5 12.4 54.5 12 41Z', LengthMetricsUnit.PX);
const PATH_FLANK = new Path2D('M14 72 C14 58 26 50 44 50 C64 50 80 56 80 71 C80 81 74 86 64 86 L26 86 C18 86 14 81 14 72Z', LengthMetricsUnit.PX);
const PATH_RESTING_TAIL = new Path2D('M67 63 C80 62 90 70 90 82 C90 95 81 104 69 105 C60 106 53 102 52 97 C51 93 54 90 58 91 C65 94 72 93 76 88 C80 82 77 75 69 75 C64 74 63 66 67 63Z', LengthMetricsUnit.PX);
const PATH_SLEEPING_TAIL = new Path2D('M67 63 C81 62 91 72 90 86 C89 99 84 111 73 115 C65 118 57 115 56 110 C55 105 59 102 63 104 C70 107 75 101 77 94 C81 84 78 75 69 75 C64 74 63 66 67 63Z', LengthMetricsUnit.PX);
const PATH_FORELEG_LEFT = new Path2D('M22 66 Q14 69 12 81 Q14 87 21 82 Q26 78 29 71Z', LengthMetricsUnit.PX);
const PATH_FORELEG_RIGHT = new Path2D('M54 65 Q61 68 58 80 Q54 86 49 81 Q49 74 47 69Z', LengthMetricsUnit.PX);
const PATH_TUCKED_LEFT = new Path2D('M16 76 C19 72 26 73 30 76 C34 79 39 79 39 82 C38 85 32 86 25 85 C18 85 13 83 16 76Z', LengthMetricsUnit.PX);
const PATH_TUCKED_RIGHT = new Path2D('M60 76 C56 73 50 74 46 77 C42 79 36 79 35 82 C35 85 41 86 48 85 C56 85 63 83 60 76Z', LengthMetricsUnit.PX);
const PATH_PAW = new Path2D('M-5.6 -8 C-5.6 -10.4 -3.2 -11.6 0 -11.6 C3.2 -11.6 5.6 -10.4 5.6 -8 L5.6 3.6 C5.6 6.9 3.2 8.6 0 8.6 C-3.2 8.6 -5.6 6.9 -5.6 3.6Z', LengthMetricsUnit.PX);
const PATH_RELAXED_EYE = new Path2D('M-6.2 0 C-6.2 -6.9 6.2 -6.9 6.2 0 C6.2 8 -6.2 8 -6.2 0Z', LengthMetricsUnit.PX);
const PATH_DROOPY_EYE = new Path2D('M-6.3 0 C-2 1.5 2 1.5 6.3 0 C5 6.4 -5 6.4 -6.3 0Z', LengthMetricsUnit.PX);
const PATH_BORED_EYE = new Path2D('M-6.1 0 C-5 -3.2 5 -3.2 6.1 0 C6.1 7.6 -6.1 7.6 -6.1 0Z', LengthMetricsUnit.PX);
const PATH_EYES_CLOSED = new Path2D('M-5.8 -0.8 Q0 4.1 5.8 -0.8', LengthMetricsUnit.PX);
const PATH_EYES_SMILE = new Path2D('M-5.7 1.3 Q0 -2.8 5.7 1.3', LengthMetricsUnit.PX);
const PATH_SNOW_HEAD = new Path2D('M22 22 C22 19 24 17 27 17 Q30 12 35 14 C39 10 45 12 46 16 Q52 16 52 21 C52 24 48 23 44 23 Q38 25 32 23 C27 23 22 25 22 22Z', LengthMetricsUnit.PX);
const PATH_SNOW_BACK = new Path2D('M54 52 Q54 48 59 48 C62 44 68 46 69 49 Q74 48 75 54 C80 56 79 62 76 62 C70 57 65 55 58 55 Q54 55 54 52Z', LengthMetricsUnit.PX);
const PATH_COLLAR = new Path2D('M16.5 57.5 Q37 67.5 57.5 57.5 L56.6 62.8 Q37 72.6 17.4 62.8Z', LengthMetricsUnit.PX);

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeInOut(t: number): number {
  const c = clamp01(t);
  return c * c * (3 - 2 * c);
}

function easeOut(t: number): number {
  const c = clamp01(t);
  return 1 - (1 - c) * (1 - c);
}

function interpStops(t: number, inputs: number[], outputs: number[]): number {
  if (t <= inputs[0]) return outputs[0];
  for (let i = 1; i < inputs.length; i++) {
    if (t <= inputs[i]) {
      const span = inputs[i] - inputs[i - 1];
      const frac = span > 0 ? (t - inputs[i - 1]) / span : 1;
      return outputs[i - 1] + (outputs[i] - outputs[i - 1]) * frac;
    }
  }
  return outputs[outputs.length - 1];
}

function sampleSegmentSequence(elapsed: number, durations: number[], targets: number[], startValue: number): number {
  let t = elapsed;
  let from = startValue;
  for (let i = 0; i < durations.length; i++) {
    const d = durations[i];
    if (t <= d) {
      return from + (targets[i] - from) * easeInOut(d > 0 ? t / d : 1);
    }
    t -= d;
    from = targets[i];
  }
  return targets[targets.length - 1];
}

@Component
export struct ChatWinterCat {
  @Prop @Watch('syncLoop') active: boolean = true;
  @Prop @Watch('onTyping') typingPulse: number = 0;
  @Prop typingRatio: number = 0.5;
  @Prop @Watch('onListening') listening: boolean = false;
  @Prop @Watch('onBrush') brushPulse: number = 0;
  @StorageProp('chatSnowEnabled') @Watch('syncLoop') private snowEnabled: boolean = true;
  @StorageProp('chatSnowSeason') @Watch('syncLoop') private snowSeason: boolean = false;
  @StorageProp('appInForeground') @Watch('syncLoop') private foreground: boolean = true;
  @StorageProp('displayMode') @Watch('themeChanged') private displayMode: string = 'system';
  @State private carryX: number = 0;
  @State private carryY: number = 0;
  @State private carryTilt: number = 0;
  private ctx: CanvasRenderingContext2D = new CanvasRenderingContext2D(new RenderingContextSettings(true), LengthMetricsUnit.PX);
  private ready: boolean = false;
  private dark: boolean = false;
  private sync?: displaySync.DisplaySync;
  private running: boolean = false;
  private holding: boolean = false;
  private eyes: CatExpression = 'open';
  private gaze: WinterCatGaze = { x: 0, y: 0, turn: 0 };
  private lastActivityMs: number = 0;
  private sleepStartMs: number = -1;
  private wakeStartMs: number = -1;
  private smileUntilMs: number = -1;
  private gazeUntilMs: number = -1;
  private shakeStartMs: number = -1;
  private shakeKind: string = '';
  private leftEarStartMs: number = -1;
  private rightEarStartMs: number = -1;
  private pawTapStartMs: number = -1;
  private powderStartMs: number = -1;
  private snowClearedAtMs: number = -1;
  private snowClearedHeadOpacity: number = 0;
  private snowClearedHeadSize: number = 0;
  private snowClearedBackOpacity: number = 0;
  private snowClearedBackSize: number = 0;
  private hasSnow: boolean = false;
  private lastTypingMs: number = 0;
  private currentDoze: number = 0;
  private onFrame = (): void => {
    this.paint(Date.now());
  };

  aboutToAppear(): void {
    this.readDark();
    this.lastActivityMs = Date.now();
  }

  aboutToDisappear(): void {
    this.stopLoop();
  }

  onWillApplyTheme(): void {
    this.themeChanged();
  }

  private isVisible(): boolean {
    return this.snowEnabled && this.snowSeason && this.active && this.foreground;
  }

  private readDark(): void {
    const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext | undefined;
    this.dark = ctx?.config?.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
  }

  private themeChanged(): void {
    this.readDark();
    if (this.ready && this.isVisible()) this.paint(Date.now());
  }

  private syncLoop(): void {
    if (this.ready && this.isVisible()) {
      if (!this.running) {
        if (!this.sync) {
          this.sync = displaySync.create();
          this.sync.setExpectedFrameRateRange({ expected: 60, min: 15, max: 60 });
          this.sync.on('frame', this.onFrame);
        }
        this.running = true;
        this.sync.start();
      }
    } else {
      this.stopLoop();
    }
  }

  private stopLoop(): void {
    if (this.sync && this.running) {
      try { this.sync.stop(); } catch {}
    }
    this.running = false;
    if (this.sync) {
      try { this.sync.off('frame', this.onFrame); } catch {}
      this.sync = undefined;
    }
  }

  private onTyping(): void {
    if (!this.isVisible()) return;
    const now = Date.now();
    this.wake(now);
    if (now - this.lastTypingMs > 230) {
      this.lastTypingMs = now;
      this.leftEarStartMs = now;
      this.rightEarStartMs = now;
      this.pawTapStartMs = now;
    }
    const dx = (this.typingRatio - 0.5) * 180;
    this.gaze = computeWinterCatGaze(dx, 46);
    this.gazeUntilMs = now + 950;
  }

  private onListening(): void {
    if (!this.listening || !this.isVisible()) return;
    const now = Date.now();
    this.wake(now);
    this.leftEarStartMs = now;
    this.rightEarStartMs = now;
  }

  private onBrush(): void {
    if (!this.isVisible()) return;
    const now = Date.now();
    this.wake(now);
    this.powderStartMs = now;
    this.rightEarStartMs = now;
  }

  private wake(now: number): void {
    this.smileUntilMs = -1;
    const wasAsleep = this.sleepStartMs >= 0;
    if (wasAsleep) {
      const sleepElapsed = now - this.sleepStartMs;
      if (this.hasSnow) {
        this.snowClearedAtMs = now;
        this.snowClearedHeadOpacity = sleepElapsed > 3000 ? easeOut((sleepElapsed - 3000) / 2000) : 0;
        this.snowClearedHeadSize = sleepElapsed > 3000 ? clamp01((sleepElapsed - 3000) / 16000) : 0;
        this.snowClearedBackOpacity = sleepElapsed > 4500 ? easeOut((sleepElapsed - 4500) / 2000) : 0;
        this.snowClearedBackSize = sleepElapsed > 4500 ? clamp01((sleepElapsed - 4500) / 16000) : 0;
        this.hasSnow = false;
        this.powderStartMs = now;
        this.shakeStartMs = now;
        this.shakeKind = 'snow';
      }
      this.sleepStartMs = -1;
      this.wakeStartMs = now;
    }
    this.eyes = 'open';
    this.lastActivityMs = now;
  }

  private petAt(localX: number, localY: number): void {
    if (this.holding) return;
    const now = Date.now();
    const face = winterCatFacePoint(localX - this.carryX, localY - this.carryY, this.currentDoze);
    if (!hitsWinterCatFace(face.x, face.y)) return;
    const wasAsleep = this.sleepStartMs >= 0;
    this.wake(now);
    if (wasAsleep) return;
    if (face.y < 25) {
      if (face.x < 37) this.leftEarStartMs = now;
      else this.rightEarStartMs = now;
      return;
    }
    this.eyes = 'smile';
    this.smileUntilMs = now + 800;
    this.shakeStartMs = now;
    this.shakeKind = 'pet';
  }

  private paintOutlineOrFill(
    ctx: CanvasRenderingContext2D,
    outline: string[] | null,
    snowOutline: string[] | null,
    resting: boolean,
    doze: number,
    stretch: number,
    breath: number,
    tailDeg: number,
    shakeDeg: number,
    leftEarDeg: number,
    rightEarDeg: number,
    pawTap: number,
    headSnowOpacity: number,
    headSnowSize: number,
    backSnowOpacity: number,
    backSnowSize: number
  ): void {
    const applyStyle = (colors: string[] | null, fillHex: string): void => {
      if (colors) {
        const grad = ctx.createLinearGradient(12, 14, 80, 30);
        grad.addColorStop(0, colors[0]);
        grad.addColorStop(0.46, colors[1]);
        grad.addColorStop(1, colors[2]);
        ctx.fillStyle = grad;
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2.7;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
      } else {
        ctx.fillStyle = fillHex;
      }
    };
    const drawShape = (path: Path2D, colors: string[] | null, fillHex: string): void => {
      applyStyle(colors, fillHex);
      ctx.fill(path);
      if (colors) ctx.stroke(path);
    };

    ctx.save();
    ctx.translate(68, 74);
    ctx.rotate((tailDeg * Math.PI) / 180);
    ctx.translate(-68, -74);
    drawShape(resting ? PATH_SLEEPING_TAIL : PATH_RESTING_TAIL, outline, FUR_COLOR);
    ctx.restore();

    const stretchY = interpStops(stretch, [0, 0.28, 0.55, 1], [0, -1, 1, 0]);
    const stretchSx = interpStops(stretch, [0, 0.28, 0.55, 1], [1, 1.02, 0.98, 1]);
    const stretchSy = interpStops(stretch, [0, 0.28, 0.55, 1], [1, 0.98, 1.02, 1]);

    ctx.save();
    ctx.translate(41, 79);
    ctx.translate(0, stretchY);
    ctx.scale(stretchSx, stretchSy);
    ctx.translate(-41, -79);

    ctx.save();
    ctx.translate(56, 83);
    ctx.scale(1, 1 + 0.045 * breath);
    ctx.translate(-56, -83);
    drawShape(PATH_FLANK, outline, FUR_COLOR);
    ctx.restore();

    if (backSnowOpacity > 0.01 && backSnowSize > 0.01) {
      ctx.save();
      ctx.globalAlpha = backSnowOpacity;
      ctx.translate(64, 60);
      ctx.scale(0.25 + 0.75 * backSnowSize, backSnowSize);
      ctx.translate(-64, -60);
      drawShape(PATH_SNOW_BACK, outline ? snowOutline : null, SNOW_COLOR);
      ctx.restore();
    }

    drawShape(resting ? PATH_TUCKED_LEFT : PATH_FORELEG_LEFT, outline, FUR_COLOR);
    drawShape(resting ? PATH_TUCKED_RIGHT : PATH_FORELEG_RIGHT, outline, FUR_COLOR);

    ctx.save();
    ctx.translate(39, 65);
    ctx.rotate((shakeDeg * Math.PI) / 180);
    ctx.translate(-2 * doze, 13.5 * doze);
    ctx.rotate((-4 * doze * Math.PI) / 180);
    ctx.scale(1, 1 - 0.07 * doze);
    ctx.translate(-39, -65);

    ctx.save();
    ctx.translate(21, 32);
    ctx.rotate((leftEarDeg * Math.PI) / 180);
    ctx.translate(-21, -32);
    drawShape(PATH_EAR_LEFT, outline, FUR_COLOR);
    ctx.restore();

    ctx.save();
    ctx.translate(53, 32);
    ctx.rotate((rightEarDeg * Math.PI) / 180);
    ctx.translate(-53, -32);
    drawShape(PATH_EAR_RIGHT, outline, FUR_COLOR);
    ctx.restore();

    drawShape(PATH_HEAD, outline, FUR_COLOR);
    drawShape(PATH_COLLAR, outline, COLLAR_COLOR);

    ctx.save();
    applyStyle(outline, BELL_COLOR);
    ctx.beginPath();
    ctx.arc(37, 68.2, 3.6, 0, Math.PI * 2);
    ctx.fill();
    if (outline) ctx.stroke();
    ctx.restore();

    if (!outline) {
      ctx.fillStyle = BELL_SLOT_COLOR;
      ctx.beginPath();
      ctx.arc(37, 69.2, 0.95, 0, Math.PI * 2);
      ctx.fill();

      const sides: number[] = [-1, 1];
      for (let s = 0; s < sides.length; s++) {
        const side = sides[s];
        const ex = side === -1 ? 25 : 49;
        const offset = 5.8 * this.gaze.turn - side * 2 * this.gaze.turn * this.gaze.turn;
        const squash = 1 - Math.max(0, side * this.gaze.turn) * 0.26;
        ctx.save();
        ctx.translate(ex + offset, 38);
        ctx.scale(1.07 * squash, 1.07);
        if (this.eyes === 'smile' || resting) {
          ctx.strokeStyle = SNOW_COLOR;
          ctx.lineWidth = 1.8;
          ctx.lineCap = 'round';
          ctx.stroke(this.eyes === 'smile' ? PATH_EYES_SMILE : PATH_EYES_CLOSED);
        } else {
          const clipPath = this.eyes === 'yawn' ? PATH_DROOPY_EYE : this.eyes === 'bored' ? PATH_BORED_EYE : PATH_RELAXED_EYE;
          ctx.clip(clipPath);
          ctx.fillStyle = SNOW_COLOR;
          ctx.fillRect(-7, -7, 14, 14);
          ctx.fillStyle = FUR_COLOR;
          ctx.beginPath();
          ctx.ellipse(this.gaze.x, this.gaze.y, 2.4, 3.8, 0, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    if (headSnowOpacity > 0.01 && headSnowSize > 0.01) {
      ctx.save();
      ctx.globalAlpha = headSnowOpacity;
      ctx.translate(37, 23);
      ctx.scale(0.25 + 0.75 * headSnowSize, headSnowSize);
      ctx.translate(-37, -23);
      drawShape(PATH_SNOW_HEAD, outline ? snowOutline : null, SNOW_COLOR);
      ctx.restore();
    }

    ctx.restore();

    if (!resting) {
      ctx.save();
      ctx.translate(21, 88);
      ctx.translate(-2 * pawTap, -3 * pawTap);
      ctx.rotate((8 * pawTap * Math.PI) / 180);
      ctx.translate(-21, -88);
      ctx.translate(21, 82);
      drawShape(PATH_PAW, outline, FUR_COLOR);
      ctx.restore();

      ctx.save();
      ctx.translate(53, 82);
      drawShape(PATH_PAW, outline, FUR_COLOR);
      ctx.restore();
    }

    ctx.restore();
  }

  private paint(now: number): void {
    if (!this.ready) return;
    if (this.smileUntilMs > 0 && now >= this.smileUntilMs) {
      this.smileUntilMs = -1;
      if (this.eyes === 'smile') this.eyes = 'open';
    }
    if (this.gazeUntilMs > 0 && now >= this.gazeUntilMs) {
      this.gazeUntilMs = -1;
      this.gaze = { x: 0, y: 0, turn: 0 };
    }

    const idleMs = now - this.lastActivityMs;
    if (this.sleepStartMs < 0 && this.smileUntilMs < 0) {
      if (idleMs >= 12420) {
        this.sleepStartMs = this.lastActivityMs + 12420;
        this.eyes = 'asleep';
      } else if (idleMs >= 12000) {
        this.eyes = 'yawn';
      } else if (idleMs >= 4800) {
        this.eyes = 'bored';
      } else {
        this.eyes = 'open';
      }
    }

    const resting = this.sleepStartMs >= 0;
    let doze = 0;
    let breath = 0;
    let tailDeg = 0;
    let stretch = 0;
    let headSnowOpacity = 0;
    let headSnowSize = 0;
    let backSnowOpacity = 0;
    let backSnowSize = 0;

    if (resting) {
      const sleepMs = Math.max(0, now - this.sleepStartMs);
      doze = easeInOut(sleepMs / 2700);
      const breathPhase = (sleepMs % 3600) / 3600;
      breath = 0.5 - 0.5 * Math.cos(breathPhase * Math.PI * 2);
      const tailCycle = sleepMs % 16000;
      if (tailCycle >= 9900 && tailCycle < 10850) {
        tailDeg = 5 * easeInOut((tailCycle - 9900) / 950);
      } else if (tailCycle >= 10850 && tailCycle < 12100) {
        tailDeg = 5 * (1 - easeInOut((tailCycle - 10850) / 1250));
      }
      if (sleepMs >= 3000) {
        this.hasSnow = true;
        headSnowOpacity = easeOut((sleepMs - 3000) / 2000);
        headSnowSize = clamp01((sleepMs - 3000) / 16000);
      }
      if (sleepMs >= 4500) {
        this.hasSnow = true;
        backSnowOpacity = easeOut((sleepMs - 4500) / 2000);
        backSnowSize = clamp01((sleepMs - 4500) / 16000);
      }
    } else if (this.wakeStartMs > 0) {
      const wakeMs = now - this.wakeStartMs;
      if (wakeMs < 320) doze = 1 - easeInOut(wakeMs / 320);
      if (wakeMs < 1120) {
        stretch = easeOut(wakeMs / 1120);
        tailDeg = sampleSegmentSequence(wakeMs, [440, 350, 330], [8, -3, 0], 0);
      } else {
        this.wakeStartMs = -1;
      }
    }

    if (!resting && this.snowClearedAtMs > 0) {
      const clearMs = now - this.snowClearedAtMs;
      if (clearMs < 160) {
        const opFactor = 1 - clamp01(clearMs / 130);
        const szFactor = 1 - clamp01(clearMs / 160);
        headSnowOpacity = this.snowClearedHeadOpacity * opFactor;
        headSnowSize = this.snowClearedHeadSize * szFactor;
        backSnowOpacity = this.snowClearedBackOpacity * opFactor;
        backSnowSize = this.snowClearedBackSize * szFactor;
      } else {
        this.snowClearedAtMs = -1;
      }
    }

    this.currentDoze = doze;

    let shakeDeg = 0;
    if (this.eyes === 'yawn') {
      const yawnMs = idleMs - 12000;
      if (yawnMs < 350) shakeDeg = -4 * easeInOut(yawnMs / 350);
      else shakeDeg = -4 * (1 - easeInOut((yawnMs - 350) / 300));
    } else if (this.shakeStartMs > 0) {
      const sMs = now - this.shakeStartMs;
      if (this.shakeKind === 'snow') {
        if (sMs < 340) shakeDeg = sampleSegmentSequence(sMs, [65, 95, 100, 80], [-4, 3, -2, 0], 0);
        else this.shakeStartMs = -1;
      } else if (this.shakeKind === 'pet') {
        if (sMs < 580) shakeDeg = sampleSegmentSequence(sMs, [190, 390], [2.6, 0], 0);
        else this.shakeStartMs = -1;
      }
    }

    let leftEarDeg = 0;
    if (this.leftEarStartMs > 0) {
      const eMs = now - this.leftEarStartMs;
      if (eMs < 620) leftEarDeg = sampleSegmentSequence(eMs, [198, 211, 211], [-8, 2, 0], 0);
      else this.leftEarStartMs = -1;
    }

    let rightEarDeg = 0;
    if (this.rightEarStartMs > 0) {
      const eMs = now - this.rightEarStartMs;
      if (eMs < 620) rightEarDeg = sampleSegmentSequence(eMs, [198, 211, 211], [8, -2, 0], 0);
      else this.rightEarStartMs = -1;
    }

    let pawTap = 0;
    if (this.pawTapStartMs > 0) {
      const pMs = now - this.pawTapStartMs;
      if (pMs < 422) pawTap = sampleSegmentSequence(pMs, [260, 162], [1, 0], 0);
      else this.pawTapStartMs = -1;
    }

    const ctx = this.ctx;
    const cw = ctx.width;
    const ch = ctx.height;
    if (!(cw > 0) || !(ch > 0)) return;
    ctx.clearRect(0, 0, cw, ch);
    const scale = cw / WINTER_CAT_VIEW_WIDTH;
    ctx.save();
    ctx.scale(scale, scale);
    ctx.translate(-WINTER_CAT_LEFT, -WINTER_CAT_TOP);

    const rim = this.dark ? RIM_DARK : RIM_LIGHT;
    const snowRim = this.dark ? RIM_DARK : SNOW_RIM_LIGHT;

    this.paintOutlineOrFill(
      ctx, rim, snowRim, resting, doze, stretch, breath, tailDeg, shakeDeg,
      leftEarDeg, rightEarDeg, pawTap, headSnowOpacity, headSnowSize, backSnowOpacity, backSnowSize
    );
    this.paintOutlineOrFill(
      ctx, null, null, resting, doze, stretch, breath, tailDeg, shakeDeg,
      leftEarDeg, rightEarDeg, pawTap, headSnowOpacity, headSnowSize, backSnowOpacity, backSnowSize
    );

    if (this.powderStartMs > 0) {
      const pElapsed = (now - this.powderStartMs) / 970;
      if (pElapsed < 1) {
        const pAlpha = interpStops(pElapsed, [0, 0.12, 0.6, 1], [0, 1, 0.8, 0]);
        const pY = interpStops(pElapsed, [0, 0.28, 1], [0, -7, 9]);
        const pSx = 0.85 + 0.6 * pElapsed;
        ctx.save();
        ctx.globalAlpha = pAlpha;
        ctx.translate(45, 30 + pY);
        ctx.scale(pSx, 1);
        ctx.translate(-45, -30);
        ctx.fillStyle = SNOW_COLOR;
        ctx.strokeStyle = rim[0];
        ctx.lineWidth = 0.55;
        for (let i = 0; i < POWDER_SPECKS.length; i++) {
          const sp = POWDER_SPECKS[i];
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, sp.r, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        ctx.restore();
      } else {
        this.powderStartMs = -1;
      }
    }

    ctx.restore();
  }

  private settleCarry(): void {
    this.holding = false;
    this.getUIContext().animateTo({ curve: curves.springMotion(0.45, 0.72) }, () => {
      this.carryX = 0;
      this.carryY = 0;
      this.carryTilt = 0;
    });
  }

  build() {
    if (this.snowEnabled && this.snowSeason && this.active) {
      Row() {
        Stack() {
          Canvas(this.ctx)
            .width(WINTER_CAT_WIDTH)
            .height(WINTER_CAT_HEIGHT)
            .onReady(() => {
              this.ready = true;
              this.paint(Date.now());
              this.syncLoop();
            })
        }
          .id('chat-winter-cat')
          .width(WINTER_CAT_WIDTH)
          .height(WINTER_CAT_HEIGHT)
          .translate({ x: this.carryX, y: this.carryY })
          .rotate({ angle: this.carryTilt })
          .accessibilityText($r('app.string.winter_cat_label'))
          .gesture(
            GestureGroup(
              GestureMode.Exclusive,
              GestureGroup(
                GestureMode.Sequence,
                LongPressGesture({ duration: 360 })
                  .onAction((event: GestureEvent) => {
                    const finger = event.fingerList[0];
                    if (finger) {
                      const face = winterCatFacePoint(finger.localX, finger.localY, this.currentDoze);
                      if (!hitsWinterCatFace(face.x, face.y) && !hitsWinterCatChest(finger.localX, finger.localY)) {
                        return;
                      }
                    }
                    this.holding = true;
                    this.wake(Date.now());
                    this.getUIContext().animateTo({ duration: 150 }, () => {
                      this.carryY = -10;
                    });
                  })
                  .onActionEnd(() => {
                    if (this.holding) this.settleCarry();
                  })
                  .onActionCancel(() => {
                    if (this.holding) this.settleCarry();
                  }),
                PanGesture({ fingers: 1 })
                  .onActionUpdate((event: GestureEvent) => {
                    if (!this.holding) return;
                    this.carryX = Math.max(-124, Math.min(124, event.offsetX));
                    this.carryY = Math.max(-166, Math.min(7, event.offsetY - 10));
                    this.carryTilt = Math.max(-18, Math.min(18, event.offsetX / 6));
                  })
                  .onActionEnd(() => {
                    if (this.holding) this.settleCarry();
                  })
                  .onActionCancel(() => {
                    if (this.holding) this.settleCarry();
                  })
              ).onCancel(() => {
                if (this.holding) this.settleCarry();
              }),
              TapGesture({ count: 1 })
                .onAction((event: GestureEvent) => {
                  const finger = event.fingerList[0];
                  if (finger) {
                    this.petAt(finger.localX, finger.localY);
                  } else {
                    this.petAt(WINTER_CAT_WIDTH * 0.42, WINTER_CAT_HEIGHT * 0.35);
                  }
                })
            )
          )
      }
        .width('100%')
        .height(WINTER_CAT_HEIGHT)
        .margin({ bottom: WINTER_CAT_PERCH_HEIGHT - WINTER_CAT_HEIGHT })
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Bottom)
        .hitTestBehavior(HitTestMode.Transparent)
        .zIndex(2)
    }
  }
}

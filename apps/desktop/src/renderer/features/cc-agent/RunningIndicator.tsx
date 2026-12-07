/**
 * RunningIndicator — 运行状态栏左侧的状态动画(闪光 / 光球 / 点阵 / 像素猫),设置在 外观 → 回复动效。
 * 四种样式都按运行阶段换动作,完成时各自收尾;登记见 exceptions/motion.md Running indicator styles。
 * 只在状态栏运行期挂载,减少动效时停在静态画面,窗口隐藏时暂停。
 *
 * - 闪光:RunningSparkle 拆成大星与两颗小星,各包两层 HTML span(外层主运动、内层叠加运动),
 *   只动 transform / opacity。四种循环动作共用一个周期、首尾回到原位,换动作时等大星这一圈播完;
 *   完成时收在淡入的对勾上。颜色取 --status-bar-accent(可换色,见 RunningStatusText)。
 * - 光球:自绘的立体点阵球(7 圈纬线点阵 + 正交投影 + 纵深明暗),沿缓慢摆动的斜向渐变取色,
 *   球外一圈柔光(颜色见 runningIndicatorPalette)。各阶段只改参数,参数逐帧逼近目标,阶段之间
 *   连续过渡。canvas 逐帧重绘不是 compositor-only,窗口隐藏时必须显式暂停(任务运行期间 main
 *   关闭了后台节流,rAF 照常触发)。
 * - 点阵:7×7 LED 点阵屏(canvas),每个阶段一种图案(思考方框向内收、干活光点追着闪烁点游走、写回复
 *   逐格打字……),亮点带余辉拖尾,过曝的点发光;等待时中心呼吸并荡开光波,完成时写出对勾并迸出一圈光。
 *   点取 --status-bar-accent(可换色,文字同色,见 RunningStatusText),与光球同样在窗口隐藏时暂停。
 * - 像素猫:项目自有像素素材(设计负责人提供并授权开源),横排逐帧 PNG,按每帧时长用 Web Animations
 *   逐帧平移(Chromium 里同一张 GIF 再次挂载不会从头播,做不到隔一会儿再播一遍)。各段按坐姿身体
 *   中心与脚底对齐;减少动效或窗口隐藏时停在待机第 0 帧。
 */

import { useEffect, useMemo, useRef, useState, type AnimationEventHandler, type CSSProperties } from 'react';
import { Check } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { HIDDEN_ANIMATION_ATTR, isWindowHidden } from '@/lib/hiddenAnimationGate';
import { RunningSparklePart } from '@/components/icons/RunningSparkle';
import { orbColorRamp, orbGlow, resolveAccentColor, resolveOrbStops } from './lib/runningIndicatorPalette';
import {
  useMatrixColorPreference,
  useOrbColorPreference,
  type RunningIndicatorStyle,
} from '@/hooks/useRunningIndicatorPreference';
import type { RunningIndicatorPhase } from './lib/runningIndicatorPhase';

import catIdle from '@/assets/running-cat/cat-idle.png';
import catStretch from '@/assets/running-cat/cat-stretch.png';
import catGroom from '@/assets/running-cat/cat-groom.png';
import catRun from '@/assets/running-cat/cat-run.png';

// ---------------------------------------------------------------------------
// 共用:阶段最短停留、窗口隐藏标记
// ---------------------------------------------------------------------------

/**
 * 每个阶段至少停留的时长。工具密集时 status 会在「思考 / 工具」间一秒切好几次,
 * 直接跟随会让动作来回切、猫的动作从头播,读作闪烁;停留期内到达的变化只记最新一个。
 */
const PHASE_MIN_HOLD_MS = 1200;

function useHeldPhase(phase: RunningIndicatorPhase): RunningIndicatorPhase {
  const [shown, setShown] = useState(phase);
  const shownAtRef = useRef(Date.now());
  useEffect(() => {
    if (phase === shown) return;
    // 进入完成立即呈现(状态栏完成后只停留约 1 秒就淡出,等不起最短停留);离开完成 = 新一轮开始,
    // 也立即切走,否则下一轮已在跑还停在上一轮的对勾。
    const wait = phase === 'done' || shown === 'done' ? 0 : PHASE_MIN_HOLD_MS - (Date.now() - shownAtRef.current);
    const apply = () => {
      shownAtRef.current = Date.now();
      setShown(phase);
    };
    if (wait <= 0) {
      apply();
      return;
    }
    const timer = setTimeout(apply, wait);
    return () => clearTimeout(timer);
  }, [phase, shown]);
  return shown;
}

/** 跟随 hiddenAnimationGate 在 <html> 上翻的隐藏标记。 */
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

// ---------------------------------------------------------------------------
// 闪光:四种星星动作(样式在 globals.css 的 .star-*)
// ---------------------------------------------------------------------------

type StarMotion = 'twinkle' | 'spin' | 'burst' | 'orbit';

const STAR_MOTION: Record<Exclude<RunningIndicatorPhase, 'done'>, StarMotion> = {
  thinking: 'twinkle',
  waiting: 'twinkle',
  writing: 'spin',
  tool: 'burst',
  searching: 'burst',
  editing: 'burst',
  image: 'burst',
  delegating: 'burst',
  compacting: 'orbit',
  background: 'orbit',
};

const STAR_PART_CLASS = { main: 'star-main', sparkA: 'star-spark-a', sparkB: 'star-spark-b' } as const;

function StarPart({
  part,
  onAnimationIteration,
}: {
  part: keyof typeof STAR_PART_CLASS;
  onAnimationIteration?: AnimationEventHandler<HTMLSpanElement>;
}) {
  return (
    <span className={`star-part ${STAR_PART_CLASS[part]}`} onAnimationIteration={onAnimationIteration}>
      <span className="star-inner">
        <RunningSparklePart part={part} size={14} />
      </span>
    </span>
  );
}

/** 闪光的完成:对勾在自己中心淡入放大,不过冲(负责人:原来整段弹跳太大太硬)。 */
function SparkleDone({ still }: { still: boolean }) {
  return <Check size={14} strokeWidth={2.5} aria-hidden className={cn('shrink-0', !still && 'status-done-check')} />;
}

function SparkleIndicator({ phase, still }: { phase: Exclude<RunningIndicatorPhase, 'done'>; still: boolean }) {
  const target = STAR_MOTION[phase];
  const [motion, setMotion] = useState(target);
  // 静止时没有 animationiteration 可等,直接换;动起来后由大星每圈结束时换。
  useEffect(() => {
    if (still) setMotion(target);
  }, [still, target]);
  // 仅在等待本圈结束切换阶段时挂接 .star-main 的 animationiteration,稳态零 JS 动画事件回调;
  // 旋转式里大星内层 .star-inner 也会冒泡,按 target === currentTarget 只认外层。
  const waitingToSwitch = !still && motion !== target;
  const handleMainIteration: AnimationEventHandler<HTMLSpanElement> = (event) => {
    if (event.target === event.currentTarget) setMotion(target);
  };

  return (
    <span
      aria-hidden
      className={cn('relative inline-block h-[14px] w-[14px] shrink-0', !still && `star-${motion}`)}
      // 只做 layout/style 隔离,不加 paint(迸火花小星会越出 14px 边界,paint 会裁切)。
      style={{ contain: 'layout style' }}
    >
      <StarPart part="main" onAnimationIteration={waitingToSwitch ? handleMainIteration : undefined} />
      <StarPart part="sparkA" />
      <StarPart part="sparkB" />
    </span>
  );
}

// ---------------------------------------------------------------------------
// 光球:同一颗立体点阵球,参数随阶段平滑过渡
// ---------------------------------------------------------------------------

interface OrbParams {
  /** 自转角速度(rad/s) */
  spin: number;
  /** 整体呼吸幅度(半径比例) */
  breathe: number;
  /** 沿纬度传播的径向波纹幅度 */
  wave: number;
  /** 左右扫过的经线高光 */
  scan: number;
  /** 上下移动的纬线光带 */
  band: number;
  /** 上下半球反向扭转 */
  twist: number;
  /** 随机点闪烁 */
  twinkle: number;
  /** 由北极向南极传播的光脉冲 */
  pulse: number;
  /** 向赤道压扁的节律 */
  squash: number;
  /** 整体亮度 */
  dim: number;
}

const ORB_BASE: OrbParams = {
  spin: 0.8, breathe: 0.03, wave: 0, scan: 0, band: 0, twist: 0, twinkle: 0, pulse: 0, squash: 0, dim: 1,
};

const ORB_PARAMS: Record<RunningIndicatorPhase, OrbParams> = {
  thinking: { ...ORB_BASE, spin: 0.7, breathe: 0.08 },
  writing: { ...ORB_BASE, spin: 1.5, wave: 0.16 },
  tool: { ...ORB_BASE, spin: 1.2, band: 1 },
  searching: { ...ORB_BASE, spin: 0.9, scan: 1 },
  editing: { ...ORB_BASE, spin: 1, twist: 1.1 },
  image: { ...ORB_BASE, spin: 0.9, twinkle: 1 },
  delegating: { ...ORB_BASE, spin: 1, pulse: 1 },
  compacting: { ...ORB_BASE, spin: 2.2, squash: 0.32 },
  waiting: { ...ORB_BASE, spin: 0.35, breathe: 0.06, dim: 0.78 },
  background: { ...ORB_BASE, spin: 0.5, band: 0.5, dim: 0.85 },
  // 完成:一次柔和的提亮外扩(见 orbDoneFlare)后慢下来、静静停住。
  done: { ...ORB_BASE, spin: 0.2, breathe: 0 },
};

const ORB_KEYS = Object.keys(ORB_BASE) as (keyof OrbParams)[];
/** 参数逼近目标的时间常数:约 1.5s 完成一次换场,看得到变化过程又不拖沓。 */
const ORB_EASE_SECONDS = 0.5;
// 2026-12-01 负责人要求球再大一点:24px 画布、半径 9。波纹 / 呼吸外扩到 ×1.16、光点放大 ×1.45 时
// 最远约 11.7px,仍在 12px 半幅内。
const ORB_SIZE = 24;
const ORB_RADIUS = 9;
const ORB_DOT_RADIUS = 0.85;
const ORB_TILT = 0.42;
const ORB_POINTS = createSpherePoints(7);

interface SpherePoint {
  x: number;
  y: number;
  z: number;
  lat: number;
  seed: number;
}

/**
 * 按纬线成排的点阵:24px 的实际尺寸里,少量几圈清楚的纬线比密集散点更像一颗精致的球。
 * 每圈点数随纬度余弦递减(两极不扎堆),相邻两圈错开半格,避免点在经线上排成竖列。
 */
function createSpherePoints(rows: number): SpherePoint[] {
  const points: SpherePoint[] = [];
  const equatorCount = Math.round(rows * 2.2);
  for (let row = 0; row < rows; row += 1) {
    const lat = -Math.PI / 2 + (Math.PI * (row + 0.5)) / rows;
    const ring = Math.cos(lat);
    const count = Math.max(3, Math.round(equatorCount * ring));
    for (let i = 0; i < count; i += 1) {
      const angle = ((i + (row % 2) * 0.5) / count) * Math.PI * 2;
      points.push({
        x: Math.cos(angle) * ring,
        y: Math.sin(lat),
        z: Math.sin(angle) * ring,
        lat,
        seed: (points.length * 0.618034) % 1,
      });
    }
  }
  return points;
}

/** 渐变方向摆动的角速度(rad/s):约 12.6 秒摆一个来回。 */
const ORB_FLOW_SPEED = 0.5;
/** 渐变查色表的档数:按位置量化取色,每帧不再为每个点拼颜色字符串。 */
const ORB_RAMP_SIZE = 48;

/** 每帧复用的点缓冲与绘制顺序(纵深从远到近),避免 60fps 下反复分配。 */
const orbDots = ORB_POINTS.map(() => ({ x: 0, y: 0, z: 0, r: 0, a: 0 }));
const orbOrder = ORB_POINTS.map((_, i) => i);

/**
 * 流光:沿一条斜向渐变取色(渐变从第一色在右上到第四色在左下),方向以 45° 为中心缓慢来回摆动
 * ±30°,颜色像在球面上流动。按画面线性位置取色,相邻的点颜色连续。
 */
function drawOrb(
  ctx: CanvasRenderingContext2D,
  params: OrbParams,
  flare: number,
  time: number,
  rotation: number,
  ramp: readonly string[],
): void {
  const center = ORB_SIZE / 2;
  const cosTilt = Math.cos(ORB_TILT);
  const sinTilt = Math.sin(ORB_TILT);
  const scanAt = Math.sin(time * 1.8) * 1.2;
  const bandAt = Math.sin(time * 1.6) * 0.75;
  const pulseAt = ((time * 0.7) % 1) * 2.4 - 1.2;
  const highlightWeight = Math.min(1, params.scan + params.band + params.pulse + params.twinkle);
  const squash = 1 - params.squash * (0.5 + 0.5 * Math.sin(time * 4));

  ORB_POINTS.forEach((point, i) => {
    const angle = rotation + params.twist * point.y * Math.sin(time * 1.3) * 1.2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const x1 = point.x * cos + point.z * sin;
    const z1 = -point.x * sin + point.z * cos;
    const y1 = point.y * squash;
    const y2 = y1 * cosTilt - z1 * sinTilt;
    const z2 = y1 * sinTilt + z1 * cosTilt;
    const radial =
      (1 + params.breathe * Math.sin(time * 2.2) + params.wave * Math.sin(point.lat * 4 - time * 5)) *
      (1 + 0.06 * flare);
    const depth = (z2 + 1) / 2;
    const viewLongitude = Math.atan2(x1, z1);
    const emphasis =
      params.scan * Math.exp(-((viewLongitude - scanAt) ** 2) / 0.06) * (z1 > 0 ? 1 : 0.3) +
      params.band * Math.exp(-((y2 - bandAt) ** 2) / 0.02) +
      params.pulse * Math.exp(-((point.y - pulseAt) ** 2) / 0.03) +
      params.twinkle * Math.max(0, Math.sin(time * 3.1 + point.seed * 40)) ** 4;
    const alpha =
      (0.18 + 0.82 * depth ** 1.4) * params.dim * (1 - 0.45 * highlightWeight) +
      0.75 * emphasis * (0.35 + 0.65 * depth) +
      0.4 * flare * (0.4 + 0.6 * depth);
    const dot = orbDots[i];
    dot.x = center + x1 * ORB_RADIUS * radial;
    dot.y = center - y2 * ORB_RADIUS * radial;
    dot.z = z2;
    dot.r = ORB_DOT_RADIUS * (0.55 + 0.45 * depth) * (1 + 0.45 * Math.min(emphasis, 1)) * (1 + 0.3 * flare);
    dot.a = Math.min(1, Math.max(0, alpha));
  });
  orbOrder.sort((a, b) => orbDots[a].z - orbDots[b].z);

  ctx.clearRect(0, 0, ORB_SIZE, ORB_SIZE);
  const axis = Math.PI / 4 + Math.sin(time * ORB_FLOW_SPEED) * (Math.PI / 6);
  const axisX = Math.cos(axis);
  const axisY = Math.sin(axis);
  const span = ORB_RADIUS * 2.2;
  for (const index of orbOrder) {
    const dot = orbDots[index];
    if (dot.a < 0.02) continue;
    // t = 0 在渐变方向的正端(默认右上),t = 1 在反端(默认左下)。
    const along = (dot.x - center) * axisX + (center - dot.y) * axisY;
    const t = Math.min(1, Math.max(0, 0.5 - along / span));
    ctx.fillStyle = ramp[Math.round(t * (ramp.length - 1))];
    ctx.globalAlpha = dot.a;
    ctx.beginPath();
    ctx.arc(dot.x, dot.y, dot.r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/**
 * 完成提亮的包络(2026-12-01 负责人:切到完成很硬——原来 flare 进入时瞬间置 1)。
 * 0.35s 平滑升到 0.7,再以 0.5s 时间常数指数回落;整段在状态栏约 1 秒的完成停留里走完。
 */
const ORB_DONE_RISE_SECONDS = 0.35;
const ORB_DONE_PEAK = 0.7;
const ORB_DONE_DECAY_SECONDS = 0.5;
function orbDoneFlare(elapsed: number): number {
  if (elapsed <= 0) return 0;
  if (elapsed < ORB_DONE_RISE_SECONDS) {
    const t = elapsed / ORB_DONE_RISE_SECONDS;
    return ORB_DONE_PEAK * t * t * (3 - 2 * t);
  }
  return ORB_DONE_PEAK * Math.exp(-(elapsed - ORB_DONE_RISE_SECONDS) / ORB_DONE_DECAY_SECONDS);
}

function OrbIndicator({ phase, still }: { phase: RunningIndicatorPhase; still: boolean }) {
  const isDark = useIsDarkMode();
  // 颜色来自 设置 → 外观 → 状态动画;换色只换查色表与柔光,球的转动与参数不重置。
  const { color } = useOrbColorPreference();
  const { ramp, glow } = useMemo(() => {
    const stops = resolveOrbStops(color, isDark);
    return { ramp: orbColorRamp(stops, ORB_RAMP_SIZE), glow: orbGlow(stops, isDark) };
  }, [color, isDark]);
  const rampRef = useRef(ramp);
  rampRef.current = ramp;
  const renderRef = useRef<(() => void) | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const targetRef = useRef(ORB_PARAMS[phase]);
  // 当前参数跨渲染保留:换阶段只改目标,逐帧逼近,球体本身从不重建。
  const currentRef = useRef<OrbParams>({ ...ORB_PARAMS[phase] });
  const clockRef = useRef({ time: 0, rotation: 0 });
  targetRef.current = ORB_PARAMS[phase];
  // 进入完成态的时刻(按球自己的时钟);离开完成态清空。球体本身不重建,与运行动画连续。
  const doneAtRef = useRef<number | null>(null);
  useEffect(() => {
    doneAtRef.current = phase === 'done' ? clockRef.current.time : null;
  }, [phase]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = ORB_SIZE * dpr;
    canvas.height = ORB_SIZE * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const render = () => {
      const done = doneAtRef.current;
      const flare = done === null ? 0 : orbDoneFlare(clockRef.current.time - done);
      drawOrb(ctx, currentRef.current, flare, clockRef.current.time, clockRef.current.rotation, rampRef.current);
    };
    renderRef.current = render;
    if (still) {
      // 静态画面直接取目标参数,不停在半途。
      currentRef.current = { ...targetRef.current };
      render();
      return;
    }

    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const current = currentRef.current;
      const target = targetRef.current;
      const k = 1 - Math.exp(-dt / ORB_EASE_SECONDS);
      for (const key of ORB_KEYS) current[key] += (target[key] - current[key]) * k;
      clockRef.current.time += dt;
      clockRef.current.rotation += current.spin * dt;
      render();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [still]);

  // 静止画面(减少动效 / 窗口隐藏)换色后重画一帧;转动时每帧都读最新的查色表。
  useEffect(() => {
    if (still) renderRef.current?.();
  }, [still, ramp]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      // 24px 画布放进 14px 图标位:上下各收 5px,行高不变(状态栏上下各有 6px 留白)。
      className="-my-[5px] block shrink-0"
      // 球外柔光:canvas 本来就逐帧重绘,drop-shadow 跟着重绘,不额外引入合成层动画。
      style={{ width: ORB_SIZE, height: ORB_SIZE, filter: glow }}
    />
  );
}

// ---------------------------------------------------------------------------
// 像素猫
// ---------------------------------------------------------------------------

interface CatClip {
  /** 横排逐帧图:第 i 帧在 x = i × width */
  src: string;
  width: number;
  height: number;
  /** 每帧时长(ms),与逐帧图同序 */
  delays: readonly number[];
  /** 坐姿身体的水平中心(从左边算,px);对齐到槽位中心,动作之间身体不左右跳 */
  anchorX: number;
  /** 脚底(第 0 帧最下一行)离图底的行数;伸懒腰压低时会比脚底多出 1 行 */
  footFromBottom: number;
  /** 只播逐帧图里的这几帧(与 delays 一一对应);缺省 = 按顺序播全部帧。 */
  frames?: readonly number[];
  /** 逐帧图总帧数;只播部分帧时必填(完成用的是整张待机图)。缺省 = delays 的长度。 */
  stripFrames?: number;
}

// 尺寸、锚点、帧时长由逐帧图生成脚本实测输出(2026-12-01):每帧已加 1px 45% 不透明的白色外描边
// (纯白太扎眼,负责人要求半透明),深色背景上轮廓分得开;浅色背景上与底色相近,几乎看不出。
const CAT_IDLE: CatClip = {
  src: catIdle,
  width: 23,
  height: 22,
  // 三圈摇尾巴,第三圈开头眨一次眼(半闭 50ms → 闭 90ms → 半闭 50ms),约 4.4s 眨一次。
  delays: [
    400, 150, 150, 150, 150, 150, 150, 150, 400, 150, 150, 150, 150, 150, 150, 150, 160, 50, 90, 50, 120, 150, 150,
    150, 150, 150, 150, 150,
  ],
  anchorX: 12.5,
  footFromBottom: 0,
};
/**
 * 完成:坐着慢慢眯上眼(待机图里的睁眼 → 半闭 → 闭眼三帧),停在闭眼——像满足地打了个盹。
 * 一次播完并停在最后一帧;状态栏完成后约 1 秒淡出,整段 0.4s 内播完。
 */
const CAT_DONE: CatClip = { ...CAT_IDLE, frames: [0, 17, 18], delays: [160, 140, 100], stripFrames: CAT_IDLE.delays.length };
const CAT_GROOM: CatClip = {
  src: catGroom,
  width: 23,
  height: 22,
  // 坐 → 舔两轮 → 回到坐姿;播完接回摇尾巴待机。
  delays: [300, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 240],
  anchorX: 12.5,
  footFromBottom: 0,
};
const CAT_STRETCH: CatClip = {
  src: catStretch,
  width: 26,
  height: 24,
  // 原图本身从坐姿开始、回到坐姿结束。
  delays: [150, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 150, 200, 150, 150, 150, 150, 150, 150, 150],
  anchorX: 12.5,
  footFromBottom: 1,
};
const CAT_RUN: CatClip = {
  src: catRun,
  width: 32,
  height: 23,
  delays: [100, 100, 100, 100],
  anchorX: 16,
  footFromBottom: 0,
};

type CatAction = 'groom' | 'stretch';
type CatMode = 'idle' | 'run' | 'done' | CatAction;

/**
 * 只要在动手干活(写回复、用工具、搜索、编辑、画图、派子任务)猫就一直跑(2026-12-01 负责人:
 * Pi 几乎只报 Working,原来按阶段配舔爪子时用 Pi 几乎看不到猫跑;Working 归为用工具,照样跑)。
 * 思考时坐着摇尾巴、眨眼(负责人要求保留);等你确认时坐着、偶尔舔爪子;压缩上下文与后台运行时
 * 坐着、偶尔伸懒腰;完成时眯眼。
 */
const CAT_MODE: Record<RunningIndicatorPhase, CatMode> = {
  thinking: 'idle',
  writing: 'run',
  tool: 'run',
  searching: 'run',
  editing: 'run',
  image: 'run',
  delegating: 'run',
  compacting: 'stretch',
  waiting: 'groom',
  background: 'stretch',
  done: 'done',
};

const CAT_ACTION_CLIP: Record<CatAction, CatClip> = { groom: CAT_GROOM, stretch: CAT_STRETCH };

/**
 * 舔爪子 / 伸懒腰是偶尔的小动作,不是循环:播一遍就回到摇尾巴待机,同一动作至少隔这么久
 * 才再播(2026-12-01 负责人反馈原来一直循环太频繁)。阶段来回切换时也受这个间隔约束。
 */
const CAT_ACTION_INTERVAL_MS = 12_000;

/** 猫的槽宽 = 最宽动作(奔跑 32px,含白描边);切换动作时文字不左右跳。 */
const CAT_SLOT_WIDTH = 32;
/** 脚底(白描边最下一行)相对行内图标槽底边下沉的距离,让黑色脚底落在文字基线附近。 */
const CAT_FOOT_DROP = 4;

const noop = () => {};

/** 当前该显示哪段:待机 / 奔跑循环;舔爪子 / 伸懒腰按间隔播一遍,其余时间待机;完成时眯眼。 */
function useCatPlayback(mode: CatMode, still: boolean): { clip: CatClip; once: boolean; playId: number; onDone: () => void } {
  const lastPlayedRef = useRef<Record<CatAction, number>>({ groom: -Infinity, stretch: -Infinity });
  const [playing, setPlaying] = useState<{ action: CatAction; id: number } | null>(null);
  const [wakeTick, setWakeTick] = useState(0);
  const action = mode === 'groom' || mode === 'stretch' ? mode : null;

  useEffect(() => {
    setPlaying(null);
    if (still || !action) return;
    const wait = Math.max(0, lastPlayedRef.current[action] + CAT_ACTION_INTERVAL_MS - Date.now());
    const timer = setTimeout(() => {
      lastPlayedRef.current[action] = Date.now();
      setPlaying({ action, id: Date.now() });
    }, wait);
    return () => clearTimeout(timer);
  }, [action, still, wakeTick]);

  // 播完(动画 finish)回到待机,并预约下一次。
  const onDone = () => {
    setPlaying(null);
    setWakeTick((n) => n + 1);
  };

  if (mode === 'done') return { clip: CAT_DONE, once: true, playId: -1, onDone: noop };
  if (playing && playing.action === action) {
    return { clip: CAT_ACTION_CLIP[playing.action], once: true, playId: playing.id, onDone };
  }
  return { clip: mode === 'run' ? CAT_RUN : CAT_IDLE, once: false, playId: 0, onDone };
}

/** 按每帧时长逐帧平移逐帧图;只动 transform。每次挂载都是新动画,保证从第一帧开始。 */
function CatStrip({ clip, once, still, onDone }: { clip: CatClip; once: boolean; still: boolean; onDone: () => void }) {
  const stripRef = useRef<HTMLImageElement>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || still || typeof strip.animate !== 'function') return;
    const total = clip.delays.reduce((sum, ms) => sum + ms, 0);
    let at = 0;
    const frameAt = (i: number) => clip.frames?.[i] ?? i;
    const keyframes: Keyframe[] = clip.delays.map((ms, i) => {
      const frame = { offset: at / total, transform: `translateX(${-frameAt(i) * clip.width}px)`, easing: 'step-end' };
      at += ms;
      return frame;
    });
    keyframes.push({ offset: 1, transform: `translateX(${-frameAt(clip.delays.length - 1) * clip.width}px)` });
    const animation = strip.animate(keyframes, {
      duration: total,
      iterations: once ? 1 : Infinity,
      fill: 'forwards',
    });
    if (once) animation.onfinish = () => onDoneRef.current();
    return () => animation.cancel();
  }, [clip, once, still]);

  return (
    <img
      ref={stripRef}
      src={clip.src}
      alt=""
      draggable={false}
      width={clip.width * (clip.stripFrames ?? clip.delays.length)}
      height={clip.height}
      style={{ position: 'absolute', left: 0, top: 0, maxWidth: 'none', imageRendering: 'pixelated' }}
    />
  );
}

function CatIndicator({ phase, still }: { phase: RunningIndicatorPhase; still: boolean }) {
  const { clip, once, playId, onDone } = useCatPlayback(CAT_MODE[phase], still);
  // 减少动效 / 窗口隐藏:停在待机第 0 帧(坐姿)。
  const shown = still ? CAT_IDLE : clip;
  const boxStyle: CSSProperties = {
    position: 'absolute',
    bottom: -(CAT_FOOT_DROP + shown.footFromBottom),
    left: Math.round(CAT_SLOT_WIDTH / 2 - shown.anchorX),
    width: shown.width,
    height: shown.height,
    overflow: 'hidden',
  };
  return (
    <span aria-hidden className="relative inline-block h-[14px] shrink-0" style={{ width: CAT_SLOT_WIDTH }}>
      <span style={boxStyle}>
        <CatStrip key={`${shown.src}-${playId}`} clip={shown} once={once} still={still} onDone={onDone} />
      </span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// 点阵:7×7 LED 点阵屏,每个阶段一种图案
// ---------------------------------------------------------------------------

/**
 * 每格有一个亮度,逐帧按余辉时间常数衰减;当前图案给出各格的目标亮度,亮度取两者较大值。
 * 余辉留下拖尾,也让换阶段时旧图案自然熄灭、新图案亮起,不用另做过渡。
 * 亮度可以超过 1(「过曝」):点本身已经全亮,多出来的部分画成更大更亮的光晕(深色再叠一层加亮),
 * 用在光点头部、命中、完成等需要「闪一下」的地方。
 */
type MatrixPattern = 'rings' | 'type' | 'snake' | 'scan' | 'sparks' | 'squeeze' | 'sonar' | 'orbit' | 'check';

const MATRIX_PATTERN: Record<RunningIndicatorPhase, MatrixPattern> = {
  thinking: 'rings',
  writing: 'type',
  tool: 'snake',
  searching: 'scan',
  editing: 'snake',
  image: 'sparks',
  delegating: 'snake',
  compacting: 'squeeze',
  waiting: 'sonar',
  background: 'orbit',
  done: 'check',
};

/**
 * 各图案的余辉时间常数(s):越长拖尾越长。2026-12-03 负责人觉得整体偏快,步长整体放慢约 1.3 倍,
 * 余辉随之加长,拖尾相对长度不变。
 */
const MATRIX_AFTERGLOW: Record<MatrixPattern, number> = {
  rings: 0.2,
  type: 0.15,
  snake: 0.35,
  scan: 0.25,
  sparks: 0.38,
  squeeze: 0.12,
  sonar: 0.15,
  orbit: 0.5,
  check: 0.17,
};

const MATRIX_GRID = 7;
const MATRIX_CELLS = MATRIX_GRID * MATRIX_GRID;
const MATRIX_MID = 3;
// 2026-12-03 负责人:点要够大,但整块占了太多地方——于是点保持大、格子收紧、画布缩小:20px 画布放 7×7,
// 点 2.1px、间距 2.6px(缝 0.5px,点之间看得清,不会糊成一块)。四周留白按剩余宽度均分。
const MATRIX_SIZE = 20;
const MATRIX_PITCH = 2.6;
const MATRIX_DOT = 2.1;
const MATRIX_INSET = (MATRIX_SIZE - ((MATRIX_GRID - 1) * MATRIX_PITCH + MATRIX_DOT)) / 2;
/** 熄灭的点保留的底亮度:看得出点阵屏的格子,又不抢亮点(浅色底上太亮会糊成一块淡色方块)。 */
const MATRIX_BASE_ALPHA = { dark: 0.13, light: 0.07 };

/** 最外一圈 24 格,顺时针,给后台的环绕用。 */
const MATRIX_OUTER_RING: readonly number[] = (() => {
  const last = MATRIX_GRID - 1;
  const ring: number[] = [];
  for (let c = 0; c < last; c += 1) ring.push(c);
  for (let r = 0; r < last; r += 1) ring.push(r * MATRIX_GRID + last);
  for (let c = last; c > 0; c -= 1) ring.push(last * MATRIX_GRID + c);
  for (let r = last; r > 0; r -= 1) ring.push(r * MATRIX_GRID);
  return ring;
})();

const cellAt = (col: number, row: number) => row * MATRIX_GRID + col;
const colOf = (i: number) => i % MATRIX_GRID;
const rowOf = (i: number) => Math.floor(i / MATRIX_GRID);
const inGrid = (col: number, row: number) => col >= 0 && col < MATRIX_GRID && row >= 0 && row < MATRIX_GRID;

/** 对勾的笔画,按书写顺序逐格点亮。 */
const MATRIX_CHECK: readonly number[] = [
  [0, 3], [1, 4], [2, 5], [3, 4], [4, 3], [5, 2], [6, 1],
].map(([col, row]) => cellAt(col, row));

/** 固定种子的伪随机数,保证同一阶段每次看起来一样自然、但不是机械重复。 */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PLUS_DIRECTIONS: readonly (readonly [number, number])[] = [[1, 0], [0, 1], [-1, 0], [0, -1]];

interface MatrixEngine {
  /** 前进 dt 秒;pattern 变化时该图案从头开始,点阵亮度保留(旧图案余辉熄灭)。 */
  advance(dt: number, pattern: MatrixPattern): void;
  draw(ctx: CanvasRenderingContext2D, color: string, isDark: boolean): void;
}

function createMatrixEngine(): MatrixEngine {
  const level = new Float32Array(MATRIX_CELLS);
  const target = new Float32Array(MATRIX_CELLS);
  let pattern: MatrixPattern | null = null;
  let clock = 0;
  let step = -1;
  let random = createRandom(1);
  // 游走光点:位置、方向与它要去「吃」的那颗闪烁的点。
  const snake = { col: MATRIX_MID, row: MATRIX_MID, dir: 0, foodCol: 0, foodRow: 0, ateAt: -1 };
  // 搜索:每扫一个来回藏几颗「命中」点,扫到时闪亮。
  let hits: number[] = [];

  const lift = (i: number, value: number, into = target) => {
    if (value > into[i]) into[i] = value;
  };
  /** 写回复第 pass 页哪些格子上有字:只由页号决定,所以循环交界处能重建上一页让它淡出。 */
  const pageMask = (pass: number): boolean[] => {
    const words = createRandom(pass + 7);
    return Array.from({ length: MATRIX_CELLS }, () => words() < 0.78);
  };
  /** 以 (col, row) 为中心、半径 radius 的一圈光,宽度约一格。 */
  const ripple = (col: number, row: number, radius: number, strength: number) => {
    if (strength <= 0) return;
    for (let i = 0; i < MATRIX_CELLS; i += 1) {
      const d = Math.hypot(colOf(i) - col, rowOf(i) - row);
      lift(i, strength * Math.max(0, 1 - Math.abs(d - radius) / 0.75));
    }
  };
  /** 一颗十字小星:中心过曝,上下左右半亮。默认写目标亮度;一闪即灭的直接写进亮度。 */
  const star = (col: number, row: number, peak: number, into = target) => {
    lift(cellAt(col, row), peak, into);
    for (const [dc, dr] of PLUS_DIRECTIONS) {
      if (inGrid(col + dc, row + dr)) lift(cellAt(col + dc, row + dr), peak * 0.4, into);
    }
  };

  const placeFood = () => {
    do {
      snake.foodCol = Math.floor(random() * MATRIX_GRID);
      snake.foodRow = Math.floor(random() * MATRIX_GRID);
    } while (Math.abs(snake.foodCol - snake.col) + Math.abs(snake.foodRow - snake.row) < 3);
  };

  const moveSnake = () => {
    const options = PLUS_DIRECTIONS.map((_, i) => i).filter(
      (i) => i !== (snake.dir + 2) % 4 && inGrid(snake.col + PLUS_DIRECTIONS[i][0], snake.row + PLUS_DIRECTIONS[i][1]),
    );
    const closer = options.filter((i) => {
      const [dc, dr] = PLUS_DIRECTIONS[i];
      return Math.abs(snake.foodCol - snake.col - dc) + Math.abs(snake.foodRow - snake.row - dr) <
        Math.abs(snake.foodCol - snake.col) + Math.abs(snake.foodRow - snake.row);
    });
    // 多半朝那颗点走,偶尔随便拐,看起来像在找东西而不是走直线。
    const pool = closer.length > 0 && random() < 0.7 ? closer : options;
    snake.dir = pool.includes(snake.dir) && random() < 0.5 ? snake.dir : pool[Math.floor(random() * pool.length)];
    snake.col += PLUS_DIRECTIONS[snake.dir][0];
    snake.row += PLUS_DIRECTIONS[snake.dir][1];
    if (snake.col === snake.foodCol && snake.row === snake.foodRow) {
      snake.ateAt = clock;
      placeFood();
    }
  };

  /** 按图案写出各格目标亮度;离散图案按「步」推进。 */
  const fillTarget = () => {
    target.fill(0);
    switch (pattern) {
      case 'rings': {
        // 方框一圈圈向中心收,收到中心闪一下,再淡淡地向外回弹到最外圈,直接接下一轮——
        // 全程没有空拍,循环看起来是连续的呼吸;每步 0.17s,一轮 1.2s。
        const s = Math.floor(clock / 0.17) % 7;
        if (s === 3) {
          star(MATRIX_MID, MATRIX_MID, 1.7);
          break;
        }
        const ring = s < 3 ? MATRIX_MID - s : s - 3;
        const value = s < 3 ? 1 : 0.45 - (s - 4) * 0.1;
        for (let i = 0; i < MATRIX_CELLS; i += 1) {
          if (Math.max(Math.abs(colOf(i) - MATRIX_MID), Math.abs(rowOf(i) - MATRIX_MID)) === ring) lift(i, value);
        }
        break;
      }
      case 'type': {
        // 光标(过曝)逐格从左上写到右下,写过的格子像字一样留半亮(随机留空当词间隔);
        // 写满后整页亮 4 步,接着从第一格重新写。新一页开头,上一页的字还亮着,被新字一格一格盖掉,
        // 所以循环交界不会出现空页。
        const s = Math.floor(clock / 0.08);
        const span = MATRIX_CELLS + 4;
        const pass = Math.floor(s / span);
        const cursor = s % span;
        const words = pageMask(pass);
        const page = cursor < MATRIX_CELLS ? 0.5 : 1;
        const carrying = cursor < 12 ? 0.45 * (1 - cursor / 12) : 0;
        if (carrying > 0) {
          const previous = pageMask(pass - 1);
          for (let i = 0; i < MATRIX_CELLS; i += 1) if (previous[i]) lift(i, carrying);
        }
        for (let i = 0; i < Math.min(cursor, MATRIX_CELLS); i += 1) if (words[i]) lift(i, page);
        if (cursor < MATRIX_CELLS) lift(cursor, 1.4);
        break;
      }
      case 'snake': {
        // 光点(头部过曝)朝一颗闪烁的点游走,每 0.12s 一格,追到时迸出一圈光,再换一个位置。
        const s = Math.floor(clock / 0.12);
        while (step < s) {
          moveSnake();
          step += 1;
        }
        lift(cellAt(snake.foodCol, snake.foodRow), Math.floor(clock / 0.24) % 2 === 0 ? 0.75 : 0.3);
        lift(cellAt(snake.col, snake.row), 1.4);
        const sinceEat = snake.ateAt < 0 ? Infinity : clock - snake.ateAt;
        if (sinceEat < 0.32) ripple(snake.col, snake.row, sinceEat * 7, 1.2 * (1 - sinceEat / 0.32));
        break;
      }
      case 'scan': {
        // 一列竖线左右来回扫(每 0.13s 一格),每个来回藏三颗「命中」点,扫到时闪亮。
        const s = Math.floor(clock / 0.13);
        const sweep = (MATRIX_GRID - 1) * 2;
        if (s !== step) {
          if (s % sweep === 0 || hits.length === 0) {
            hits = Array.from({ length: 3 }, () => Math.floor(random() * MATRIX_CELLS));
          }
          step = s;
        }
        const k = s % sweep;
        const col = k < MATRIX_GRID ? k : sweep - k;
        for (let row = 0; row < MATRIX_GRID; row += 1) lift(cellAt(col, row), 0.9);
        for (const hit of hits) if (colOf(hit) === col) star(col, rowOf(hit), 1.7);
        break;
      }
      case 'sparks': {
        // 到处冒出十字小星,一闪即灭,每 0.15s 一颗。
        const s = Math.floor(clock / 0.15);
        while (step < s) {
          step += 1;
          star(Math.floor(random() * MATRIX_GRID), Math.floor(random() * MATRIX_GRID), 1.6, level);
        }
        break;
      }
      case 'squeeze': {
        // 上下两行向中间挤,在中线合成一行时闪亮,再撑开回到原处,接着挤下一轮;每步 0.18s,
        // 一轮 1.26s,来回都有动作,不会停在空画面。
        const s = Math.floor(clock / 0.18) % 7;
        const offset = s <= MATRIX_MID ? s : 6 - s;
        const value = s === MATRIX_MID ? 1.6 : 1;
        for (let col = 0; col < MATRIX_GRID; col += 1) {
          lift(cellAt(col, offset), value);
          lift(cellAt(col, MATRIX_GRID - 1 - offset), value);
          if (s === MATRIX_MID) {
            lift(cellAt(col, MATRIX_MID - 1), 0.35);
            lift(cellAt(col, MATRIX_MID + 1), 0.35);
          }
        }
        break;
      }
      case 'sonar': {
        // 等你:中心一颗慢慢呼吸,亮到最高时过曝发光;同时一圈光波一直在向外荡,下一个峰值刚好
        // 接上新的光波——中间没有停顿,看起来像一直被呼唤;2.4s 一次。
        const period = 2.4;
        const t = (clock % period) / period;
        const breath = 0.5 - 0.5 * Math.cos(t * Math.PI * 2);
        star(MATRIX_MID, MATRIX_MID, 0.7 + 0.9 * breath);
        ripple(MATRIX_MID, MATRIX_MID, 0.8 + t * 3.9, 1.0 * (1 - t * 0.85));
        break;
      }
      case 'orbit': {
        // 后台:一颗彗星沿最外圈慢慢绕(尾巴长),对面再有一颗暗一些的跟着绕,首尾相接、
        // 不会在某一侧显得空掉;每 0.2s 一格,一圈 4.8s。
        const ring = MATRIX_OUTER_RING.length;
        const s = Math.floor(clock / 0.2) % ring;
        lift(MATRIX_OUTER_RING[s], 1.15);
        lift(MATRIX_OUTER_RING[(s + ring / 2) % ring], 0.55);
        break;
      }
      case 'check': {
        // 完成:对勾按笔画逐格写出(每格 0.05s,刚写下的格子过曝),写完从对勾中心迸出一圈光,
        // 再有一道高光沿笔画扫过;最后对勾留在全亮。整段约 1s,落在状态栏完成后的停留里。
        const drawn = Math.min(MATRIX_CHECK.length, Math.floor(clock / 0.05) + 1);
        for (let i = 0; i < drawn; i += 1) lift(MATRIX_CHECK[i], 1 + 0.6 * Math.max(0, 1 - (clock - i * 0.05) / 0.2));
        const burst = (clock - 0.35) / 0.5;
        if (burst > 0 && burst < 1) ripple(3, 3.5, 0.6 + burst * 4.2, 0.9 * (1 - burst));
        const shine = (clock - 0.5) / 0.055;
        for (let i = 0; i < MATRIX_CHECK.length; i += 1) {
          const glow = 0.8 * Math.max(0, 1 - Math.abs(shine - i) / 1.5);
          if (glow > 0) lift(MATRIX_CHECK[i], 1 + glow);
        }
        break;
      }
      default:
        break;
    }
  };

  return {
    advance(dt, next) {
      if (next !== pattern) {
        pattern = next;
        clock = 0;
        step = -1;
        // 固定种子:换回同一阶段时从同样的起点走。
        random = createRandom(1);
        hits = [];
        if (next === 'snake') {
          Object.assign(snake, { col: MATRIX_MID, row: MATRIX_MID, dir: 0, ateAt: -1 });
          placeFood();
        }
      } else {
        clock += dt;
      }
      const fade = Math.exp(-dt / MATRIX_AFTERGLOW[next]);
      for (let i = 0; i < MATRIX_CELLS; i += 1) level[i] *= fade;
      fillTarget();
      for (let i = 0; i < MATRIX_CELLS; i += 1) level[i] = Math.max(level[i], target[i]);
    },
    draw(ctx, color, isDark) {
      /** 第 i 格的点,向四周放大 grow(光晕用)。 */
      const dot = (i: number, alpha: number, grow = 0, radius = 0.7) => {
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.roundRect(
          MATRIX_INSET + colOf(i) * MATRIX_PITCH - grow,
          MATRIX_INSET + rowOf(i) * MATRIX_PITCH - grow,
          MATRIX_DOT + grow * 2,
          MATRIX_DOT + grow * 2,
          radius,
        );
        ctx.fill();
      };
      ctx.clearRect(0, 0, MATRIX_SIZE, MATRIX_SIZE);
      ctx.fillStyle = color;
      const base = isDark ? MATRIX_BASE_ALPHA.dark : MATRIX_BASE_ALPHA.light;
      // 光晕先画在底下。深色:亮度 > 0.55 的点就有一圈淡光晕,过曝时更大更亮;浅色底上大光晕会显脏,
      // 只在过曝(闪一下)的瞬间给一圈贴身的淡晕。
      for (let i = 0; i < MATRIX_CELLS; i += 1) {
        const over = Math.min(1, Math.max(0, level[i] - 1));
        const alpha = isDark ? 0.3 * Math.min(1, Math.max(0, (level[i] - 0.55) / 0.45)) + 0.3 * over : 0.2 * over;
        if (alpha > 0.01) dot(i, Math.min(0.6, alpha), isDark ? 0.8 + 1.1 * over : 0.5 + 0.4 * over, 1.6);
      }
      for (let i = 0; i < MATRIX_CELLS; i += 1) dot(i, base + (1 - base) * Math.min(1, level[i]));
      // 深色里过曝的点再叠一层加亮,读作更白更烫的灯芯。
      if (isDark) {
        ctx.globalCompositeOperation = 'lighter';
        for (let i = 0; i < MATRIX_CELLS; i += 1) {
          if (level[i] > 1.02) dot(i, 0.75 * Math.min(1, (level[i] - 1) / 0.6));
        }
        ctx.globalCompositeOperation = 'source-over';
      }
    },
  };
}

/**
 * 静止画面:从头模拟这么久再画,拖尾、写到一半的字都在,不是空屏。1.5s 时各图案都落在醒目的一帧
 * (思考是亮框收向中心,不是回弹的淡框),完成的对勾已写完、迸光已散。
 */
const MATRIX_STILL_SECONDS = 1.5;

function MatrixIndicator({ phase, still }: { phase: RunningIndicatorPhase; still: boolean }) {
  const isDark = useIsDarkMode();
  // 颜色来自 设置 → 外观 → 状态动画。
  const { color: colorChoice } = useMatrixColorPreference();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const patternRef = useRef(MATRIX_PATTERN[phase]);
  patternRef.current = MATRIX_PATTERN[phase];
  // 点阵状态跨渲染保留:换阶段只换图案,点阵本身不重建,旧图案按余辉熄灭。
  const engineRef = useRef<MatrixEngine | null>(null);
  engineRef.current ??= createMatrixEngine();
  const colorRef = useRef('');
  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;
  const renderStillRef = useRef<(() => void) | null>(null);
  // 静止画面要随阶段重画;转动时每帧读 patternRef,不必为换阶段重启循环。
  const stillPhase = still ? phase : null;

  // 点的颜色直接按偏好解析,不读页面样式:状态栏只在有文字状态时才写入 --status-bar-accent,
  // 聊天栏折叠时挂载的画布读到的会是默认橙色,展开后又不会重读。默认橙(解析为 null)才取画布文字色。
  // 换色或深浅色变化后重算,静止画面重画。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    colorRef.current = resolveAccentColor(colorChoice, isDark) ?? getComputedStyle(canvas).color;
    renderStillRef.current?.();
  }, [colorChoice, isDark]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = MATRIX_SIZE * dpr;
    canvas.height = MATRIX_SIZE * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (still) {
      const engine = createMatrixEngine();
      for (let t = 0; t < MATRIX_STILL_SECONDS; t += 1 / 60) engine.advance(1 / 60, patternRef.current);
      const render = () => engine.draw(ctx, colorRef.current, isDarkRef.current);
      renderStillRef.current = render;
      render();
      return () => {
        renderStillRef.current = null;
      };
    }

    const engine = engineRef.current!;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      engine.advance(dt, patternRef.current);
      engine.draw(ctx, colorRef.current, isDarkRef.current);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [still, stillPhase]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      // 20px 画布放进 14px 图标位:上下各收 3px,行高不变。
      className="-my-[3px] block shrink-0 text-[var(--status-bar-accent)]"
      style={{ width: MATRIX_SIZE, height: MATRIX_SIZE }}
    />
  );
}

// ---------------------------------------------------------------------------

export function RunningIndicator({
  variant,
  phase,
  reducedMotion,
}: {
  variant: RunningIndicatorStyle;
  phase: RunningIndicatorPhase;
  reducedMotion: boolean;
}) {
  const appHidden = useAppHidden();
  const heldPhase = useHeldPhase(phase);
  const still = reducedMotion || appHidden;
  if (variant === 'orb') return <OrbIndicator phase={heldPhase} still={still} />;
  if (variant === 'matrix') return <MatrixIndicator phase={heldPhase} still={still} />;
  if (variant === 'cat') return <CatIndicator phase={heldPhase} still={still} />;
  // 闪光的循环是 CSS 动画,窗口隐藏由 globals.css 冻结清单暂停,保留进度;这里只看减少动效。
  if (heldPhase === 'done') return <SparkleDone still={reducedMotion} />;
  return <SparkleIndicator phase={heldPhase} still={reducedMotion} />;
}

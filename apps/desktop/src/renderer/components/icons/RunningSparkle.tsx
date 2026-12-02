/**
 * RunningSparkle — 「正在运行」的星星:lucide Sparkles 的线条大星加两颗实心小四角星。
 *
 * 2026-12-01 设计负责人选定:大星沿用 lucide Sparkles(v0.468)原本的线条大星——先后试过实心
 * 四角星、自绘的内凹描边四角星,负责人都认为不如原来的线条造型;两颗小星从「+」号换成实心
 * 小四角星,与大星同属星形,小尺寸下也看得清。只用于 DESIGN.md §2 Thinking Orange
 * 登记的运行语义位置(运行状态栏、伙伴群聊发言行 / 顶栏状态 / 侧栏运行行、私聊运行预览、
 * 分工进行中的步骤);「AI / 智能」等一般含义的星星仍用 lucide Sparkles。
 *
 * 大星中心在 (12,12),小星对称地放在右上 / 左下,整体居中,不需要再上移 1px 对齐;颜色继承 currentColor。
 * RunningSparklePart 单画其中一部分,供 RunningIndicator 拆开做动画。
 */

import type { ReactNode, SVGProps } from 'react';

/** 大星 = lucide Sparkles 原路径(中心 (12,12));小星 = 四角星,四个尖 + 内凹弧边。 */
const RUNNING_SPARKLE_PATHS = {
  main: 'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z',
  sparkA: 'M19.5 1.6Q20.14 3.86 22.4 4.5Q20.14 5.14 19.5 7.4Q18.86 5.14 16.6 4.5Q18.86 3.86 19.5 1.6Z',
  sparkB: 'M4.5 17.2Q5.01 18.99 6.8 19.5Q5.01 20.01 4.5 21.8Q3.99 20.01 2.2 19.5Q3.99 18.99 4.5 17.2Z',
} as const;

type SparkleSvgProps = Omit<SVGProps<SVGSVGElement>, 'width' | 'height' | 'viewBox' | 'children'> & {
  size?: number;
};

/** 大星:与 lucide 图标相同的 2(24 栅格)圆角描边。 */
function MainPath() {
  return (
    <path
      d={RUNNING_SPARKLE_PATHS.main}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

/** 小星:实心 + 同色 0.8 描边圆角,尖端在小尺寸下不发毛。 */
function SparkPath({ d }: { d: string }) {
  return <path d={d} fill="currentColor" stroke="currentColor" strokeWidth={0.8} strokeLinejoin="round" />;
}

function SparkleSvg({ size = 14, children, ...rest }: SparkleSvgProps & { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} {...rest}>
      {children}
    </svg>
  );
}

/** 单独一部分(大星或某颗小星),给需要分部件动画的地方用。 */
export function RunningSparklePart({ part, ...rest }: SparkleSvgProps & { part: 'main' | 'sparkA' | 'sparkB' }) {
  return (
    <SparkleSvg {...rest}>
      {part === 'main' ? <MainPath /> : <SparkPath d={RUNNING_SPARKLE_PATHS[part]} />}
    </SparkleSvg>
  );
}

/** 完整的运行星星(静态);呼吸等动画挂在调用方的 HTML 包装层上。 */
export function RunningSparkle(props: SparkleSvgProps) {
  return (
    <SparkleSvg {...props}>
      <MainPath />
      <SparkPath d={RUNNING_SPARKLE_PATHS.sparkA} />
      <SparkPath d={RUNNING_SPARKLE_PATHS.sparkB} />
    </SparkleSvg>
  );
}

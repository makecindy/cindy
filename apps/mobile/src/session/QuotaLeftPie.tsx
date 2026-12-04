import Svg, { Circle } from "react-native-svg";
import { useTheme } from "@/theme";

/** 跟在字或余额条旁边的那一个饼图画多大(pt)：比字小一圈，不抢字(与 Desktop 的 QUOTA_PIE_SIZE.inline 相同)。 */
export const QUOTA_PIE_SIZE = 8;

/**
 * 「快过期」的小饼图(2026-11-30 用户裁决，Desktop 的 components/status/MixedBalanceCard.tsx 同一种画法)：整个圆是一份配额，
 * 黄色的那一块是还没用完的部分——剩得多，黄的就多。目的是提醒把配额用足，不是报警，所以只用黄色。
 * 不带文字，读屏内容由旁边的字给出。底色的圆上盖一块黄色的扇形，都画到最外沿，不描边。
 */
export function QuotaLeftPie({ percent, size = QUOTA_PIE_SIZE, testID }: { percent: number; size?: number; testID?: string }) {
  const { colors } = useTheme();
  const left = Math.max(0, Math.min(100, percent));
  // 最小可见扇角 8%，避免小号折算成池子总量 2%–4% 时在 8pt 图标里缩成看不见的细线。
  const visual = left > 0 ? Math.max(8, left) : 0;
  // 用粗描边的圆画扇形：半径取外沿的一半，描边宽等于外沿半径，虚线长度就是扇形的弧长。
  const outer = 5;
  const circumference = 2 * Math.PI * (outer / 2);
  return (
    <Svg accessibilityElementsHidden importantForAccessibility="no" width={size} height={size} viewBox="0 0 10 10" testID={testID}>
      <Circle cx={5} cy={5} r={outer} fill={colors.surfaceChip} />
      <Circle
        cx={5}
        cy={5}
        r={outer / 2}
        fill="none"
        stroke={colors.quotaBarWarn}
        strokeWidth={outer}
        strokeDasharray={[(visual / 100) * circumference, circumference]}
        transform="rotate(-90 5 5)"
      />
    </Svg>
  );
}

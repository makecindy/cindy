import { memo } from "react";
import Svg, { Circle } from "react-native-svg";
import { useTheme } from "@/theme";

/** 跟在字或余额条旁边的那一个饼图画多大(pt)：比字小一圈，不抢字(与 Desktop 的 QUOTA_PIE_SIZE.inline 相同)。 */
export const QUOTA_PIE_SIZE = 8;

/**
 * 「尽情用」的小饼图(2026-11-30 用户裁决，Desktop 的 components/status/MixedBalanceCard.tsx 同一种画法)：整个圆是一份配额，
 * 青绿的那一块是还没用完的部分——剩得多，青绿的就多。2026-12-05 用户裁决：这是请用户尽情用的邀请，不是损失警告，
 * 所以由黄色改成青绿(quotaBarSpare)，也不随离重置的远近变色。
 * 不带文字，读屏内容由旁边的字给出。底色的圆上盖一块青绿的扇形，都画到最外沿，不描边。
 */
export const QuotaLeftPie = memo(function QuotaLeftPie({ percent, size = QUOTA_PIE_SIZE, testID }: { percent: number; size?: number; testID?: string }) {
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
        stroke={colors.quotaBarSpare}
        strokeWidth={outer}
        strokeDasharray={[(visual / 100) * circumference, circumference]}
        transform="rotate(-90 5 5)"
      />
    </Svg>
  );
});

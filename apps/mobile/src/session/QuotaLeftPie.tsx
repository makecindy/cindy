import { memo } from "react";
import Svg, { Circle } from "react-native-svg";
import { useTheme } from "@/theme";

export const QUOTA_PIE_SIZE = 8;

export const QuotaLeftPie = memo(function QuotaLeftPie({ percent, size = QUOTA_PIE_SIZE, testID }: { percent: number; size?: number; testID?: string }) {
  const { colors } = useTheme();
  const left = Math.max(0, Math.min(100, percent));
  const visual = left > 0 ? Math.max(8, left) : 0;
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

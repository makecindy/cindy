import Svg, { Path } from 'react-native-svg';

interface PaperPlaneIconProps {
  color: string;
  size: number;
}

export function PaperPlaneIcon({ color, size }: PaperPlaneIconProps) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
    >
      <Path fill={color} d="M2.6 3.35a1 1 0 0 1 1.08-.13l17.2 8a.88.88 0 0 1 0 1.56l-17.2 8A1 1 0 0 1 2.3 19.6l2.04-6.44L13 12 4.34 10.84 2.3 4.4a1 1 0 0 1 .3-1.05Z" />
    </Svg>
  );
}

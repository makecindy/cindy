import type { ReactNode } from 'react';
import type { StyleProp, ViewProps, ViewStyle } from 'react-native';
import type { LoopTrack } from './loopMotionTracks';

export interface LoopMotionProps extends Omit<ViewProps, 'children' | 'style'> {
  playing: boolean;
  duration: number;
  delay?: number;
  tracks: readonly LoopTrack[];
  restStyle?: StyleProp<ViewStyle>;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

export interface LoopClockProps {
  playing: boolean;
  duration: number;
  children: ReactNode;
}

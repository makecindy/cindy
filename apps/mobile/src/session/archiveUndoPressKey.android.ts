import { Dimensions } from 'react-native';

export function archiveUndoPressKey(noticeId: number): number | undefined {
  const { width, height } = Dimensions.get('screen');
  return Math.min(width, height) >= 600 ? noticeId : undefined;
}

import { Dimensions, Platform } from 'react-native';

export function richTableControlLabels(title: string, count: number) {
  if (!count || Platform.OS !== 'android') return;
  const { width, height } = Dimensions.get('screen');
  if (Math.min(width, height) < 600) return;
  return (row: number, name: string, column?: string) =>
    [name, column, title, `${row + 1} / ${count}`].filter(Boolean).join(', ');
}

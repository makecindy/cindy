import { NUMERIC_TEXT_CLASSES, Z_INDEX_CLASSES } from '../styles/generated/token-mappings';
import { type ClassValue, clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

const customTwMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      'font-size': [
        {
          text: NUMERIC_TEXT_CLASSES,
        },
      ],
      z: [
        {
          z: Z_INDEX_CLASSES,
        },
      ],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return customTwMerge(clsx(inputs));
}

export function basename(filePath: string): string {
  if (!filePath) return filePath;
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

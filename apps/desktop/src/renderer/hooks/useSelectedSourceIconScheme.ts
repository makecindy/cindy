import { useLayoutEffect, useRef } from 'react';
import { isDarkBackground } from '../../shared/theme-import/color';
import { themeService } from '@/themes/theme-service';

/** The mark is an immediate child of a selected button using accent-cta-bg.
 * Read its settled, composited surface, not the root theme or transition frame.
 */
export function useSelectedSourceIconScheme(enabled: boolean) {
  const mark = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = mark.current;
    if (!el || !enabled) return;
    const applyPalette = () => {
      // Read the destination token, not an intermediate frame of the button transition.
      // Chromium resolves CSS color expressions and composites translucent theme colors.
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      canvas.hidden = true;
      canvas.style.backgroundColor = 'var(--accent-cta-bg)';
      const button = el.parentElement!;
      button.append(canvas);
      const layers = [getComputedStyle(canvas).backgroundColor];
      // A translucent button shows the rail and panel surfaces underneath.
      for (let parent = button.parentElement; parent && !layers[0].startsWith('rgb('); parent = parent.parentElement) {
        layers.unshift(getComputedStyle(parent).backgroundColor);
      }
      if (!layers[0].startsWith('rgb(')) {
        canvas.style.backgroundColor = 'Canvas';
        layers.unshift(getComputedStyle(canvas).backgroundColor);
      }
      canvas.remove();
      for (const color of layers) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      const scheme = isDarkBackground({ r, g, b }) ? 'dark' : 'light';
      el.style.colorScheme = scheme;
      // Inline spectrum artwork uses this scoped marker for its opacity palette.
      el.dataset.sourceIconScheme = scheme;
    };
    applyPalette();
    const unsubscribe = themeService.onDidChangeTheme(applyPalette);
    return () => {
      unsubscribe();
      el.style.removeProperty('color-scheme');
      delete el.dataset.sourceIconScheme;
    };
  }, [enabled]);
  return mark;
}

import { useLayoutEffect, useRef } from 'react';
import { isDarkBackground } from '../../shared/theme-import/color';
import { themeService } from '@/themes/theme-service';

export function useSelectedSourceIconScheme(enabled: boolean, surface: 'selected-source' | 'navigation' = 'selected-source', selected = false) {
  const mark = useRef<HTMLSpanElement>(null);
  const previousSelected = useRef(selected);
  useLayoutEffect(() => {
    const el = mark.current;
    if (!el || !enabled) return;
    const button = el.parentElement!;
    const surfaceRow = button.closest<HTMLElement>('[data-theme-decor=row], [role=menuitem]') ?? button;
    const applyPalette = () => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      canvas.hidden = true;
      canvas.style.backgroundColor = surface === 'selected-source' ? 'var(--accent-cta-bg)' : 'transparent';
      button.append(canvas);
      const layers = [getComputedStyle(canvas).backgroundColor];
      for (let parent = surface === 'navigation' ? button : button.parentElement; parent && !layers[0].startsWith('rgb('); parent = parent.parentElement) {
        if (surface === 'navigation' && parent.classList.contains('cindy-button-frame')) {
          layers.unshift(getComputedStyle(parent, '::before').backgroundColor);
        }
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
      el.dataset.sourceIconScheme = scheme;
    };
    applyPalette();
    // 选中背景有过渡动画：只在选中状态变化后等过渡结束再算一次，悬停的过渡不触发重算。
    const selectionChanged = previousSelected.current !== selected;
    previousSelected.current = selected;
    const settle = () => {
      surfaceRow.removeEventListener('transitionend', settle);
      applyPalette();
    };
    if (surface === 'navigation' && selectionChanged) surfaceRow.addEventListener('transitionend', settle);
    const unsubscribe = themeService.onDidChangeTheme(applyPalette);
    return () => {
      surfaceRow.removeEventListener('transitionend', settle);
      unsubscribe();
      el.style.removeProperty('color-scheme');
      delete el.dataset.sourceIconScheme;
    };
  }, [enabled, surface, selected]);
  return mark;
}

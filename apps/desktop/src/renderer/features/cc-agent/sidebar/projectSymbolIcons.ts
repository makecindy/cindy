import { createElement, forwardRef } from 'react';
import { createLucideIcon, type IconNode, type LucideIcon, type LucideProps } from 'lucide-react';
import type { ProjectIconColor } from '@cindy/maker-shared/project-alias-sync';
import {
  projectSymbolDrawing,
  type ProjectSymbolName,
} from '@cindy/maker-shared/project-symbol-icons';

const icons = new Map<string, LucideIcon>();

/**
 * The component for a project symbol in a color. The list and drawings are
 * shared with Mobile (PROJECT_SYMBOLS in maker-shared); nothing here is per symbol.
 * Filled marks take the symbol color through the svg fill, which Lucide leaves empty.
 */
export function projectSymbolIcon(name: ProjectSymbolName, color: ProjectIconColor): LucideIcon {
  const drawing = projectSymbolDrawing(name, color);
  const cached = icons.get(drawing.id);
  if (cached) return cached;
  const icon = createLucideIcon(name, drawing.node as unknown as IconNode);
  const component = drawing.filled
    ? (forwardRef<SVGSVGElement, LucideProps>((props, ref) =>
        createElement(icon, { ...props, ref, fill: 'currentColor' }),
      ) as LucideIcon)
    : icon;
  icons.set(drawing.id, component);
  return component;
}

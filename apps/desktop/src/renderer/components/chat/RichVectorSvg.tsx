import { createElement, type CSSProperties } from 'react';
import { richVector, type RichNode, type RichPalette } from '@cindy/maker-shared/rich-answer';

/** Answer colors are Cindy theme tokens, so they follow the mode without re-rendering. */
export const RICH_ANSWER_PALETTE: RichPalette = {
  primary: 'var(--text-primary)',
  secondary: 'var(--text-secondary)',
  tertiary: 'var(--text-tertiary)',
  success: 'var(--status-success)',
  warning: 'var(--warning-fg)',
  danger: 'var(--error-fg)',
  border: 'var(--border-default)',
};

/**
 * Native drawing of a cindy-ui `svg` node: the cindy-ui component and ```svg fences both
 * draw through here, so every shape passes the same `richVector` whitelist.
 */
export function RichVectorSvg({ node, label, style }: { node: RichNode; label?: string; style?: CSSProperties }) {
  const vector = richVector(node, RICH_ANSWER_PALETTE);
  return (
    <svg
      data-chat-rich-svg
      role="img"
      aria-label={label}
      viewBox={vector.viewBox}
      // Unpainted shapes take the host text color instead of SVG's default black.
      style={{ width: '100%', height: 'auto', display: 'block', fill: 'currentColor', ...style }}
    >
      {vector.shapes.map(({ type, props: { fill, stroke, ...props }, text }, index) =>
        // Theme tokens only resolve as CSS, not as SVG presentation attributes.
        createElement(type, { ...props, style: { fill, stroke }, key: index }, text),
      )}
    </svg>
  );
}

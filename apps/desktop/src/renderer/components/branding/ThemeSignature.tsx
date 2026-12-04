import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';

import { useReducedMotion } from '@/hooks/useReducedMotion';
import { decorationColorValue } from '@/themes/decorations';
import { themeService } from '@/themes/theme-service';
import type { Theme } from '@/themes/types';
import type { ThemeSignatureDecoration, ThemeSignaturePenStroke } from '../../../shared/themeDecorations';

/**
 * ThemeSignature — renders a theme package's brand signature.
 *
 * The artwork is the theme's validated path data; this component owns all
 * markup. When `write` is set it reveals the artwork once through pen strokes
 * (an SVG mask whose strokes draw in order), then drops the mask and stays
 * static. Reduced motion, or a signature without writing time, renders static.
 */

interface PenTiming {
  delayMs: number;
  durationMs: number;
}

export interface ThemeSignatureProps {
  signature: ThemeSignatureDecoration;
  /** Play the one-time writing animation. */
  write?: boolean;
  label: string;
  className?: string;
  style?: CSSProperties;
}

function penStrokes(signature: ThemeSignatureDecoration): ThemeSignaturePenStroke[] {
  if (signature.pen) return signature.pen;
  const width = (signature.lineWidth ?? 1) + 2;
  return (signature.lines ?? []).map(d => ({ d, width }));
}

/** Explicit timings win; otherwise share `writeMs` by measured stroke length. */
function penTimings(strokes: ThemeSignaturePenStroke[], writeMs: number, lengths: number[]): PenTiming[] {
  if (strokes.every(stroke => stroke.delayMs !== undefined && stroke.durationMs !== undefined)) {
    return strokes.map(stroke => ({ delayMs: stroke.delayMs!, durationMs: stroke.durationMs! }));
  }
  const total = lengths.reduce((sum, length) => sum + length, 0);
  let elapsed = 0;
  return strokes.map((_, i) => {
    const share = total > 0 ? lengths[i] / total : 1 / strokes.length;
    const timing = { delayMs: elapsed, durationMs: writeMs * share };
    elapsed += timing.durationMs;
    return timing;
  });
}

export function ThemeSignature({ signature, write = false, label, className, style }: ThemeSignatureProps) {
  const reducedMotion = useReducedMotion();
  const maskId = `cindy-signature-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const strokes = useMemo(() => penStrokes(signature), [signature]);
  const explicit = strokes.length > 0 && strokes.every(stroke => stroke.delayMs !== undefined);
  const writable = strokes.length > 0 && (explicit || (signature.writeMs ?? 0) > 0);
  const [writing, setWriting] = useState(() => write && writable && !reducedMotion);
  const [measured, setMeasured] = useState<PenTiming[] | null>(null);
  // A theme switch mid-write can change the strokes before they are re-measured.
  const timings = measured?.length === strokes.length ? measured : null;
  const penRefs = useRef<Array<SVGPathElement | null>>([]);
  const finishedRef = useRef(new Set<number>());

  useEffect(() => {
    if (reducedMotion) setWriting(false);
  }, [reducedMotion]);

  // Lengths are measured once from the mounted pen paths before the first frame paints.
  useLayoutEffect(() => {
    if (!writing) return;
    const lengths = strokes.map((_, i) => {
      try {
        return penRefs.current[i]?.getTotalLength?.() ?? 0;
      } catch {
        return 0;
      }
    });
    setMeasured(penTimings(strokes, signature.writeMs ?? 0, lengths));
  }, [writing, strokes, signature.writeMs]);

  useEffect(() => {
    if (!writing || !timings) return;
    finishedRef.current.clear();
    // Strokes report their own end; the timer only guards against a missed
    // animationend (hidden window, throttled frames) so the mask never lingers.
    const end = Math.max(0, ...timings.map(t => t.delayMs + t.durationMs));
    const timer = window.setTimeout(() => setWriting(false), end + 500);
    return () => window.clearTimeout(timer);
  }, [writing, timings]);

  const handlePenEnd = (index: number) => {
    finishedRef.current.add(index);
    if (finishedRef.current.size >= strokes.length) setWriting(false);
  };

  const [x, y, w, h] = signature.viewBox;
  const color = decorationColorValue(id => themeService.getColor(id), signature.color);
  const pad = Math.max(w, h);
  const defaultPenWidth = signature.lineWidth !== undefined ? signature.lineWidth + 2 : h * 0.12;

  return (
    <svg
      viewBox={`${x} ${y} ${w} ${h}`}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label={label}
      className={className}
      style={style}
      data-signature-writing={writing ? 'true' : undefined}
    >
      {writing && (
        <defs>
          <mask id={maskId} maskUnits="userSpaceOnUse" x={x - pad} y={y - pad} width={w + pad * 2} height={h + pad * 2}>
            {strokes.map((stroke, i) => (
              <path
                // Pen order is the artwork's own order; it never changes while mounted.
                key={i}
                ref={el => { penRefs.current[i] = el; }}
                d={stroke.d}
                pathLength={1}
                fill="none"
                // Luminance mask: white only reveals the artwork; it is not an interface color.
                stroke="white"
                strokeWidth={stroke.width ?? defaultPenWidth}
                strokeLinecap="round"
                strokeLinejoin="round"
                className={timings ? 'cindy-signature-pen' : undefined}
                onAnimationEnd={() => handlePenEnd(i)}
                style={{
                  strokeDasharray: '1 1',
                  strokeDashoffset: 1,
                  ...(timings ? { animationDelay: `${timings[i].delayMs}ms`, animationDuration: `${timings[i].durationMs}ms` } : {}),
                }}
              />
            ))}
          </mask>
        </defs>
      )}
      <g mask={writing ? `url(#${maskId})` : undefined}>
        {signature.fill?.map((d, i) => <path key={`f${i}`} d={d} style={{ fill: color }} />)}
        {signature.lines?.map((d, i) => (
          <path
            key={`l${i}`}
            d={d}
            fill="none"
            strokeWidth={signature.lineWidth ?? 1}
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ stroke: color }}
          />
        ))}
      </g>
    </svg>
  );
}

/** The active theme's signature, following theme switches. */
export function useActiveThemeSignature(): ThemeSignatureDecoration | undefined {
  const [theme, setTheme] = useState<Theme | null>(() => themeService.getCurrentTheme());
  useEffect(() => themeService.onDidChangeTheme(setTheme), []);
  return theme?.decorations?.signature;
}

let startupSignatureWritten = false;

/** The startup brand stage writes the signature once per app launch. */
export function claimStartupSignatureWrite(): boolean {
  if (startupSignatureWritten) return false;
  startupSignatureWritten = true;
  return true;
}

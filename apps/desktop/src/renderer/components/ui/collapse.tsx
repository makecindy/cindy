import { useEffect, useRef, useState } from 'react';

import { cn } from '@/lib/utils';
import { useReducedMotion } from '@/hooks/useReducedMotion';

const COLLAPSE_UNMOUNT_FALLBACK_MS = 280;

interface CollapseProps extends React.HTMLAttributes<HTMLDivElement> {
  open: boolean;
  innerClassName?: string;
  openAfterPaint?: boolean;
  children: React.ReactNode;
}

export function Collapse({ open, className, innerClassName, openAfterPaint = false, children, ...rest }: CollapseProps) {
  const reducedMotion = useReducedMotion();
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  const openRef = useRef(open);
  openRef.current = open;
  const isFirstRun = useRef(true);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastOpenChildrenRef = useRef<React.ReactNode>(open ? children : null);
  if (open) {
    lastOpenChildrenRef.current = children;
  }

  useEffect(() => {
    if (isFirstRun.current) {
      isFirstRun.current = false;
      return undefined;
    }
    if (open) {
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
      setMounted(true);
      if (reducedMotion) {
        setExpanded(true);
        return undefined;
      }
      let frame = requestAnimationFrame(() => {
        if (openAfterPaint) frame = requestAnimationFrame(() => setExpanded(true));
        else setExpanded(true);
      });
      return () => cancelAnimationFrame(frame);
    }
    setExpanded(false);
    if (reducedMotion) {
      setMounted(false);
      return undefined;
    }
    fallbackTimerRef.current = setTimeout(() => setMounted(false), COLLAPSE_UNMOUNT_FALLBACK_MS);
    return () => {
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };
  }, [open, openAfterPaint, reducedMotion]);

  if (!mounted) {
    lastOpenChildrenRef.current = null;
    return null;
  }

  return (
    <div
      {...rest}
      className={cn(
        'grid transition-[grid-template-rows] duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-move,cubic-bezier(0.4,0,0.2,1))] motion-reduce:duration-0',
        expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        className,
      )}
      onTransitionEnd={(e) => {
        if (
          e.target === e.currentTarget &&
          e.propertyName === 'grid-template-rows' &&
          !openRef.current
        ) {
          if (fallbackTimerRef.current !== null) {
            clearTimeout(fallbackTimerRef.current);
            fallbackTimerRef.current = null;
          }
          setMounted(false);
        }
      }}
    >
      <div
        aria-hidden={!expanded || undefined}
        className={cn(
          'min-h-0 overflow-hidden',
          'transition-opacity duration-[var(--motion-base,200ms)] ease-[var(--motion-ease-move,cubic-bezier(0.4,0,0.2,1))] motion-reduce:duration-0',
          expanded ? 'opacity-100' : 'opacity-0',
          innerClassName,
        )}
      >
        {open ? children : lastOpenChildrenRef.current}
      </div>
    </div>
  );
}

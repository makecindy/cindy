import { useEffect, useMemo, useState, type ReactNode, type TransitionEvent } from 'react';

interface FadeSwitcherProps {
  children: ReactNode;
}

export function FadeSwitcher({ children }: FadeSwitcherProps) {
  const [opacity, setOpacity] = useState(0);
  const [willChange, setWillChange] = useState<'opacity' | 'auto'>('opacity');

  const reduceMotion = useMemo(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    [],
  );

  useEffect(() => {
    if (reduceMotion) {
      setOpacity(1);
      setWillChange('auto');
      return;
    }
    setOpacity(0);
    setWillChange('opacity');
    const id = requestAnimationFrame(() => {
      setOpacity(1);
    });
    return () => cancelAnimationFrame(id);
  }, [reduceMotion]);

  const handleTransitionEnd = (e: TransitionEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.propertyName === 'opacity') {
      setWillChange('auto');
    }
  };

  return (
    <div
      onTransitionEnd={handleTransitionEnd}
      className="flex flex-1 flex-col overflow-hidden"
      style={{
        opacity,
        willChange,
        transition: reduceMotion
          ? 'none'
          : 'opacity 220ms cubic-bezier(0.16, 1, 0.3, 1)',
      }}
    >
      {children}
    </div>
  );
}

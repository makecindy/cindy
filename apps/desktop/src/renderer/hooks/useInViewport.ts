import { useEffect, useState } from 'react';

export function useInViewport(node: Element | null): boolean {
  const [inViewport, setInViewport] = useState(true);
  useEffect(() => {
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      const latest = entries[entries.length - 1];
      if (latest) setInViewport(latest.isIntersecting);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return inViewport;
}

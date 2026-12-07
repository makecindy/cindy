import { lazy, Suspense, type ComponentProps } from 'react';
import type { TextLightbox as TextLightboxImpl } from './TextLightbox';
import type { MermaidLightbox as MermaidLightboxImpl } from './MermaidLightbox';

const loadTextLightbox = () => import('./TextLightbox');
const loadMermaidLightbox = () => import('./MermaidLightbox');

const LazyTextLightbox = lazy(() =>
  loadTextLightbox().then((module) => ({ default: module.TextLightbox })),
);
const LazyMermaidLightbox = lazy(() =>
  loadMermaidLightbox().then((module) => ({ default: module.MermaidLightbox })),
);

export function TextLightbox(props: ComponentProps<typeof TextLightboxImpl>) {
  return (
    <Suspense fallback={null}>
      <LazyTextLightbox {...props} />
    </Suspense>
  );
}

export function MermaidLightbox(props: ComponentProps<typeof MermaidLightboxImpl>) {
  return (
    <Suspense fallback={null}>
      <LazyMermaidLightbox {...props} />
    </Suspense>
  );
}

import { expect, it } from 'vitest';

const sources = import.meta.glob<string>('../../components/layout/MainLayout.tsx', {
  query: '?raw',
  eager: true,
  import: 'default',
});

it('keeps query-only navigation from reapplying the declared right sidebar state', () => {
  const source = Object.values(sources)[0]!;
  const effectEnd = (start: number) => source.indexOf(');', source.indexOf('\n  }, [', start)) + 2;
  const markerStart = source.lastIndexOf('useLayoutEffect', source.indexOf('keepsRevealMarkerOnEmptySession(location.pathname, location.search)'));
  const markerEffect = source.slice(markerStart, effectEnd(markerStart));
  expect(markerEffect).toContain('location.search');
  const applyStart = source.lastIndexOf('useLayoutEffect', source.indexOf('applyDeclaredRightSidebarState(rightSidebarSessionId, declared);'));
  const applyEffect = source.slice(applyStart, effectEnd(applyStart));
  expect(applyEffect).not.toContain('location.');
});

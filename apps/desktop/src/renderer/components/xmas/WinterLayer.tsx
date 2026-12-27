import { lazy, Suspense, type ComponentProps } from 'react';
import { useComposerPet } from '@/cindy-brain/PluginUiContributions';
import { useActiveLimitedAppearance } from '@/hooks/useLimitedAppearancePreference';

const Snow = lazy(() => import('./WinterDecor').then(module => ({ default: module.WinterSnow })));
const Cap = lazy(() => import('./WinterDecor').then(module => ({ default: module.WinterCap })));
const FieldCap = lazy(() => import('./WinterDecor').then(module => ({ default: module.WinterFieldCap })));

export function WinterSnow() {
  return <Suspense fallback={null}><Snow /></Suspense>;
}

function useWinterCap() {
  const active = useActiveLimitedAppearance();
  const pet = useComposerPet();
  return active === 'christmas' && !pet;
}

export function WinterCap(props: ComponentProps<typeof Cap>) {
  return useWinterCap() ? <Suspense fallback={null}><Cap {...props} /></Suspense> : null;
}

export function WinterFieldCap(props: ComponentProps<typeof FieldCap>) {
  return useWinterCap() ? <Suspense fallback={null}><FieldCap {...props} /></Suspense> : null;
}

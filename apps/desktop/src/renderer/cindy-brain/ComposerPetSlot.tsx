import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { Editor } from '@tiptap/react';
import { useOwnsWindowSurface } from '@/features/cc-agent/embeddedSessionNavigation';
import { useComposerPet } from './PluginUiContributions';
import { usePluginUiRegions } from './pluginUiVisibility';

const ComposerPet = lazy(() => import('./ComposerPet'));

export type PetActivity = 'idle' | 'running' | 'waiting' | 'failed';
export interface PetTarget {
  activity: PetActivity;
  editor?: Editor | null;
  field?: HTMLElement | null;
  anchor?: HTMLElement | null;
}

export function ComposerPetSlot({ scope, ...target }: PetTarget & { scope: string | null }) {
  const entry = useComposerPet();
  const ownsPet = useOwnsWindowSurface();
  const revision = entry?.ghost.approval.state === 'approved' ? entry.ghost.approval.revision : null;
  const key = entry && ownsPet && scope && revision ? JSON.stringify([scope, entry.instanceId, revision]) : null;
  if (!entry || !key) return null;
  return <Suspense fallback={null}>
    <ComposerPet key={key} {...entry} {...target} />
  </Suspense>;
}

type InputTarget = Pick<PetTarget, 'editor' | 'anchor'>;
const InputContext = createContext<((target: InputTarget | null) => void) | null>(null);

export function TaskComposerPet({ scope, activity, children }: {
  scope: string | null; activity: PetActivity; children: ReactNode;
}) {
  const [input, setInput] = useState<InputTarget | null>(null);
  const entry = useComposerPet();
  const ownsPet = useOwnsWindowSurface();
  const enabled = usePluginUiRegions().composer && ownsPet && Boolean(scope && entry);
  return <>
    <InputContext.Provider value={enabled ? setInput : null}>{children}</InputContext.Provider>
    <ComposerPetSlot scope={enabled ? scope : null} activity={activity} {...input} />
  </>;
}

export function TaskPetInput({ anchor, editor }: {
  anchor: RefObject<HTMLElement | null>; editor: Editor | null;
}) {
  const register = useContext(InputContext);
  useEffect(() => {
    if (!register) return;
    register({ editor, anchor: anchor.current });
    return () => register(null);
  }, [register, editor, anchor]);
  return null;
}

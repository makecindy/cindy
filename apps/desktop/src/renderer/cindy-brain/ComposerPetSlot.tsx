import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode, type RefObject } from 'react';
import type { Editor } from '@tiptap/react';
import { useComposerPet } from './PluginUiContributions';
import { usePluginUiRegions } from './pluginUiVisibility';
import { useTararaEnabled } from '@/hooks/useTararaEnabled';

const Tarara = lazy(() => import('@/components/tarara/Tarara'));
const ComposerPet = lazy(() => import('./ComposerPet'));

export type PetActivity = 'idle' | 'running' | 'waiting' | 'failed';
export interface PetTarget {
  activity: PetActivity;
  editor?: Editor | null;
  field?: HTMLElement | null;
  anchor?: HTMLElement | null;
}

export function ComposerPetSlot({ scope, children, ...target }: PetTarget & {
  scope: string | null;
  children(active: boolean): ReactNode;
}) {
  const entry = useComposerPet();
  const tarara = useTararaEnabled() && !!scope && !entry;
  const revision = entry?.ghost.approval.state === 'approved' ? entry.ghost.approval.revision : null;
  const key = entry && scope && revision ? JSON.stringify([scope, entry.instanceId, revision]) : null;
  const [ready, setReady] = useState<string | null>(null);
  return <>
    {children(tarara || (!!key && ready === key))}
    {tarara && <Suspense fallback={null}>
      <Tarara key={scope} {...target} />
    </Suspense>}
    {entry && key && <Suspense fallback={null}>
      <ComposerPet key={key} {...entry} {...target} onReady={value => setReady(value ? key : null)} />
    </Suspense>}
  </>;
}

type InputTarget = Pick<PetTarget, 'editor' | 'anchor'>;
const InputContext = createContext<((target: InputTarget | null) => void) | null>(null);
const ReadyContext = createContext(false);

export function TaskComposerPet({ scope, activity, children }: {
  scope: string | null; activity: PetActivity; children: ReactNode;
}) {
  const [input, setInput] = useState<InputTarget | null>(null);
  const entry = useComposerPet();
  const tarara = useTararaEnabled();
  const pluginRegion = usePluginUiRegions().composer;
  const enabled = scope && (entry ? pluginRegion : tarara);
  return <ComposerPetSlot scope={enabled ? scope : null} activity={activity} {...input}>
    {active => <InputContext.Provider value={enabled ? setInput : null}>
      <ReadyContext.Provider value={active}>{children}</ReadyContext.Provider>
    </InputContext.Provider>}
  </ComposerPetSlot>;
}

export function TaskPetInput({ anchor, editor, children }: {
  anchor: RefObject<HTMLElement | null>; editor: Editor | null; children(active: boolean): ReactNode;
}) {
  const register = useContext(InputContext);
  const active = useContext(ReadyContext);
  useEffect(() => {
    if (!register) return;
    register({ editor, anchor: anchor.current });
    return () => register(null);
  }, [register, editor, anchor]);
  return children(active);
}

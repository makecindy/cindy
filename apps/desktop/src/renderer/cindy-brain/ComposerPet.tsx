import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { GhostComposerPet } from '@cindy/plugin-protocol';
import type { InstalledGhost } from '../../shared/ghost';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuFixedAnchor, DropdownMenuItem, DropdownMenuLabel } from '@/components/ui/dropdown-menu';
import { PluginUiView } from './PluginUiView';
import { createPetSurface } from './composerPetSurface';
import { editorTyping, fieldTyping } from './composerTyping';
import type { PetTarget } from './ComposerPetSlot';

export default function ComposerPet({ scope, ghost, pet, editor, field, anchor, activity }: PetTarget & {
  scope: string;
  ghost: InstalledGhost;
  pet: GhostComposerPet;
}) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const scopeRef = useRef(scope);
  const [failed, setFailed] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const hasMenu = !!pet.menu?.length;
  const requireAnchor = field !== undefined;
  const surface = useMemo(() => createPetSurface(root, {
    requireAnchor, overhang: pet.overhang, onMenu: hasMenu ? setMenu : undefined,
  }), [requireAnchor, hasMenu, pet.overhang]);
  const typing = useMemo(() => editor ? editorTyping(editor) : field ? fieldTyping(field) : null, [editor, field]);
  useLayoutEffect(() => surface.anchor(anchor ?? null), [surface, anchor]);
  useLayoutEffect(() => {
    if (scopeRef.current !== scope) {
      scopeRef.current = scope;
      setFailed(false);
      setMenu(null);
      surface.switchScope(activity);
      return;
    }
    surface.activity(activity);
  }, [surface, scope, activity]);
  useLayoutEffect(() => failed ? undefined : typing?.listen(() => surface.typing(typing.caretLeft())), [surface, typing, failed]);
  if (failed) {
    const notice = <div role="alert" className="absolute bottom-full right-0 z-page-float mb-1 flex max-w-full items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 text-12 text-[var(--text-secondary)]">
      <span className="truncate" title={ghost.manifest.name}>{ghost.manifest.name} · {t('mcpApps.loadFailed')}</span>
      <Button variant="secondary" size="sm" onClick={() => setFailed(false)}>{t('mcpApps.retry')}</Button>
    </div>;
    return field ? createPortal(notice, field) : notice;
  }
  return <>
    <div ref={root} aria-hidden="true" className="pointer-events-none absolute bottom-full left-0 z-page-float flex select-none overflow-hidden"
      style={{ width: pet.width, height: pet.height }}>
      <PluginUiView ghost={ghost} viewId={pet.view} sessionId={null} petSurface={surface} chrome="panel" sizing="fill"
        onUnavailable={() => setFailed(true)} />
      <div data-pet-hit="" className="absolute inset-0 cursor-grab touch-none active:cursor-grabbing"
        style={{ bottom: pet.overhang, clipPath: pet.hitArea && `polygon(${pet.hitArea.map(p => `${p.x}px ${p.y}px`).join(',')})` }} />
    </div>
    {menu && <DropdownMenu open onOpenChange={open => { if (!open) setMenu(null); }}>
      <DropdownMenuFixedAnchor x={menu.x} y={menu.y} />
      <DropdownMenuContent align="start" sideOffset={2} onClick={event => event.stopPropagation()}
        onCloseAutoFocus={event => event.preventDefault()}>
        <DropdownMenuLabel className="max-w-60 truncate">{ghost.manifest.name}</DropdownMenuLabel>
        {pet.menu?.map(item => <DropdownMenuItem key={item.id} onSelect={() => {
          surface.menu(item.id);
          setMenu(null);
        }}><span className="max-w-60 truncate">{item.title}</span></DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>}
  </>;
}

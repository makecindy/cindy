import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DropdownMenu, DropdownMenuContent, DropdownMenuFixedAnchor, DropdownMenuItem, DropdownMenuLabel } from '@/components/ui/dropdown-menu';
import { watchWinterWindowShown } from '@/components/xmas/winterWindowShown';
import { editorTyping, fieldTyping } from '@/components/xmas/winterTyping';
import { createPetSurface } from '@/cindy-brain/composerPetSurface';
import type { PetTarget } from '@/cindy-brain/ComposerPetSlot';
import { mountTarara, actions } from './animation.mjs';

const hitArea = 'polygon(1px 74px,1px 48px,19px 48px,21px 36px,26px 22px,45px 18px,61px 17px,74px 27px,81px 40px,86px 41px,92px 46px,96px 55px,96px 74px)';

export default function Tarara({ editor, field, anchor, activity }: PetTarget) {
  const { t } = useTranslation();
  const root = useRef<HTMLDivElement>(null);
  const art = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const surface = useMemo(() => createPetSurface(root, { overhang: 10, onMenu: setMenu }), []);
  const typing = useMemo(() => editor ? editorTyping(editor) : field ? fieldTyping(field) : null, [editor, field]);
  useLayoutEffect(() => surface.anchor(anchor ?? null), [surface, anchor]);
  useLayoutEffect(() => surface.activity(activity), [surface, activity]);
  useLayoutEffect(() => typing?.listen(() => surface.typing(typing.caretLeft())), [surface, typing]);
  useLayoutEffect(() => {
    if (!art.current) return;
    const pet = mountTarara(art.current);
    const view = watchWinterWindowShown(() => pet.visibility(!view.shown()));
    pet.visibility(!view.shown());
    const disconnect = surface.connect(pet.receive);
    return () => {
      view.dispose();
      disconnect();
      pet.dispose();
    };
  }, [surface]);
  return <>
    <div ref={root} aria-hidden="true" className="pointer-events-none absolute bottom-full left-0 z-page-float flex select-none overflow-hidden"
      style={{ width: 96, height: 84 }}>
      <div ref={art} className="absolute inset-0" />
      <div data-pet-hit="" className="absolute inset-0 cursor-grab touch-none active:cursor-grabbing"
        style={{ bottom: 10, clipPath: hitArea }} />
    </div>
    {menu && <DropdownMenu open onOpenChange={open => { if (!open) setMenu(null); }}>
      <DropdownMenuFixedAnchor x={menu.x} y={menu.y} />
      <DropdownMenuContent align="start" sideOffset={2} onClick={event => event.stopPropagation()}
        onCloseAutoFocus={event => event.preventDefault()}>
        <DropdownMenuLabel className="max-w-60 truncate">{t('settings.appearance.tarara.title')}</DropdownMenuLabel>
        {actions.map(id => <DropdownMenuItem key={id} onSelect={() => {
          surface.menu(id);
          setMenu(null);
        }}><span className="max-w-60 truncate">{t(`settings.appearance.tarara.${id}`)}</span></DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>}
  </>;
}

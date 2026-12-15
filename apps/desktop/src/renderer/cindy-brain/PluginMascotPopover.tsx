import { lazy, Suspense, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { getPluginHostUi } from '@cindy/plugin-protocol';
import { getApprovedGhostHostUi } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { useInstalledGhosts } from './useInstalledGhosts';
import { usePluginUiControlStates } from './pluginUiControls';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

const PluginUiView = lazy(() => import('./PluginUiView').then(module => ({ default: module.PluginUiView })));
const position = 'window.mascot';

export function useMascotContributions(enabled = true) {
  const ghosts = useInstalledGhosts(enabled);
  const entries = useMemo(() => ghosts.flatMap(ghost => {
    const items = getPluginHostUi(ghost.manifest)?.contributions?.filter(item => item.position === position && item.view);
    if (!items?.length) return [];
    const approved = getApprovedGhostHostUi(ghost)?.contributions;
    const instanceId = installedGhostStoragePart(ghost);
    return items.map(item => ({ ghost, item, key: `${instanceId}:${item.id}`,
      approved: approved?.some(action => action.id === item.id && action.position === position),
      interest: { instanceId, id: item.id, sessionId: null } }));
  }), [ghosts]);
  const interests = useMemo(() => entries.filter(entry => entry.approved).map(entry => entry.interest), [entries]);
  const states = usePluginUiControlStates(interests, enabled);
  return useMemo(() => {
    const observed = new Map(interests.map((interest, index) => [interest, states[index]]));
    return entries.flatMap(entry => {
      const state = observed.get(entry.interest);
      if ((state?.visible ?? entry.item.visible) === false) return [];
      return [{ ...entry, item: { ...entry.item, title: state?.title ?? entry.item.title,
        disabled: state?.disabled ?? entry.item.disabled } }];
    });
  }, [entries, interests, states]);
}

function isApproved({ approved, item }: ReturnType<typeof useMascotContributions>[number]) {
  return approved && !item.disabled;
}

export function useApprovedMascot(enabled = true) {
  return useMascotContributions(enabled).some(isApproved);
}

export function PluginMascotPopover({ anchor, candidates, open, onOpenChange }: {
  anchor: RefObject<HTMLSpanElement | null>; candidates: ReturnType<typeof useMascotContributions>;
  open: boolean; onOpenChange(open: boolean): void;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState('');
  const content = useRef<HTMLDivElement>(null);
  const dismissedOutside = useRef(false);
  const virtualRef = useMemo(() => ({ current: { getBoundingClientRect: () => anchor.current?.getBoundingClientRect() ?? new DOMRect() } }), [anchor]);
  const approved = candidates.filter(isApproved);
  const entry = approved.find(entry => entry.key === selected) ?? approved[0];
  const emptyKey = candidates.every(({ ghost, item }) => !ghost.enabled || item.disabled) ? 'disabled' : 'unauthorized';
  const label = t('settings.appearance.limitedAppearance.catChat.title');
  return <Popover open={open} onOpenChange={onOpenChange}>
    <PopoverAnchor virtualRef={virtualRef} />
    <PopoverContent ref={content} side="top" align="start" sideOffset={12} collisionPadding={12} updatePositionStrategy="always"
      aria-label={label} className={`flex w-[min(24rem,calc(100vw-1.5rem))] max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden p-0 ${entry ? 'h-[min(25rem,var(--radix-popover-content-available-height))]' : ''}`}
      onEscapeKeyDown={event => {
        const modal = content.current?.querySelector<HTMLDialogElement>('dialog:modal');
        if (!modal) return;
        event.preventDefault();
        modal.requestClose();
      }}
      onOpenAutoFocus={() => { dismissedOutside.current = false; }}
      onInteractOutside={event => {
        if (event.target instanceof Node && anchor.current?.contains(event.target)) event.preventDefault();
        else if (!event.defaultPrevented) dismissedOutside.current = true;
      }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (!dismissedOutside.current && document.activeElement === document.body) anchor.current?.focus();
      }}>
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 pb-1 pt-2">
        <span className="text-12 font-medium text-muted-foreground">{label}</span>
        <Button variant="secondary" tone="quiet" size="sm" className="h-7 w-7 min-w-0 px-0" aria-label={t('settings.appearance.limitedAppearance.catChat.close')} onClick={() => onOpenChange(false)}><X size={16} /></Button>
      </div>
      {approved.length > 1 && <select aria-label={label} value={entry?.key} className="m-3 rounded border border-border bg-background p-2 text-sm" onChange={event => setSelected(event.target.value)}>
        {approved.map(({ ghost, item, key }) => <option key={key} value={key}>{item.title} · {ghost.manifest.name}</option>)}
      </select>}
      {entry?.item.view ? <Suspense fallback={<div className="p-4"><Spinner size={16} /></div>}>
        <PluginUiView key={entry.key} ghost={entry.ghost} viewId={entry.item.view} sessionId={null}
          input={entry.item.arguments} chrome="panel" sizing="fill" composerPlacement={position} onEscape={() => onOpenChange(false)} />
      </Suspense> : <p role="status" className="p-5 text-sm text-muted-foreground">{t(`settings.appearance.limitedAppearance.catChat.${emptyKey}`)}</p>}
    </PopoverContent>
  </Popover>;
}

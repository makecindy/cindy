import { lazy, Suspense, useMemo, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { getPluginHostUi } from '@cindy/plugin-protocol';
import { getApprovedGhostHostUi } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { useInstalledGhosts } from './useInstalledGhosts';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

const PluginUiView = lazy(() => import('./PluginUiView').then(module => ({ default: module.PluginUiView })));
const position = 'window.mascot';

export function useMascotContributions(enabled = true) {
  const ghosts = useInstalledGhosts(enabled);
  return useMemo(() => ghosts.flatMap(ghost => (getPluginHostUi(ghost.manifest)?.contributions ?? [])
    .filter(item => item.position === position && item.view && item.visible !== false)
    .map(item => ({ ghost, item, key: `${installedGhostStoragePart(ghost)}:${item.id}` }))), [ghosts]);
}

function isApproved({ ghost, item }: ReturnType<typeof useMascotContributions>[number]) {
  return !item.disabled && getApprovedGhostHostUi(ghost)?.contributions?.some(entry =>
    entry.id === item.id && entry.position === position);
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
  const virtualRef = useMemo(() => ({ current: { getBoundingClientRect: () => anchor.current?.getBoundingClientRect() ?? new DOMRect() } }), [anchor]);
  const approved = candidates.filter(isApproved);
  const entry = approved.find(entry => entry.key === selected) ?? approved[0];
  const emptyKey = candidates.every(({ ghost, item }) => !ghost.enabled || item.disabled) ? 'disabled' : 'unauthorized';
  const label = t('settings.appearance.limitedAppearance.catChat.title');
  return <Popover open={open} onOpenChange={onOpenChange}>
    <PopoverAnchor virtualRef={virtualRef} />
    <PopoverContent side="top" align="start" sideOffset={12} collisionPadding={12} updatePositionStrategy="always"
      aria-label={label} className={`flex w-[min(24rem,calc(100vw-1.5rem))] max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden rounded-2xl p-0 ${entry ? 'h-[min(25rem,var(--radix-popover-content-available-height))]' : ''}`}
      onInteractOutside={event => {
        if (event.target instanceof Node && anchor.current?.contains(event.target)) event.preventDefault();
      }}
      onCloseAutoFocus={event => { event.preventDefault(); anchor.current?.focus(); }}>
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

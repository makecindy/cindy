import { PluginNavIcon } from '@/cindy-brain/PluginNavIcon';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { LucideIcon } from 'lucide-react';
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@/components/ui/dropdown-menu';
import type { TabCreationMenu, TabCreationSelectionOptions } from './lib/useTabCreationMenu';
import type { TabKindId } from './types';

interface AddTabDropdownProps extends TabCreationSelectionOptions {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  menu: TabCreationMenu;
  onClose: () => void;
  existingKinds?: ReadonlySet<TabKindId>;
}

export function AddTabDropdown({
  open,
  anchorRef,
  menu,
  groupId,
  onGlobalTabSelected,
  onClose,
  existingKinds,
}: AddTabDropdownProps) {
  const { t } = useTranslation();
  useEffect(() => {
    if (!open) return;
    let raf = 0;
    const hostPane = anchorRef.current?.closest('[data-panel-drag-root="right-tabs"]');
    const track = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (
        !rect ||
        (rect.width === 0 && rect.height === 0) ||
        hostPane?.hasAttribute('data-pane-collapsed')
      ) {
        onClose();
        return;
      }
      raf = requestAnimationFrame(track);
    };
    track();
    return () => cancelAnimationFrame(raf);
  }, [open, anchorRef, onClose]);

  const enabled = menu.items.filter(item => item.enabled && item.group !== 'plugins');
  const plugins = menu.items.filter(item => item.group === 'plugins');
  const coming = menu.items.filter(item => !item.enabled);
  const renderItem = (item: TabCreationMenu['items'][number]) => (
    <AddTabItem
      key={item.kind}
      icon={item.icon}
      navIconDataUrl={item.navIconDataUrl}
      navIconStaticDataUrl={item.navIconStaticDataUrl}
      label={item.labelText ?? t(item.labelKey)}
      trailing={item.alreadyOpen || (item.singleton && existingKinds?.has(item.kind))
        ? t('rightSidebar.tabs.menu.alreadyOpen') : undefined}
      shortcut={item.shortcut}
      disabled={item.disabled}
      onSelect={() => {
        onClose();
        if (item.group === 'plugins') menu.select(item.kind, { groupId, onGlobalTabSelected });
        else menu.select(item.kind);
      }}
    />
  );

  return (
    <DropdownMenuContent
      align="start"
      data-rsb-territory=""
      onCloseAutoFocus={(e) => {
        const pane = anchorRef.current?.closest('[data-panel-drag-root="right-tabs"]');
        if (pane?.hasAttribute('data-pane-collapsed')) e.preventDefault();
      }}
    >
      <DropdownMenuLabel>{t('rightSidebar.tabs.menu.addLabel')}</DropdownMenuLabel>
      {enabled.map(renderItem)}
      {plugins.length > 0 && <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t('rightSidebar.tabs.menu.pluginsLabel')}</DropdownMenuLabel>
        {plugins.map(renderItem)}
      </>}
      {coming.length > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{t('rightSidebar.tabs.menu.comingSoon')}</DropdownMenuLabel>
          {coming.map((m) => (
            <AddTabItem key={m.kind} icon={m.icon} label={m.labelText ?? t(m.labelKey)} disabled />
          ))}
        </>
      )}
    </DropdownMenuContent>
  );
}

function AddTabItem({
  icon: Icon,
  navIconDataUrl,
  navIconStaticDataUrl,
  label,
  trailing,
  shortcut,
  onSelect,
  disabled = false,
}: {
  icon: LucideIcon;
  navIconDataUrl?: string;
  navIconStaticDataUrl?: string;
  label: string;
  trailing?: string;
  shortcut?: string;
  onSelect?: () => void;
  disabled?: boolean;
}) {
  return (
    <DropdownMenuItem aria-label={label} disabled={disabled} onSelect={onSelect} className="gap-2">
      <PluginNavIcon fallback={Icon} src={navIconDataUrl} staticSrc={navIconStaticDataUrl} size={14} className="shrink-0" />
      <span className="flex-1">{label}</span>
      {trailing && (
        <span className="pl-4 text-12 font-normal text-[var(--cmd-palette-item-meta)]">
          {trailing}
        </span>
      )}
      {shortcut && !disabled && (
        <DropdownMenuShortcut aria-hidden className={trailing ? 'ml-0 pl-2' : undefined}>
          {shortcut}
        </DropdownMenuShortcut>
      )}
    </DropdownMenuItem>
  );
}

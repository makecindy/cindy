import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import type { LucideIcon } from 'lucide-react-native';
import { AnchoredPullDownMenu } from '@/platform/chrome/AnchoredPullDownMenu';
import type { NativePullDownAction } from '@/platform/chrome/NativePullDownMenu';

export interface RowAction {
  id: string;
  label: string;
  image: 'pin' | 'pin.slash' | 'pencil';
  icon: LucideIcon;
  disabled?: boolean;
  onPress(): void;
}

export interface RowActionContextMenuProps {
  actions: readonly RowAction[];
  onBeforeOpen?(): void;
  layout?: 'row' | 'cell';
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: (bind: { onLongPress?: () => void }) => ReactNode;
}

export function RowActionContextMenu({
  actions,
  onBeforeOpen,
  testID,
  style,
  children,
}: RowActionContextMenuProps) {
  const [open, setOpen] = useState(false);
  const active = actions.some(action => !action.disabled);

  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open]);

  const items: NativePullDownAction[] = actions.map(({ id, label, image, icon, disabled }) =>
    ({ id, title: label, image, icon, disabled }));

  const handleLongPress = useCallback(() => {
    onBeforeOpen?.();
    setOpen(true);
  }, [onBeforeOpen]);

  if (actions.length === 0) {
    return <>{children({})}</>;
  }

  return (
    <AnchoredPullDownMenu
      actions={items}
      open={open}
      onOpenChange={setOpen}
      onAction={(selected) => { actions.find(({ id }) => id === selected)?.onPress(); }}
      style={style}
      testID={testID}
    >
      {children(active ? { onLongPress: handleLongPress } : {})}
    </AnchoredPullDownMenu>
  );
}

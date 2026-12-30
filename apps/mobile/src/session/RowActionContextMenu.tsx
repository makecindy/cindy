import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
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
  action: RowAction | null;
  onBeforeOpen?(): void;
  layout?: 'row' | 'cell';
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: (bind: { onLongPress?: () => void }) => ReactNode;
}

export function RowActionContextMenu({
  action,
  onBeforeOpen,
  testID,
  style,
  children,
}: RowActionContextMenuProps) {
  const [open, setOpen] = useState(false);
  const active = action !== null && !action.disabled;

  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open]);

  const { id, label, image, icon } = action ?? {};
  const actions = useMemo<readonly NativePullDownAction[]>(
    () => (id && label ? [{ id, title: label, image, icon }] : []),
    [icon, id, image, label],
  );

  const handleLongPress = useCallback(() => {
    onBeforeOpen?.();
    setOpen(true);
  }, [onBeforeOpen]);

  if (!action) {
    return <>{children({})}</>;
  }

  return (
    <AnchoredPullDownMenu
      actions={actions}
      open={open}
      onOpenChange={setOpen}
      onAction={(selected) => { if (selected === action.id) action.onPress(); }}
      style={style}
      testID={testID}
    >
      {children(active ? { onLongPress: handleLongPress } : {})}
    </AnchoredPullDownMenu>
  );
}

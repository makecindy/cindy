import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Dimensions, Platform, type StyleProp, type ViewStyle } from 'react-native';
import { Pin, PinOff } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { AnchoredPullDownMenu } from '@/platform/chrome/AnchoredPullDownMenu';
import type { NativePullDownAction } from '@/platform/chrome/NativePullDownMenu';
import { useDisclosurePrepare } from './listDisclosureTransition';

export interface CompanionPinContextMenuProps {
  pinned: boolean;
  enabled: boolean;
  onTogglePin?(): void;
  onBeforeOpen?(): void;
  layout?: 'row' | 'cell';
  testID?: string;
  style?: StyleProp<ViewStyle>;
  children: (bind: { onLongPress?: () => void }) => ReactNode;
}

export function CompanionPinContextMenu({
  pinned,
  enabled,
  onTogglePin,
  onBeforeOpen,
  testID,
  style,
  children,
}: CompanionPinContextMenuProps) {
  const { t } = useTranslation();
  const prepareDisclosure = useDisclosurePrepare();
  const [open, setOpen] = useState(false);
  const active = enabled && Boolean(onTogglePin);

  useEffect(() => {
    if (!active && open) setOpen(false);
  }, [active, open]);

  const actions = useMemo<readonly NativePullDownAction[]>(
    () => [
      {
        id: pinned ? 'unpin' : 'pin',
        title: t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin'),
        image: pinned ? 'pin.slash' : 'pin',
        icon: pinned ? PinOff : Pin,
      },
    ],
    [pinned, t],
  );

  const handleAction = useCallback(
    (id: string) => {
      if (id !== 'pin' && id !== 'unpin') return;
      onBeforeOpen?.();
      prepareDisclosure();
      onTogglePin?.();
    },
    [onBeforeOpen, onTogglePin, prepareDisclosure],
  );

  const handleLongPress = useCallback(() => {
    onBeforeOpen?.();
    setOpen(true);
  }, [onBeforeOpen]);

  if (!active) {
    return <>{children({})}</>;
  }

  const screen = Platform.OS === 'android' ? Dimensions.get('screen') : null;
  const followAnchorOnResize = screen !== null && Math.min(screen.width, screen.height) >= 600;

  return (
    <AnchoredPullDownMenu
      actions={actions}
      open={open}
      onOpenChange={setOpen}
      onAction={handleAction}
      followAnchorOnResize={followAnchorOnResize}
      style={style}
      testID={testID}
    >
      {children({ onLongPress: handleLongPress })}
    </AnchoredPullDownMenu>
  );
}

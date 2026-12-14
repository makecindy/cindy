import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import { Pin, PinOff } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { AnchoredPullDownMenu } from '@/platform/chrome/AnchoredPullDownMenu';
import type { NativePullDownAction } from '@/platform/chrome/NativePullDownMenu';
import { useDisclosurePrepare } from './listDisclosureTransition';

export interface CompanionPinContextMenuProps {
  pinned: boolean;
  enabled: boolean;
  onTogglePin?(): void;
  /** Runs right before opening the menu or executing its action (e.g. closing an open swipe row). */
  onBeforeOpen?(): void;
  /** Sizing hint for native hosts: full-width list row vs compact strip cell. */
  layout?: 'row' | 'cell';
  /** Menu anchor testID on platforms that render a menu container. */
  testID?: string;
  style?: StyleProp<ViewStyle>;
  /**
   * - On iOS (`CompanionPinContextMenu.ios.tsx`): SwiftUI `.contextMenu` intercepts long-press natively,
   *   so `onLongPress` stays undefined while taps and horizontal swipes pass directly to the child.
   * - On Android (and non-iOS fallback): controlled `AnchoredPullDownMenu` preserves the child's
   *   own Pressable, swipe/scroll gestures, and accessibility traits, opening via `onLongPress`.
   */
  children: (bind: { onLongPress?: () => void }) => ReactNode;
}

/** Lightweight long-press context menu anchored to a companion/group row or avatar strip cell. */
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

  return (
    <AnchoredPullDownMenu
      actions={actions}
      open={open}
      onOpenChange={setOpen}
      onAction={handleAction}
      style={style}
      testID={testID}
    >
      {children({ onLongPress: handleLongPress })}
    </AnchoredPullDownMenu>
  );
}

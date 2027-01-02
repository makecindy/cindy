import { Pin, PinOff } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useDisclosurePrepare } from './listDisclosureTransition';
import { RowActionContextMenu, type RowActionContextMenuProps } from './RowActionContextMenu';

export interface CompanionPinContextMenuProps extends Omit<RowActionContextMenuProps, 'actions'> {
  pinned: boolean;
  enabled: boolean;
  onTogglePin?(): void;
}

export function CompanionPinContextMenu({
  pinned,
  enabled,
  onTogglePin,
  onBeforeOpen,
  ...props
}: CompanionPinContextMenuProps) {
  const { t } = useTranslation();
  const prepareDisclosure = useDisclosurePrepare();
  return (
    <RowActionContextMenu
      {...props}
      onBeforeOpen={onBeforeOpen}
      actions={enabled && onTogglePin ? [{
        id: pinned ? 'unpin' : 'pin',
        label: t(pinned ? 'devices.companions.unpin' : 'devices.companions.pin'),
        image: pinned ? 'pin.slash' : 'pin',
        icon: pinned ? PinOff : Pin,
        onPress: () => {
          onBeforeOpen?.();
          prepareDisclosure();
          onTogglePin();
        },
      }] : []}
    />
  );
}
